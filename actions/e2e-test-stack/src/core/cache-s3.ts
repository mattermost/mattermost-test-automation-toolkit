// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.
import { createReadStream, createWriteStream, lstatSync, openSync, rmSync } from "node:fs";
import { Transform } from "node:stream";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type { GetObjectCommandOutput, ListObjectsV2CommandOutput, PutObjectCommandOutput } from "@aws-sdk/client-s3";
import { ActionError } from "./errors.ts";
import { errorText } from "./redact.ts";
import type { Credentials } from "./role.ts";

/** The part of the S3 client the cache uses. */
export interface S3Send {
  send(command: ListObjectsV2Command): Promise<ListObjectsV2CommandOutput>;
  send(command: PutObjectCommand): Promise<PutObjectCommandOutput>;
  send(command: GetObjectCommand): Promise<GetObjectCommandOutput>;
}

/** The regional S3 client with the assumed role's credentials. */
export const s3Client = (region: string, credentials: Credentials): S3Send => new S3Client({ region, credentials });

export interface Found {
  size: number;
  etag: string;
}

/**
 * Looks for exactly one key. ListObjectsV2 with the key as the prefix, not HeadObject: under a prefix-limited ListBucket
 * a missing key answers HEAD with 403, which would look like a permission error. An empty listing is a miss; any S3
 * error, a permission error included, throws.
 */
export async function findKey(s3: S3Send, bucket: string, accountId: string, key: string): Promise<Found | undefined> {
  let reply: ListObjectsV2CommandOutput;
  try {
    reply = await s3.send(
      new ListObjectsV2Command({ Bucket: bucket, Prefix: key, MaxKeys: 5, ExpectedBucketOwner: accountId }),
    );
  } catch (e) {
    throw new ActionError(`the cache lookup of ${key} failed: ${errorText(e)}`, { cause: e });
  }
  const hit = reply.Contents?.find((o) => o.Key === key);
  if (!hit) return undefined;
  if (typeof hit.Size !== "number" || !hit.ETag)
    throw new ActionError(`the cache listing of ${key} lacks a size or ETag`);
  return { size: hit.Size, etag: hit.ETag };
}

/**
 * Whether an S3 error says the key exists or is being written: 412 PreconditionFailed, or 409 ConditionalRequestConflict
 * when another upload of the same key is in flight.
 */
export const keyExists = (e: unknown): boolean => {
  const err = e as { name?: string; $metadata?: { httpStatusCode?: number } };
  return (
    err?.name === "ConditionalRequestConflict" || err?.$metadata?.httpStatusCode === 409 || isPreconditionFailed(e)
  );
};

/** Whether an S3 error is the answer to a conditional write whose key exists: 412 PreconditionFailed. */
export const isPreconditionFailed = (e: unknown): boolean => {
  const err = e as { name?: string; $metadata?: { httpStatusCode?: number } };
  return err?.name === "PreconditionFailed" || err?.$metadata?.httpStatusCode === 412;
};

export interface PutOptions {
  bucket: string;
  accountId: string;
  key: string;
  /** The archive file, its size and base64 SHA-256. */
  path: string;
  size: number;
  sha256: string;
}

/**
 * Uploads the archive with one PutObject, never multipart, only if the key does not exist (If-None-Match: *). Resolves
 * true when written and false when the key already exists (412, or 409 for a concurrent upload of it). Any other failure throws.
 */
export async function putArchive(s3: S3Send, o: PutOptions): Promise<boolean> {
  const body = createReadStream(o.path);
  // A read error is the SDK's to report through the request; this keeps one after the request ended from being unhandled.
  body.on("error", () => {});
  try {
    await s3.send(
      new PutObjectCommand({
        Bucket: o.bucket,
        Key: o.key,
        Body: body,
        ContentLength: o.size,
        ContentType: "application/gzip",
        ChecksumSHA256: o.sha256,
        IfNoneMatch: "*",
        ExpectedBucketOwner: o.accountId,
      }),
    );
    return true;
  } catch (e) {
    if (keyExists(e)) return false;
    throw e;
  } finally {
    body.destroy();
  }
}

export interface GetOptions {
  bucket: string;
  accountId: string;
  key: string;
  etag: string;
  /** The size lookup reported. */
  size: number;
  limitBytes: number;
  dest: string;
}

/**
 * Downloads exactly the object lookup found: GetObject with If-Match on its ETag, the size checked before streaming and
 * counted while streaming, the file created new (never over an existing one) and removed again on any failure.
 */
export async function getArchive(s3: S3Send, o: GetOptions): Promise<number> {
  if (o.size > o.limitBytes) throw new ActionError("the cached archive is over the size limit");
  let reply: GetObjectCommandOutput;
  try {
    reply = await s3.send(
      new GetObjectCommand({ Bucket: o.bucket, Key: o.key, IfMatch: o.etag, ExpectedBucketOwner: o.accountId }),
    );
  } catch (e) {
    throw new ActionError(`the cache download of ${o.key} failed: ${errorText(e)}`, { cause: e });
  }
  const body = reply.Body as Readable | undefined;
  try {
    const length = reply.ContentLength;
    if (typeof length !== "number" || length > o.limitBytes || length !== o.size)
      throw new ActionError("the cached archive's size is not the size lookup found, or is over the size limit");
    if (!body) throw new ActionError("the cache download returned no body");
    // lstat, so a link at dest counts as existing. The file is then created new (wx) and, on failure, removed only
    // because this call made it.
    let exists = true;
    try {
      lstatSync(o.dest);
    } catch {
      exists = false;
    }
    if (exists) throw new ActionError("archive-path already exists");
    const fd = openSync(o.dest, "wx", 0o600);
    let total = 0;
    const count = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        total += chunk.length;
        cb(
          total > o.limitBytes || total > length ? new ActionError("the cache download is larger than expected") : null,
          chunk,
        );
      },
    });
    try {
      await pipeline(body, count, createWriteStream(o.dest, { fd }));
      if (total !== length) throw new ActionError("the cache download ended early");
    } catch (e) {
      rmSync(o.dest, { force: true });
      if (e instanceof ActionError) throw e;
      throw new ActionError(`the cache download of ${o.key} failed: ${errorText(e)}`, { cause: e });
    }
    return total;
  } finally {
    body?.destroy();
  }
}
