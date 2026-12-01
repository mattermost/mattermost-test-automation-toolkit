// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  constants,
  copyFileSync,
  createReadStream,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { inspectTree, matchesPattern, parentDirs } from "./cache-manifest.ts";
import { ActionError } from "./errors.ts";

/** The most of a tar listing read, and the longest a tar run may take. */
export const LISTING_MAX_BYTES = 4 << 20;
export const LISTING_TIMEOUT_MS = 60_000;
export const ARCHIVE_TIMEOUT_MS = 600_000;

export interface Limits {
  /** Output beyond this stops the process and fails. */
  maxBytes: number;
  timeoutMs: number;
}

/**
 * Runs a command with an argument array (never a shell), reading at most maxBytes of its stdout and waiting at most
 * timeoutMs; either limit kills it. Resolves to its stdout when it exits 0.
 */
export function runLimited(command: string, args: readonly string[], limits: Limits): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, [...args], {
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      // No credentials or tokens reach tar; COPYFILE_DISABLE keeps macOS from adding AppleDouble entries.
      env: { PATH: process.env.PATH ?? "", LC_ALL: "C", COPYFILE_DISABLE: "1" },
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let stderr = "";
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill("SIGKILL");
      fn();
    };
    const timer = setTimeout(
      () => finish(() => reject(new ActionError(`${command} took longer than ${limits.timeoutMs / 1000} s`))),
      limits.timeoutMs,
    );
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > limits.maxBytes) {
        child.stdout.destroy();
        finish(() => reject(new ActionError(`${command} wrote more than ${limits.maxBytes} bytes of output`)));
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 300) stderr += chunk.toString("utf8", 0, 300);
    });
    child.on("error", (e) => finish(() => reject(new ActionError(`${command} could not run: ${e.message}`))));
    child.on("close", (code) =>
      finish(() => {
        if (code === 0) resolvePromise(Buffer.concat(chunks).toString("utf8"));
        else
          reject(new ActionError(`${command} failed with exit code ${code}: ${stderr.split("\n")[0].slice(0, 200)}`));
      }),
    );
  });
}

/** Builds the .tar.gz of exactly the member paths, in sorted order, relative to root. */
export async function createArchive(root: string, members: readonly string[], out: string): Promise<void> {
  await runLimited("tar", ["-czf", out, "-C", root, "--", ...[...members].sort()], {
    maxBytes: 1 << 20,
    timeoutMs: ARCHIVE_TIMEOUT_MS,
  });
}

/** SHA-256 of a file, base64, as S3's ChecksumSHA256 takes it. */
export async function sha256Base64(path: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return hash.digest("base64");
}

/** Checks the archive inflates to no more than a tar stream holding limitBytes of files plus headers, within timeoutMs. */
export async function checkUncompressed(
  path: string,
  limitBytes: number,
  entries: number,
  timeoutMs = LISTING_TIMEOUT_MS,
): Promise<void> {
  // Each entry adds a 512-byte header and up to 512 bytes of padding; the stream ends with 10 KiB of blocking.
  const allowed = limitBytes + entries * 1024 + 20 * 1024;
  let total = 0;
  const count = new Writable({
    write(chunk: Buffer, _enc, cb) {
      total += chunk.length;
      cb(total > allowed ? new ActionError("the archive inflates beyond the size limit") : null);
    },
  });
  try {
    await pipeline(createReadStream(path), createGunzip(), count, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    if (e instanceof ActionError) throw e;
    if ((e as Error)?.name === "TimeoutError" || (e as Error)?.name === "AbortError")
      throw new ActionError("checking the archive's size took too long");
    throw new ActionError("the archive is not a valid gzip stream");
  }
}

/** A name as tar lists it, checked and with a directory's trailing slash dropped. */
function safeName(raw: string, isDir: boolean): string {
  const name = isDir && raw.endsWith("/") ? raw.slice(0, -1) : raw;
  const shown = JSON.stringify(raw.slice(0, 100));
  // eslint-disable-next-line no-control-regex -- control characters in a name are refused on purpose
  if (name === "" || /[\u0000-\u001f\u007f\\]/.test(name))
    throw new ActionError(`archive entry ${shown} has an unsafe name`);
  if (name.startsWith("/")) throw new ActionError(`archive entry ${shown} is an absolute path`);
  for (const segment of name.split("/")) {
    if (segment === "..") throw new ActionError(`archive entry ${shown} has a .. segment`);
    if (segment === "" || segment === ".") throw new ActionError(`archive entry ${shown} has an empty or . segment`);
  }
  return name;
}

/**
 * Validates `tar -tzvf` and `tar -tzf` output before anything is extracted: no more entries than the manifest's members
 * and their directories, each a regular file or a directory (a link or device is refused), a safe relative name,
 * no duplicate, and every file exactly one of the patterns, each pattern once. Returns the member paths.
 */
export function validateListing(verbose: string, names: string, patterns: readonly string[]): string[] {
  const nameLines = names.split("\n");
  if (nameLines.at(-1) === "") nameLines.pop();
  const typeLines = verbose.split("\n");
  if (typeLines.at(-1) === "") typeLines.pop();
  const dirs = parentDirs(patterns);
  const max = patterns.length + dirs.size;
  if (nameLines.length > max)
    throw new ActionError(`the archive holds ${nameLines.length} entries; at most ${max} are expected`);
  if (typeLines.length !== nameLines.length) throw new ActionError("the archive's two listings disagree");
  const seen = new Set<string>();
  const files: string[] = [];
  for (const [i, raw] of nameLines.entries()) {
    const line = typeLines[i];
    const type = line[0];
    if (line.includes(" -> ") || line.includes(" link to ") || (type !== "-" && type !== "d"))
      throw new ActionError(`archive entry ${JSON.stringify(raw.slice(0, 100))} is not a regular file or directory`);
    const isDir = type === "d";
    const name = safeName(raw, isDir);
    if (seen.has(name)) throw new ActionError(`archive entry ${JSON.stringify(name.slice(0, 100))} appears twice`);
    seen.add(name);
    if (isDir) {
      if (!dirs.has(name))
        throw new ActionError(`archive directory ${JSON.stringify(name.slice(0, 100))} is not one the manifest needs`);
    } else {
      if (raw.endsWith("/")) throw new ActionError("a file entry ends with /");
      if (!patterns.some((p) => matchesPattern(p, name)))
        throw new ActionError(`archive file ${JSON.stringify(name.slice(0, 100))} is not a member of the manifest`);
      files.push(name);
    }
  }
  for (const p of patterns) {
    const n = files.filter((f) => matchesPattern(p, f)).length;
    if (n !== 1) throw new ActionError(`archive holds ${n} files for member ${p}, not exactly 1`);
  }
  return files.sort();
}

/** The real path of path, or of its deepest existing ancestor with the rest appended: symlinks cannot hide where it is. */
export function realResolve(path: string): string {
  const full = resolve(path);
  let existing = full;
  const rest: string[] = [];
  for (;;) {
    try {
      lstatSync(existing);
      break;
    } catch {
      const parent = dirname(existing);
      if (parent === existing) break;
      rest.unshift(existing.slice(parent.length + 1));
      existing = parent;
    }
  }
  let real = existing;
  try {
    real = realpathSync(existing);
  } catch {
    // Nothing of it exists: the resolved path stands.
  }
  return join(real, ...rest);
}

/** Whether child is parent or below it, by real path. */
export function isInside(child: string, parent: string): boolean {
  const rel = relative(realResolve(parent), realResolve(child));
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

/** Refuses a path that is relative, or inside the workspace; an unset workspace refuses too. */
export function assertOutsideWorkspace(name: string, path: string, workspace: string): void {
  if (!isAbsolute(path)) throw new ActionError(`${name} must be an absolute path`);
  if (!workspace) throw new ActionError("GITHUB_WORKSPACE must be set, as it is in a GitHub Actions job");
  if (isInside(path, workspace)) throw new ActionError(`${name} must be outside the workspace`);
}

/** Refuses a directory that exists and is not empty, or is not a plain directory. */
export function assertEmptyOrMissing(name: string, path: string): void {
  let st;
  try {
    st = lstatSync(path);
  } catch {
    return;
  }
  if (!st.isDirectory()) throw new ActionError(`${name} exists and is not a directory`);
  if (readdirSync(path).length > 0) throw new ActionError(`${name} must be empty`);
}

export interface UnpackOptions {
  archivePath: string;
  dest: string;
  patterns: readonly string[];
  limitBytes: number;
  /** Where the job's checkout is; archive and dest must be outside it. */
  workspace: string;
  listing?: Limits;
}

/**
 * Validates then extracts the archive into dest. Calls no AWS service. The archive is checked as a file, its inflated
 * size, then both listings, before tar extracts; the result is checked again against the manifest, since the file could
 * have changed between. Returns the member paths.
 */
export async function unpackArchive(o: UnpackOptions): Promise<string[]> {
  assertOutsideWorkspace("archive-path", o.archivePath, o.workspace);
  assertOutsideWorkspace("dest", o.dest, o.workspace);
  let st;
  try {
    st = lstatSync(o.archivePath);
  } catch {
    throw new ActionError("archive-path does not exist");
  }
  if (!st.isFile()) throw new ActionError("archive-path must be a regular file");
  if (st.size > o.limitBytes) throw new ActionError("the archive is over the size limit");
  assertEmptyOrMissing("dest", o.dest);

  // Everything after this reads a private copy (a 0700 directory, a 0600 file), so the archive cannot change between the
  // checks and the extraction.
  const priv = mkdtempSync(join(tmpdir(), "e2e-test-stack-unpack-"));
  const copy = join(priv, "archive.tar.gz");
  try {
    copyFileSync(o.archivePath, copy, constants.COPYFILE_EXCL);
    chmodSync(copy, 0o600);
    const limits = o.listing ?? { maxBytes: LISTING_MAX_BYTES, timeoutMs: LISTING_TIMEOUT_MS };
    const [verbose, names] = await Promise.all([
      runLimited("tar", ["-tzvf", copy], limits),
      runLimited("tar", ["-tzf", copy], limits),
    ]);
    const members = validateListing(verbose, names, o.patterns);
    await checkUncompressed(copy, o.limitBytes, members.length + parentDirs(o.patterns).size, limits.timeoutMs);

    mkdirSync(o.dest, { recursive: true, mode: 0o700 });
    try {
      await runLimited("tar", ["-xzf", copy, "-C", o.dest, "--no-same-owner", "--no-same-permissions"], {
        maxBytes: 1 << 20,
        timeoutMs: ARCHIVE_TIMEOUT_MS,
      });
      return inspectTree(o.dest, o.patterns, o.limitBytes).members;
    } catch (e) {
      for (const entry of readdirSync(o.dest)) rmSync(join(o.dest, entry), { recursive: true, force: true });
      throw e;
    }
  } finally {
    rmSync(priv, { recursive: true, force: true });
  }
}
