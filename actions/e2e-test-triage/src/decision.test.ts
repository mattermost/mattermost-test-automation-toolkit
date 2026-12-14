// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import assert from "node:assert/strict";
import test from "node:test";
import { classify } from "./classify.ts";
import { DEFAULTS } from "./config.ts";
import { judge } from "./decision.ts";
import { batchSchema, buildBatchRequestText, expectedOutput, systemFor } from "./judge.ts";
import { buildPack } from "./pack.ts";
import { costOf, newLedger } from "./pricing.ts";
import type { Answer, Observation, PrRef } from "./types.ts";

const prCtx: PrRef = { number: 1, repository: "o/r", title: "", lane: "l" };

const trunkPasses = (n: number): Observation[] =>
  Array.from({ length: n }, (_, i) => ({
    file: "specs/s.spec.ts",
    title: "t",
    retry_count: 0,
    status: "passed",
    commit_sha: `c${i}`,
    created_at: `2026-09-${String(10 - (i % 9)).padStart(2, "0")}T00:00:00Z`,
  }));

const crossPR = (pr: number): Observation[] => [
  {
    file: "specs/s.spec.ts",
    title: "t",
    retry_count: 0,
    gh_pr_number: pr,
    status: "failed",
    commit_sha: `x${pr}`,
    created_at: "2026-09-10T00:00:00Z",
  },
];

const flakyAnswer: Answer = {
  cause: "flaky_environment",
  confidence: 0.95,
  cited_evidence: ["cross_pr"],
  explanation: "recurs elsewhere",
};

test("budget-shrunk groups resume before later chunks and are not double-counted", async () => {
  const files = Array.from({ length: 100 }, (_, i) => ({ filename: `webapp/src/file_${i}.tsx`, patch: "@@ -1 +1 @@\n+x" }));
  const findings = Array.from({ length: 10 }, (_, i) =>
    classify(
      { file: `specs/s0${i}.spec.ts`, title: `t0${i}`, error: `AssertionError: boom ${i}` },
      [...trunkPasses(8), ...crossPR(31)],
      files.map((f) => f.filename),
      DEFAULTS,
      5,
    ),
  );
  const packs = findings.map((f) => buildPack(f, files, prCtx, []));
  const model = "claude-haiku-4-5";
  const costOfK = (k: number): number => {
    const schema = batchSchema(Array.from({ length: k }, (_, i) => `f${i + 1}`));
    const chars = systemFor(packs[0]).length + buildBatchRequestText(packs.slice(0, k)).length + JSON.stringify(schema).length;
    return costOf({ input_tokens: chars / 3, output_tokens: expectedOutput(model, k) }, model) ?? NaN;
  };
  const tightBudget = (costOfK(3) + costOfK(4)) / 2;
  const calls: string[][] = [];
  const ledger = newLedger();
  await judge(
    findings,
    packs,
    async (ps) => {
      calls.push(ps.map((p) => p.test.file));
      const usage = calls.length === 1 ? { input_tokens: 100, output_tokens: 10 } : { input_tokens: 10_000_000, output_tokens: 100 };
      return { answers: ps.map(() => flakyAnswer), usage, served_model: model };
    },
    { ...DEFAULTS, model, escalationModel: "", budgetUsd: tightBudget },
    () => {},
    false,
    ledger,
  );
  assert.equal(calls.length, 2, "two calls fit before the budget is exhausted");
  assert.deepEqual(calls[0], ["specs/s00.spec.ts", "specs/s01.spec.ts", "specs/s02.spec.ts"], "first call shrinks 8-group chunk to 3");
  assert.deepEqual(calls[1], ["specs/s03.spec.ts", "specs/s04.spec.ts", "specs/s05.spec.ts"], "second call resumes at group 4 instead of jumping to group 9");
  assert.equal(ledger.skipped.budget, 4, "only the 4 finally unjudged groups are counted as budget-skipped");
  for (const f of findings.slice(0, 6)) assert.equal(f.ai?.skipped, undefined, `${f.file} was judged`);
  for (const f of findings.slice(6)) assert.ok(f.ai?.skipped, `${f.file} was marked budget-skipped`);
});
