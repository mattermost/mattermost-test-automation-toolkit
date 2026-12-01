// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { gh, sleep as realSleep } from "../../shared/src/github.ts";
import type { Env, FetchImpl, Sleep } from "../../shared/src/github.ts";
import { assertOutsideWorkspace, createArchive, sha256Base64, unpackArchive } from "./core/cache-archive.ts";
import {
  cacheKey,
  MODES,
  readDownloadInputs,
  readLookupInputs,
  readSaveInputs,
  readUnpackInputs,
} from "./core/cache-inputs.ts";
import type { AwsInputs, Mode } from "./core/cache-inputs.ts";
import { inspectTree } from "./core/cache-manifest.ts";
import { findKey, getArchive, putArchive, s3Client } from "./core/cache-s3.ts";
import type { S3Send } from "./core/cache-s3.ts";
import { deriveScope } from "./core/cache-scope.ts";
import type { GetJson, ScopeResult } from "./core/cache-scope.ts";
import { ActionError } from "./core/errors.ts";
import { input, refuse } from "./core/inputs.ts";
import { requestIdToken } from "./core/oidc.ts";
import { commandText, masker, settle } from "./core/outputs.ts";
import type { Masker } from "./core/outputs.ts";
import { errorText, redact } from "./core/redact.ts";
import { assumeRole, stsClient } from "./core/role.ts";
import type { Credentials, StsSend } from "./core/role.ts";

/** Every output the cache step writes; action.yml reads only these. */
export const CACHE_OUTPUTS = [
  "hit",
  "key",
  "caller",
  "scope",
  "size",
  "etag",
  "saved",
  "reason",
  "archive_path",
  "path",
  "files",
] as const;
type Outputs = { [K in (typeof CACHE_OUTPUTS)[number]]?: string };

/** What the cache calls, injectable for tests. */
export interface CacheDeps {
  /** Takes progress and workflow commands (::add-mask::, ::warning::); stdout in the action. */
  log: (message: string) => void;
  /** Requests the ID token and calls GitHub; the global fetch in the action. */
  fetch: FetchImpl;
  sleep: Sleep;
  sts: (region: string) => StsSend;
  s3: (region: string, credentials: Credentials) => S3Send;
  /** A fresh temporary directory for the archive. */
  tempDir: () => string;
  /** A GitHub read; built from the token and fetch when not given. */
  github?: (token: string) => GetJson;
}

const reasonOf = (e: unknown): string => (e instanceof ActionError ? redact(e.message) : errorText(e)).slice(0, 200);

/** The run's event payload; empty when it cannot be read, which makes every check that needs it refuse. */
function readPayload(path: string | undefined): unknown {
  if (!path) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
}

/** Derives the run's scope from the GitHub environment, its event payload and the API. The scope is never an input. */
async function scopeOf(
  env: Env,
  deps: CacheDeps,
  inputs: { builtRepo: string; sha: string; pr?: string; githubToken: string },
): Promise<ScopeResult> {
  if (!inputs.githubToken) return { fork: false, reason: "no GitHub token to verify the commit with" };
  const api =
    deps.github?.(inputs.githubToken) ??
    ((path: string) => gh(deps.fetch, inputs.githubToken, deps.sleep)("GET", path));
  return deriveScope(
    {
      eventName: env.GITHUB_EVENT_NAME ?? "",
      payload: readPayload(env.GITHUB_EVENT_PATH),
      repository: env.GITHUB_REPOSITORY ?? "",
      repositoryId: env.GITHUB_REPOSITORY_ID ?? "",
      refName: env.GITHUB_REF_NAME ?? "",
      refType: env.GITHUB_REF_TYPE ?? "",
      runSha: env.GITHUB_SHA ?? "",
      builtRepo: inputs.builtRepo,
      sha: inputs.sha,
      ...(inputs.pr ? { pr: inputs.pr } : {}),
    },
    api,
  );
}

/** Assumes the caller's cache role with the job's OIDC token, and masks every credential. */
async function connect(env: Env, deps: CacheDeps, inputs: AwsInputs, secrets: Masker): Promise<S3Send> {
  const token = await requestIdToken(env, deps.fetch, deps.sleep, deps.log);
  secrets.mask(token);
  const credentials = await assumeRole(deps.sts(inputs.region), {
    roleArn: inputs.roleArn,
    sessionName: `e2e-test-stack-cache-${inputs.runId}`,
    token,
  });
  secrets.mask(credentials.accessKeyId);
  secrets.mask(credentials.secretAccessKey);
  secrets.mask(credentials.sessionToken);
  return deps.s3(inputs.region, credentials);
}

async function lookup(env: Env, deps: CacheDeps, secrets: Masker): Promise<void> {
  const inputs = readLookupInputs(env);
  const outputs: Outputs = { hit: "false", key: "", caller: "", scope: "", size: "", etag: "" };
  const summary: string[] = [];
  let failure: unknown;
  try {
    // The shared main scopes first, then this run's own scope, if it has one.
    const candidates = inputs.readMainFrom.map((caller) => ({ caller, scope: "main" }));
    const own = await scopeOf(env, deps, inputs);
    if (own.scope) {
      if (!candidates.some((c) => c.caller === inputs.callerKey && c.scope === own.scope))
        candidates.push({ caller: inputs.callerKey, scope: own.scope });
    } else deps.log(`e2e-test-stack: cache: only the shared main scopes are read (${redact(own.reason)})`);
    const s3 = await connect(env, deps, inputs, secrets);
    for (const c of candidates) {
      const key = cacheKey(c.caller, c.scope, inputs.build, inputs.fingerprint);
      const found = await findKey(s3, inputs.bucket, inputs.accountId, key);
      if (!found) continue;
      Object.assign(outputs, {
        hit: "true",
        key,
        caller: c.caller,
        scope: c.scope,
        size: String(found.size),
        etag: found.etag,
      });
      break;
    }
    summary.push(outputs.hit === "true" ? `Cache hit: \`${outputs.key}\`.` : "Cache miss.");
  } catch (e) {
    failure = e;
  }
  settle(env, "cache", outputs, summary, failure);
}

/**
 * save's policy. A bad mode, a bad input or a missing or malformed manifest fails the step, before anything is called.
 * Everything after that (the scope, the files, the archive, GitHub, the role, S3) only warns and reports saved=false with
 * a reason, so a build is never failed by a cache that could not be written.
 */
async function save(env: Env, deps: CacheDeps, secrets: Masker): Promise<void> {
  const inputs = readSaveInputs(env);
  const outputs: Outputs = { saved: "false", reason: "", key: "", scope: "", size: "" };
  const summary: string[] = [];
  let dir: string | undefined;
  try {
    const own = await scopeOf(env, deps, inputs);
    if (!own.scope) {
      outputs.reason = own.fork ? "fork" : `no-scope: ${own.reason}`;
      if (!own.fork)
        deps.log(`::warning::${commandText(redact(`e2e-test-stack: cache not saved: ${outputs.reason}`))}`);
      summary.push(`Cache not saved: ${outputs.reason}.`);
      return;
    }
    const key = cacheKey(inputs.callerKey, own.scope, inputs.build, inputs.fingerprint);
    outputs.key = key;
    outputs.scope = own.scope;
    let tree: ReturnType<typeof inspectTree>;
    try {
      tree = inspectTree(resolve(inputs.filesDir), inputs.patterns, inputs.sizeLimitBytes);
    } catch (e) {
      throw new ActionError(`manifest: ${reasonOf(e)}`, { cause: e });
    }
    dir = deps.tempDir();
    const archive = join(dir, "build.tar.gz");
    await createArchive(resolve(inputs.filesDir), tree.members, archive);
    const size = statSync(archive).size;
    outputs.size = String(size);
    const sha256 = await sha256Base64(archive);
    const s3 = await connect(env, deps, inputs, secrets);
    const written = await putArchive(s3, {
      bucket: inputs.bucket,
      accountId: inputs.accountId,
      key,
      path: archive,
      size,
      sha256,
    });
    outputs.saved = String(written);
    outputs.reason = written ? "" : "exists";
    summary.push(written ? `Cache saved: \`${key}\`.` : `Cache already holds \`${key}\`.`);
  } catch (e) {
    // The build is never failed by a cache that could not be written.
    outputs.saved = "false";
    outputs.reason = reasonOf(e);
    deps.log(`::warning::${commandText(redact(`e2e-test-stack: cache not saved: ${outputs.reason}`))}`);
    summary.push(`Cache not saved: ${outputs.reason}.`);
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
    settle(env, "cache", outputs, summary, undefined);
  }
}

async function download(env: Env, deps: CacheDeps, secrets: Masker): Promise<void> {
  const inputs = readDownloadInputs(env);
  const archivePath = resolve(inputs.archivePath);
  assertOutsideWorkspace("archive-path", archivePath, inputs.workspace);
  const outputs: Outputs = { archive_path: "", key: inputs.key, size: "" };
  let failure: unknown;
  try {
    const s3 = await connect(env, deps, inputs, secrets);
    mkdirSync(dirname(archivePath), { recursive: true, mode: 0o700 });
    const size = await getArchive(s3, {
      bucket: inputs.bucket,
      accountId: inputs.accountId,
      key: inputs.key,
      etag: inputs.etag,
      size: inputs.size,
      limitBytes: inputs.sizeLimitBytes,
      dest: archivePath,
    });
    Object.assign(outputs, { archive_path: archivePath, size: String(size) });
  } catch (e) {
    failure = e;
  }
  settle(env, "cache", outputs, [], failure);
}

async function unpack(env: Env): Promise<void> {
  const inputs = readUnpackInputs(env);
  const outputs: Outputs = { path: "", files: "[]" };
  let failure: unknown;
  try {
    const dest = resolve(inputs.dest);
    const members = await unpackArchive({
      archivePath: resolve(inputs.archivePath),
      dest,
      patterns: inputs.patterns,
      limitBytes: inputs.sizeLimitBytes,
      workspace: inputs.workspace,
    });
    Object.assign(outputs, { path: dest, files: JSON.stringify(members.map((m) => join(dest, m))) });
  } catch (e) {
    failure = e;
  }
  settle(env, "cache", outputs, [], failure);
}

/** The cache action, as the bundle runs it. */
export function cacheWith(overrides: Partial<CacheDeps> = {}): (env: Env) => Promise<void> {
  const log = overrides.log ?? console.log;
  const deps: CacheDeps = {
    log,
    fetch: overrides.fetch ?? fetch,
    sleep: overrides.sleep ?? realSleep,
    sts: overrides.sts ?? stsClient,
    s3: overrides.s3 ?? s3Client,
    tempDir: overrides.tempDir ?? (() => mkdtempSync(join(tmpdir(), "e2e-test-stack-cache-"))),
    ...(overrides.github ? { github: overrides.github } : {}),
  };
  return async (env) => {
    const mode = input(env, "mode");
    if (!(MODES as readonly string[]).includes(mode)) return refuse(`mode must be one of ${MODES.join(", ")}`);
    const secrets = masker(log);
    const run: Record<Mode, () => Promise<void>> = {
      lookup: () => lookup(env, deps, secrets),
      save: () => save(env, deps, secrets),
      download: () => download(env, deps, secrets),
      unpack: () => unpack(env),
    };
    await run[mode as Mode]();
  };
}

export const cache = cacheWith();
