// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

// The lint rules name Playwright's locator actions by hand. This test reads the installed Playwright's `Locator` type and
// requires every method on it to be accounted for, so a Playwright upgrade that adds or renames an action fails here
// until someone decides what the drivers should do with it.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

import ts from "typescript";

import { DRIVER_VERBS } from "./e2e-no-locator-action.js";

/** Actions a driver does not offer today: using them on a raw locator is left to a stated reason. */
const UNMAPPED_ACTIONS = [
  "dblclick",
  "dispatchEvent",
  "dragTo",
  "drop",
  "scrollIntoViewIfNeeded",
  "selectText",
  "setInputFiles",
  "tap",
];

/** Methods that do not act on the page: queries, readers, sub-locator builders, debugging aids. */
const NOT_ACTIONS = [
  "all",
  "allInnerTexts",
  "allTextContents",
  "and",
  "ariaSnapshot",
  "boundingBox",
  "contentFrame",
  "count",
  "describe",
  "description",
  "elementHandle",
  "elementHandles",
  "evaluate",
  "evaluateAll",
  "evaluateHandle",
  "filter",
  "first",
  "frameLocator",
  "getAttribute",
  "getByAltText",
  "getByLabel",
  "getByPlaceholder",
  "getByRole",
  "getByTestId",
  "getByText",
  "getByTitle",
  "hideHighlight",
  "highlight",
  "innerHTML",
  "innerText",
  "inputValue",
  "isChecked",
  "isDisabled",
  "isEditable",
  "isEnabled",
  "isHidden",
  "isVisible",
  "last",
  "locator",
  "normalize",
  "nth",
  "or",
  "page",
  "screenshot",
  "textContent",
  "toString",
  "waitFor",
  "waitForFunction",
];

function locatorMethods() {
  const require = createRequire(import.meta.url);
  const file = require.resolve("playwright-core/package.json").replace("package.json", "types/types.d.ts");
  const program = ts.createProgram([file], { skipLibCheck: true });
  const names = [];
  ts.forEachChild(program.getSourceFile(file), (node) => {
    if (ts.isInterfaceDeclaration(node) && node.name.text === "Locator") {
      for (const member of node.members) {
        if (ts.isMethodSignature(member) && ts.isIdentifier(member.name)) {
          names.push(member.name.text);
        }
      }
    }
  });
  return new Set(names);
}

test("playwright parity: every verb the rule maps is a real Locator method", () => {
  const methods = locatorMethods();
  assert.ok(methods.has("click"), "the Locator type was read");
  assert.deepEqual(
    Object.keys(DRIVER_VERBS).filter((name) => !methods.has(name)),
    [],
  );
});

test("playwright parity: every Locator method is mapped, unmapped on purpose, or not an action", () => {
  const known = new Set([...Object.keys(DRIVER_VERBS), ...UNMAPPED_ACTIONS, ...NOT_ACTIONS]);
  assert.deepEqual(
    [...locatorMethods()].filter((name) => !known.has(name)),
    [],
    "Playwright added a Locator method: map it to a driver verb, or list it as unmapped or not an action",
  );
  assert.deepEqual(
    [...known].filter((name) => !locatorMethods().has(name)),
    [],
    "a listed name is no longer a Locator method",
  );
});
