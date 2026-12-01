// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.
import assert from "node:assert/strict";
import { test } from "node:test";
import { deriveScope } from "./cache-scope.ts";
import type { GetJson, ScopeContext } from "./cache-scope.ts";

const SHA = "a".repeat(40);
const REPO = "mattermost/mattermost-mobile";

const ctx = (over: Partial<ScopeContext> = {}): ScopeContext => ({
  eventName: "push",
  payload: {},
  repository: REPO,
  repositoryId: "100",
  refName: "main",
  refType: "branch",
  runSha: SHA,
  builtRepo: REPO,
  sha: SHA,
  ...over,
});

/** A GitHub that answers the paths it is given and records every call; any other path fails. */
const github = (answers: Record<string, unknown>) => {
  const calls: string[] = [];
  const get: GetJson = async (path) => {
    calls.push(path);
    if (!(path in answers)) throw new Error(`GitHub GET ${path}: 404`);
    return answers[path];
  };
  return { get, calls };
};
const REPO_PATH = `/repos/${REPO}`;
const compare = (branch: string) => `${REPO_PATH}/compare/${encodeURIComponent(branch)}...${SHA}`;
const repoMain = { [REPO_PATH]: { default_branch: "main" } };
const pull = (over: Record<string, unknown> = {}) => ({
  state: "open",
  base: { ref: "main", repo: { id: 100 } },
  head: { sha: SHA, repo: { id: 100 } },
  ...over,
});

test("a commit identical to or behind the default branch is the main scope", async () => {
  for (const status of ["identical", "behind"]) {
    const { get } = github({ ...repoMain, [compare("main")]: { status } });
    assert.deepEqual(await deriveScope(ctx(), get), { scope: "main", fork: false, reason: "" });
  }
});

test("a commit ahead of the default branch is not main; on its own branch it is that branch's scope", async () => {
  const { get } = github({
    ...repoMain,
    [compare("main")]: { status: "ahead" },
    [compare("feature-x")]: { status: "identical" },
  });
  const r = await deriveScope(ctx({ refName: "feature-x" }), get);
  assert.equal(r.scope, "branch-feature-x");
});

test("a commit on neither the default branch nor the run's branch has no scope", async () => {
  const { get } = github({
    ...repoMain,
    [compare("main")]: { status: "diverged" },
    [compare("feature")]: { status: "ahead" },
  });
  const r = await deriveScope(ctx({ refName: "feature" }), get);
  assert.equal(r.scope, undefined);
  assert.equal(r.fork, false);
  assert.match(r.reason, /no scope/);
});

test("a branch scope needs a valid branch name, a branch ref, and the built repository to be this one", async () => {
  const answers = { ...repoMain, [compare("main")]: { status: "ahead" } };
  for (const over of [
    { refName: "feat/x" },
    { refName: "a".repeat(61) },
    { refName: "v1", refType: "tag" },
    { refName: "feature", builtRepo: "mattermost/other" },
  ]) {
    const calls = github({
      ...answers,
      [`/repos/${over.builtRepo ?? REPO}`]: { default_branch: "main" },
      [`/repos/${over.builtRepo ?? REPO}/compare/main...${SHA}`]: { status: "ahead" },
    });
    const r = await deriveScope(ctx(over), calls.get);
    assert.equal(r.scope, undefined, JSON.stringify(over));
  }
});

test("a fork's pull request has no scope, even when its branch is called main", async () => {
  const { get, calls } = github(repoMain);
  const r = await deriveScope(
    ctx({
      eventName: "pull_request",
      refName: "12/merge",
      payload: {
        pull_request: {
          number: 12,
          head: { ref: "main", repo: { id: 999 } },
          base: { ref: "main", repo: { id: 100 } },
        },
      },
    }),
    get,
  );
  assert.deepEqual(r, { fork: true, reason: "fork" });
  assert.deepEqual(calls, []);
});

test("a pull request whose head repository is gone is treated as a fork", async () => {
  const r = await deriveScope(
    ctx({
      eventName: "pull_request",
      payload: { pull_request: { number: 3, head: { repo: null }, base: { repo: { id: 100 } } } },
    }),
    github({}).get,
  );
  assert.equal(r.fork, true);
});

test("a pull_request event takes its number from the payload and verifies it with GitHub", async () => {
  const { get, calls } = github({ ...repoMain, [`${REPO_PATH}/pulls/12`]: pull() });
  const r = await deriveScope(
    ctx({
      eventName: "pull_request",
      refName: "12/merge",
      payload: { pull_request: { number: 12, head: { repo: { id: 100 } }, base: { repo: { id: 100 } } } },
    }),
    get,
  );
  assert.equal(r.scope, "pr-12");
  assert.deepEqual(calls, [REPO_PATH, `${REPO_PATH}/pulls/12`]);
});

test("a pr input that is not the event's pull request is refused", async () => {
  const r = await deriveScope(
    ctx({
      eventName: "pull_request",
      pr: "13",
      payload: { pull_request: { number: 12, head: { repo: { id: 100 } }, base: { repo: { id: 100 } } } },
    }),
    github({}).get,
  );
  assert.equal(r.scope, undefined);
  assert.match(r.reason, /not the event's pull request/);
});

test("the pr scope needs an open pull request on the default branch whose head is the built commit", async () => {
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ state: "closed" }, /not open/],
    [{ base: { ref: "release-1", repo: { id: 100 } } }, /default branch/],
    [{ head: { sha: "b".repeat(40), repo: { id: 100 } } }, /head is not the built commit/],
  ];
  for (const [over, reason] of cases) {
    const r = await deriveScope(ctx({ pr: "7" }), github({ ...repoMain, [`${REPO_PATH}/pulls/7`]: pull(over) }).get);
    assert.equal(r.scope, undefined);
    assert.match(r.reason, reason);
  }
});

test("a pull request from a fork, found through the API, is a fork", async () => {
  const r = await deriveScope(
    ctx({ pr: "7" }),
    github({ ...repoMain, [`${REPO_PATH}/pulls/7`]: pull({ head: { sha: SHA, repo: { id: 5 } } }) }).get,
  );
  assert.deepEqual(r, { fork: true, reason: "fork" });
});

test("a pr that is not a number is refused before any call", async () => {
  const { get, calls } = github(repoMain);
  const r = await deriveScope(ctx({ pr: "0012" }), get);
  assert.equal(r.scope, undefined);
  assert.equal(calls.filter((c) => c.includes("/pulls/")).length, 0);
});

test("a workflow_run from another repository is a fork", async () => {
  const r = await deriveScope(
    ctx({
      eventName: "workflow_run",
      payload: { workflow_run: { event: "pull_request", head_repository: { id: 999 }, head_branch: "main" } },
    }),
    github(repoMain).get,
  );
  assert.deepEqual(r, { fork: true, reason: "fork" });
});

test("a workflow_run whose head_branch is forged as main does not get the main scope", async () => {
  const { get } = github({ ...repoMain, [compare("main")]: { status: "ahead" } });
  const r = await deriveScope(
    ctx({
      eventName: "workflow_run",
      refName: "main",
      payload: {
        workflow_run: { event: "pull_request", head_repository: { id: 100 }, head_sha: SHA, head_branch: "main" },
      },
    }),
    get,
  );
  assert.equal(r.scope, undefined);
});

test("a workflow_run never takes a branch scope from its head_branch or from the default branch ref", async () => {
  const { get, calls } = github({
    ...repoMain,
    [compare("main")]: { status: "ahead" },
    [compare("feature")]: { status: "identical" },
  });
  const r = await deriveScope(
    ctx({
      eventName: "workflow_run",
      refName: "feature",
      payload: { workflow_run: { event: "push", head_repository: { id: 100 }, head_sha: SHA, head_branch: "feature" } },
    }),
    get,
  );
  assert.equal(r.scope, undefined);
  assert.ok(!calls.includes(compare("feature")));
});

test("a workflow_run of this repository on a default-branch commit is main, and one with a verified pr is that pr's", async () => {
  const run = { workflow_run: { event: "push", head_repository: { id: 100 }, head_sha: SHA } };
  const main = await deriveScope(
    ctx({ eventName: "workflow_run", payload: run }),
    github({ ...repoMain, [compare("main")]: { status: "identical" } }).get,
  );
  assert.equal(main.scope, "main");
  const pr = await deriveScope(
    ctx({
      eventName: "workflow_run",
      pr: "9",
      payload: { workflow_run: { event: "pull_request", head_repository: { id: 100 }, head_sha: SHA } },
    }),
    github({ ...repoMain, [`${REPO_PATH}/pulls/9`]: pull() }).get,
  );
  assert.equal(pr.scope, "pr-9");
});

test("a workflow_run triggered by an event outside the allow-list is refused", async () => {
  for (const event of ["issue_comment", "pull_request_target", "workflow_run", undefined]) {
    const r = await deriveScope(
      ctx({
        eventName: "workflow_run",
        payload: { workflow_run: { event, head_repository: { id: 100 }, head_sha: SHA } },
      }),
      github({ ...repoMain, [compare("main")]: { status: "identical" } }).get,
    );
    assert.equal(r.scope, undefined, String(event));
    assert.equal(r.fork, false);
  }
});

test("a GitHub error or an odd answer is a refusal, not a throw", async () => {
  assert.equal((await deriveScope(ctx(), github({}).get)).scope, undefined);
  assert.match((await deriveScope(ctx(), github({}).get)).reason, /could not be verified/);
  assert.equal((await deriveScope(ctx(), github({ [REPO_PATH]: "text" }).get)).scope, undefined);
  assert.equal((await deriveScope(ctx(), github({ ...repoMain, [compare("main")]: null }).get)).scope, undefined);
});

test("a sha that is not 40 hex characters is refused without a call", async () => {
  const { get, calls } = github(repoMain);
  assert.equal((await deriveScope(ctx({ sha: "main" }), get)).scope, undefined);
  assert.deepEqual(calls, []);
});

test("a push or a schedule for this repository must be for the built commit", async () => {
  const answers = { ...repoMain, [compare("main")]: { status: "identical" } };
  for (const eventName of ["push", "schedule"]) {
    const r = await deriveScope(ctx({ eventName, runSha: "d".repeat(40) }), github(answers).get);
    assert.equal(r.scope, undefined, eventName);
    assert.match(r.reason, /not this run's commit/);
    assert.equal((await deriveScope(ctx({ eventName }), github(answers).get)).scope, "main");
  }
});

test("a workflow_dispatch is not bound to GITHUB_SHA, and neither is a build of another repository's commit", async () => {
  const answers = { ...repoMain, [compare("main")]: { status: "identical" } };
  const other = "d".repeat(40);
  assert.equal(
    (await deriveScope(ctx({ eventName: "workflow_dispatch", runSha: other }), github(answers).get)).scope,
    "main",
  );
  const built = "mattermost/mattermost-mobile";
  const r = await deriveScope(
    ctx({ repository: "mattermost/test-public-project", builtRepo: built, runSha: other }),
    github(answers).get,
  );
  assert.equal(r.scope, "main");
});

test("a workflow_run must be for its head_sha", async () => {
  const answers = { ...repoMain, [compare("main")]: { status: "identical" } };
  const run = (head_sha: unknown) => ({ workflow_run: { event: "push", head_repository: { id: 100 }, head_sha } });
  for (const head_sha of ["e".repeat(40), undefined]) {
    const r = await deriveScope(ctx({ eventName: "workflow_run", payload: run(head_sha) }), github(answers).get);
    assert.equal(r.scope, undefined);
    assert.match(r.reason, /triggering run's commit/);
  }
});

test("the event's pull request number names the built one only when the built repository is this repository", async () => {
  const payload = { pull_request: { number: 12, head: { repo: { id: 100 } }, base: { repo: { id: 100 } } } };
  const other = "mattermost/other";
  const answers = {
    [`/repos/${other}`]: { default_branch: "main" },
    [`/repos/${other}/compare/main...${SHA}`]: { status: "ahead" },
  };
  const { get, calls } = github(answers);
  const r = await deriveScope(ctx({ eventName: "pull_request", builtRepo: other, payload }), get);
  assert.equal(r.scope, undefined);
  assert.ok(!calls.some((c) => c.includes("/pulls/")));
  const withInput = github({
    ...answers,
    [`/repos/${other}/pulls/12`]: pull(),
  });
  assert.equal(
    (await deriveScope(ctx({ eventName: "pull_request", builtRepo: other, pr: "12", payload }), withInput.get)).scope,
    "pr-12",
  );
});
