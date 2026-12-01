// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  cacheKey,
  parseKey,
  readDownloadInputs,
  readLookupInputs,
  readSaveInputs,
  readUnpackInputs,
} from "./cache-inputs.ts";

const dir = mkdtempSync(join(tmpdir(), "cache-inputs-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const manifest = join(dir, "manifest.json");
writeFileSync(manifest, JSON.stringify({ "ios-simulator-build": ["Mattermost-simulator-*.app.zip"] }));

const FP = "ab".repeat(32);
const KEY = cacheKey("mobile", "main", "ios-simulator-build", FP);
const env = (over: Record<string, string> = {}): Record<string, string> => ({
  STACK_CALLER_KEY: "mobile",
  STACK_BUILD: "ios-simulator-build",
  STACK_FINGERPRINT: FP,
  STACK_BUCKET: "my-cache-bucket",
  STACK_ROLE_ARN: "arn:aws:iam::111111111111:role/e2e-test-stack-cache-mobile",
  STACK_SHA: "c".repeat(40),
  STACK_MANIFEST: manifest,
  STACK_FILES_DIR: dir,
  GITHUB_RUN_ID: "42",
  GITHUB_REPOSITORY: "mattermost/mattermost-mobile",
  ...over,
});
const download = (over: Record<string, string> = {}) =>
  env({
    STACK_KEY: KEY,
    STACK_ETAG: '"' + "a".repeat(32) + '"',
    STACK_SIZE: "10",
    STACK_ARCHIVE_PATH: "/tmp/a.tar.gz",
    ...over,
  });

test("valid inputs are read, the key built from validated parts, and the account taken from the role", () => {
  const i = readLookupInputs(env({ STACK_READ_MAIN_FROM: "desktop, mobile ,desktop" }));
  assert.deepEqual(i.readMainFrom, ["desktop", "mobile"]);
  assert.equal(i.accountId, "111111111111");
  assert.equal(i.region, "us-east-1");
  assert.equal(i.builtRepo, "mattermost/mattermost-mobile");
  assert.equal(i.sizeLimitBytes, 500 << 20);
  assert.deepEqual(readLookupInputs(env()).readMainFrom, ["mobile"]);
  assert.equal(KEY, `mobile/main/ios-simulator-build/${FP}.tar.gz`);
});

const refusals: [string, Record<string, string>, RegExp][] = [
  ["a caller key with uppercase", { STACK_CALLER_KEY: "Mobile" }, /caller-key/],
  ["a caller key with a double hyphen", { STACK_CALLER_KEY: "mo--bile" }, /caller-key/],
  ["a caller key with a slash", { STACK_CALLER_KEY: "a/b" }, /caller-key/],
  ["no caller key", { STACK_CALLER_KEY: "" }, /caller-key is required/],
  ["an unknown build", { STACK_BUILD: "windows-build" }, /build must be one of/],
  ["no build", { STACK_BUILD: "" }, /build must be one of/],
  ["a short fingerprint", { STACK_FINGERPRINT: "ab" }, /fingerprint/],
  ["an uppercase fingerprint", { STACK_FINGERPRINT: "AB".repeat(32) }, /fingerprint/],
  ["a fingerprint with a traversal", { STACK_FINGERPRINT: "../".repeat(21) + "a" }, /fingerprint/],
  ["a short sha", { STACK_SHA: "abc" }, /sha must be/],
  ["no sha", { STACK_SHA: "" }, /sha is required/],
  ["an uppercase sha", { STACK_SHA: "C".repeat(40) }, /sha must be/],
  ["a bucket with uppercase", { STACK_BUCKET: "My-Bucket" }, /bucket/],
  ["a bucket that is an IP", { STACK_BUCKET: "192.168.0.1" }, /bucket/],
  ["a bucket with a slash", { STACK_BUCKET: "a/b/c" }, /bucket/],
  [
    "a role ARN of another partition",
    { STACK_ROLE_ARN: "arn:aws-cn:iam::111111111111:role/e2e-test-stack-cache-mobile" },
    /role-arn/,
  ],
  [
    "a role ARN with a short account",
    { STACK_ROLE_ARN: "arn:aws:iam::1111:role/e2e-test-stack-cache-mobile" },
    /role-arn/,
  ],
  [
    "a role ARN of the CI role",
    { STACK_ROLE_ARN: "arn:aws:iam::111111111111:role/e2e-test-stack-ci-mobile" },
    /another role/,
  ],
  [
    "a role ARN of another caller",
    { STACK_ROLE_ARN: "arn:aws:iam::111111111111:role/e2e-test-stack-cache-desktop" },
    /another role/,
  ],
  [
    "a role ARN with a path",
    { STACK_ROLE_ARN: "arn:aws:iam::111111111111:role/x/e2e-test-stack-cache-mobile" },
    /role-arn/,
  ],
  ["a pr of zero", { STACK_PR: "0" }, /pr must be/],
  ["a pr with a leading zero", { STACK_PR: "012" }, /pr must be/],
  ["a pr of eight digits", { STACK_PR: "12345678" }, /pr must be/],
  ["a pr that is text", { STACK_PR: "main" }, /pr must be/],
  ["a built repo with extra segments", { STACK_BUILT_REPO: "a/b/c" }, /built-repo/],
  ["a built repo with a .. owner", { STACK_BUILT_REPO: "../x" }, /built-repo/],
  ["a built repo with a .. name", { STACK_BUILT_REPO: "owner/.." }, /built-repo/],
  ["a built repo with a . name", { STACK_BUILT_REPO: "owner/." }, /built-repo/],
  ["a built repo with an owner of punctuation only", { STACK_BUILT_REPO: "_-./name" }, /built-repo/],
  ["a size limit of zero", { STACK_SIZE_LIMIT_MB: "0" }, /size-limit-mb/],
  ["a size limit over the ceiling", { STACK_SIZE_LIMIT_MB: "99999" }, /size-limit-mb/],
  ["a size limit with text", { STACK_SIZE_LIMIT_MB: "5e2" }, /size-limit-mb/],
  ["a read-main-from caller with a bad key", { STACK_READ_MAIN_FROM: "mobile,../x" }, /read-main-from/],
  ["too many read-main-from callers", { STACK_READ_MAIN_FROM: "a,b,c,d,e,f,g,h,i,j,k" }, /at most/],
  ["a region that is not one", { STACK_REGION: "mars" }, /region/],
  ["no run id", { GITHUB_RUN_ID: "" }, /GITHUB_RUN_ID/],
];
for (const [name, over, reason] of refusals)
  test(`lookup refuses ${name}`, () => {
    assert.throws(() => readLookupInputs(env(over)), { name: "ActionError", message: reason });
  });

test("save needs files-dir and a manifest with the build's entry", () => {
  assert.throws(() => readSaveInputs(env({ STACK_FILES_DIR: "" })), /files-dir is required/);
  assert.throws(() => readSaveInputs(env({ STACK_MANIFEST: "" })), /manifest is required/);
  assert.throws(() => readSaveInputs(env({ STACK_BUILD: "android-debug-build" })), /no entry for build/);
  assert.deepEqual(readSaveInputs(env()).patterns, ["Mattermost-simulator-*.app.zip"]);
});

test("download refuses a key that is not built from valid parts or does not name this build and fingerprint", () => {
  assert.equal(readDownloadInputs(download()).size, 10);
  for (const key of [
    `mobile/main/ios-simulator-build/${FP}.tar.gz/../x`,
    `/mobile/main/ios-simulator-build/${FP}.tar.gz`,
    `mobile/main/ios-simulator-build/${FP}.zip`,
    `mobile/../ios-simulator-build/${FP}.tar.gz`,
    `mobile/main/android-debug-build/${FP}.tar.gz`,
    `mobile/main/ios-simulator-build/${"cd".repeat(32)}.tar.gz`,
  ])
    assert.throws(() => readDownloadInputs(download({ STACK_KEY: key })), { name: "ActionError" }, key);
});

test("download refuses a key of another caller unless it is that caller's main scope and listed", () => {
  const other = (scope: string) => cacheKey("desktop", scope, "ios-simulator-build", FP);
  assert.equal(
    readDownloadInputs(download({ STACK_KEY: other("main"), STACK_READ_MAIN_FROM: "mobile,desktop" })).key,
    other("main"),
  );
  assert.throws(() => readDownloadInputs(download({ STACK_KEY: other("main") })), /may not read/);
  assert.throws(
    () => readDownloadInputs(download({ STACK_KEY: other("pr-5"), STACK_READ_MAIN_FROM: "desktop" })),
    /may not read/,
  );
});

test("download refuses a bad etag, size or archive path", () => {
  assert.throws(() => readDownloadInputs(download({ STACK_ETAG: "abc" })), /etag/);
  assert.throws(() => readDownloadInputs(download({ STACK_SIZE: "-1" })), /size/);
  assert.throws(() => readDownloadInputs(download({ STACK_SIZE: "" })), /size is required/);
  assert.throws(() => readDownloadInputs(download({ STACK_ARCHIVE_PATH: "" })), /archive-path is required/);
});

test("unpack reads no AWS input: it needs neither a role, a bucket nor a token", () => {
  const i = readUnpackInputs({
    STACK_CALLER_KEY: "mobile",
    STACK_BUILD: "ios-simulator-build",
    STACK_MANIFEST: manifest,
    STACK_ARCHIVE_PATH: "/tmp/a",
    STACK_DEST: "/tmp/d",
  });
  assert.deepEqual(Object.keys(i).sort(), [
    "archivePath",
    "build",
    "callerKey",
    "dest",
    "patterns",
    "sizeLimitBytes",
    "workspace",
  ]);
  assert.throws(
    () =>
      readUnpackInputs({
        STACK_CALLER_KEY: "mobile",
        STACK_BUILD: "ios-simulator-build",
        STACK_MANIFEST: manifest,
        STACK_ARCHIVE_PATH: "/tmp/a",
      }),
    /dest is required/,
  );
});

test("parseKey takes apart what cacheKey makes and nothing else", () => {
  assert.deepEqual(parseKey(KEY), {
    callerKey: "mobile",
    scope: "main",
    build: "ios-simulator-build",
    fingerprint: FP,
  });
  assert.equal(parseKey(`mobile/branch-feat.x/ios-simulator-build/${FP}.tar.gz`)?.scope, "branch-feat.x");
  assert.equal(parseKey(`mobile/branch-a/b/ios-simulator-build/${FP}.tar.gz`), undefined);
});

test("download applies the same read-main-from cap and de-duplication as lookup", () => {
  const many = "a,b,c,d,e,f,g,h,i,j,k";
  assert.throws(() => readDownloadInputs(download({ STACK_READ_MAIN_FROM: many })), /at most/);
  assert.throws(() => readDownloadInputs(download({ STACK_READ_MAIN_FROM: "mobile,../x" })), /read-main-from/);
  assert.deepEqual(readDownloadInputs(download({ STACK_READ_MAIN_FROM: "mobile,mobile, desktop" })).readMainFrom, [
    "mobile",
    "desktop",
  ]);
});

test("a built repo of owner/name with dots, hyphens and underscores is accepted", () => {
  assert.equal(readLookupInputs(env({ STACK_BUILT_REPO: "my-org/a.b_c" })).builtRepo, "my-org/a.b_c");
});
