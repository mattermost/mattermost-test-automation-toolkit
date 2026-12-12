// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("write and check fail on a stale lookup under the configured roots, and write still writes the report", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reference-check-"));
  try {
    const fixture = fileURLToPath(new URL("fixtures/reach/", import.meta.url));
    const config = path.join(dir, "config.json");
    const report = path.join(dir, "report.json");
    fs.mkdirSync(path.join(dir, "tests"));
    const spec = path.join(dir, "tests", "sample.spec.tsx");
    fs.writeFileSync(spec, 'page.getByTestId("live.row");\n');
    fs.writeFileSync(
      config,
      JSON.stringify({
        root: fixture,
        tsconfig: path.join(fixture, "tsconfig.json"),
        include: [path.join(fixture, "src")],
        output: { report },
        entries: [path.join(fixture, "src/main.tsx")],
        staleReferences: { roots: ["tests"] },
      }),
    );
    const run = (cmd: string) =>
      spawnSync(
        process.execPath,
        [fileURLToPath(new URL("../bin/test-surface.mjs", import.meta.url)), cmd, "--config", config],
        { encoding: "utf8" },
      );
    assert.equal(run("write").status, 0);
    const written = fs.readFileSync(report, "utf8");
    assert.equal(run("check").status, 0, "an up-to-date report and no stale lookup");

    fs.appendFileSync(spec, 'page.getByTestId("live.renamed_row");\n');
    const checked = run("check");
    assert.equal(checked.status, 1);
    assert.match(checked.stdout, /stale-reference.*live\.renamed_row|live\.renamed_row.*matches no testid/);
    fs.rmSync(report);
    assert.equal(run("write").status, 1);
    assert.equal(
      fs.readFileSync(report, "utf8"),
      written,
      "the report depends on the app only, so write still writes it",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("--help without a command prints usage and exits 0; an unknown command still fails", () => {
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [fileURLToPath(new URL("../bin/test-surface.mjs", import.meta.url)), ...args], {
      encoding: "utf8",
    });
  const help = run("--help");
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Commands:/);
  assert.notEqual(run("nonsense").status, 0);
  assert.equal(run().status, 1);
});

test("write scans, writes the report and generates the page objects; --from-report generates without scanning", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "write-check-"));
  try {
    const fixture = fileURLToPath(new URL("fixtures/reach/", import.meta.url));
    const config = path.join(dir, "config.json");
    const report = path.join(dir, "report.json");
    const generated = path.join(dir, "generated");
    const configure = (tsconfig: string) =>
      fs.writeFileSync(
        config,
        JSON.stringify({
          root: fixture,
          tsconfig,
          include: [path.join(fixture, "src")],
          output: { report, generated },
          entries: [path.join(fixture, "src/main.tsx")],
        }),
      );
    const run = (...args: string[]) =>
      spawnSync(
        process.execPath,
        [fileURLToPath(new URL("../bin/test-surface.mjs", import.meta.url)), ...args, "--config", config],
        { encoding: "utf8" },
      );

    configure(path.join(fixture, "tsconfig.json"));
    const written = run("write");
    assert.equal(written.status, 0, written.stdout + written.stderr);
    assert.ok(fs.existsSync(report), "write writes the report");
    assert.ok(fs.existsSync(path.join(generated, "index.ts")), "and generates the page objects from it");

    // with no program to scan, only the committed report can have produced the output
    fs.rmSync(generated, { recursive: true });
    configure(path.join(dir, "missing-tsconfig.json"));
    const fromReport = run("write", "--from-report");
    assert.equal(fromReport.status, 0, fromReport.stdout + fromReport.stderr);
    assert.ok(fs.existsSync(path.join(generated, "index.ts")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("write does not replace the report when the page objects cannot be generated from it; --from-report rejects an incomplete report", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "write-fail-"));
  try {
    const fixture = fileURLToPath(new URL("fixtures/reach/", import.meta.url));
    const config = path.join(dir, "config.json");
    const report = path.join(dir, "report.json");
    fs.writeFileSync(
      config,
      JSON.stringify({
        root: fixture,
        tsconfig: path.join(fixture, "tsconfig.json"),
        include: [path.join(fixture, "src")],
        output: { report, generated: path.join(dir, "generated") },
        entries: [path.join(fixture, "src/main.tsx")],
        i18n: path.join(dir, "missing_en.json"),
      }),
    );
    const run = (...args: string[]) =>
      spawnSync(
        process.execPath,
        [fileURLToPath(new URL("../bin/test-surface.mjs", import.meta.url)), ...args, "--config", config],
        { encoding: "utf8" },
      );
    fs.writeFileSync(report, "the committed report");
    const written = run("write");
    assert.equal(written.status, 1);
    assert.match(written.stdout, /message catalogue/);
    assert.equal(fs.readFileSync(report, "utf8"), "the committed report", "the report is as it was");

    fs.writeFileSync(report, '{"version": 4}');
    const incomplete = run("write", "--from-report");
    assert.equal(incomplete.status, 1);
    assert.match(incomplete.stdout, /not a complete v4 report/);
    assert.doesNotMatch(incomplete.stderr, /TypeError|at /);

    fs.writeFileSync(
      report,
      '{"version": 4, "families": {}, "scopes": {"demo": null}, "operations": {}, "sets": {}, "pages": {}}',
    );
    const malformed = run("write", "--from-report");
    assert.equal(malformed.status, 1);
    assert.match(malformed.stdout, /malformed scopes entry "demo"/);
    assert.doesNotMatch(malformed.stderr, /TypeError/);

    fs.writeFileSync(
      report,
      '{"version": 4, "families": {}, "scopes": {}, "operations": {}, "sets": {}, "pages": {"P": {"path": "/p", "source": "S", "scopes": [], "params": [{"name": "section", "values": []}]}}}',
    );
    const empty = run("write", "--from-report");
    assert.equal(empty.status, 1);
    assert.match(empty.stdout, /page P with param "section" that has an empty list of values/);

    fs.writeFileSync(report, '{"version": 4, "families": [], "scopes": [], "operations": [], "sets": [], "pages": []}');
    const arrays = run("write", "--from-report");
    assert.equal(arrays.status, 1);
    assert.match(arrays.stdout, /has no families/);

    fs.writeFileSync(
      report,
      '{"version": 4, "families": {}, "scopes": {}, "operations": {"GetDemo": {}}, "sets": {}, "pages": {}}',
    );
    const noMethod = run("write", "--from-report");
    assert.equal(noMethod.status, 1);
    assert.match(noMethod.stdout, /operations entry "GetDemo" with no method/);

    fs.writeFileSync(
      report,
      '{"version": 4, "families": {}, "scopes": {}, "operations": {}, "sets": {"Choice": [42]}, "pages": {}}',
    );
    const badSet = run("write", "--from-report");
    assert.equal(badSet.status, 1);
    assert.match(badSet.stdout, /malformed sets entry "Choice"/);

    fs.writeFileSync(
      report,
      '{"version": 4, "families": {"F": {"parts": {"row": null}}}, "scopes": {}, "operations": {}, "sets": {}, "pages": {}}',
    );
    const nullPart = run("write", "--from-report");
    assert.equal(nullPart.status, 1);
    assert.match(nullPart.stdout, /part "row" of family "F" that is not an object/);

    fs.writeFileSync(
      report,
      '{"version": 4, "families": {"F": {"parts": {"title": {"role": "unknown-role"}}}}, "scopes": {}, "operations": {}, "sets": {}, "pages": {}}',
    );
    const badRole = run("write", "--from-report");
    assert.equal(badRole.status, 1);
    assert.match(badRole.stdout, /part "title" of family "F" with an unknown role/);

    fs.writeFileSync(
      report,
      '{"version": 4, "families": {"F": {"container": {"role": "unknown-role"}}}, "scopes": {}, "operations": {}, "sets": {}, "pages": {}}',
    );
    const badContainer = run("write", "--from-report");
    assert.equal(badContainer.status, 1);
    assert.match(badContainer.stdout, /family "F" with an invalid container/);

    fs.writeFileSync(
      report,
      '{"version": 4, "families": {}, "scopes": {}, "operations": {}, "sets": {}, "pages": {"P": {"path": "/p", "source": "S", "scopes": [], "params": [null]}}}',
    );
    const nullParam = run("write", "--from-report");
    assert.equal(nullParam.status, 1);
    assert.match(nullParam.stdout, /page P with a param that is not an object/);

    fs.writeFileSync(
      report,
      '{"version": 4, "families": {}, "scopes": {}, "operations": {"GetDemo": {"method": "TRACE", "path": "/api/v4/demo"}}, "sets": {}, "pages": {}}',
    );
    const trace = run("write", "--from-report");
    assert.equal(trace.status, 1);
    assert.match(trace.stdout, /method "TRACE"/);

    fs.writeFileSync(
      report,
      '{"version": 4, "families": {}, "scopes": {}, "operations": {}, "sets": {}, "pages": {"P": {"path": "/p", "source": "S"}}}',
    );
    const noScopes = run("write", "--from-report");
    assert.equal(noScopes.status, 1);
    assert.match(noScopes.stdout, /page P whose scopes are not a list/);

    fs.writeFileSync(
      report,
      '{"version": 4, "families": {}, "scopes": {}, "operations": {}, "sets": {}, "pages": {}, "plugin": null}',
    );
    const nullPlugin = run("write", "--from-report");
    assert.equal(nullPlugin.status, 1);
    assert.match(nullPlugin.stdout, /plugin that is not an object/);

    fs.writeFileSync(
      report,
      '{"version": 4, "families": {}, "scopes": {}, "operations": {}, "sets": {}, "pages": {"P": {"path": "/p", "scopes": []}}}',
    );
    const noSource = run("write", "--from-report");
    assert.equal(noSource.status, 1);
    assert.match(noSource.stdout, /page P with no source/);

    fs.writeFileSync(
      report,
      '{"version": 4, "families": {"F": {"parts": {"row": {"role": "button", "key": {"kind": "mount", "as": {"type": "Demo"}}}}}}, "scopes": {}, "operations": {}, "sets": {}, "pages": {}}',
    );
    const noModule = run("write", "--from-report");
    assert.equal(noModule.status, 1);
    assert.match(noModule.stdout, /part "row" of family "F" whose key type has no module/);

    fs.writeFileSync(
      report,
      '{"version": 4, "families": {}, "scopes": {}, "operations": {"GetDemo": {"method": "GET", "path": "/api/v4/demo", "body": "apiOp", "imports": {"apiOp": null}}}, "sets": {}, "pages": {}}',
    );
    const nullImport = run("write", "--from-report");
    assert.equal(nullImport.status, 1);
    assert.match(nullImport.stdout, /operations entry "GetDemo" whose imports are not a map/);

    fs.writeFileSync(
      report,
      '{"version": 4, "families": {"Demo": {"renders": {}}}, "scopes": {}, "operations": {}, "sets": {}, "pages": {}}',
    );
    const badRenders = run("write", "--from-report");
    assert.equal(badRenders.status, 1);
    assert.match(badRenders.stdout, /family "Demo" whose renders are not a list/);

    fs.writeFileSync(
      report,
      '{"version": 4, "families": {}, "scopes": {}, "operations": {}, "sets": {}, "pages": {"P": {"path": "/p", "source": "S", "scopes": [], "params": [{"name": "x", "values": [42]}]}}}',
    );
    const badValues = run("write", "--from-report");
    assert.equal(badValues.status, 1);
    assert.match(badValues.stdout, /param "x" whose values are not all strings/);

    fs.writeFileSync(
      report,
      '{"version": 4, "families": {"F": {"parts": {"row": {"role": "button", "key": {"kind": "id", "entity": "User", "from": "@mattermost/types/users"}}}}}, "scopes": {}, "operations": {}, "sets": {}, "pages": {}}',
    );
    const noField = run("write", "--from-report");
    assert.equal(noField.status, 1);
    assert.match(noField.stdout, /part "row" of family "F" whose entity key lacks its entity, field or module/);

    fs.writeFileSync(
      report,
      '{"version": 4, "families": {}, "scopes": {}, "operations": {}, "sets": {}, "pages": {"P": {"path": "/p", "source": "S", "scopes": [], "params": [{"name": "id", "entity": {"type": "User", "from": "@mattermost/types/users"}}]}}}',
    );
    const badEntity = run("write", "--from-report");
    assert.equal(badEntity.status, 1);
    assert.match(badEntity.stdout, /param whose entity lacks a type, field or module/);

    fs.writeFileSync(
      report,
      '{"version": 4, "families": {"F": {"parts": {"row": {"role": "button", "key": {"kind": "typo"}}}}}, "scopes": {}, "operations": {}, "sets": {}, "pages": {}}',
    );
    const typo = run("write", "--from-report");
    assert.equal(typo.status, 1);
    assert.match(typo.stdout, /part "row" of family "F" whose key type has no module/);

    fs.writeFileSync(
      report,
      '{"version": 4, "families": {}, "scopes": {}, "operations": {}, "sets": {}, "pages": {"P": {"path": "/p", "source": "S", "scopes": [], "params": [{"name": "colour", "values": "red"}]}}}',
    );
    const stringValues = run("write", "--from-report");
    assert.equal(stringValues.status, 1);
    assert.match(stringValues.stdout, /param "colour" whose values are not a list/);

    fs.writeFileSync(
      report,
      '{"version": 4, "families": {}, "scopes": {}, "operations": {}, "sets": {}, "pages": {"P": {"path": "/p", "source": "S", "scopes": [], "params": [{"name": "id", "as": {}}]}}}',
    );
    const badAlias = run("write", "--from-report");
    assert.equal(badAlias.status, 1);
    assert.match(badAlias.stdout, /param whose alias is not a name/);

    fs.writeFileSync(
      report,
      '{"version": 4, "families": {}, "scopes": {}, "operations": {}, "sets": {}, "pages": {"P": {"path": "/p", "source": "S", "scopes": [], "params": [{"name": "id", "section": "false"}]}}}',
    );
    const stringFlag = run("write", "--from-report");
    assert.equal(stringFlag.status, 1);
    assert.match(stringFlag.stdout, /flag is not true or false/);

    fs.writeFileSync(
      report,
      '{"version": 4, "families": {"F": {"parts": {"row-item": {"role": "button"}}}}, "scopes": {}, "operations": {}, "sets": {}, "pages": {}}',
    );
    const oddName = run("write", "--from-report");
    assert.equal(oddName.status, 1);
    assert.match(oddName.stdout, /part "row-item" of family "F" that is not a testid word/);

    fs.writeFileSync(
      report,
      '{"version": 4, "families": {"F": {"parts": {"row": {"role": "button", "key": true}}}}, "scopes": {}, "operations": {}, "sets": {}, "pages": {}}',
    );
    const boolKey = run("write", "--from-report");
    assert.equal(boolKey.status, 1);
    assert.match(boolKey.stdout, /part "row" of family "F" whose key type has no module/);

    fs.writeFileSync(
      report,
      '{"version": 4, "families": {"F": {"parts": {"row": {"role": "button", "key": {"kind": "set", "set": {"toString": null}}}}}}, "scopes": {}, "operations": {}, "sets": {}, "pages": {}}',
    );
    const badSetName = run("write", "--from-report");
    assert.equal(badSetName.status, 1);
    assert.match(badSetName.stdout, /part "row" of family "F" whose key type has no module/);

    fs.writeFileSync(
      report,
      '{"version": 4, "families": {"F": {"parts": {"row": {"role": "button", "key": {"kind": "id"}}}}}, "scopes": {}, "operations": {}, "sets": {}, "pages": {}}',
    );
    const bareId = run("write", "--from-report");
    assert.equal(bareId.status, 1);
    assert.match(bareId.stdout, /part "row" of family "F" whose key type has no module/);

    fs.writeFileSync(
      report,
      '{"version": 4, "families": {"F": {"parts": {"row": {"source": "S"}}}}, "scopes": {}, "operations": {}, "sets": {}, "pages": {}}',
    );
    const noRole = run("write", "--from-report");
    assert.equal(noRole.status, 1);
    assert.match(noRole.stdout, /part "row" of family "F" with no role/);

    fs.writeFileSync(
      report,
      '{"version": 4, "families": {"F": {"container": {}}}, "scopes": {}, "operations": {}, "sets": {}, "pages": {}}',
    );
    const noContainerRole = run("write", "--from-report");
    assert.equal(noContainerRole.status, 1);
    assert.match(noContainerRole.stdout, /family "F" with an invalid container/);

    fs.writeFileSync(
      report,
      '{"version": 4, "families": {"F": {"children": {"c": {"family": {"toString": null}}}}}, "scopes": {}, "operations": {}, "sets": {}, "pages": {}}',
    );
    const oddChild = run("write", "--from-report");
    assert.equal(oddChild.status, 1);
    assert.match(oddChild.stdout, /child "c" of family "F" whose family is not a name/);

    fs.writeFileSync(
      report,
      '{"version": 4, "families": {"F": {"parts": {"row": {"role": "button", "source": {"toString": null}}}}}, "scopes": {}, "operations": {}, "sets": {}, "pages": {}}',
    );
    const badSource = run("write", "--from-report");
    assert.equal(badSource.status, 1);
    assert.match(badSource.stdout, /part "row" of family "F" whose source is not a name/);

    fs.writeFileSync(
      report,
      '{"version": 4, "families": {"F": {"parts": {"row": {"role": "button", "portal": "false"}}}}, "scopes": {}, "operations": {}, "sets": {}, "pages": {}}',
    );
    const stringPortal = run("write", "--from-report");
    assert.equal(stringPortal.status, 1);
    assert.match(stringPortal.stdout, /part "row" of family "F" whose portal or native flag is not valid/);

    fs.writeFileSync(
      report,
      '{"version": 4, "families": {"F": {"parts": {"row": {"role": "textbox", "conditional": "false"}}}}, "scopes": {}, "operations": {}, "sets": {}, "pages": {}}',
    );
    const stringConditional = run("write", "--from-report");
    assert.equal(stringConditional.status, 1);
    assert.match(stringConditional.stdout, /part "row" of family "F" whose portal or native flag is not valid/);

    fs.writeFileSync(
      report,
      '{"version": 4, "families": {}, "scopes": {"s": {"family": "F", "portal": "false"}}, "operations": {}, "sets": {}, "pages": {}}',
    );
    const stringMountPortal = run("write", "--from-report");
    assert.equal(stringMountPortal.status, 1);
    assert.match(stringMountPortal.stdout, /scopes entry "s" whose portal flag is not true/);

    fs.writeFileSync(report, '{"version": {"toString": null}}');
    const oddVersion = run("write", "--from-report");
    assert.equal(oddVersion.status, 1);
    assert.match(oddVersion.stdout, /format v\?/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
