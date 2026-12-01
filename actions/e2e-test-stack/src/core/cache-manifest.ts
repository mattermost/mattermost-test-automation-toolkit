// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { ActionError } from "./errors.ts";

/** The builds a manifest may name; kept here so the manifest has no import cycle with the inputs. */
const BUILD_NAMES: readonly string[] = ["ios-simulator-build", "android-debug-build", "android-release-build"];
const MAX_MANIFEST_BYTES = 64 << 10;
const MAX_PATTERNS = 20;
/** The most entries a tree walk visits. */
export const MAX_TREE_ENTRIES = 10_000;
const SEGMENT = /^[A-Za-z0-9._+@=,*-]{1,200}$/;

/** A manifest entry: a relative path whose last segment may hold one `*`. Throws on anything else. */
export function validatePattern(pattern: unknown): string {
  const bad = (why: string): never => {
    throw new ActionError(`manifest: ${JSON.stringify(String(pattern).slice(0, 100))} ${why}`);
  };
  if (typeof pattern !== "string" || pattern === "") return bad("is not a non-empty path");
  if (pattern.startsWith("/")) return bad("must be relative, with no leading /");
  const segments = pattern.split("/");
  if (segments.length > 12) return bad("has too many segments");
  for (const [i, s] of segments.entries()) {
    if (s === "" || s === "." || s === "..") return bad("has an empty, . or .. segment");
    if (s.startsWith("@") || s.startsWith("-")) return bad("has a segment starting with @ or -");
    if (!SEGMENT.test(s)) return bad("has a segment with characters outside A-Za-z0-9._+@=,-*");
    if (s.includes("*") && i !== segments.length - 1) return bad("may hold * only in its last segment");
  }
  if (pattern.split("*").length > 2) return bad("holds more than one *");
  return pattern;
}

/** Parses a manifest's text strictly: an object of known build names, each a list of valid patterns. */
export function parseManifest(text: string): Record<string, string[]> {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new ActionError("manifest is not valid JSON");
  }
  if (typeof data !== "object" || data === null || Array.isArray(data))
    throw new ActionError("manifest must be a JSON object of build names to lists of paths");
  const out: Record<string, string[]> = {};
  for (const [build, patterns] of Object.entries(data)) {
    if (!BUILD_NAMES.includes(build))
      throw new ActionError(`manifest names an unknown build ${JSON.stringify(build.slice(0, 50))}`);
    if (!Array.isArray(patterns) || patterns.length === 0 || patterns.length > MAX_PATTERNS)
      throw new ActionError(`manifest: ${build} must be a list of 1 to ${MAX_PATTERNS} paths`);
    const valid = patterns.map(validatePattern);
    if (new Set(valid).size !== valid.length) throw new ActionError(`manifest: ${build} lists a path twice`);
    out[build] = valid;
  }
  return out;
}

/** Reads the manifest file the caller's checkout holds and returns the build's patterns. */
export function loadManifest(path: string, build: string): string[] {
  if (!path) throw new ActionError("manifest is required: the path of the JSON file listing each build's members");
  let text: string;
  try {
    const st = lstatSync(path);
    if (!st.isFile()) throw new ActionError("manifest must be a regular file, not a link or directory");
    if (st.size > MAX_MANIFEST_BYTES) throw new ActionError("manifest is too large");
    text = readFileSync(path, "utf8");
  } catch (e) {
    if (e instanceof ActionError) throw e;
    throw new ActionError("manifest could not be read");
  }
  const patterns = parseManifest(text)[build];
  if (!patterns) throw new ActionError(`manifest has no entry for build ${build}`);
  return patterns;
}

/** Whether a relative path (with / separators) is exactly what the pattern names; its `*` is one or more non-/ characters. */
export function matchesPattern(pattern: string, path: string): boolean {
  const star = pattern.indexOf("*");
  if (star === -1) return pattern === path;
  const slash = pattern.lastIndexOf("/");
  const dir = pattern.slice(0, slash + 1);
  if (!path.startsWith(dir)) return false;
  const name = path.slice(dir.length);
  if (name.includes("/")) return false;
  const [head, tail] = pattern.slice(dir.length).split("*");
  return name.length > head.length + tail.length && name.startsWith(head) && name.endsWith(tail);
}

/** Every directory a pattern's member sits under, as "a/b" (no trailing slash). */
export function parentDirs(patterns: readonly string[]): Set<string> {
  const dirs = new Set<string>();
  for (const p of patterns) {
    const parts = p.split("/").slice(0, -1);
    for (let i = 1; i <= parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
  }
  return dirs;
}

/** Checks that each pattern was matched by exactly one of paths and every path by some pattern. Returns the sorted paths. */
export function checkMembers(patterns: readonly string[], paths: readonly string[]): string[] {
  for (const p of patterns) {
    const n = paths.filter((path) => matchesPattern(p, path)).length;
    if (n === 0) throw new ActionError(`member ${p} is missing`);
    if (n > 1) throw new ActionError(`member ${p} matches ${n} files, not exactly 1`);
  }
  const extra = paths.find((path) => !patterns.some((p) => matchesPattern(p, path)));
  if (extra !== undefined) throw new ActionError(`unexpected file ${JSON.stringify(extra.slice(0, 100))}`);
  return [...paths].sort();
}

export interface Tree {
  /** The member paths, relative with / separators, sorted. */
  members: string[];
  /** Their sizes added up. */
  bytes: number;
}

/**
 * Walks root with lstat and checks it holds exactly the manifest's members: regular files only (no link or other type),
 * each pattern matching one file, no other file and no directory that holds none, at most limitBytes in all.
 */
export function inspectTree(root: string, patterns: readonly string[], limitBytes: number): Tree {
  let st;
  try {
    st = lstatSync(root);
  } catch {
    throw new ActionError("the directory does not exist");
  }
  if (!st.isDirectory()) throw new ActionError("the path is not a directory");
  const files: string[] = [];
  const dirs: string[] = [];
  let bytes = 0;
  let seen = 0;
  const walk = (rel: string): void => {
    for (const name of readdirSync(rel ? `${root}/${rel}` : root)) {
      if (++seen > MAX_TREE_ENTRIES) throw new ActionError("the tree holds too many entries");
      const path = rel ? `${rel}/${name}` : name;
      // tar reads a leading @ as an archive to include and a leading - as an option.
      if (name.startsWith("@") || name.startsWith("-"))
        throw new ActionError(`${JSON.stringify(path.slice(0, 100))} starts with @ or -`);
      const s = lstatSync(`${root}/${path}`);
      if (s.isSymbolicLink()) throw new ActionError(`${JSON.stringify(path.slice(0, 100))} is a symbolic link`);
      if (s.isDirectory()) {
        dirs.push(path);
        walk(path);
      } else if (s.isFile()) {
        files.push(path);
        bytes += s.size;
        if (bytes > limitBytes) throw new ActionError(`the files are over the size limit of ${limitBytes} bytes`);
      } else throw new ActionError(`${JSON.stringify(path.slice(0, 100))} is not a regular file`);
    }
  };
  walk("");
  const members = checkMembers(patterns, files);
  const needed = new Set<string>();
  for (const f of members) {
    const parts = f.split("/").slice(0, -1);
    for (let i = 1; i <= parts.length; i++) needed.add(parts.slice(0, i).join("/"));
  }
  const stray = dirs.find((d) => !needed.has(d));
  if (stray !== undefined) throw new ActionError(`unexpected directory ${JSON.stringify(stray.slice(0, 100))}`);
  return { members, bytes };
}
