// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.
import type { Env } from "../../../shared/src/github.ts";
import { loadManifest } from "./cache-manifest.ts";
import { input, list, PROJECT, REGION, refuse } from "./inputs.ts";

/** The builds the cache holds, the manifest's only keys. */
export const BUILDS = ["ios-simulator-build", "android-debug-build", "android-release-build"] as const;
export type Build = (typeof BUILDS)[number];
export const MODES = ["lookup", "save", "download", "unpack"] as const;
export type Mode = (typeof MODES)[number];

export const CALLER_KEY = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const FINGERPRINT = /^[0-9a-f]{64}$/;
export const SHA = /^[0-9a-f]{40}$/;
export const PR_NUMBER = /^[1-9][0-9]{0,6}$/;
/** A branch scope's name, after the branch- prefix. */
export const BRANCH_NAME = /^[A-Za-z0-9._-]{1,60}$/;
const BUCKET = /^(?!\d+\.\d+\.\d+\.\d+$)[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const AWS_REGION = /^[a-z]{2}(-[a-z]+)+-\d$/;
/** owner/name: each part has an alphanumeric, so neither is a . or .. segment. */
const REPO = /^(?=[^/]*[A-Za-z0-9])[A-Za-z0-9_.-]{1,100}\/(?=[^/]*[A-Za-z0-9])[A-Za-z0-9_.-]{1,100}$/;
const ETAG = /^"?[0-9a-f]{32}(-[0-9]{1,5})?"?$/;
const SIZE = /^[0-9]{1,12}$/;
const KEY =
  /^([a-z0-9]+(?:-[a-z0-9]+)*)\/(main|pr-[1-9][0-9]{0,6}|branch-[A-Za-z0-9._-]{1,60})\/(ios-simulator-build|android-debug-build|android-release-build)\/([0-9a-f]{64})\.tar\.gz$/;
const ROLE_ARN = /^arn:aws:iam::(\d{12}):role\/([A-Za-z0-9+=,.@_-]{1,64})$/;

/** The largest size-limit-mb accepted, and its default. */
export const MAX_SIZE_LIMIT_MB = 2048;
export const DEFAULT_SIZE_LIMIT_MB = 500;
/** The most callers read-main-from lists. */
export const MAX_READ_MAIN_FROM = 10;

/** The part of a value worth quoting in a refusal. */
const shown = (value: string): string => JSON.stringify(value.length > 80 ? `${value.slice(0, 80)}...` : value);

/** A required input matching pattern. */
export function must(name: string, value: string, pattern: RegExp, shape: string): string {
  if (value === "") return refuse(`${name} is required: ${shape}`);
  if (!pattern.test(value)) return refuse(`${name} must be ${shape}, got ${shown(value)}`);
  return value;
}

/** The cache key, built only from parts already validated. */
export function cacheKey(callerKey: string, scope: string, build: Build, fingerprint: string): string {
  return `${callerKey}/${scope}/${build}/${fingerprint}.tar.gz`;
}

/** A key taken apart; undefined unless it has exactly the shape cacheKey makes. */
export function parseKey(
  key: string,
): { callerKey: string; scope: string; build: Build; fingerprint: string } | undefined {
  const m = KEY.exec(key);
  return m ? { callerKey: m[1], scope: m[2], build: m[3] as Build, fingerprint: m[4] } : undefined;
}

export interface Common {
  callerKey: string;
  build: Build;
  sizeLimitBytes: number;
  /** The job's workspace, from GITHUB_WORKSPACE; empty when unset. */
  workspace: string;
}

function readCommon(env: Env): Common {
  const callerKey = must(
    "caller-key",
    input(env, "caller-key"),
    CALLER_KEY,
    "the repository's key: lowercase letters, digits and single hyphens",
  );
  const build = input(env, "build");
  if (!(BUILDS as readonly string[]).includes(build)) refuse(`build must be one of ${BUILDS.join(", ")}`);
  const mb = input(env, "size-limit-mb") || String(DEFAULT_SIZE_LIMIT_MB);
  if (!/^[1-9][0-9]{0,5}$/.test(mb) || Number(mb) > MAX_SIZE_LIMIT_MB)
    refuse(`size-limit-mb must be a whole number from 1 to ${MAX_SIZE_LIMIT_MB}`);
  return {
    callerKey,
    build: build as Build,
    sizeLimitBytes: Number(mb) * 1024 * 1024,
    workspace: (env.GITHUB_WORKSPACE ?? "").trim(),
  };
}

export interface AwsInputs extends Common {
  fingerprint: string;
  bucket: string;
  roleArn: string;
  /** The bucket's account id, from the role ARN. */
  accountId: string;
  region: string;
  runId: string;
}

function readAws(env: Env, common: Common): AwsInputs {
  const fingerprint = must("fingerprint", input(env, "fingerprint"), FINGERPRINT, "64 lowercase hex characters");
  const bucket = must("bucket", input(env, "bucket"), BUCKET, "an S3 bucket name");
  const arn = must(
    "role-arn",
    input(env, "role-arn"),
    ROLE_ARN,
    "an IAM role ARN, arn:aws:iam::<12 digits>:role/<name>",
  );
  const m = ROLE_ARN.exec(arn);
  const name = `${PROJECT}-cache-${common.callerKey}`;
  if (m?.[2] !== name) refuse(`role-arn names another role: this caller's cache role is ${name}`);
  const region = input(env, "region") || REGION;
  if (!AWS_REGION.test(region)) refuse("region must be an AWS region such as us-east-1");
  const runId = (env.GITHUB_RUN_ID ?? "").trim();
  if (!/^\d{1,20}$/.test(runId)) refuse("GITHUB_RUN_ID must be set, as it is in a GitHub Actions job");
  return { ...common, fingerprint, bucket, roleArn: arn, accountId: m?.[1] ?? "", region, runId };
}

/** What scope derivation reads: the built commit and where it was built. */
export interface ScopeInputs {
  builtRepo: string;
  sha: string;
  pr?: string;
  githubToken: string;
}

function readScope(env: Env): ScopeInputs {
  const builtRepo = input(env, "built-repo") || (env.GITHUB_REPOSITORY ?? "").trim();
  must("built-repo", builtRepo, REPO, "owner/name");
  const sha = must("sha", input(env, "sha"), SHA, "the built commit, 40 lowercase hex characters");
  const pr = input(env, "pr");
  if (pr) must("pr", pr, PR_NUMBER, "a pull request number");
  const githubToken = input(env, "github-token") || (env.GH_TOKEN ?? "").trim();
  return { builtRepo, sha, ...(pr ? { pr } : {}), githubToken };
}

/** read-main-from: valid caller keys, de-duplicated, at most MAX_READ_MAIN_FROM; the caller's own when empty. */
function readMainFromList(env: Env, callerKey: string): string[] {
  const raw = list(input(env, "read-main-from"));
  const callers = raw.length ? raw : [callerKey];
  if (callers.length > MAX_READ_MAIN_FROM) refuse(`read-main-from lists at most ${MAX_READ_MAIN_FROM} callers`);
  for (const c of callers) must("read-main-from", c, CALLER_KEY, "caller keys, comma-separated");
  return [...new Set(callers)];
}

export interface LookupInputs extends AwsInputs, ScopeInputs {
  /** The callers whose shared main scope is read, in order. */
  readMainFrom: string[];
}

export function readLookupInputs(env: Env): LookupInputs {
  const aws = readAws(env, readCommon(env));
  const readMainFrom = readMainFromList(env, aws.callerKey);
  return { ...aws, ...readScope(env), readMainFrom };
}

export interface SaveInputs extends AwsInputs, ScopeInputs {
  filesDir: string;
  patterns: string[];
}

export function readSaveInputs(env: Env): SaveInputs {
  const aws = readAws(env, readCommon(env));
  const scope = readScope(env);
  const filesDir = input(env, "files-dir");
  if (!filesDir) refuse("files-dir is required: the directory holding the built files");
  return { ...aws, ...scope, filesDir, patterns: loadManifest(input(env, "manifest"), aws.build) };
}

export interface DownloadInputs extends AwsInputs {
  key: string;
  etag: string;
  size: number;
  archivePath: string;
  /** The callers whose main scope may be read, with the caller itself. */
  readMainFrom: string[];
}

export function readDownloadInputs(env: Env): DownloadInputs {
  const aws = readAws(env, readCommon(env));
  const key = must("key", input(env, "key"), KEY, "a cache key from lookup");
  const parts = parseKey(key);
  if (!parts || parts.build !== aws.build || parts.fingerprint !== aws.fingerprint)
    return refuse("key does not name this build and fingerprint");
  const etag = must("etag", input(env, "etag"), ETAG, "the ETag lookup returned");
  const size = Number(must("size", input(env, "size"), SIZE, "the size in bytes lookup returned"));
  const archivePath = input(env, "archive-path");
  if (!archivePath) refuse("archive-path is required: an absolute path outside the workspace");
  const readMainFrom = readMainFromList(env, aws.callerKey);
  // The key may only name this caller's own scopes or another listed caller's shared main scope.
  if (parts.callerKey !== aws.callerKey && !(parts.scope === "main" && readMainFrom.includes(parts.callerKey)))
    refuse("key names a caller this job may not read");
  return { ...aws, key, etag, size, archivePath, readMainFrom };
}

export interface UnpackInputs extends Common {
  archivePath: string;
  dest: string;
  patterns: string[];
}

/** unpack reads no AWS input and no token: it runs with no credentials. */
export function readUnpackInputs(env: Env): UnpackInputs {
  const common = readCommon(env);
  const archivePath = input(env, "archive-path");
  const dest = input(env, "dest");
  if (!archivePath) refuse("archive-path is required: the archive download wrote");
  if (!dest) refuse("dest is required: an absolute path outside the workspace, empty or not yet existing");
  return { ...common, archivePath, dest, patterns: loadManifest(input(env, "manifest"), common.build) };
}
