// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.
import assert from "node:assert/strict";
import {
  existsSync,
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
import { Readable } from "node:stream";
import { after, test } from "node:test";
import { GetObjectCommand, ListObjectsV2Command, PutObjectCommand } from "@aws-sdk/client-s3";
import { cacheWith, CACHE_OUTPUTS } from "./cache.ts";
import type { CacheDeps } from "./cache.ts";
import { createArchive } from "./core/cache-archive.ts";
import { cacheKey } from "./core/cache-inputs.ts";
import type { S3Send } from "./core/cache-s3.ts";
import { ACTIONS } from "./run.ts";

const base = mkdtempSync(join(tmpdir(), "cache-test-"));
after(() => rmSync(base, { recursive: true, force: true }));
let n = 0;
const fresh = (name: string): string => {
  const dir = join(base, `${name}${++n}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const put = (root: string, path: string, text: string): void => {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), text);
};
const readOutputs = (path: string): Record<string, string> => {
  const out: Record<string, string> = {};
  const lines = existsSync(path) ? readFileSync(path, "utf8").split("\n") : [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^([\w-]+)<<(.+)$/.exec(lines[i]);
    if (!m) continue;
    const value: string[] = [];
    while (++i < lines.length && lines[i] !== m[2]) value.push(lines[i]);
    out[m[1]] = value.join("\n");
  }
  return out;
};

const WORKSPACE = fresh("workspace");
const FP = "ab".repeat(32);
const SHA = "c".repeat(40);
const REPO = "mattermost/mattermost-mobile";
const BUILD = "ios-simulator-build";
const manifestPath = join(fresh("manifest"), "manifest.json");
writeFileSync(
  manifestPath,
  JSON.stringify({
    "ios-simulator-build": ["Mattermost-simulator-*.app.zip"],
    "android-debug-build": ["a/app-debug.apk", "a/app-debug-androidTest.apk"],
  }),
);

const baseEnv = (mode: string, outputs: string, over: Record<string, string> = {}): Record<string, string> => ({
  STACK_MODE: mode,
  STACK_CALLER_KEY: "mobile",
  STACK_BUILD: BUILD,
  STACK_FINGERPRINT: FP,
  STACK_BUCKET: "my-cache-bucket",
  STACK_ROLE_ARN: "arn:aws:iam::111111111111:role/e2e-test-stack-cache-mobile",
  STACK_SHA: SHA,
  STACK_MANIFEST: manifestPath,
  STACK_GITHUB_TOKEN: "gh-token-value",
  GITHUB_RUN_ID: "42",
  GITHUB_WORKSPACE: WORKSPACE,
  GITHUB_OUTPUT: outputs,
  GITHUB_REPOSITORY: REPO,
  GITHUB_REPOSITORY_ID: "100",
  GITHUB_SHA: SHA,
  GITHUB_EVENT_NAME: "push",
  GITHUB_REF_NAME: "main",
  GITHUB_REF_TYPE: "branch",
  ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.example/?a=1",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
  ...over,
});

/** Everything the action may call, recorded; each part can be made to fail. */
const harness = (opts: { s3?: (command: unknown) => unknown; github?: Record<string, unknown> } = {}) => {
  const log: string[] = [];
  const commands: unknown[] = [];
  const calls = { fetch: 0, sts: 0, s3: 0, github: [] as string[] };
  const deps: Partial<CacheDeps> = {
    log: (m) => log.push(m),
    sleep: async () => {},
    fetch: async () => {
      calls.fetch++;
      return new Response(JSON.stringify({ value: "oidc-id-token" }));
    },
    sts: () => ({
      send: async () => {
        calls.sts++;
        return {
          Credentials: {
            AccessKeyId: "AKIAFAKEKEY",
            SecretAccessKey: "fake-secret-key",
            SessionToken: "fake-session-token",
          },
        };
      },
    }),
    s3: () => {
      calls.s3++;
      return {
        send: async (command: unknown) => {
          commands.push(command);
          return (opts.s3 ?? (() => ({})))(command);
        },
      } as unknown as S3Send;
    },
    github: () => async (path: string) => {
      calls.github.push(path);
      if (!opts.github || !(path in opts.github)) throw new Error(`GitHub GET ${path}: 404`);
      return opts.github[path];
    },
  };
  return { deps, log, commands, calls };
};
/** GitHub answers for a push to the default branch. */
const onMain = {
  [`/repos/${REPO}`]: { default_branch: "main" },
  [`/repos/${REPO}/compare/main...${SHA}`]: { status: "identical" },
};
/** GitHub answers for a pull request's commit. */
const onPr = {
  [`/repos/${REPO}`]: { default_branch: "main" },
  [`/repos/${REPO}/pulls/7`]: {
    state: "open",
    base: { ref: "main", repo: { id: 1 } },
    head: { sha: SHA, repo: { id: 1 } },
  },
};
const outFile = (): string => join(fresh("gh"), "output");
const listed = (commands: unknown[]): string[] =>
  commands.filter((c): c is ListObjectsV2Command => c instanceof ListObjectsV2Command).map((c) => c.input.Prefix ?? "");
const keyOf = (caller: string, scope: string): string => cacheKey(caller, scope, BUILD, FP);
const awsError = (name: string, status: number) =>
  Object.assign(new Error(`${name} message`), { name, $metadata: { httpStatusCode: status } });

test("the bundle runs the cache action by name", () => {
  assert.equal(typeof ACTIONS.cache, "function");
});

test("a mode that is not one of the four fails before anything is called", async () => {
  const h = harness();
  await assert.rejects(
    cacheWith(h.deps)(baseEnv("delete", outFile())),
    /mode must be one of lookup, save, download, unpack/,
  );
  assert.equal(h.calls.fetch + h.calls.sts + h.calls.s3, 0);
});

test("an invalid input fails the step before the token, the role or S3 is touched", async () => {
  const h = harness({ github: onMain });
  await assert.rejects(cacheWith(h.deps)(baseEnv("lookup", outFile(), { STACK_FINGERPRINT: "nope" })), /fingerprint/);
  await assert.rejects(
    cacheWith(h.deps)(baseEnv("save", outFile(), { STACK_SHA: "nope", STACK_FILES_DIR: WORKSPACE })),
    /sha/,
  );
  assert.equal(h.calls.fetch + h.calls.sts + h.calls.s3 + h.calls.github.length, 0);
});

test("lookup searches each read-main-from caller's main scope in order, then the run's own scope", async () => {
  const h = harness({ github: onPr, s3: () => ({ Contents: [] }) });
  const out = outFile();
  await cacheWith(h.deps)(
    baseEnv("lookup", out, {
      STACK_READ_MAIN_FROM: "desktop,mobile",
      STACK_PR: "7",
      GITHUB_EVENT_NAME: "workflow_dispatch",
    }),
  );
  assert.deepEqual(listed(h.commands), [keyOf("desktop", "main"), keyOf("mobile", "main"), keyOf("mobile", "pr-7")]);
  const o = readOutputs(out);
  assert.equal(o.hit, "false");
  assert.equal(o.key, "");
});

test("lookup stops at the first hit and reports the key, caller, scope, size and etag", async () => {
  const hit = keyOf("desktop", "main");
  const h = harness({
    github: onPr,
    s3: (c) => ({
      Contents: (c as ListObjectsV2Command).input.Prefix === hit ? [{ Key: hit, Size: 1234, ETag: '"etag1"' }] : [],
    }),
  });
  const out = outFile();
  await cacheWith(h.deps)(baseEnv("lookup", out, { STACK_READ_MAIN_FROM: "desktop,mobile", STACK_PR: "7" }));
  assert.deepEqual(listed(h.commands), [hit]);
  assert.deepEqual(readOutputs(out), {
    hit: "true",
    key: hit,
    caller: "desktop",
    scope: "main",
    size: "1234",
    etag: '"etag1"',
  });
});

test("lookup finds an entry in the run's own scope when no main scope has one", async () => {
  const mine = keyOf("mobile", "pr-7");
  const h = harness({
    github: onPr,
    s3: (c) => ({
      Contents: (c as ListObjectsV2Command).input.Prefix === mine ? [{ Key: mine, Size: 5, ETag: '"e"' }] : [],
    }),
  });
  const out = outFile();
  await cacheWith(h.deps)(baseEnv("lookup", out, { STACK_PR: "7" }));
  assert.deepEqual(listed(h.commands), [keyOf("mobile", "main"), mine]);
  assert.equal(readOutputs(out).scope, "pr-7");
});

test("lookup of a fork's pull request reads only the shared main scopes", async () => {
  const dir = fresh("event");
  const event = join(dir, "event.json");
  writeFileSync(
    event,
    JSON.stringify({
      pull_request: { number: 7, head: { ref: "main", repo: { id: 999 } }, base: { repo: { id: 100 } } },
    }),
  );
  const h = harness({ github: onPr, s3: () => ({}) });
  await cacheWith(h.deps)(
    baseEnv("lookup", outFile(), {
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: event,
      GITHUB_REF_NAME: "7/merge",
      STACK_READ_MAIN_FROM: "mobile,desktop",
    }),
  );
  assert.deepEqual(listed(h.commands), [keyOf("mobile", "main"), keyOf("desktop", "main")]);
  assert.deepEqual(h.calls.github, []);
});

test("lookup with GitHub unreachable reads the main scopes and does not fail", async () => {
  const h = harness({ s3: () => ({}) });
  await cacheWith(h.deps)(baseEnv("lookup", outFile()));
  assert.deepEqual(listed(h.commands), [keyOf("mobile", "main")]);
});

test("an S3 error on a lookup fails the step, and a permission error is named", async () => {
  const h = harness({
    github: onMain,
    s3: () => {
      throw awsError("AccessDenied", 403);
    },
  });
  const out = outFile();
  await assert.rejects(cacheWith(h.deps)(baseEnv("lookup", out)), /AccessDenied/);
  assert.equal(readOutputs(out).hit, "false");
});

test("the role is assumed with the OIDC token and the credentials are masked", async () => {
  const h = harness({ github: onMain, s3: () => ({}) });
  await cacheWith(h.deps)(baseEnv("lookup", outFile()));
  assert.equal(h.calls.sts, 1);
  for (const secret of ["oidc-id-token", "AKIAFAKEKEY", "fake-secret-key", "fake-session-token"])
    assert.ok(h.log.includes(`::add-mask::${secret}`), secret);
  assert.ok(!h.log.join("\n").includes("gh-token-value"));
});

test("a job without id-token: write fails lookup with that message", async () => {
  const h = harness({ github: onMain });
  await assert.rejects(
    cacheWith(h.deps)(baseEnv("lookup", outFile(), { ACTIONS_ID_TOKEN_REQUEST_URL: "" })),
    /id-token: write/,
  );
});

const stage = (files: Record<string, string>): string => {
  const root = fresh("files");
  for (const [p, t] of Object.entries(files)) put(root, p, t);
  return root;
};
const saveEnv = (out: string, root: string, over: Record<string, string> = {}) =>
  baseEnv("save", out, { STACK_FILES_DIR: root, ...over });

test("save uploads one archive with If-None-Match * and reports saved, key, scope and size", async () => {
  const h = harness({ github: onMain });
  const out = outFile();
  const root = stage({ "Mattermost-simulator-arm64.app.zip": "zip-bytes" });
  let tempDir = "";
  await cacheWith({ ...h.deps, tempDir: () => (tempDir = fresh("tmp")) })(saveEnv(out, root));
  const o = readOutputs(out);
  assert.equal(o.saved, "true");
  assert.equal(o.reason, "");
  assert.equal(o.key, keyOf("mobile", "main"));
  assert.equal(o.scope, "main");
  assert.ok(Number(o.size) > 0);
  const puts = h.commands.filter((c): c is PutObjectCommand => c instanceof PutObjectCommand);
  assert.equal(puts.length, 1);
  assert.equal(puts[0].input.IfNoneMatch, "*");
  assert.equal(puts[0].input.ExpectedBucketOwner, "111111111111");
  assert.equal(puts[0].input.ContentLength, Number(o.size));
  assert.match(String(puts[0].input.ChecksumSHA256), /^[A-Za-z0-9+/]{43}=$/);
  assert.equal(existsSync(tempDir), false, "the temporary archive is removed");
});

test("save treats a 412 as success: the key exists", async () => {
  const h = harness({
    github: onMain,
    s3: () => {
      throw awsError("PreconditionFailed", 412);
    },
  });
  const out = outFile();
  await cacheWith(h.deps)(saveEnv(out, stage({ "Mattermost-simulator-arm64.app.zip": "x" })));
  const o = readOutputs(out);
  assert.equal(o.saved, "false");
  assert.equal(o.reason, "exists");
  assert.ok(!h.log.some((l) => l.startsWith("::warning::")));
});

test("save does not fail the step on any other S3 error: it warns and reports saved=false", async () => {
  const h = harness({
    github: onMain,
    s3: () => {
      throw awsError("AccessDenied", 403);
    },
  });
  const out = outFile();
  await cacheWith(h.deps)(saveEnv(out, stage({ "Mattermost-simulator-arm64.app.zip": "x" })));
  const o = readOutputs(out);
  assert.equal(o.saved, "false");
  assert.match(o.reason, /AccessDenied/);
  assert.equal(o.key, keyOf("mobile", "main"));
  assert.ok(h.log.some((l) => l.startsWith("::warning::e2e-test-stack: cache not saved: AccessDenied")));
});

test("save does not fail the step when the role cannot be assumed or the token cannot be requested", async () => {
  const h = harness({ github: onMain });
  const out = outFile();
  await cacheWith(h.deps)(
    saveEnv(out, stage({ "Mattermost-simulator-arm64.app.zip": "x" }), { ACTIONS_ID_TOKEN_REQUEST_URL: "" }),
  );
  assert.equal(readOutputs(out).saved, "false");
  assert.match(readOutputs(out).reason, /id-token: write/);
});

test("save of a fork's run is refused with reason fork, and calls neither AWS nor the token endpoint", async () => {
  const dir = fresh("event");
  const event = join(dir, "event.json");
  writeFileSync(
    event,
    JSON.stringify({ workflow_run: { event: "pull_request", head_repository: { id: 999 }, head_branch: "main" } }),
  );
  const h = harness({ github: onMain });
  const out = outFile();
  await cacheWith(h.deps)(
    saveEnv(out, stage({ "Mattermost-simulator-arm64.app.zip": "x" }), {
      GITHUB_EVENT_NAME: "workflow_run",
      GITHUB_EVENT_PATH: event,
    }),
  );
  assert.equal(readOutputs(out).saved, "false");
  assert.equal(readOutputs(out).reason, "fork");
  assert.equal(h.calls.fetch + h.calls.sts + h.calls.s3, 0);
});

test("save with a commit on no writable scope is refused and calls no AWS service", async () => {
  const h = harness({
    github: {
      [`/repos/${REPO}`]: { default_branch: "main" },
      [`/repos/${REPO}/compare/main...${SHA}`]: { status: "ahead" },
    },
  });
  const out = outFile();
  await cacheWith(h.deps)(
    saveEnv(out, stage({ "Mattermost-simulator-arm64.app.zip": "x" }), { GITHUB_REF_NAME: "release/1" }),
  );
  assert.equal(readOutputs(out).saved, "false");
  assert.match(readOutputs(out).reason, /^no-scope:/);
  assert.equal(h.calls.sts + h.calls.s3, 0);
});

test("save reports a manifest violation as saved=false with that reason, never calling AWS", async () => {
  const cases: [string, Record<string, string>, RegExp][] = [
    ["a missing member", {}, /manifest: member Mattermost-simulator-\*\.app\.zip is missing/],
    ["an extra file", { "Mattermost-simulator-a.app.zip": "x", "extra.txt": "y" }, /manifest: unexpected file/],
    [
      "two matching files",
      { "Mattermost-simulator-a.app.zip": "x", "Mattermost-simulator-b.app.zip": "y" },
      /matches 2 files/,
    ],
  ];
  for (const [name, files, reason] of cases) {
    const h = harness({ github: onMain });
    const out = outFile();
    await cacheWith(h.deps)(saveEnv(out, stage(files)));
    assert.equal(readOutputs(out).saved, "false", name);
    assert.match(readOutputs(out).reason, reason, name);
    assert.equal(h.calls.sts + h.calls.s3, 0, name);
  }
});

test("save refuses a symlink member and an oversize tree without failing the step", async () => {
  const h = harness({ github: onMain });
  const link = stage({ "target.zip": "x" });
  symlinkSync(join(link, "target.zip"), join(link, "Mattermost-simulator-a.app.zip"));
  rmSync(join(link, "target.zip"));
  const out = outFile();
  await cacheWith(h.deps)(saveEnv(out, link));
  assert.match(readOutputs(out).reason, /symbolic link/);

  const big = stage({ "Mattermost-simulator-a.app.zip": "x".repeat(1024 * 1024 + 1) });
  const out2 = outFile();
  await cacheWith(h.deps)(saveEnv(out2, big, { STACK_SIZE_LIMIT_MB: "1" }));
  assert.equal(readOutputs(out2).saved, "false");
  assert.match(readOutputs(out2).reason, /size limit/);
  assert.equal(h.calls.s3, 0);
});

test("save lays out the members of an android build exactly as the manifest paths", async () => {
  const h = harness({ github: onMain });
  const out = outFile();
  const root = stage({ "a/app-debug.apk": "d", "a/app-debug-androidTest.apk": "t" });
  const keepDir = fresh("keep");
  await cacheWith({ ...h.deps, tempDir: () => keepDir })(saveEnv(out, root, { STACK_BUILD: "android-debug-build" }));
  assert.equal(readOutputs(out).saved, "true");
  assert.equal(readOutputs(out).key, cacheKey("mobile", "main", "android-debug-build", FP));
});

const downloadEnv = (out: string, over: Record<string, string> = {}) =>
  baseEnv("download", out, {
    STACK_KEY: keyOf("mobile", "main"),
    STACK_ETAG: '"' + "a".repeat(32) + '"',
    STACK_SIZE: "5",
    STACK_ARCHIVE_PATH: join(fresh("dl"), "cache.tar.gz"),
    ...over,
  });

test("download gets the object with If-Match on lookup's etag and writes it outside the workspace", async () => {
  const h = harness({ s3: () => ({ Body: Readable.from([Buffer.from("hello")]), ContentLength: 5 }) });
  const out = outFile();
  const env = downloadEnv(out);
  await cacheWith(h.deps)(env);
  const get = h.commands[0] as GetObjectCommand;
  assert.ok(get instanceof GetObjectCommand);
  assert.equal(get.input.IfMatch, '"' + "a".repeat(32) + '"');
  assert.equal(get.input.ExpectedBucketOwner, "111111111111");
  assert.equal(readFileSync(env.STACK_ARCHIVE_PATH, "utf8"), "hello");
  assert.deepEqual(readOutputs(out), { archive_path: env.STACK_ARCHIVE_PATH, key: keyOf("mobile", "main"), size: "5" });
});

test("download refuses an archive-path inside the workspace before any AWS call", async () => {
  const h = harness();
  await assert.rejects(
    cacheWith(h.deps)(downloadEnv(outFile(), { STACK_ARCHIVE_PATH: join(WORKSPACE, "cache.tar.gz") })),
    /outside the workspace/,
  );
  assert.equal(h.calls.fetch + h.calls.sts + h.calls.s3, 0);
});

test("download over the size limit fails the step, and so does a changed object", async () => {
  const h = harness({ s3: () => ({ Body: Readable.from([Buffer.from("x")]), ContentLength: 1 }) });
  await assert.rejects(
    cacheWith(h.deps)(downloadEnv(outFile(), { STACK_SIZE: String(2 * 1024 * 1024), STACK_SIZE_LIMIT_MB: "1" })),
    /over the size limit/,
  );
  const changed = harness({
    s3: () => {
      throw awsError("PreconditionFailed", 412);
    },
  });
  await assert.rejects(cacheWith(changed.deps)(downloadEnv(outFile())), /PreconditionFailed/);
});

test("unpack extracts a validated archive and calls nothing in AWS, not even the token endpoint or GitHub", async () => {
  const src = stage({ "Mattermost-simulator-arm64.app.zip": "zip" });
  const archive = join(fresh("arch"), "a.tar.gz");
  await createArchive(src, ["Mattermost-simulator-arm64.app.zip"], archive);
  const h = harness();
  const out = outFile();
  const dest = join(fresh("dest"), "build");
  // No AWS credentials or OIDC variables are present, and every dependency that could reach out would be counted.
  const env = baseEnv("unpack", out, { STACK_ARCHIVE_PATH: archive, STACK_DEST: dest });
  for (const k of [
    "ACTIONS_ID_TOKEN_REQUEST_URL",
    "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
    "STACK_ROLE_ARN",
    "STACK_BUCKET",
    "STACK_GITHUB_TOKEN",
  ])
    delete env[k];
  await cacheWith(h.deps)(env);
  assert.deepEqual(h.calls, { fetch: 0, sts: 0, s3: 0, github: [] });
  assert.deepEqual(readdirSync(dest), ["Mattermost-simulator-arm64.app.zip"]);
  const o = readOutputs(out);
  assert.equal(o.path, dest);
  assert.deepEqual(JSON.parse(o.files), [join(dest, "Mattermost-simulator-arm64.app.zip")]);
});

test("unpack refuses an archive with a member the manifest does not list, leaving dest empty", async () => {
  const src = stage({ "Mattermost-simulator-a.app.zip": "x", "evil.sh": "y" });
  const archive = join(fresh("arch"), "a.tar.gz");
  await createArchive(src, ["Mattermost-simulator-a.app.zip", "evil.sh"], archive);
  const dest = join(fresh("dest"), "build");
  await assert.rejects(
    cacheWith(harness().deps)(baseEnv("unpack", outFile(), { STACK_ARCHIVE_PATH: archive, STACK_DEST: dest })),
    /entries; at most|not a member/,
  );
  assert.equal(existsSync(dest), false);
});

test("unpack refuses a dest inside the workspace or one that is not empty", async () => {
  const archive = join(fresh("arch"), "a.tar.gz");
  const src = stage({ "Mattermost-simulator-a.app.zip": "x" });
  await createArchive(src, ["Mattermost-simulator-a.app.zip"], archive);
  await assert.rejects(
    cacheWith(harness().deps)(
      baseEnv("unpack", outFile(), { STACK_ARCHIVE_PATH: archive, STACK_DEST: join(WORKSPACE, "build") }),
    ),
    /outside the workspace/,
  );
  const busy = fresh("busy");
  put(busy, "f", "x");
  await assert.rejects(
    cacheWith(harness().deps)(baseEnv("unpack", outFile(), { STACK_ARCHIVE_PATH: archive, STACK_DEST: busy })),
    /must be empty/,
  );
  assert.deepEqual(readdirSync(busy), ["f"]);
});

test("every output the action writes is one action.yml may read", () => {
  assert.deepEqual([...CACHE_OUTPUTS].sort(), [
    "archive_path",
    "caller",
    "etag",
    "files",
    "hit",
    "key",
    "path",
    "reason",
    "saved",
    "scope",
    "size",
  ]);
});

test("unpack never reads the GitHub token, whatever the environment holds", async () => {
  const src = stage({ "Mattermost-simulator-arm64.app.zip": "zip" });
  const archive = join(fresh("arch"), "a.tar.gz");
  await createArchive(src, ["Mattermost-simulator-arm64.app.zip"], archive);
  const env = baseEnv("unpack", outFile(), {
    STACK_ARCHIVE_PATH: archive,
    STACK_DEST: join(fresh("dest"), "build"),
    GH_TOKEN: "gh-secret",
  });
  const read: string[] = [];
  const watched = new Proxy(env, {
    get(target, key) {
      if (typeof key === "string") read.push(key);
      return target[key as string];
    },
  });
  await cacheWith(harness().deps)(watched);
  assert.ok(!read.includes("STACK_GITHUB_TOKEN"));
  assert.ok(!read.includes("GH_TOKEN"));
});

test("a build of a commit that is not this push's is not saved", async () => {
  const h = harness({ github: onMain });
  const out = outFile();
  await cacheWith(h.deps)(
    saveEnv(out, stage({ "Mattermost-simulator-arm64.app.zip": "x" }), { GITHUB_SHA: "d".repeat(40) }),
  );
  assert.equal(readOutputs(out).saved, "false");
  assert.match(readOutputs(out).reason, /not this run's commit/);
  assert.equal(h.calls.s3, 0);
});

test("save reports a member name starting with @ or - as saved=false", async () => {
  const h = harness({ github: onMain });
  const out = outFile();
  await cacheWith(h.deps)(saveEnv(out, stage({ "@Mattermost-simulator-a.app.zip": "x" })));
  assert.equal(readOutputs(out).saved, "false");
  assert.equal(h.calls.s3, 0);
});

test("save reports a 409 from a concurrent upload as exists, without a warning", async () => {
  const h = harness({
    github: onMain,
    s3: () => {
      throw awsError("ConditionalRequestConflict", 409);
    },
  });
  const out = outFile();
  await cacheWith(h.deps)(saveEnv(out, stage({ "Mattermost-simulator-arm64.app.zip": "x" })));
  assert.equal(readOutputs(out).reason, "exists");
  assert.ok(!h.log.some((l) => l.startsWith("::warning::")));
});
