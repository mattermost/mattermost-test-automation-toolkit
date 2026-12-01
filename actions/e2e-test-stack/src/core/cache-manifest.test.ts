// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { inspectTree, loadManifest, matchesPattern, parseManifest } from "./cache-manifest.ts";

const base = mkdtempSync(join(tmpdir(), "cache-manifest-test-"));
after(() => rmSync(base, { recursive: true, force: true }));
let n = 0;
const tree = (files: Record<string, string>): string => {
  const root = join(base, `t${++n}`);
  mkdirSync(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
};
const DEBUG = [
  "android/app/build/outputs/apk/debug/app-debug.apk",
  "android/app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk",
];
const LIMIT = 1 << 20;

test("a valid manifest parses to its patterns", () => {
  const m = parseManifest(
    JSON.stringify({ "ios-simulator-build": ["Mattermost-simulator-*.app.zip"], "android-debug-build": DEBUG }),
  );
  assert.deepEqual(m, { "ios-simulator-build": ["Mattermost-simulator-*.app.zip"], "android-debug-build": DEBUG });
});

test("a manifest is refused for an unknown build, a bad shape or a bad path", () => {
  const bad = [
    "not json",
    "[]",
    '{"other-build":["a"]}',
    '{"ios-simulator-build":[]}',
    '{"ios-simulator-build":"a"}',
    '{"ios-simulator-build":["a","a"]}',
    '{"ios-simulator-build":["/abs/a.zip"]}',
    '{"ios-simulator-build":["../a.zip"]}',
    '{"ios-simulator-build":["a/../b.zip"]}',
    '{"ios-simulator-build":["a//b.zip"]}',
    '{"ios-simulator-build":["./a.zip"]}',
    '{"ios-simulator-build":["a/*/b.zip"]}',
    '{"ios-simulator-build":["a-*-*.zip"]}',
    '{"ios-simulator-build":["a b.zip"]}',
    '{"ios-simulator-build":["a\\\\b.zip"]}',
    '{"ios-simulator-build":[1]}',
    '{"ios-simulator-build":[""]}',
  ];
  for (const text of bad) assert.throws(() => parseManifest(text), { name: "ActionError" }, text);
});

test("loadManifest reads a regular file, refuses a link, and needs the build's entry", () => {
  const dir = tree({ "m.json": JSON.stringify({ "android-debug-build": DEBUG }) });
  assert.deepEqual(loadManifest(join(dir, "m.json"), "android-debug-build"), DEBUG);
  assert.throws(() => loadManifest(join(dir, "m.json"), "ios-simulator-build"), /no entry for build/);
  symlinkSync(join(dir, "m.json"), join(dir, "l.json"));
  assert.throws(() => loadManifest(join(dir, "l.json"), "android-debug-build"), /regular file/);
  assert.throws(() => loadManifest(join(dir, "missing.json"), "android-debug-build"), /could not be read/);
  assert.throws(() => loadManifest("", "android-debug-build"), /manifest is required/);
});

test("a * matches one or more characters of a file name, never a /", () => {
  const p = "Mattermost-simulator-*.app.zip";
  assert.ok(matchesPattern(p, "Mattermost-simulator-x86_64.app.zip"));
  assert.ok(!matchesPattern(p, "Mattermost-simulator-.app.zip"));
  assert.ok(!matchesPattern(p, "sub/Mattermost-simulator-x.app.zip"));
  assert.ok(!matchesPattern(p, "Mattermost-simulator-a/b.app.zip"));
  assert.ok(matchesPattern("a/b/*.apk", "a/b/app.apk"));
  assert.ok(!matchesPattern("a/b/*.apk", "a/c/app.apk"));
  assert.ok(matchesPattern("a/b.apk", "a/b.apk"));
  assert.ok(!matchesPattern("a/b.apk", "a/b.apk2"));
});

test("a tree of exactly the members passes, with its size", () => {
  const root = tree({ [DEBUG[0]]: "aaa", [DEBUG[1]]: "bb" });
  const r = inspectTree(root, DEBUG, LIMIT);
  assert.deepEqual(r, { members: [...DEBUG].sort(), bytes: 5 });
});

test("a glob member matches exactly one file", () => {
  const p = ["android/app/build/outputs/apk/release/*.apk"];
  assert.deepEqual(
    inspectTree(tree({ "android/app/build/outputs/apk/release/a.apk": "x" }), p, LIMIT).members.length,
    1,
  );
  const two = tree({
    "android/app/build/outputs/apk/release/a.apk": "x",
    "android/app/build/outputs/apk/release/b.apk": "x",
  });
  assert.throws(() => inspectTree(two, p, LIMIT), /matches 2 files/);
});

test("a missing member is refused", () => {
  assert.throws(() => inspectTree(tree({ [DEBUG[0]]: "a" }), DEBUG, LIMIT), /is missing/);
  assert.throws(() => inspectTree(tree({}), DEBUG, LIMIT), /is missing/);
});

test("an extra file or an unneeded directory is refused", () => {
  const extra = tree({ [DEBUG[0]]: "a", [DEBUG[1]]: "b", "notes.txt": "c" });
  assert.throws(() => inspectTree(extra, DEBUG, LIMIT), /unexpected file/);
  const dir = tree({ [DEBUG[0]]: "a", [DEBUG[1]]: "b" });
  mkdirSync(join(dir, "android/empty"));
  assert.throws(() => inspectTree(dir, DEBUG, LIMIT), /unexpected directory/);
});

test("a member that is a symbolic link is refused", () => {
  const root = tree({ [DEBUG[0]]: "a", "other.apk": "b" });
  mkdirSync(join(root, "android/app/build/outputs/apk/androidTest/debug"), { recursive: true });
  symlinkSync(join(root, "other.apk"), join(root, DEBUG[1]));
  assert.throws(() => inspectTree(root, DEBUG, LIMIT), /symbolic link/);
});

test("a symbolic link standing for the member's directory is refused too", () => {
  const root = tree({ "real/app.apk": "a" });
  symlinkSync(join(root, "real"), join(root, "linked"));
  assert.throws(() => inspectTree(root, ["real/app.apk"], LIMIT), /symbolic link/);
});

test("a tree over the size limit is refused", () => {
  const root = tree({ [DEBUG[0]]: "aaaa", [DEBUG[1]]: "bbbb" });
  assert.throws(() => inspectTree(root, DEBUG, 7), /over the size limit/);
  assert.equal(inspectTree(root, DEBUG, 8).bytes, 8);
});

test("a root that is not a directory, or is a link, is refused", () => {
  const root = tree({ "f.zip": "a" });
  assert.throws(() => inspectTree(join(root, "f.zip"), ["f.zip"], LIMIT), /not a directory/);
  assert.throws(() => inspectTree(join(root, "nope"), ["f.zip"], LIMIT), /does not exist/);
  symlinkSync(root, join(base, `link${n}`));
  assert.throws(() => inspectTree(join(base, `link${n}`), ["f.zip"], LIMIT), /not a directory/);
});

test("a member whose name or directory starts with @ or - is refused", () => {
  for (const name of ["@a.zip", "-a.zip", "d/@a.zip", "@d/a.zip", "-d/a.zip"]) {
    const root = tree({ [name]: "x" });
    assert.throws(() => inspectTree(root, ["*"], LIMIT), /starts with @ or -/, name);
  }
  for (const pattern of ["@a.zip", "d/-a.zip", "-d/a.zip"])
    assert.throws(
      () => parseManifest(JSON.stringify({ "ios-simulator-build": [pattern] })),
      /segment starting with @ or -/,
      pattern,
    );
});
