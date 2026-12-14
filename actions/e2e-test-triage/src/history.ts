// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type { FetchImpl, GhApi } from "../../shared/src/github.ts";
import { FAILED_STATUSES, identityKey, isFailedTry, outcomeOf, outcomeWithDuplicates, tsioJson } from "../../shared/src/tsio.ts";
import type { CompositeIdentity } from "../../shared/src/tsio.ts";
import { isSmallSuiteStorm } from "./classify.ts";
import { CHANGED_FILES_MAX_PAGES, COMPARE_FILE_CAP, DEFAULTS, HISTORY_MAX_FILES, HISTORY_MAX_PAGES, HISTORY_PER_PAGE, laneOf } from "./config.ts";
import type { BrokeBy, ChangedFile, Config, Finding, Observation, OutOfDate, SpecHistory, SpecRun, TestRef } from "./types.ts";

/** TSIO's history for a run's tests: rows by test identity, with the flags the rules read. */
export interface History extends Map<string, Observation[]> {
  truncated: boolean;
  reportUnknown: boolean;
  reportUnknownFor: Set<string>;
  ambiguous: Set<string>;
}

interface HistoryPage {
  observations?: Observation[];
  has_more?: boolean;
}

// Waits before each retry of a history page. TSIO's history read can time out at its gateway (504) under load: two runs
// of PR 38885 lost their triage to one 504 each, so a failed read is tried four times over about six seconds.
const HISTORY_RETRY_MS: readonly number[] = [1000, 2500, 5000];

/**
 * POSTs one history page. A timeout, a dropped connection or a 5xx answer is retried (see HISTORY_RETRY_MS); any other
 * answer is returned for the caller to refuse. Each attempt has its own timeout.
 */
async function postHistory(fetchImpl: FetchImpl, url: string, body: Record<string, unknown>): Promise<Response> {
  let failure: unknown;
  for (let attempt = 0; attempt <= HISTORY_RETRY_MS.length; attempt++) {
    if (attempt > 0) await new Promise<void>((resolve) => setTimeout(resolve, HISTORY_RETRY_MS[attempt - 1]));
    try {
      const res = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(120000) });
      if (res.status < 500) return res;
      failure = new Error(`TSIO history ${res.status}`);
    } catch (e) {
      failure = e;
    }
  }
  throw failure;
}

/**
 * Past runs of whole spec files in this lane, one outcome per run: not run where its "spec did not run" placeholder is,
 * failed where a test failed every try, passed otherwise. For the specs a stopped Jest process skipped (see classifyNotRun).
 */
export async function fetchSpecRuns(
  fetchImpl: FetchImpl,
  base: string,
  repository: string,
  files: string[],
  until: string,
  cfg: Config = DEFAULTS,
  lane: string | null = null,
  reportName: string | null = null,
): Promise<SpecHistory> {
  const history: SpecHistory = { byFile: new Map(), truncated: false };
  const wanted = [...new Set(files.filter(Boolean))].slice(0, HISTORY_MAX_FILES);
  // Per file and run: whether its placeholder is there, and each test's attempts.
  const runs = new Map<string, Map<string, { notRun: boolean; tests: Map<string, Observation[]> }>>();
  for (let page = 1; page <= HISTORY_MAX_PAGES && wanted.length; page++) {
    const body: Record<string, unknown> = { repository, until, files: wanted, page, per_page: HISTORY_PER_PAGE, runs: cfg.crossPRRuns };
    if (reportName) body.report = reportName;
    const res = await postHistory(fetchImpl, `${base}/api/v1/reports/history`, body);
    if (!res.ok) throw new Error(`TSIO history ${res.status}`);
    const { observations = [], has_more: hasMore } = (await res.json()) as HistoryPage;
    for (const o of observations) {
      if (o.group_id == null || !wanted.includes(o.file)) continue;
      if (lane != null && o.name != null && laneOf(o.name) !== lane) continue;
      if (!runs.has(o.file)) runs.set(o.file, new Map());
      const byGroup = runs.get(o.file)!;
      const group = String(o.group_id);
      if (!byGroup.has(group)) byGroup.set(group, { notRun: false, tests: new Map() });
      const run = byGroup.get(group)!;
      if (o.title === "spec did not run") run.notRun = true;
      else {
        const key = JSON.stringify([o.report_name ?? "", o.full_title || o.title]);
        if (!run.tests.has(key)) run.tests.set(key, []);
        run.tests.get(key)!.push(o);
      }
    }
    if (!hasMore) break;
    if (page === HISTORY_MAX_PAGES) history.truncated = true;
  }
  for (const [file, byGroup] of runs) {
    const outcomes: SpecRun[] = [];
    for (const [group_id, run] of byGroup) {
      // As the run reader does: a pass beside a fail at the same retry level of one report does not excuse the fail.
      const results = [...run.tests.values()].map((attempts) => outcomeWithDuplicates([...attempts].sort((a, b) => a.retry_count - b.retry_count || (a.ordinal ?? 0) - (b.ordinal ?? 0)), (a) => a.report_name ?? null).status);
      // A run where every test was skipped is no pass (see classifyNotRun).
      const status = run.notRun ? "not_run" : results.some((s) => FAILED_STATUSES.has(s)) ? "failed" : results.every((s) => s === "skipped") ? "skipped" : "passed";
      outcomes.push({ group_id, status });
    }
    history.byFile.set(file, outcomes);
  }
  return history;
}

/**
 * Past runs of the failing tests, keyed by identityKey. Asks for whole spec files
 * and matches tests here; a renamed test finds nothing and stays blocking.
 * Two queries: the trunk branch's last trunkRuns runs, and the last crossPRRuns
 * runs anywhere (other PRs).
 */
export async function fetchHistory(
  fetchImpl: FetchImpl,
  base: string,
  repository: string,
  tests: TestRef[],
  until: string,
  cfg: Config = DEFAULTS,
  trunkBranch: string | null | undefined = null,
  reportName: string | null = null,
  warn: (message: string) => void = () => {},
  lane: string | null = null,
): Promise<History> {
  const byTest = Object.assign(new Map<string, Observation[]>(), {
    truncated: false,
    reportUnknown: false, // every test's rows lacked report_name
    reportUnknownFor: new Set<string>(), // tests whose rows can't say which report (platform) they came from
    ambiguous: new Set<string>(), // tests whose rows can't be tied to them alone
  });
  const files = [...new Set(tests.map((t) => t.file).filter(Boolean))].slice(0, HISTORY_MAX_FILES);
  if (files.length === 0) return byTest;
  const byLeaf = new Map<string, TestRef[]>();
  for (const t of tests) {
    const leaf = `${t.file}\n${t.title}`;
    if (!byLeaf.has(leaf)) byLeaf.set(leaf, []);
    byLeaf.get(leaf)!.push(t);
  }
  const queries: ({ branch?: string; runs: number } | { branch: string; since: string })[] = [];
  if (trunkBranch) queries.push({ branch: trunkBranch, runs: cfg.trunkRuns });
  queries.push({ runs: cfg.crossPRRuns });
  // The trunk query counts its runs over every lane: a lane the base branch runs rarely (an upgrade lane, once a day
  // among a dozen lanes per commit) gets one run or none in it. Such a lane's trunk history is read again over the
  // whole window (see windowDays), its own runs filtered here as before.
  const laneTrunkRuns = new Set<string>();
  const allTrunkRuns = new Set<string>();
  let widened = false;
  // The trunk query overlaps the other, so rows with a group id are deduplicated.
  const seen = new Map<string, string>();
  const ancestryByLeaf = new Map<string, Set<string>>();
  const fallbackByLeaf = new Map<string, Set<string>>();
  const dedupe = queries.length > 1;
  for (let qi = 0; qi < queries.length; qi++) {
    const q = queries[qi];
    for (let page = 1; page <= HISTORY_MAX_PAGES; page++) {
      const body: Record<string, unknown> = { repository, until, files, page, per_page: HISTORY_PER_PAGE, ...q };
      if (reportName) body.report = reportName;
      const res = await postHistory(fetchImpl, `${base}/api/v1/reports/history`, body);
      if (!res.ok) throw new Error(`TSIO history ${res.status}`);
      const page_ = (await res.json()) as HistoryPage;
      const observations = page_.observations ?? [];
      const hasMore = page_.has_more;
      for (const o of observations) {
        const leaf = `${o.file}\n${o.title}`;
        const candidates = byLeaf.get(leaf);
        if (!candidates) continue;
        if (qi === 0 && o.group_id != null) allTrunkRuns.add(String(o.group_id));
        // Another lane's rows are never evidence, nor grounds for ambiguity.
        if (lane != null && o.name != null && laneOf(o.name) !== lane) continue;
        if (qi === 0 && o.group_id != null) laneTrunkRuns.add(String(o.group_id));
        if (reportName && o.report_name && !String(o.report_name).startsWith(reportName)) continue;
        const ancestry = o.full_title || o.suite_title;
        if (ancestry) {
          if (!ancestryByLeaf.has(leaf)) ancestryByLeaf.set(leaf, new Set());
          ancestryByLeaf.get(leaf)!.add(ancestry);
        }
        // Full titles settle which test a row is; without them a shared name can't be used.
        let test: TestRef | null = null;
        const comparable = Boolean(o.full_title) && candidates.every((c) => c.full_title);
        if (comparable) {
          test = candidates.find((c) => c.full_title === o.full_title) ?? null;
          if (!test) continue;
        } else if (candidates.length > 1 || candidates[0].identity_ambiguous) {
          for (const c of candidates) {
            byTest.ambiguous.add(identityKey(c));
            if (reportName && !o.report_name) byTest.reportUnknownFor.add(identityKey(c));
          }
          continue;
        } else {
          test = candidates[0];
          // One qualified side cannot prove the ancestry of a legacy leaf row.
          if (Boolean(test.full_title) !== Boolean(o.full_title)) {
            byTest.ambiguous.add(identityKey(test));
            if (reportName && !o.report_name) byTest.reportUnknownFor.add(identityKey(test));
            continue;
          }
          if (!fallbackByLeaf.has(leaf)) fallbackByLeaf.set(leaf, new Set());
          fallbackByLeaf.get(leaf)!.add(identityKey(test));
          if (test.suite_title && o.suite_title && test.suite_title !== o.suite_title)
            byTest.ambiguous.add(identityKey(test));
        }
        const k = identityKey(test);
        if (reportName && !o.report_name) byTest.reportUnknownFor.add(k);
        if (dedupe && o.group_id != null) {
          const rowKey = JSON.stringify([o.group_id, o.report_name, o.full_title, o.suite_title, k, o.retry_count, o.ordinal ?? 0]);
          const previous = seen.get(rowKey);
          if (previous !== undefined) {
            if (previous !== o.status) byTest.ambiguous.add(k);
            continue;
          }
          seen.set(rowKey, o.status);
        }
        if (!byTest.has(k)) byTest.set(k, []);
        byTest.get(k)!.push(o);
      }
      if (!hasMore) break;
      if (page === HISTORY_MAX_PAGES) {
        byTest.truncated = true;
        warn(`history for ${files.length} file(s) hit the ${HISTORY_MAX_PAGES}-page cap with more to come; nothing will be cleared on partial history`);
      }
    }
    // Widened only when other lanes crowded this one out of the trunk window: it held enough runs, few of them its own.
    if (qi === 0 && trunkBranch && lane != null && !widened && laneTrunkRuns.size < cfg.minTrunkRuns && allTrunkRuns.size >= cfg.minTrunkRuns) {
      widened = true;
      const since = new Date(Date.parse(until) - cfg.windowDays * 86400000).toISOString();
      warn(`only ${laneTrunkRuns.size} run(s) of ${lane} among ${trunkBranch}'s last ${cfg.trunkRuns}; reading ${trunkBranch}'s history since ${since.slice(0, 10)}`);
      queries.splice(1, 0, { branch: trunkBranch, since });
    }
  }
  if (byTest.reportUnknownFor.size > 0 && tests.every((t) => byTest.reportUnknownFor.has(identityKey(t)))) {
    byTest.reportUnknown = true;
  }
  // Rows are attempts; the rules count runs. Collapse each run's attempts to one outcome.
  for (const [key, rows] of byTest) {
    const runs = new Map<string, Observation[]>();
    const collapsed: Observation[] = [];
    for (const row of rows) {
      if (row.group_id == null) {
        collapsed.push(row);
        continue;
      }
      const run = JSON.stringify([row.group_id, reportName ? row.report_name ?? "" : ""]);
      if (!runs.has(run)) runs.set(run, []);
      runs.get(run)!.push(row);
    }
    for (const attempts of runs.values()) {
      attempts.sort((a, b) => a.retry_count - b.retry_count || (a.ordinal ?? 0) - (b.ordinal ?? 0));
      const { status, last } = outcomeOf(attempts);
      // Every run in `runs` has at least one attempt, so the outcome always has a last one. A flaky run's last attempt is
      // its pass: it keeps the error of its last failed try, which is what the rules compare. A retry on the same worker
      // reached TSIO before its ingest fix as attempts all marked "flaky", the failed one carrying the error; a failed
      // attempt with an error, where the run has one, still comes first.
      const failedTry = status === "flaky"
        ? attempts.filter((a) => FAILED_STATUSES.has(a.status) && a.error_excerpt).at(-1) ?? attempts.filter((a) => a.status === "flaky" && a.error_excerpt).at(-1)
        : undefined;
      collapsed.push({ ...last!, status, ...(failedTry?.error_excerpt ? { error_excerpt: failedTry.error_excerpt } : {}) });
    }
    byTest.set(key, collapsed);
  }
  for (const [leaf, keys] of fallbackByLeaf) {
    if ((ancestryByLeaf.get(leaf)?.size ?? 0) > 1)
      for (const key of keys) byTest.ambiguous.add(key);
  }
  // One name in two reports of a run is ambiguous without a narrower report scope.
  for (const [key, rows] of byTest) {
    const reportsByGroup = new Map<string, Set<string>>();
    for (const row of rows) {
      if (!row.group_id || !row.report_name) continue;
      const groupKey = String(row.group_id);
      if (!reportsByGroup.has(groupKey)) reportsByGroup.set(groupKey, new Set());
      reportsByGroup.get(groupKey)!.add(row.report_name);
    }
    if ([...reportsByGroup.values()].some((reports) => reports.size > 1)) byTest.ambiguous.add(key);
  }
  // Newest first: classify() reads trunk[0] as the latest trunk run.
  const at = (o: Observation): number => Date.parse(o.created_at ?? "") || 0;
  for (const rows of byTest.values()) rows.sort((a, b) => at(b) - at(a));
  return byTest;
}

/**
 * The most runs of one failing test that ran on `branch` with no PR, in a history read: what the trunk rules can count
 * for it. The trunk rules need minTrunkRuns of them, so a base branch with fewer is not read as trunk (see triage).
 */
export function trunkRunsOn(history: Map<string, Observation[]> & { reportUnknownFor?: Set<string> }, branch: string): number {
  let most = 0;
  for (const [key, rows] of history.entries()) {
    if (history.reportUnknownFor?.has(key)) continue;
    const runs = rows.filter((o) => (o.gh_pr_number == null || o.gh_pr_number === "") && o.branch === branch).length;
    most = Math.max(most, runs);
  }
  return most;
}

export interface ChangedFiles {
  files: ChangedFile[];
  ok: boolean;
}

/** The most past runs dropStormRuns reads, how many at once, and how long all its reads may take. */
export const STORM_READS = 100;
const STORM_READ_BATCH = 10;
export const STORM_DEADLINE_MS = 30_000;

/**
 * Leaves out of history the failed tries of past storm runs: at least `minFailures` tests failed, and at least a tenth of
 * the run's tests (TSIO sums a run over all its reports). A storm's failures say nothing about one test, and counted as
 * trunk's instability or another PR's same failure they would clear a PR's real failure. Kept: a pass in a storm, this
 * PR's own runs (`pr`), and each test's current failing streak on trunk, a standing break whatever its size. Other runs
 * with a failed try are read newest first, once each, the current run's own group (`own`) aside. A run that can't be
 * read, past STORM_READS or the deadline, is treated as a storm. Returns the groups whose failures were left out.
 */
export async function dropStormRuns({
  history,
  fetchImpl,
  base,
  minFailures,
  trunkBranch = null,
  own = null,
  pr = null,
  log = () => {},
  deadlineMs = STORM_DEADLINE_MS,
}: {
  history: Map<string, Observation[]>;
  fetchImpl: FetchImpl;
  base: string;
  minFailures: number;
  trunkBranch?: string | null;
  own?: string | number | null;
  pr?: number | string | null;
  log?: (message: string) => void;
  deadlineMs?: number;
}): Promise<Set<string>> {
  // Compare PR numbers as numbers: identities built with jq carry them as strings.
  const prOf = (o: Observation): number | null => (o.gh_pr_number == null || o.gh_pr_number === "" ? null : Number(o.gh_pr_number));
  const isOwn = (o: Observation): boolean => o.group_id != null && String(o.group_id) === String(own);
  const isTrunk = (o: Observation): boolean => prOf(o) == null && (trunkBranch == null || o.branch === trunkBranch);
  // Rows are newest first (see fetchHistory): each test's trunk rows from the latest, while they failed a try.
  const streak = new Set<Observation>();
  for (const rows of history.values()) {
    for (const o of rows) {
      // A skipped run is no trial, as in classify: it neither starts nor ends the streak.
      if (isOwn(o) || !isTrunk(o) || o.status === "skipped") continue;
      if (!isFailedTry(o.status)) break;
      streak.add(o);
    }
  }
  const counted = (o: Observation): boolean => o.group_id != null && !isOwn(o) && isFailedTry(o.status) && !streak.has(o) && (pr == null || prOf(o) !== Number(pr));
  const newest = new Map<string, number>();
  for (const rows of history.values())
    for (const o of rows)
      if (counted(o)) newest.set(String(o.group_id), Math.max(newest.get(String(o.group_id)) ?? 0, Date.parse(o.created_at ?? "") || 0));
  const list = [...newest.keys()].sort((a, b) => newest.get(b)! - newest.get(a)!);
  const storms = new Set<string>();
  const quiet = new Set<string>();
  const deadline = Date.now() + deadlineMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, deadlineMs);
  });
  try {
    for (let i = 0; i < Math.min(list.length, STORM_READS) && Date.now() < deadline; i += STORM_READ_BATCH) {
      const batch = list.slice(i, Math.min(i + STORM_READ_BATCH, STORM_READS)).map(async (g) => {
        try {
          const { test_stats: t } = await tsioJson<{ test_stats?: { total?: number; failed?: number; skipped?: number } | null }>(fetchImpl, base, `/reports/${encodeURIComponent(g)}`);
          const failed = t?.failed ?? 0;
          const executed = Math.max(0, (t?.total ?? 0) - (t?.skipped ?? 0));
          ((failed >= minFailures && failed * 10 >= (t?.total ?? 0)) || isSmallSuiteStorm(failed, executed) ? storms : quiet).add(g);
        } catch {
          // Unread: left out below with the storms.
        }
      });
      await Promise.race([Promise.all(batch), late]);
    }
  } finally {
    clearTimeout(timer);
  }
  const dropped = new Set(list.filter((g) => !quiet.has(g)));
  if (!dropped.size) return dropped;
  for (const [key, rows] of history) history.set(key, rows.filter((o) => !counted(o) || !dropped.has(String(o.group_id))));
  const unread = dropped.size - storms.size;
  log(`history: left out the failures of ${storms.size} storm run(s)${unread ? ` and of ${unread} that could not be read` : ""}`);
  return dropped;
}

/**
 * The PR's changed files (a trunk run: the commit's), and `ok`: whether the list
 * is complete. An incomplete list looks like "touched nothing", so callers clear
 * nothing unless ok is true.
 */
export async function fetchChangedFiles(api: GhApi, id: CompositeIdentity, prNumber: number | null, log: (message: string) => void = () => {}): Promise<ChangedFiles> {
  try {
    if (prNumber) {
      const files: ChangedFile[] = [];
      for (let page = 1; page <= CHANGED_FILES_MAX_PAGES; page++) {
        const batch = (await api("GET", `/repos/${id.repository}/pulls/${prNumber}/files?per_page=100&page=${page}`)) as ChangedFile[] | null;
        files.push(...(batch ?? []));
        if (!batch || batch.length < 100) return { files, ok: true };
      }
      log(`stopped after ${CHANGED_FILES_MAX_PAGES} pages of changed files; ownership is incomplete and nothing will be cleared`);
      return { files, ok: false };
    }
    const files: ChangedFile[] = [];
    for (let page = 1; page <= CHANGED_FILES_MAX_PAGES; page++) {
      const commit = (await api("GET", `/repos/${id.repository}/commits/${id.commit_sha}?per_page=100&page=${page}`)) as { files?: ChangedFile[] } | null;
      const batch = commit?.files ?? [];
      files.push(...batch);
      if (batch.length < 100) return { files, ok: true };
    }
    log(`stopped after ${CHANGED_FILES_MAX_PAGES} pages of commit files; ownership is incomplete and nothing will be cleared`);
    return { files, ok: false };
  } catch (e) {
    log(`changed files unavailable: ${String(e).slice(0, 200)}`);
    return { files: [], ok: false };
  }
}

// ------------------------------------------------------------ out of date

interface CommitRow {
  sha: string;
  commit?: { committer?: { date?: string | null } | null; author?: { date?: string | null } | null; message?: string | null } | null;
}

interface CompareResult {
  ahead_by?: number;
  files?: { filename: string; patch?: string }[];
  commits?: CommitRow[];
  merge_base_commit?: CommitRow | null;
}

/** At most this many spec directories are asked about when the base branch's file list is cut off. */
export const OUT_OF_DATE_DIR_CAP = 20;

const commitRef = (c: CommitRow): NonNullable<OutOfDate["commit"]> => ({
  sha: c.sha,
  date: String(c.commit?.committer?.date ?? c.commit?.author?.date ?? "").slice(0, 10),
  pr: Number(/\(#(\d+)\)/.exec(c.commit?.message ?? "")?.[1]) || null,
});

/**
 * FIXED_ON_TRUNK failures: the fix landed after trunk's last failing commit and by its first passing one. Lacking the
 * last failing commit, the PR lacks the fix (out of date); having the first passing one, it has the fix and still fails
 * (a REGRESSION for the judge). Anything else, or a cut-off compare, stays unchecked.
 */
export async function markFixedOnTrunk({ findings, api, id, baseBranch, log = () => {} }: {
  findings: Finding[];
  api: GhApi;
  id: Pick<CompositeIdentity, "repository" | "commit_sha">;
  baseBranch: string | null | undefined;
  log?: (message: string) => void;
}): Promise<void> {
  if (!findings.length) return;
  const cmp = baseBranch ? (await api("GET", `/repos/${id.repository}/compare/${id.commit_sha}...${encodeURIComponent(baseBranch)}?per_page=250`)) as CompareResult | null : null;
  const lacking = new Map((cmp?.commits ?? []).map((c): [string, CommitRow] => [c.sha, c]));
  const complete = cmp != null && (cmp.ahead_by ?? 0) <= lacking.size;
  for (const f of findings) {
    const lastFail = f.trunk_fixed?.last_fail?.commit_sha;
    const firstPass = f.trunk_fixed?.first_pass?.commit_sha;
    if (lastFail && lacking.has(lastFail)) {
      // Named by trunk's first passing commit: the fix is at or before it.
      const pass = firstPass ? lacking.get(firstPass) : undefined;
      f.out_of_date = { base: baseBranch!, behind: cmp!.ahead_by ?? null, commit: pass ? commitRef(pass) : null, fixed: true };
    } else if (firstPass && complete && !lacking.has(firstPass)) {
      Object.assign(f, { class: "REGRESSION", reason: `${f.reason} This branch has that fix (by ${firstPass.slice(0, 7)}) and still fails the same way.` });
    } else {
      log(`whether this PR has ${baseBranch}'s fix for ${f.title} is unknown`);
      Object.assign(f, { decision: "evidence_incomplete", reason: `${f.reason} Whether this branch has that fix could not be checked.` });
    }
  }
}

/** What markOutOfDate could not settle: `truncated` when the file list was cut off, and the failures left unchecked. */
export interface OutOfDateResult {
  truncated: boolean;
  /** With `truncated`: the failures neither list nor directory check settled. Absent means all of them. */
  unchecked?: Finding[];
}

/**
 * Marks failures whose spec the base branch changed after this PR last merged it.
 * One compare call lists what the base branch changed since the merge base; a
 * second, per spec, names the commit. GitHub's compare stops at 300 files: then a
 * spec in the list is still marked, and for the rest each spec's directory is asked
 * for a base-branch commit since the merge base (at most OUT_OF_DATE_DIR_CAP
 * directories, up to `until`). Any commit marks the failure with it; none leaves it
 * unmarked. A failure no check settled (the cap, an error, no merge base date) is
 * returned in `unchecked`: the caller must treat it as unchecked, not as unchanged.
 * A failure whose spec is unchanged is still out of date where a base commit that changed
 * another failing spec of this run also changed one of `supportPaths` (the code the specs
 * run through): read from the same list, or by directory when it is cut off. A support
 * directory that can't be checked marks nothing.
 */
export async function markOutOfDate({
  findings,
  api,
  id,
  baseBranch,
  until = null,
  log = () => {},
  supportPaths = [],
  fetchFileDiffs = false,
}: {
  findings: Finding[];
  api: GhApi;
  id: CompositeIdentity;
  baseBranch: string | null | undefined;
  /** The run's time: commits after it are not counted, so a replay reads what the run could have. */
  until?: string | null;
  log?: (message: string) => void;
  /** Repository directories of the code the specs run through (see Config.supportPaths). */
  supportPaths?: string[];
  /** When the 300-file compare cap cuts off a release run, fetch per-spec commit patches so test_bug clears stay possible. */
  fetchFileDiffs?: boolean;
}): Promise<OutOfDateResult> {
  if (!findings.length || !baseBranch) return { truncated: false };
  const cmp = (await api("GET", `/repos/${id.repository}/compare/${id.commit_sha}...${encodeURIComponent(baseBranch)}?per_page=250`)) as CompareResult | null;
  if (!cmp?.ahead_by) return { truncated: false };
  const files = cmp.files ?? [];
  const truncated = files.length >= COMPARE_FILE_CAP;
  const changed = new Set(files.map((x) => x.filename));
  const onBase = new Set((cmp.commits ?? []).map((c) => c.sha));
  const commits = new Map<string, { commit: OutOfDate["commit"]; also: NonNullable<OutOfDate["also"]> }>();
  const rest: Finding[] = [];
  for (const f of findings) {
    const path = f.repo_path;
    if (!path || !changed.has(path)) {
      if (truncated) rest.push(f);
      continue;
    }
    if (!commits.has(path)) {
      const log_ = (await api("GET", `/repos/${id.repository}/commits?sha=${encodeURIComponent(baseBranch)}&path=${encodeURIComponent(path)}&per_page=10`).catch(() => [])) as CommitRow[] | null;
      // Every base commit to the test since the merge base: the newest names the change, the rest show what else changed it.
      const [c, ...earlier] = (log_ ?? []).filter((x) => onBase.has(x.sha));
      commits.set(path, { commit: c ? commitRef(c) : null, also: earlier.slice(0, 4).map(commitRef) });
    }
    const { commit, also } = commits.get(path) ?? { commit: null, also: [] };
    const diff = files.find((x) => x.filename === path)?.patch;
    f.out_of_date = { base: baseBranch, behind: cmp.ahead_by, commit, ...(also.length ? { also } : {}), ...(diff ? { diff: diff.slice(0, 4000) } : {}) };
  }
  const base = cmp.merge_base_commit;
  const since = base?.commit?.committer?.date ?? base?.commit?.author?.date ?? null;
  // The code the specs run through, where one base commit migrated both: a support directory the base branch changed
  // since the merge base, in a commit that also changed a spec failing in this run (see markSupport). A support change
  // alone (a new helper, a flag default, other specs' fixtures) says nothing about this run's failures.
  const supportChange = async (specCommits: Set<string>): Promise<{ dir: string; commit: OutOfDate["commit"] } | null> => {
    for (const dir of supportPaths) {
      let rows: CommitRow[] = [];
      if (!truncated) {
        if (!files.some((x) => x.filename.startsWith(`${dir}/`))) continue;
        const raw = await api("GET", `/repos/${id.repository}/commits?sha=${encodeURIComponent(baseBranch)}&path=${encodeURIComponent(dir)}&per_page=30`).catch(() => []);
        rows = (Array.isArray(raw) ? (raw as CommitRow[]) : []).filter((x) => onBase.has(x.sha));
      } else if (since) {
        const q = new URLSearchParams({ sha: baseBranch, path: dir, since, ...(until ? { until } : {}), per_page: "30" });
        const raw = await (api("GET", `/repos/${id.repository}/commits?${q}`) as Promise<unknown>).catch((e: unknown) => (log(`${baseBranch} commits in ${dir} unavailable: ${String(e).slice(0, 160)}`), []));
        rows = (Array.isArray(raw) ? (raw as CommitRow[]) : []).filter((x) => x.sha !== base?.sha);
      }
      const c = rows.find((x) => specCommits.has(x.sha));
      if (c) return { dir, commit: commitRef(c) };
    }
    return null;
  };
  let support: { dir: string; commit: OutOfDate["commit"] } | null | undefined;
  const markSupport = async (list: Finding[]): Promise<void> => {
    const unmarked = list.filter((f) => !f.out_of_date);
    if (!unmarked.length || !supportPaths.length) return;
    // The base commits that changed this run's failing specs since the merge base.
    const specCommits = new Set(findings.flatMap((f) => (f.out_of_date && !f.out_of_date.support ? [f.out_of_date.commit, ...(f.out_of_date.also ?? [])] : [])).map((c) => c?.sha).filter((x): x is string => Boolean(x)));
    if (!specCommits.size) return;
    if (support === undefined) support = await supportChange(specCommits);
    if (support) for (const f of unmarked) f.out_of_date = { base: baseBranch, behind: cmp.ahead_by ?? null, commit: support.commit, support: support.dir };
  };
  if (!truncated) {
    await markSupport(findings);
    return { truncated: false };
  }
  // The list is cut off: a spec missing from it may still have changed. Its directory's commits since the merge base say.
  if (!since) {
    log(`${baseBranch} changed ${files.length}+ files since this PR last merged it, and the merge base has no date; ${rest.length} failure(s) unchecked`);
    return { truncated: true, unchecked: rest };
  }
  log(`${baseBranch} changed ${files.length}+ files since this PR last merged it; checking the failing specs' ${fetchFileDiffs ? "files and " : ""}directories instead`);
  const dirs = new Map<string, OutOfDate["commit"] | "unchecked">();
  const filePatches = new Map<string, { commit: OutOfDate["commit"]; also: NonNullable<OutOfDate["also"]>; diff?: string } | null>();
  if (fetchFileDiffs) {
    const uniquePaths = [...new Set(rest.map((f) => f.repo_path ?? "").filter(Boolean))].slice(0, 10);
    await Promise.all(uniquePaths.map(async (path) => {
      const q = new URLSearchParams({ sha: baseBranch, path, since, ...(until ? { until } : {}), per_page: "5" });
      const raw = await (api("GET", `/repos/${id.repository}/commits?${q}`) as Promise<unknown>).catch(() => []);
      const [c, ...earlier] = (Array.isArray(raw) ? (raw as CommitRow[]) : []).filter((x) => x.sha !== base?.sha);
      if (!c) {
        filePatches.set(path, null);
        return;
      }
      const detail = (await api("GET", `/repos/${id.repository}/commits/${c.sha}`).catch(() => null)) as { files?: { filename: string; patch?: string }[] } | null;
      const patch = detail?.files?.find((x) => x.filename === path)?.patch;
      filePatches.set(path, { commit: commitRef(c), also: earlier.slice(0, 4).map(commitRef), ...(patch ? { diff: patch.slice(0, 4000) } : {}) });
    }));
  }
  const unchecked: Finding[] = [];
  for (const f of rest) {
    const path = f.repo_path ?? "";
    const hit = fetchFileDiffs && path ? filePatches.get(path) : null;
    if (hit) {
      f.out_of_date = { base: baseBranch, behind: cmp.ahead_by, commit: hit.commit, ...(hit.also.length ? { also: hit.also } : {}), ...(hit.diff ? { diff: hit.diff } : {}) };
      continue;
    }
    const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    if (!dir) {
      unchecked.push(f);
      continue;
    }
    if (!dirs.has(dir)) {
      if (dirs.size >= OUT_OF_DATE_DIR_CAP) {
        unchecked.push(f);
        continue;
      }
      const q = new URLSearchParams({ sha: baseBranch, path: dir, since, ...(until ? { until } : {}), per_page: "1" });
      dirs.set(dir, await (api("GET", `/repos/${id.repository}/commits?${q}`) as Promise<unknown>)
        .then((raw) => {
          // The merge base itself is not a change since it: GitHub's since is inclusive.
          const c = (Array.isArray(raw) ? (raw as CommitRow[]) : []).find((x) => x.sha !== base?.sha);
          return c ? commitRef(c) : null;
        })
        .catch((e: unknown): "unchecked" => (log(`${baseBranch} commits in ${dir} unavailable: ${String(e).slice(0, 160)}`), "unchecked")));
    }
    const c = dirs.get(dir);
    if (c === "unchecked") unchecked.push(f);
    else if (c) f.out_of_date = { base: baseBranch, behind: cmp.ahead_by, commit: c };
  }
  // A spec settled as unchanged may still run through support code the base branch changed.
  await markSupport(findings.filter((f) => !unchecked.includes(f)));
  return { truncated: true, unchecked };
}

// ------------------------------------------------------------ broken by

interface CompareWindow {
  total_commits?: number;
  commits?: { sha: string; commit?: { message?: string | null } | null; author?: { login?: string | null } | null }[];
}

/**
 * For tests broken on the base branch, the commits merged between the last run that
 * passed them and the first that failed: one commit names the PR that broke it.
 * Tests that broke in the same window share one compare call; at most 10 windows.
 */
export async function markBrokeBy({ findings, api, id, log = () => {} }: { findings: Finding[]; api: GhApi; id: CompositeIdentity; log?: (message: string) => void }): Promise<void> {
  const windows = new Map<string, BrokeBy | null>();
  for (const f of findings) {
    const from = f.trunk_break?.last_pass?.commit_sha;
    const to = f.trunk_break?.first_fail?.commit_sha;
    if (from === to) continue;
    const key = `${from}...${to}`;
    if (!windows.has(key)) {
      if (windows.size >= 10) continue;
      windows.set(key, await (api("GET", `/repos/${id.repository}/compare/${key}?per_page=100`) as Promise<unknown>)
        .then((raw) => {
          const c = raw as CompareWindow;
          return {
            from,
            to,
            total: c.total_commits ?? (c.commits ?? []).length,
            commits: (c.commits ?? []).slice(-5).map((x) => ({
              sha: x.sha,
              pr: Number(/\(#(\d+)\)\s*$/.exec(String(x.commit?.message ?? "").split("\n")[0])?.[1]) || null,
              author: x.author?.login ?? null,
            })),
          };
        })
        .catch((e: unknown) => (log(`commits between ${String(from).slice(0, 7)} and ${String(to).slice(0, 7)} unavailable: ${String(e).slice(0, 160)}`), null)));
    }
    const w = windows.get(key);
    if (w?.total) f.broke_by = w;
  }
}

const MAX_STACKED_PR_LOOKUPS = 5;

/**
 * Finds other PR numbers in history that are stacked on this PR (child PRs with base.ref === prHead)
 * or share its non-trunk base branch (sibling PRs or the parent PR itself), so they cannot clear this PR
 * as independent cross-PR failures. Bounded to at most 5 GitHub PR lookups, cached per PR number.
 */
export async function findStackedPRs({
  history,
  api,
  repository,
  prNumber,
  prHead = null,
  prBase = null,
  trunkBranch = null,
  commitSha = null,
  log = () => {},
}: {
  history: Map<string, Observation[]>;
  api: GhApi;
  repository: string;
  prNumber: number;
  prHead?: string | null;
  prBase?: string | null;
  trunkBranch?: string | null;
  commitSha?: string | null;
  log?: (message: string) => void;
}): Promise<Set<number>> {
  const excluded = new Set<number>();
  const nonTrunkBase = prBase && prBase !== trunkBranch ? prBase : null;
  // Never treat a shared trunk/base branch name as a unique PR head (e.g. a fork PR from fork:master -> origin:master).
  const ownHead = prHead && prHead !== trunkBranch && prHead !== prBase ? prHead : null;
  if (!ownHead && !nonTrunkBase) return excluded;
  const perTest: Set<number>[] = [];
  for (const rows of history.values()) {
    const testCandidates = new Set<number>();
    for (const o of rows) {
      if (!FAILED_STATUSES.has(o.status)) continue;
      const pr = o.gh_pr_number == null || o.gh_pr_number === "" ? null : Number(o.gh_pr_number);
      if (pr == null || !Number.isFinite(pr) || pr === prNumber) continue;
      if (commitSha && o.commit_sha && o.commit_sha === commitSha) continue;
      if (ownHead && o.branch && o.branch === ownHead) continue;
      if (nonTrunkBase && o.branch && o.branch === nonTrunkBase) continue;
      testCandidates.add(pr);
    }
    if (testCandidates.size) perTest.push(testCandidates);
  }
  if (!perTest.length) return excluded;
  const allCandidates = new Set<number>();
  for (const s of perTest) for (const pr of s) allCandidates.add(pr);
  // Prioritize tests with <= MAX_STACKED_PR_LOOKUPS candidates so one noisy test cannot starve stacked-PR checks for another test.
  const ordered = [
    ...perTest.filter((s) => s.size <= MAX_STACKED_PR_LOOKUPS),
    ...perTest.filter((s) => s.size > MAX_STACKED_PR_LOOKUPS),
  ];
  const toLookup = new Set<number>();
  for (const s of ordered) {
    for (const pr of s) {
      if (toLookup.size >= MAX_STACKED_PR_LOOKUPS) break;
      toLookup.add(pr);
    }
    if (toLookup.size >= MAX_STACKED_PR_LOOKUPS) break;
  }
  // Any candidate outside the lookup budget was not verified independent, so exclude it from cross-PR clearing.
  for (const pr of allCandidates) {
    if (!toLookup.has(pr)) excluded.add(pr);
  }
  const cache = new Map<number, { base?: { ref?: string | null } | null; head?: { ref?: string | null } | null } | null>();
  for (const otherPr of toLookup) {
    let info = cache.get(otherPr);
    if (info === undefined) {
      try {
        info = ((await api("GET", `/repos/${repository}/pulls/${otherPr}`)) as { base?: { ref?: string | null } | null; head?: { ref?: string | null } | null } | null) ?? null;
      } catch (e) {
        log(`stacked PR lookup for #${otherPr} unavailable: ${String(e).slice(0, 120)}`);
        info = null;
      }
      cache.set(otherPr, info);
    }
    // Fail closed: an unresolved lookup cannot be treated as a verified independent PR.
    if (info == null) {
      excluded.add(otherPr);
      continue;
    }
    const otherBase = info.base?.ref ?? null;
    const otherHead = info.head?.ref ?? null;
    if ((ownHead && otherBase === ownHead) || (nonTrunkBase && (otherBase === nonTrunkBase || otherHead === nonTrunkBase))) {
      excluded.add(otherPr);
    }
  }
  return excluded;
}
