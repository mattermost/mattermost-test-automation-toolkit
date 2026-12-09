// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

// The rules as a project gets them: the published plugin and rule names, with ESLint applying the disable directives.
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import typescriptParser from "@typescript-eslint/parser";
import { Linter } from "eslint";

import plugin from "./index.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../test/fixtures/lint_actions");

const untyped = (rules) => [{ files: ["**/*.js"], plugins: { "test-surface": plugin }, rules }];
const typed = (rules) => [
  {
    files: ["**/*.ts"],
    languageOptions: { parser: typescriptParser, parserOptions: { projectService: true, tsconfigRootDir: root } },
    plugins: { "test-surface": plugin },
    rules,
  },
];
const lines = (messages) => messages.filter((message) => message.ruleId).map((m) => `${m.line}:${m.ruleId}`);

test("a disable of the reason rule itself is still reported, outside what the directive covers", () => {
  const linter = new Linter();
  const messages = linter.verify(
    "const before = 1;\n/* eslint-disable test-surface/e2e-disable-reason, test-surface/e2e-no-sleeps */\nconst a = 1;\n",
    untyped({ "test-surface/e2e-disable-reason": "error" }),
    "a.js",
  );
  assert.deepEqual(lines(messages), ["1:test-surface/e2e-disable-reason"]);
});

test("ESLint ignores `eslint-disable` in a line comment, so it needs no reason", () => {
  const linter = new Linter();
  const rules = { "test-surface/e2e-disable-reason": "error" };
  assert.deepEqual(
    lines(linter.verify("// eslint-disable test-surface/e2e-no-sleeps\nconst a = 1;\n", untyped(rules), "a.js")),
    [],
  );
  assert.deepEqual(
    lines(
      linter.verify("// eslint-disable-next-line test-surface/e2e-no-sleeps\nconst a = 1;\n", untyped(rules), "a.js"),
    ),
    ["1:test-surface/e2e-disable-reason"],
  );
});

test("a disabled report on one path does not hide the same action pending on another", () => {
  const linter = new Linter({ cwd: root });
  const imports = "import {app, helper, page} from './runtime';\n";
  const code = (disable) =>
    `${imports}export async function f(flag: boolean) {\nawait app.settings.saveButton.click();\nif (flag) {\n${disable}await helper(page);\nreturn;\n}\nawait helper(page);\n}\n`;
  const rules = { "test-surface/e2e-observe-actions": "error" };
  const file = path.join(root, "spec.ts");

  // both paths turn away with the click pending: one report each
  assert.deepEqual(lines(linter.verify(code(""), typed(rules), file)), [
    "5:test-surface/e2e-observe-actions",
    "8:test-surface/e2e-observe-actions",
  ]);

  // disabling the first leaves the second
  assert.deepEqual(
    lines(
      linter.verify(
        code("// eslint-disable-next-line test-surface/e2e-observe-actions -- on purpose\n"),
        typed(rules),
        file,
      ),
    ),
    ["9:test-surface/e2e-observe-actions"],
  );
});
