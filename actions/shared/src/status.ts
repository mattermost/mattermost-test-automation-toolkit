// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type { CommitStatus, Env, GhApi } from "./github.ts";
import { releaseFromDescriptions } from "./lane.ts";
import type { LaneStatus, LaneSummary } from "./lane.ts";
import type { CompositeIdentity } from "./tsio.ts";

/**
 * A lane's status text when its jobs failed outside the tests (setup, a worker, the upload) and every report arrived.
 * e2e-test-status writes it; triage reads it to tell a lane red outside the tests from one red for its tests, and
 * replaces it with its verdict. It does not say "re-run": a re-run of the failed jobs often cannot help (triage says
 * when it can).
 */
export const UPSTREAM_FAILED = "E2E jobs failed outside the tests; triage is checking why";
/** A lane's status text when the summary said it passed but its reports contain failed tests (see UPSTREAM_FAILED). */
export const FAILED_TESTS = "E2E reports contain failed tests";
/** A lane's status text when its reports did not all arrive (see UPSTREAM_FAILED). */
export const REPORTS_INCOMPLETE = "E2E reports unavailable or incomplete; triage is checking why";
/** What statuses written before the texts above said: still read as the same reasons. */
export const LEGACY_UPSTREAM_FAILED = "E2E upstream execution failed; re-run the failed jobs";
export const LEGACY_REPORTS_INCOMPLETE = "E2E reports unavailable or incomplete; re-run the failed jobs";
/** Whether a status text is e2e-test-status's "failed outside the tests", in either wording. */
export const isUpstreamFailed = (text: string): boolean => text.startsWith(UPSTREAM_FAILED) || text.startsWith(LEGACY_UPSTREAM_FAILED);
/** Whether a status text is e2e-test-status's "reports incomplete", in either wording. */
export const isReportsIncomplete = (text: string): boolean => text.startsWith(REPORTS_INCOMPLETE) || text.startsWith(LEGACY_REPORTS_INCOMPLETE);

// GitHub commit statuses have no compare-and-swap API. Every caller MUST hold
// the same non-cancelling, SHA-scoped job concurrency lock across these reads
// and writes, including the cross-lane summary. The only exception is per-lane
// triage with its aggregate off; the e2e-test-status README states its race window.

/** The run and attempt that own a lane's status. Strings: they are compared as big integers. */
export interface Owner {
  run: string;
  attempt: string;
}

/** A status to write. `context` is set by the publisher for its own lane, or given for the aggregate. */
export interface StatusRow {
  context?: string;
  state: string;
  description: string;
  target_url?: string | null;
}

/** Summarizes the latest status of each lane into the aggregate's state and description. */
export type LaneSummarizer = (lanes: LaneStatus[], untriaged?: LaneStatus[], release?: boolean, pr?: boolean) => LaneSummary;

/** Options controlling aggregate status publication in `summarize`. */
export interface SummarizeOptions {
  /** Only update an existing aggregate owned by the same run (avoids creating phantom checks on clean re-runs). */
  onlyIfExists?: boolean;
  /** Receives the computed summary state and description when checked. */
  onSummary?: (summary: LaneSummary) => void;
}

export interface StatusPublisher {
  allowed(operation: string): Promise<boolean>;
  summarize(lanes: string[], summaryContext: string | undefined, summarizeLanes: LaneSummarizer, release?: boolean, options?: SummarizeOptions): Promise<boolean>;
  write(row: StatusRow, operation?: string): Promise<boolean>;
  info(row: StatusRow): Promise<boolean>;
  settle(row: StatusRow): Promise<boolean>;
  refresh(lanes: string[], summaryContext: string | undefined, summarizeLanes: LaneSummarizer, release?: boolean): Promise<boolean>;
}

const positive = (v: unknown): boolean => /^[1-9]\d*$/.test(String(v ?? ""));

export function statusOwner(target: string | null | undefined, repository: string): Owner | null {
  try {
    const url = new URL(String(target));
    const path = url.pathname.match(/^\/([^/]+\/[^/]+)\/actions\/runs\/(\d+)(?:\/attempts\/(\d+))?\/?$/);
    const run = url.searchParams.get("status_run_id") || (path && url.hostname === "github.com" && path[1] === repository
      ? path[2] : url.searchParams.get("gh_run_id"));
    const attempt = url.searchParams.get("status_run_attempt") || path?.[3] || url.searchParams.get("gh_run_attempt") || "1";
    return positive(run) && positive(attempt) ? { run: String(run), attempt: String(attempt) } : null;
  } catch { return null; }
}

export function compareOwners(a: Owner, b: Owner): number {
  for (const key of ["run", "attempt"] as const) {
    if (BigInt(a[key]) !== BigInt(b[key])) return BigInt(a[key]) > BigInt(b[key]) ? 1 : -1;
  }
  return 0;
}

// The run and attempt an env names, else the identity's.
const runOf = (id: CompositeIdentity, env: Env, attemptDefault: string): Owner => ({
  run: String(env.GITHUB_RUN_ID || id.gh_run_id || ""),
  attempt: String(env.GITHUB_RUN_ATTEMPT || id.gh_run_attempt || attemptDefault),
});

export function publishingOwner(id: CompositeIdentity, env: Env = {}): Owner {
  const owner = runOf(id, env, "");
  if (!positive(owner.run) || !positive(owner.attempt) || owner.run !== String(id.gh_run_id)) throw new Error("Invalid status publishing run/attempt");
  return owner;
}

export function ownedURL(target: string | null | undefined, owner: Owner, repository: string): string {
  const url = new URL(target || `https://github.com/${repository}/actions/runs/${owner.run}`);
  url.searchParams.set("status_run_id", owner.run);
  url.searchParams.set("status_run_attempt", owner.attempt);
  return url.href;
}

export async function readStatuses(api: GhApi, id: CompositeIdentity): Promise<CommitStatus[]> {
  const all: CommitStatus[] = [];
  for (let page = 1; page <= 100; page++) {
    const rows = await api("GET", `/repos/${id.repository}/commits/${id.commit_sha}/statuses?per_page=100&page=${page}`);
    if (!Array.isArray(rows)) throw new Error("Invalid GitHub status history");
    const batch = rows as CommitStatus[];
    all.push(...batch);
    if (batch.length < 100) return all;
  }
  throw new Error("GitHub status history truncated; refusing to publish");
}

export function mayPublish(rows: CommitStatus[], id: CompositeIdentity, context: string, owner: Owner, operation: string): boolean {
  const lane = rows.filter((r) => r.context === context);
  if (!lane.length) return operation === "claim";
  const current = statusOwner(lane[0].target_url, id.repository);
  if (!current) return false; // Never overwrite an unknown/manual current owner.
  // Inspect history too: an old, unguarded writer may already have overwritten
  // the newest run. Older unparseable history does not prevent migration.
  if (lane.some((r) => {
    const prior = statusOwner(r.target_url, id.repository);
    return prior && compareOwners(prior, owner) > 0;
  })) return false;
  if (operation === "claim") {
    // Repeated begin must not turn this attempt's terminal result back to pending.
    return compareOwners(owner, current) > 0 || lane[0].state === "pending";
  }
  // A report-only job rerun reads the original report identity, but publishes
  // under the new attempt. It may finish its own run without re-running begin.
  return current.run === owner.run && compareOwners(owner, current) >= 0 &&
    (operation !== "triage" || lane[0].state !== "pending");
}

/**
 * Infers whether a run is a release-branch run when the caller did not pass an explicit boolean:
 * checks `env.RELEASE` ("true" / "false"), then the tested identity (a PR number is never a release run; an
 * `id.branch` other than `main` or `master` is), then a `release*` workflow ref, and finally the existing aggregate
 * status's text (releaseFromDescriptions). The workflow's own event is not read: a PR-triggered workflow can test a
 * release branch's commit. Triage passes an explicit value once GitHub names the default branch, so a repository
 * whose default branch has another name relies on that, not on this guess.
 */
export function inferRelease(id: CompositeIdentity, env: Env = {}, rows: CommitStatus[] = [], summaryContext?: string): boolean | undefined {
  const configured = (env.RELEASE ?? "").trim().toLowerCase();
  if (configured === "true") return true;
  if (configured === "false") return false;
  if (Number(id.gh_pr_number || 0) > 0) return false;
  const branch = String(id.branch ?? "").trim();
  if (branch) return branch !== "main" && branch !== "master";
  const ref = String(env.GITHUB_REF_NAME || String(env.GITHUB_REF ?? "").replace(/^refs\/heads\//, "")).trim();
  if (/^release([/_.-]|$)/i.test(ref)) return true;
  if (summaryContext) return releaseFromDescriptions([rows.find((r) => r.context === summaryContext)?.description]);
  return undefined;
}

const statusKey = (r: Pick<CommitStatus, "state" | "description" | "target_url">): string =>
  JSON.stringify([r.state, r.description ?? "", r.target_url ?? ""]);

/** Builds the status publisher for one lane and its cross-lane aggregate. */
export function statusPublisher({ api, id, context, env = {}, log = console.error, release: defaultRelease }: {
  api: GhApi;
  id: CompositeIdentity;
  context: string;
  env?: Env;
  log?: (message: string) => void;
  release?: boolean;
}): StatusPublisher {
  // Validated when a lane is written, not when the publisher is built: a verification run only summarizes.
  let validated: Owner | undefined;
  let lastWritten: CommitStatus | null = null;
  const staleKeys = new Set<string>();
  let sawMissingPreWrite = false;
  const owner = (): Owner => (validated ??= publishingOwner(id, env));
  // The aggregate is a projection of the lanes, owned by whichever run refreshed it.
  const snapshotOwner = (): Owner => {
    const snapshot = runOf(id, env, "1");
    if (!positive(snapshot.run) || !positive(snapshot.attempt)) throw new Error("Invalid status publishing run/attempt");
    return snapshot;
  };
  const overlayStale = (fetched: CommitStatus[]): CommitStatus[] => {
    if (!lastWritten) return fetched;
    const currentInRead = fetched.find((r) => r.context === context);
    const currentOwner = currentInRead ? statusOwner(currentInRead.target_url, id.repository) : null;
    const newerOrUnknownOwner = Boolean(currentInRead && (!currentOwner || compareOwners(currentOwner, owner()) > 0));
    const matchesPreWrite = currentInRead ? staleKeys.has(statusKey(currentInRead)) : sawMissingPreWrite;
    const staleSelfRead = !newerOrUnknownOwner && matchesPreWrite && (!currentInRead || statusKey(currentInRead) !== statusKey(lastWritten));
    return staleSelfRead ? [lastWritten, ...fetched] : fetched;
  };
  const checkAllowed = async (operation: string): Promise<CommitStatus[] | null> => {
    const rows = overlayStale(await readStatuses(api, id));
    const ok = mayPublish(rows, id, context, owner(), operation);
    if (!ok) {
      log(`Status ${context} belongs to another run/attempt or has no known owner; publication skipped`);
      return null;
    }
    return rows;
  };
  const allowed = async (operation: string): Promise<boolean> => (await checkAllowed(operation)) !== null;
  const post = (row: StatusRow, by: Owner = owner()): Promise<unknown> => api("POST", `/repos/${id.repository}/statuses/${id.commit_sha}`, {
    ...row, description: row.description.slice(0, 140), target_url: ownedURL(row.target_url, by, id.repository),
  });
  const summarize = async (lanes: string[], summaryContext: string | undefined, summarizeLanes: LaneSummarizer, release = defaultRelease, options: SummarizeOptions = {}): Promise<boolean> => {
    if (!summaryContext || !lanes.length) return false;
    if (lanes.includes(summaryContext)) throw new Error("The aggregate must not be a required lane");
    // GitHub's /statuses endpoint is eventually consistent right after a POST: overlay this publisher's own write only
    // when the self-read still shows the exact pre-write row (or missing row) owned by no newer/unknown writer.
    const rows = overlayStale(await readStatuses(api, id));
    const currentAgg = rows.find((r) => r.context === summaryContext) ?? null;
    const by = snapshotOwner();
    const currentOwner = currentAgg ? statusOwner(currentAgg.target_url, id.repository) : null;
    // Never let an older run's late consolidate step overwrite a newer run's aggregate status.
    if (currentOwner && compareOwners(currentOwner, by) > 0) {
      log(`Aggregate ${summaryContext} belongs to a newer run (${currentOwner.run}#${currentOwner.attempt}); publication skipped`);
      return false;
    }
    if (options.onlyIfExists && (!currentAgg || !currentOwner || currentOwner.run !== by.run)) {
      return false;
    }
    const latest = lanes.map((lane) => ({ context: lane, status: rows.find((r) => r.context === lane) ?? null }));
    if (!latest.some((lane) => lane.status)) return false;
    // The other E2E checks under the aggregate's prefix (an upgrade lane, a policy lane): named when red.
    const prefix = summaryContext.slice(0, summaryContext.lastIndexOf("/") + 1);
    const others = prefix ? [...new Set(rows.map((r) => r.context))].filter((c) => c.startsWith(prefix) && c !== summaryContext && !lanes.includes(c)) : [];
    const untriaged = others.map((c) => ({ context: c, status: rows.find((r) => r.context === c) ?? null }));
    const resolvedRelease = release ?? inferRelease(id, env, rows, summaryContext);
    // A run with no PR (main, a release branch) names its failures against the commit, not a PR.
    const pr = Number(id.gh_pr_number || 0) > 0;
    const summary = summarizeLanes(latest, untriaged, resolvedRelease, pr);
    options.onSummary?.(summary);
    await post({ ...summary, context: summaryContext }, by);
    return true;
  };
  return {
    allowed,
    // Human verification workflows preserve the tested run's owner when they
    // override a failure. Under the same SHA mutex they can project the latest
    // statuses without claiming a lane or pretending to be its test run.
    summarize,
    async write(row, operation = "finish") {
      const preRows = await checkAllowed(operation);
      if (!preRows) return false;
      const prior = preRows.find((r) => r.context === context) ?? null;
      const payload: CommitStatus = {
        context,
        state: row.state,
        description: row.description.slice(0, 140),
        target_url: ownedURL(row.target_url, owner(), id.repository),
      };
      await post({ ...row, context });
      if (prior && statusKey(prior) !== statusKey(payload)) staleKeys.add(statusKey(prior));
      else if (!prior) sawMissingPreWrite = true;
      if (lastWritten && statusKey(lastWritten) !== statusKey(payload)) staleKeys.add(statusKey(lastWritten));
      lastWritten = payload;
      return true;
    },
    async info(row) {
      if (!await allowed("triage")) return false;
      await post(row);
      return true;
    },
    // Overwrites an existing, not green check only when a strictly older run or attempt owns it; never creates one.
    async settle(row) {
      const rows = await readStatuses(api, id);
      const check = rows.find((r) => r.context === row.context);
      const current = statusOwner(check?.target_url, id.repository);
      if (!check || check.state === "success" || !current || compareOwners(owner(), current) <= 0 ||
        !mayPublish(rows, id, check.context, owner(), "claim")) return false;
      await post(row);
      return true;
    },
    async refresh(lanes, summaryContext, summarizeLanes, release = defaultRelease) {
      if (!summaryContext || !lanes.includes(context) || !await allowed("finish")) return false;
      return summarize(lanes, summaryContext, summarizeLanes, release);
    },
  };
}
