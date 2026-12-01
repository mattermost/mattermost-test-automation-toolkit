// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, symlinkSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { after, test } from "node:test";
import { GetObjectCommand, ListObjectsV2Command, PutObjectCommand } from "@aws-sdk/client-s3";
import { findKey, getArchive, isPreconditionFailed, putArchive } from "./cache-s3.ts";
import type { S3Send } from "./cache-s3.ts";

const dir = mkdtempSync(join(tmpdir(), "cache-s3-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));

type Handler = (command: unknown) => unknown;
/** An S3 client that records every command and answers with the handler. */
const fake = (handler: Handler) => {
  const commands: unknown[] = [];
  const s3 = {
    send: async (command: unknown) => {
      commands.push(command);
      return handler(command);
    },
  } as unknown as S3Send;
  return { s3, commands };
};
const awsError = (name: string, status: number) =>
  Object.assign(new Error(`${name} message`), { name, $metadata: { httpStatusCode: status } });
const KEY = "mobile/main/ios-simulator-build/" + "a".repeat(64) + ".tar.gz";

test("findKey lists with the exact key as the prefix and the account as the expected owner", async () => {
  const { s3, commands } = fake(() => ({ Contents: [{ Key: KEY, Size: 12, ETag: '"abc"' }] }));
  assert.deepEqual(await findKey(s3, "bucket", "111111111111", KEY), { size: 12, etag: '"abc"' });
  assert.equal(commands.length, 1);
  assert.ok(commands[0] instanceof ListObjectsV2Command);
  assert.deepEqual(commands[0].input, {
    Bucket: "bucket",
    Prefix: KEY,
    MaxKeys: 5,
    ExpectedBucketOwner: "111111111111",
  });
});

test("an empty listing, or one holding only another key, is a miss and not an error", async () => {
  assert.equal(await findKey(fake(() => ({})).s3, "b", "111111111111", KEY), undefined);
  assert.equal(await findKey(fake(() => ({ Contents: [] })).s3, "b", "111111111111", KEY), undefined);
  assert.equal(
    await findKey(fake(() => ({ Contents: [{ Key: KEY + "x", Size: 1, ETag: '"a"' }] })).s3, "b", "111111111111", KEY),
    undefined,
  );
});

test("any S3 error on a lookup throws, naming the error, so a permission error is visible", async () => {
  const { s3 } = fake(() => {
    throw awsError("AccessDenied", 403);
  });
  await assert.rejects(
    findKey(s3, "b", "111111111111", KEY),
    /lookup of .* failed: AccessDenied: AccessDenied message/,
  );
});

const archive = (text: string): string => {
  const path = join(dir, `archive-${Math.random().toString(36).slice(2)}`);
  writeFileSync(path, text);
  return path;
};

test("putArchive sends one PutObject with If-None-Match *, the checksum, the length and the expected owner", async () => {
  const path = archive("hello");
  const { s3, commands } = fake(() => ({}));
  const written = await putArchive(s3, {
    bucket: "b",
    accountId: "111111111111",
    key: KEY,
    path,
    size: 5,
    sha256: "SHA=",
  });
  assert.equal(written, true);
  assert.equal(commands.length, 1);
  assert.ok(commands[0] instanceof PutObjectCommand);
  const input = commands[0].input;
  assert.equal(input.IfNoneMatch, "*");
  assert.equal(input.ChecksumSHA256, "SHA=");
  assert.equal(input.ContentLength, 5);
  assert.equal(input.ExpectedBucketOwner, "111111111111");
  assert.equal(input.Bucket, "b");
  assert.equal(input.Key, KEY);
  assert.ok(input.Body instanceof Readable);
});

test("a 412 means the key exists: not written, not an error", async () => {
  const { s3 } = fake(() => {
    throw awsError("PreconditionFailed", 412);
  });
  assert.equal(
    await putArchive(s3, { bucket: "b", accountId: "1", key: KEY, path: archive("x"), size: 1, sha256: "s" }),
    false,
  );
  assert.ok(isPreconditionFailed({ $metadata: { httpStatusCode: 412 } }));
  assert.ok(!isPreconditionFailed(awsError("AccessDenied", 403)));
  assert.ok(!isPreconditionFailed(undefined));
});

test("any other put failure throws for the caller to turn into a warning", async () => {
  const { s3 } = fake(() => {
    throw awsError("AccessDenied", 403);
  });
  await assert.rejects(
    putArchive(s3, { bucket: "b", accountId: "1", key: KEY, path: archive("x"), size: 1, sha256: "s" }),
    /AccessDenied/,
  );
});

const getFake = (body: string, over: Record<string, unknown> = {}) =>
  fake(() => ({ Body: Readable.from([Buffer.from(body)]), ContentLength: Buffer.byteLength(body), ...over }));
const opts = (dest: string, over: Record<string, unknown> = {}) => ({
  bucket: "b",
  accountId: "111111111111",
  key: KEY,
  etag: '"abc"',
  size: 5,
  limitBytes: 100,
  dest,
  ...over,
});

test("getArchive reads the object lookup found, with If-Match and the expected owner, into a new file", async () => {
  const dest = join(dir, "got");
  const { s3, commands } = getFake("hello");
  assert.equal(await getArchive(s3, opts(dest)), 5);
  assert.equal(readFileSync(dest, "utf8"), "hello");
  assert.ok(commands[0] instanceof GetObjectCommand);
  assert.deepEqual(commands[0].input, {
    Bucket: "b",
    Key: KEY,
    IfMatch: '"abc"',
    ExpectedBucketOwner: "111111111111",
  });
});

test("a size over the limit is refused before any call, and a reply over it before streaming", async () => {
  const dest = join(dir, "never");
  const none = getFake("hello");
  await assert.rejects(getArchive(none.s3, opts(dest, { size: 101 })), /over the size limit/);
  assert.equal(none.commands.length, 0);
  const big = getFake("hello", { ContentLength: 101 });
  await assert.rejects(getArchive(big.s3, opts(dest)), /size is not the size lookup found/);
  assert.equal(existsSync(dest), false);
});

test("a reply that is not the size lookup found, or streams more or less than it says, is refused and leaves no file", async () => {
  const mismatch = join(dir, "mismatch");
  await assert.rejects(getArchive(getFake("hello", { ContentLength: 6 }).s3, opts(mismatch)), /size is not/);
  const more = join(dir, "more");
  await assert.rejects(getArchive(getFake("hello world", { ContentLength: 5 }).s3, opts(more)), /larger than expected/);
  assert.equal(existsSync(more), false);
  const less = join(dir, "less");
  await assert.rejects(getArchive(getFake("hel", { ContentLength: 5 }).s3, opts(less)), /ended early/);
  assert.equal(existsSync(less), false);
  const limit = join(dir, "limit");
  await assert.rejects(
    getArchive(getFake("hello", { ContentLength: 5 }).s3, opts(limit, { limitBytes: 3, size: 3 })),
    /size is not|larger/,
  );
});

test("a changed object (412), a permission error and a missing body fail the download", async () => {
  const changed = fake(() => {
    throw awsError("PreconditionFailed", 412);
  });
  await assert.rejects(getArchive(changed.s3, opts(join(dir, "c1"))), /download of .* failed: PreconditionFailed/);
  await assert.rejects(getArchive(fake(() => ({ ContentLength: 5 })).s3, opts(join(dir, "c2"))), /no body/);
});

test("an existing file is never overwritten or removed", async () => {
  const dest = join(dir, "existing");
  writeFileSync(dest, "mine");
  await assert.rejects(getArchive(getFake("hello").s3, opts(dest)), /already exists/);
  assert.equal(readFileSync(dest, "utf8"), "mine");
});

test("a 409 ConditionalRequestConflict is the exists outcome too", async () => {
  for (const e of [awsError("ConditionalRequestConflict", 409), awsError("Other", 409)]) {
    const { s3 } = fake(() => {
      throw e;
    });
    assert.equal(
      await putArchive(s3, { bucket: "b", accountId: "1", key: KEY, path: archive("x"), size: 1, sha256: "s" }),
      false,
    );
  }
});

test("a link at the destination counts as existing and is left alone", async () => {
  const target = join(dir, "link-target");
  writeFileSync(target, "mine");
  const dest = join(dir, "dangling-or-not");
  symlinkSync(target, dest);
  await assert.rejects(getArchive(getFake("hello").s3, opts(dest)), /already exists/);
  assert.equal(readFileSync(target, "utf8"), "mine");
  const dangling = join(dir, "dangling");
  symlinkSync(join(dir, "nowhere"), dangling);
  await assert.rejects(getArchive(getFake("hello").s3, opts(dangling)), /already exists/);
  assert.equal(existsSync(join(dir, "nowhere")), false);
});

test("the response body is destroyed when the download is refused early", async () => {
  const body = Readable.from([Buffer.from("hello")]);
  const { s3 } = fake(() => ({ Body: body, ContentLength: 6 }));
  await assert.rejects(getArchive(s3, opts(join(dir, "early"))), /size is not/);
  assert.equal(body.destroyed, true);
});
