// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { gzipSync } from "node:zlib";
import {
  assertEmptyOrMissing,
  assertOutsideWorkspace,
  checkUncompressed,
  createArchive,
  runLimited,
  sha256Base64,
  unpackArchive,
  validateListing,
} from "./cache-archive.ts";

const base = mkdtempSync(join(tmpdir(), "cache-archive-test-"));
after(() => rmSync(base, { recursive: true, force: true }));
let n = 0;
const fresh = (name: string): string => {
  const dir = join(base, `${name}${++n}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const file = (root: string, path: string, text: string): void => {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), text);
};
const tar = (...args: string[]): void => {
  const r = spawnSync("tar", args, { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
};

const DEBUG = [
  "android/app/build/outputs/apk/debug/app-debug.apk",
  "android/app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk",
];
const IOS = ["Mattermost-simulator-*.app.zip"];
const LIMIT = 1 << 20;
const WORKSPACE = fresh("workspace");
const verboseLine = (type: string, name: string): string => `${type}rw-r--r-- 0/0 12 2026-01-01 00:00 ${name}`;
/** A listing as the two tar commands print it. */
const listing = (entries: [string, string][]): [string, string] => [
  entries.map(([t, n]) => verboseLine(t, n)).join("\n") + "\n",
  entries.map(([, n]) => n).join("\n") + "\n",
];

test("a tar of the members unpacks to the same files and nothing else", async () => {
  const src = fresh("src");
  file(src, DEBUG[0], "debug");
  file(src, DEBUG[1], "test");
  const out = join(fresh("out"), "a.tar.gz");
  await createArchive(src, DEBUG, out);
  const dest = join(fresh("dest"), "x");
  const members = await unpackArchive({
    archivePath: out,
    dest,
    patterns: DEBUG,
    limitBytes: LIMIT,
    workspace: WORKSPACE,
  });
  assert.deepEqual(members, [...DEBUG].sort());
  assert.equal(readFileSync(join(dest, DEBUG[0]), "utf8"), "debug");
});

test("the iOS member is one .app.zip and is not unpacked further", async () => {
  const src = fresh("src");
  file(src, "Mattermost-simulator-arm64.app.zip", "PK-not-opened");
  const out = join(fresh("out"), "a.tar.gz");
  await createArchive(src, ["Mattermost-simulator-arm64.app.zip"], out);
  const dest = join(fresh("dest"), "x");
  await unpackArchive({ archivePath: out, dest, patterns: IOS, limitBytes: LIMIT, workspace: WORKSPACE });
  assert.deepEqual(readdirSync(dest), ["Mattermost-simulator-arm64.app.zip"]);
});

test("the archive lists its members in sorted order whatever order they were given", async () => {
  const src = fresh("src");
  file(src, DEBUG[0], "d");
  file(src, DEBUG[1], "t");
  const out = join(fresh("out"), "a.tar.gz");
  await createArchive(src, [DEBUG[0], DEBUG[1]], out);
  const names = await runLimited("tar", ["-tzf", out], { maxBytes: 10_000, timeoutMs: 10_000 });
  assert.deepEqual(names.trim().split("\n"), [...DEBUG].sort());
});

test("sha256Base64 is the base64 SHA-256 of the file", async () => {
  const dir = fresh("sha");
  file(dir, "f", "abc");
  assert.equal(await sha256Base64(join(dir, "f")), "ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=");
});

test("a listing of exactly the members passes", () => {
  const [v, nm] = listing(DEBUG.map((p): [string, string] => ["-", p]));
  assert.deepEqual(validateListing(v, nm, DEBUG), [...DEBUG].sort());
});

test("a listing may hold the directories above the members and nothing else", () => {
  const entries: [string, string][] = [
    ["d", "android/"],
    ["d", "android/app/"],
    ["-", "android/app/a.apk"],
  ];
  const [v, nm] = listing(entries);
  assert.deepEqual(validateListing(v, nm, ["android/app/a.apk"]), ["android/app/a.apk"]);
  const [v2, n2] = listing([
    ["d", "other/"],
    ["-", "android/app/a.apk"],
  ]);
  assert.throws(() => validateListing(v2, n2, ["android/app/a.apk"]), /not one the manifest needs/);
});

test("a listing is refused for traversal, an absolute path, a dot segment and odd characters", () => {
  for (const name of ["../evil.apk", "a/../b.apk", "/etc/a.apk", "./a.apk", "a//b.apk", "a\\b.apk", "a\tb.apk"]) {
    const [v, nm] = listing([["-", name]]);
    assert.throws(() => validateListing(v, nm, ["a.apk"]), { name: "ActionError" }, name);
  }
});

test("a listing is refused for a symbolic link, a hard link and a device, in GNU and bsdtar forms", () => {
  const cases: [string, string][] = [
    ["lrwxrwxrwx 0/0 0 2026-01-01 00:00 a.apk -> /etc/passwd", "a.apk"],
    ["hrw-r--r-- 0/0 0 2026-01-01 00:00 a.apk link to b.apk", "a.apk"],
    ["-rw-r--r--  2 root wheel 0 Jan  1 00:00 a.apk link to b.apk", "a.apk"],
    ["crw-r--r-- 0/0 0 2026-01-01 00:00 a.apk", "a.apk"],
    ["brw-r--r-- 0/0 0 2026-01-01 00:00 a.apk", "a.apk"],
    ["prw-r--r-- 0/0 0 2026-01-01 00:00 a.apk", "a.apk"],
  ];
  for (const [v, nm] of cases)
    assert.throws(() => validateListing(`${v}\n`, `${nm}\n`, ["a.apk"]), /not a regular file/, v);
});

test("a listing is refused for a duplicate, an extra member, a missing member and a file listed as a directory", () => {
  const dup = listing([
    ["-", "a.apk"],
    ["-", "a.apk"],
  ]);
  assert.throws(() => validateListing(dup[0], dup[1], ["a.apk", "b.apk"]), /appears twice/);
  const extra = listing([
    ["-", "a.apk"],
    ["-", "x.apk"],
  ]);
  assert.throws(() => validateListing(extra[0], extra[1], ["a.apk", "b.apk"]), /not a member/);
  const missing = listing([["-", "a.apk"]]);
  assert.throws(() => validateListing(missing[0], missing[1], ["a.apk", "b.apk"]), /holds 0 files for member b.apk/);
  const slash = listing([["-", "a.apk/"]]);
  assert.throws(() => validateListing(slash[0], slash[1], ["a.apk"]), { name: "ActionError" });
});

test("a pattern with a * accepts one file, and a second matching file is refused as too many entries", () => {
  const one = listing([["-", "Mattermost-simulator-1.app.zip"]]);
  assert.deepEqual(validateListing(one[0], one[1], IOS), ["Mattermost-simulator-1.app.zip"]);
  const two = listing([
    ["-", "Mattermost-simulator-1.app.zip"],
    ["-", "Mattermost-simulator-2.app.zip"],
  ]);
  assert.throws(() => validateListing(two[0], two[1], IOS), /at most 1 are expected/);
});

test("a listing with more entries than the members and their directories is refused", () => {
  const entries: [string, string][] = DEBUG.map((p) => ["-", p]);
  for (let i = 0; i < 50; i++) entries.push(["-", `extra${i}`]);
  const [v, nm] = listing(entries);
  assert.throws(() => validateListing(v, nm, DEBUG), /entries; at most/);
});

test("two listings that disagree are refused", () => {
  assert.throws(
    () => validateListing(verboseLine("-", "a.apk") + "\n", "a.apk\nb.apk\n", ["a.apk", "b.apk"]),
    /disagree/,
  );
});

test("a real archive holding a symbolic link is refused before anything is extracted", async () => {
  const src = fresh("src");
  symlinkSync("/etc/passwd", join(src, "a.apk"));
  const out = join(fresh("out"), "a.tar.gz");
  tar("-czf", out, "-C", src, "a.apk");
  const dest = join(fresh("dest"), "x");
  await assert.rejects(
    unpackArchive({ archivePath: out, dest, patterns: ["a.apk"], limitBytes: LIMIT, workspace: WORKSPACE }),
    /not a regular file/,
  );
  assert.throws(() => readdirSync(dest));
});

test("a real archive holding a hard link is refused", async () => {
  const src = fresh("src");
  file(src, "a.apk", "x");
  linkSync(join(src, "a.apk"), join(src, "b.apk"));
  const out = join(fresh("out"), "a.tar.gz");
  tar("-czf", out, "-C", src, "a.apk", "b.apk");
  await assert.rejects(
    unpackArchive({
      archivePath: out,
      dest: join(fresh("dest"), "x"),
      patterns: ["a.apk", "b.apk"],
      limitBytes: LIMIT,
      workspace: WORKSPACE,
    }),
    /not a regular file/,
  );
});

test("a real archive with a member not in the manifest is refused", async () => {
  const src = fresh("src");
  file(src, "a.apk", "x");
  file(src, "evil.sh", "x");
  const out = join(fresh("out"), "a.tar.gz");
  tar("-czf", out, "-C", src, "a.apk", "evil.sh");
  await assert.rejects(
    unpackArchive({
      archivePath: out,
      dest: join(fresh("dest"), "x"),
      patterns: ["a.apk"],
      limitBytes: LIMIT,
      workspace: WORKSPACE,
    }),
    /entries; at most|not a member/,
  );
});

test("an archive that inflates past the size limit is refused, and one under it passes", async () => {
  const dir = fresh("gz");
  const big = join(dir, "big.tar.gz");
  writeFileSync(big, gzipSync(Buffer.alloc(5 << 20)));
  await assert.rejects(checkUncompressed(big, 1 << 20, 1), /inflates beyond/);
  await checkUncompressed(big, 6 << 20, 1);
  const bad = join(dir, "bad.gz");
  writeFileSync(bad, "not gzip");
  await assert.rejects(checkUncompressed(bad, LIMIT, 1), /not a valid gzip/);
});

test("an archive file over the size limit is refused", async () => {
  const src = fresh("src");
  file(src, "a.apk", "x".repeat(2000));
  const out = join(fresh("out"), "a.tar.gz");
  await createArchive(src, ["a.apk"], out);
  await assert.rejects(
    unpackArchive({
      archivePath: out,
      dest: join(fresh("dest"), "x"),
      patterns: ["a.apk"],
      limitBytes: 10,
      workspace: WORKSPACE,
    }),
    /over the size limit/,
  );
});

test("a tar listing is stopped at its byte limit and at its time limit", async () => {
  const node = process.execPath;
  await assert.rejects(
    runLimited(node, ["-e", "process.stdout.write('x'.repeat(1e6))"], { maxBytes: 1000, timeoutMs: 10_000 }),
    /more than 1000 bytes/,
  );
  await assert.rejects(
    runLimited(node, ["-e", "setTimeout(()=>{}, 20000)"], { maxBytes: 1000, timeoutMs: 200 }),
    /took longer than/,
  );
  await assert.rejects(runLimited(node, ["-e", "process.exit(3)"], { maxBytes: 1000, timeoutMs: 5000 }), /exit code 3/);
  await assert.rejects(runLimited("no-such-command-xyz", [], { maxBytes: 1, timeoutMs: 1000 }), /could not run/);
  assert.equal(await runLimited(node, ["-e", "process.stdout.write('ok')"], { maxBytes: 100, timeoutMs: 5000 }), "ok");
});

test("unpack stops on a listing over its limit before extracting", async () => {
  const src = fresh("src");
  file(src, "a.apk", "x");
  const out = join(fresh("out"), "a.tar.gz");
  await createArchive(src, ["a.apk"], out);
  const dest = join(fresh("dest"), "x");
  await assert.rejects(
    unpackArchive({
      archivePath: out,
      dest,
      patterns: ["a.apk"],
      limitBytes: LIMIT,
      workspace: WORKSPACE,
      listing: { maxBytes: 5, timeoutMs: 5000 },
    }),
    /more than 5 bytes/,
  );
  assert.throws(() => readdirSync(dest));
});

test("paths: dest and archive must be absolute and outside the workspace, links included", async () => {
  const ws = fresh("ws");
  assert.throws(() => assertOutsideWorkspace("dest", "relative/x", ws), /absolute/);
  assert.throws(() => assertOutsideWorkspace("dest", join(ws, "x"), ws), /outside the workspace/);
  assert.throws(() => assertOutsideWorkspace("dest", ws, ws), /outside the workspace/);
  assert.throws(() => assertOutsideWorkspace("dest", join(fresh("o"), "x"), ""), /GITHUB_WORKSPACE/);
  const outside = fresh("elsewhere");
  symlinkSync(ws, join(outside, "into"));
  assert.throws(() => assertOutsideWorkspace("dest", join(outside, "into", "deep", "x"), ws), /outside the workspace/);
  assertOutsideWorkspace("dest", join(outside, "x"), ws);
  const src = fresh("src");
  file(src, "a.apk", "x");
  const out = join(fresh("out"), "a.tar.gz");
  await createArchive(src, ["a.apk"], out);
  await assert.rejects(
    unpackArchive({ archivePath: out, dest: join(ws, "x"), patterns: ["a.apk"], limitBytes: LIMIT, workspace: ws }),
    /outside the workspace/,
  );
});

test("dest must be empty or missing", () => {
  const dir = fresh("dest");
  assertEmptyOrMissing("dest", dir);
  assertEmptyOrMissing("dest", join(dir, "missing"));
  file(dir, "f", "x");
  assert.throws(() => assertEmptyOrMissing("dest", dir), /must be empty/);
  assert.throws(() => assertEmptyOrMissing("dest", join(dir, "f")), /not a directory/);
});

test("archive-path must be an existing regular file", async () => {
  const ws = fresh("ws");
  const dir = fresh("o");
  await assert.rejects(
    unpackArchive({
      archivePath: join(dir, "none"),
      dest: join(dir, "d"),
      patterns: ["a"],
      limitBytes: LIMIT,
      workspace: ws,
    }),
    /does not exist/,
  );
  symlinkSync(join(dir, "none"), join(dir, "l"));
  await assert.rejects(
    unpackArchive({
      archivePath: join(dir, "l"),
      dest: join(dir, "d"),
      patterns: ["a"],
      limitBytes: LIMIT,
      workspace: ws,
    }),
    /regular file/,
  );
});

test("unpack extracts from a private copy that is removed afterwards, success or failure", async () => {
  const leftovers = () => readdirSync(tmpdir()).filter((n) => n.startsWith("e2e-test-stack-unpack-")).length;
  const before = leftovers();
  const src = fresh("src");
  file(src, "a.apk", "x");
  const out = join(fresh("out"), "a.tar.gz");
  await createArchive(src, ["a.apk"], out);
  await unpackArchive({
    archivePath: out,
    dest: join(fresh("dest"), "x"),
    patterns: ["a.apk"],
    limitBytes: LIMIT,
    workspace: WORKSPACE,
  });
  await assert.rejects(
    unpackArchive({
      archivePath: out,
      dest: join(fresh("dest"), "y"),
      patterns: ["b.apk"],
      limitBytes: LIMIT,
      workspace: WORKSPACE,
    }),
    { name: "ActionError" },
  );
  assert.equal(leftovers(), before);
});
