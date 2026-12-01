// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.
import { BRANCH_NAME, PR_NUMBER, SHA } from "./cache-inputs.ts";
import { errorText } from "./redact.ts";

/** A GitHub REST read: the path after https://api.github.com, resolved to the parsed JSON body. */
export type GetJson = (path: string) => Promise<unknown>;

/** The `workflow_run` triggers whose runs may write to the cache. */
export const WORKFLOW_RUN_EVENTS: ReadonlySet<string> = new Set([
  "pull_request",
  "push",
  "workflow_dispatch",
  "schedule",
]);

export interface ScopeContext {
  /** GITHUB_EVENT_NAME. */
  eventName: string;
  /** The parsed GITHUB_EVENT_PATH payload; anything that is not an object reads as empty. */
  payload: unknown;
  /** GITHUB_REPOSITORY and GITHUB_REPOSITORY_ID. */
  repository: string;
  repositoryId: string;
  /** GITHUB_REF_NAME and GITHUB_REF_TYPE of this run. Never taken from the event payload. */
  refName: string;
  refType: string;
  /** GITHUB_SHA: the commit this run is for. */
  runSha: string;
  /** The repository whose source was built, the built commit, and the PR input if any. */
  builtRepo: string;
  sha: string;
  pr?: string;
}

/** The scope this run writes under, or why it has none. */
export interface ScopeResult {
  /** main, pr-<n> or branch-<name>; undefined when the run may not write. */
  scope?: string;
  /** True when the run is for a fork: it reads the shared main scopes only. */
  fork: boolean;
  /** Why there is no scope; empty with one. Short, with no token or name worth hiding. */
  reason: string;
}

const refused = (reason: string, fork = false): ScopeResult => ({ fork, reason });
const obj = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const idOf = (v: unknown): string | undefined =>
  typeof v === "number" || typeof v === "string" ? String(v) : undefined;
/** A commit status from GitHub's compare that means the commit is on the branch: identical or behind. */
const onBranch = (compare: unknown): boolean => {
  const status = obj(compare).status;
  return status === "identical" || status === "behind";
};

/**
 * Decides where a run may write. Pure but for the GitHub reads it is given, which it calls only with paths built from
 * validated parts. It reads the scope from GitHub's own answers about the commit, never from the event's branch names:
 * a fork's branch called main, or a forged head_branch, reaches no scope. Any failure of a read is a refusal, not an error.
 */
export async function deriveScope(ctx: ScopeContext, get: GetJson): Promise<ScopeResult> {
  try {
    return await derive(ctx, get);
  } catch (e) {
    return refused(`the commit could not be verified with GitHub (${errorText(e)})`);
  }
}

async function derive(ctx: ScopeContext, get: GetJson): Promise<ScopeResult> {
  if (!SHA.test(ctx.sha)) return refused("sha is not a commit");
  const payload = obj(ctx.payload);
  let pr = ctx.pr;

  if (ctx.eventName === "workflow_run") {
    const run = obj(payload.workflow_run);
    if (idOf(obj(run.head_repository).id) !== ctx.repositoryId) return refused("fork", true);
    if (typeof run.event !== "string" || !WORKFLOW_RUN_EVENTS.has(run.event))
      return refused("the triggering event may not write to the cache");
    // The run is for the commit that triggered it: sha must be that commit.
    if (run.head_sha !== ctx.sha) return refused("sha is not the triggering run's commit");
  } else if (ctx.eventName === "pull_request" || ctx.eventName === "pull_request_target") {
    const pull = obj(payload.pull_request);
    const headRepo = idOf(obj(obj(pull.head).repo).id);
    const baseRepo = idOf(obj(obj(pull.base).repo).id);
    if (headRepo === undefined || baseRepo === undefined || headRepo !== baseRepo) return refused("fork", true);
    const number = idOf(pull.number);
    if (pr !== undefined && number !== undefined && pr !== number) return refused("pr is not the event's pull request");
    // The payload describes this repository's pull request: it names the built one only when the built repository is this.
    if (ctx.builtRepo === ctx.repository) pr ??= number;
  }

  // A push or a schedule is for GITHUB_SHA. A workflow_dispatch is not bound: callers start builds of a commit they name as
  // an input, and GITHUB_SHA is then the workflow's own. Another built repository is guarded by the default-branch
  // compare alone.
  if (
    (ctx.eventName === "push" || ctx.eventName === "schedule") &&
    ctx.builtRepo === ctx.repository &&
    ctx.sha !== ctx.runSha
  )
    return refused("sha is not this run's commit");

  const repo = obj(await get(`/repos/${ctx.builtRepo}`));
  const base = repo.default_branch;
  if (typeof base !== "string" || base === "") return refused("the default branch is unknown");

  if (pr !== undefined) {
    if (!PR_NUMBER.test(pr)) return refused("pr is not a pull request number");
    const pull = obj(await get(`/repos/${ctx.builtRepo}/pulls/${pr}`));
    const head = obj(pull.head);
    const headRepo = idOf(obj(head.repo).id);
    const baseRepo = idOf(obj(obj(pull.base).repo).id);
    if (headRepo === undefined || baseRepo === undefined || headRepo !== baseRepo) return refused("fork", true);
    if (pull.state !== "open") return refused("the pull request is not open");
    if (obj(pull.base).ref !== base) return refused("the pull request does not target the default branch");
    if (head.sha !== ctx.sha) return refused("the pull request's head is not the built commit");
    return { scope: `pr-${pr}`, fork: false, reason: "" };
  }

  if (onBranch(await get(`/repos/${ctx.builtRepo}/compare/${encodeURIComponent(base)}...${ctx.sha}`)))
    return { scope: "main", fork: false, reason: "" };

  // A branch scope: this run's own ref, a branch of the repository that is built, holding the commit. Never a workflow_run,
  // whose ref is the default branch and whose head_branch is not trusted.
  if (
    ctx.eventName !== "workflow_run" &&
    ctx.refType === "branch" &&
    ctx.builtRepo === ctx.repository &&
    BRANCH_NAME.test(ctx.refName)
  ) {
    if (onBranch(await get(`/repos/${ctx.builtRepo}/compare/${encodeURIComponent(ctx.refName)}...${ctx.sha}`)))
      return { scope: `branch-${ctx.refName}`, fork: false, reason: "" };
  }
  return refused("the commit is on no scope this run may write to");
}
