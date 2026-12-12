// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

// The spec rules, case by case. Each case is a function body checked with the types of test/fixtures/lint_actions.
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import typescriptParser from "@typescript-eslint/parser";
import { RuleTester } from "eslint";

import disableReason from "./e2e-disable-reason.js";
import noFloatingActions from "./e2e-no-floating-actions.js";
import noLocatorAction from "./e2e-no-locator-action.js";
import observeActions from "./e2e-observe-actions.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../test/fixtures/lint_actions");

RuleTester.describe = describe;
RuleTester.it = it;

const ruleTester = new RuleTester({
  languageOptions: {
    parser: typescriptParser,
    parserOptions: { projectService: true, tsconfigRootDir: root },
  },
});

const IMPORTS = "import {Api, app, expect, helper, page, settle, waitForApi} from './runtime';\n";
const filename = path.join(root, "spec.ts");

/** The same body with `settle` imported under another name. */
const aliased = (code, errors) => ({
  code: `import {Api, app, expect, helper, page, settle as hold} from './runtime';\nexport async function f() {\n${code}\n}`,
  filename,
  ...(errors ? { errors } : {}),
});

/** The same body with the runtime imported as a namespace. */
const namespaced = (code, errors) => ({
  code: `import * as runtime from './runtime';\nimport {Api, app, expect, helper, page} from './runtime';\nexport async function f() {\n${code}\n}`,
  filename,
  ...(errors ? { errors } : {}),
});

/** A function of the spec's own that is named `settle`: not the runtime's. */
const LOCAL_SETTLE =
  "import {app} from './runtime';\nfunction settle(target: unknown) {\nreturn {click: async () => target};\n}\n";

/** The same body with a helper of another module that is named `settle` but is not the runtime's. */
const fake = (code, errors) => ({
  code: `import {settle as fakeSettle} from './fake_settle';\nimport {Api, app, expect, helper, page} from './runtime';\nexport async function f() {\n${code}\n}`,
  filename,
  ...(errors ? { errors } : {}),
});

/** A case with a raw Playwright `Locator` in scope as `l`. */
const withLocator = (code, errors) => ({
  code: `import type {Locator} from '@playwright/test';\n${IMPORTS}export async function f(l: Locator) {\n${code}\n}`,
  filename,
  ...(errors ? { errors } : {}),
});

/** A case written at the top of a module, outside any function. */
const topLevel = (code, errors) => ({
  code: `${IMPORTS}${code}`,
  filename,
  ...(errors ? { errors } : {}),
});

/** A case: the body of an async function. */
const body = (code, errors) => ({
  code: `${IMPORTS}export async function f(flag: boolean, items: string[]) {\n${code}\n}`,
  filename,
  ...(errors ? { errors } : {}),
});

ruleTester.run("e2e-observe-actions", observeActions, {
  valid: [
    // a `break` runs its `finally` first: the observation in it clears the click before the code after the loop
    body(
      "for (const x of xs) { try { await app.settings.saveButton.click(); break; } finally { await expect(app.settings.panel).toBeVisible(); } } await helper(page);",
    ),

    // a composition in an awaited conditional branch is awaited too
    body(
      "await (flag ? Promise.all([waitForApi(page, Api.CreatePost), app.settings.saveButton.click()]) : Promise.resolve()); await helper(page);",
    ),

    // a bare return cannot throw into the catch; an expression-bodied arrow returns its composition
    body(
      "const f = () => flag ? Promise.all([waitForApi(page, Api.CreatePost), app.settings.saveButton.click()]) : undefined; void f;",
    ),

    // a known `||` left picks the awaited operand, and a case after a guaranteed match is reached only by falling through
    body(
      "await app.settings.saveButton.click(); await (false || app.sidebar.channel('a').click()); await expect(app.sidebar).toBeVisible();",
    ),
    body("switch (0) { case 0: break; case 1: await app.settings.saveButton.click(); }"),

    // a switch whose literal subject matches a case never runs the later selectors; an empty try never enters its catch
    body("switch (0) { case 0: break; case (await app.settings.saveButton.click(), 1): break; } await helper(page);"),
    body(
      "await app.settings.saveButton.click(); try {} catch { await helper(page); } await expect(app.settings.panel).toBeVisible();",
    ),

    // `do … while (true)` has no normal exit, and a case that cannot match the literal subject is not entered
    body("do { await app.settings.saveButton.click(); } while (true); await helper(page);"),
    body("switch (1) { case 0: await app.settings.saveButton.click(); break; case 1: break; } await helper(page);"),

    // `while (true)` has no normal exit: each turn chains the next click
    body("while (true) { await app.settings.saveButton.click(); }"),

    // known operands under await and return, and a loop whose test is false
    body("await (true || app.settings.saveButton.click());"),
    body("return false && app.settings.saveButton.click();"),
    body("while (false) { await app.settings.saveButton.click(); }"),

    // a known left operand settles which side runs
    body("true || (await app.settings.saveButton.click());"),

    // a guard that is known false never runs its right side, and a completed click is not what a rejected one leaves
    body("await (false && app.settings.saveButton.click());"),
    body(
      "try { await app.settings.saveButton.click(); } catch { await helper(page); } await expect(app.settings.panel).toBeVisible();",
    ),

    // a guard that is known true leaves no skipped path
    body(
      "await app.settings.saveButton.click(); await (true && app.sidebar.channel('a').click()); await expect(app.settings.panel).toBeVisible();",
    ),

    // a returned `&&` hands on its right operand
    body("return flag && Promise.all([waitForApi(page, Api.CreatePost), app.settings.saveButton.click()]);"),

    // a returned sequence hands on its last operand
    body("return (0, Promise.all([waitForApi(page, Api.CreatePost), app.settings.saveButton.click()]));"),

    // a sequence awaits its last operand, and a returned conditional hands on a composition
    body("await (0, app.settings.saveButton.click()); await expect(app.settings.panel).toBeVisible();"),
    body("return flag ? Promise.all([waitForApi(page, Api.CreatePost), app.settings.saveButton.click()]) : undefined;"),

    // `a || b` hands on the click when it is a promise: the click is what this await consumes
    body("await (app.settings.saveButton.click() || fallback()); await expect(app.settings.panel).toBeVisible();"),

    // an awaited conditional is awaited per branch: an action in a branch is that await's own, not an unrelated call
    body(
      'await (flag ? app.settings.saveButton.click() : app.sidebar.channel("a").click()); await expect(app.settings.panel).toBeVisible();',
    ),

    // a return runs the finally blocks around it, which may observe
    body(
      "try { await app.settings.saveButton.click(); return; } finally { await expect(app.settings.panel).toBeVisible(); }",
    ),

    // stacked labels answer for the loop under them
    body(
      "outer: inner: for (const item of items) { await app.sidebar.channel(item).click(); await expect(app.sidebar).toBeVisible(); if (flag) { continue outer; } break inner; } await helper(page);",
    ),

    // an observation between actions
    body(
      'await app.settings.saveButton.click(); await expect(app.settings.panel).toBeVisible(); await app.sidebar.channel("a").click(); await expect(app.sidebar).toBeVisible();',
    ),
    body("await app.settings.saveButton.click(); await expect(app.settings.panel).not.toBeVisible();"),
    body("await app.settings.saveButton.click(); await expect.poll(() => 1).toBe(1);"),
    body("await app.settings.saveButton.click(); await expect(async () => {}).toPass();"),

    // preparing actions are batched
    body(
      'await app.settings.nameTextbox.fill("a"); await app.settings.nameTextbox.clear(); await app.settings.nameTextbox.type("b"); await app.settings.saveButton.hover(); await app.settings.saveButton.focus(); await settle(app.settings.saveButton, {wait: Api.CreatePost}).click();',
    ),

    // settle, clickTo and pressTo observe themselves
    body(
      "await settle(app.settings.saveButton, {wait: Api.CreatePost}).click(); await settle(app.settings.saveButton, {wait: Api.CreatePost}).click();",
    ),
    body(
      'await app.post("p").menuButton.clickTo(app.postMenu); await app.postMenu.deleteMenuItem.clickTo(app.post("p").deleteModal); await helper(page);',
    ),
    body('await app.settings.nameTextbox.pressTo("Enter", app.postMenu); await helper(page);'),

    // the accepted composition
    body("await Promise.all([waitForApi(page, Api.CreatePost), app.settings.saveButton.click()]); await helper(page);"),
    body(
      'await Promise.all([waitForApi(page, Api.CreatePost), page.waitForEvent("popup"), app.settings.saveButton.clickTo(app.postMenu)]); await helper(page);',
    ),

    // queries and synchronous assertions in between are not actions
    body(
      "const name = app.settings.saveButton.locator; expect(name).toBeTruthy(); await app.settings.saveButton.click(); await expect(app.settings.panel).toBeVisible();",
    ),

    // a callback is its own function
    body(
      "await expect(async () => { await app.settings.saveButton.click(); await expect(app.settings.panel).toBeVisible(); }).toPass(); await helper(page);",
    ),

    // receivers that are not drivers or Playwright objects
    body(
      'const map = new Map<string, string>(); map.set("a", "b"); map.clear(); await helper(page); [1].fill(0); await helper(page);',
    ),
    body("const erased: any = app.settings.saveButton; await erased.click(); await helper(page);"),

    // a part behind a binding is still its driver
    body("await app.settings.notifyButton.click(); await expect(app.settings.panel).toBeVisible();"),

    // paths that all observe
    body(
      'await app.settings.saveButton.click(); if (flag) { await expect(app.settings.panel).toBeVisible(); } else { await expect(app.sidebar).toBeVisible(); } await app.sidebar.channel("a").click(); await expect(app.sidebar).toBeVisible();',
    ),
    body(
      "for (const item of items) { await app.sidebar.channel(item).click(); await expect(app.sidebar).toBeVisible(); } await helper(page);",
    ),
    body(
      "try { await app.settings.saveButton.click(); await expect(app.settings.panel).toBeVisible(); } catch { await expect(app.sidebar).toBeVisible(); } await helper(page);",
    ),
    body(
      'switch (items[0]) { case "a": await app.settings.saveButton.click(); await expect(app.settings.panel).toBeVisible(); break; default: break; } await helper(page);',
    ),

    // an action that throws ends its path
    body('await app.settings.saveButton.click(); throw new Error("x");'),

    // a finally that only observes
    body(
      "try { await app.settings.saveButton.click(); await expect(app.settings.panel).toBeVisible(); } finally { await expect(app.sidebar).toBeVisible(); } await helper(page);",
    ),

    // a finally continues the normal exit: on a throw the function fails after it, so cleanup there is no turning away
    body(
      "try { await app.settings.saveButton.click(); await expect(app.settings.panel).toBeVisible(); } finally { await helper(page); }",
    ),
    body('try { await app.settings.saveButton.click(); throw new Error("x"); } finally { await helper(page); }'),

    // settle under another name still observes itself
    aliased(
      "await hold(app.settings.saveButton, {wait: Api.CreatePost}).click(); await hold(app.settings.saveButton, {wait: Api.CreatePost}).click();",
    ),

    // settle through a const alias still observes itself
    body(
      "const hold = settle; await hold(app.settings.saveButton, {wait: Api.CreatePost}).click(); await hold(app.settings.saveButton, {wait: Api.CreatePost}).click();",
    ),

    // settle through a namespace import still observes itself
    namespaced(
      "await runtime.settle(app.settings.saveButton, {wait: Api.CreatePost}).click(); await runtime.settle(app.settings.saveButton, {wait: Api.CreatePost}).click();",
    ),

    // a returned composition is the caller's to await
    body("return Promise.all([waitForApi(page, Api.CreatePost), app.settings.saveButton.click()]);"),

    // actions in a chain need no observation between them: Playwright waits for the target of each
    body(
      'await app.settings.saveButton.click(); await app.sidebar.channel("a").click(); await expect(app.sidebar).toBeVisible();',
    ),
    body(
      'await page.keyboard.press("Enter"); await page.keyboard.press("Enter"); await expect(app.sidebar).toBeVisible();',
    ),
    body(
      "await app.settings.saveButton.locator.click(); await app.postMenu.deleteMenuItem.click(); await expect(app.sidebar).toBeVisible();",
    ),
    body(
      'await app.settings.tab("info").select(); await app.settings.saveButton.click(); await expect(app.sidebar).toBeVisible();',
    ),
    body(
      "await app.settings.nameTextbox.blur(); await app.settings.saveButton.click(); await expect(app.sidebar).toBeVisible();",
    ),
    body(
      'await app.post("p").menuButton.click(); await app.postMenu.deleteMenuItem.click(); await expect(app.post("p").deleteModal).toBeVisible();',
    ),
    body(
      'await app.postMenu.deleteMenuItem.click(); await app.post("p").deleteModal.confirmButton.click(); await expect(app.sidebar).toBeVisible();',
    ),
    body(
      'await app.settings.saveButton.click(); await app.sidebar.channel("a").click(); await app.sidebar.channel("b").click(); await expect(app.sidebar).toBeVisible();',
    ),
    body(
      "for (const item of items) { await app.sidebar.channel(item).click(); } await expect(app.sidebar).toBeVisible();",
    ),

    // an observed action ends a chain that comes before it
    body(
      "await app.settings.saveButton.click(); await settle(app.settings.saveButton, {wait: Api.CreatePost}).click();",
    ),
    body(
      "await app.settings.saveButton.click(); await Promise.all([waitForApi(page, Api.CreatePost), app.settings.saveButton.click()]);",
    ),
    body('await app.settings.saveButton.click(); await app.post("p").menuButton.clickTo(app.postMenu);'),

    // a path that skips the observation of an earlier action is chained into the next action
    body(
      'await app.settings.saveButton.click(); if (flag) { await expect(app.settings.panel).toBeVisible(); } await app.sidebar.channel("a").click(); await expect(app.sidebar).toBeVisible();',
    ),

    // a disable silences one report and keeps the state: a later chained action absorbs it
    body(
      'await app.settings.saveButton.click();\n// eslint-disable-next-line rule-to-test/e2e-observe-actions -- under test\nawait helper(page);\nawait app.sidebar.channel("a").click(); await expect(app.sidebar).toBeVisible();',
    ),
  ],
  invalid: [
    // the last action of a chain is still the one that must be observed
    // an optional call may not run, so it does not observe the action before it
    body(
      "await app.settings.saveButton.click();\nconst button = flag ? app.settings.saveButton : undefined;\nawait button?.clickTo(app.postMenu);\nawait helper(page);",
      [
        {
          messageId: "away",
          line: 6,
          data: { earlier: "app.settings.saveButton.click()", what: "the next awaited call" },
        },
      ],
    ),

    // Playwright's own names for actions are actions of a raw locator too
    withLocator('await l.selectOption("a"); await helper(page);', [{ messageId: "away" }]),

    // a bare return cannot throw into the catch: the click is reported where the function returns, once, not again at the catch
    body("try { await app.settings.saveButton.click(); return; } catch { await helper(page); }", [
      { messageId: "away", data: { earlier: "app.settings.saveButton.click()", what: "returning" } },
    ]),

    // the right of a destructuring assignment runs before the target's computed keys
    body(
      "let x; ({[(await helper(page), 'x')]: x} = (await app.settings.saveButton.click(), {x: 1})); await expect(app.settings.panel).toBeVisible();",
      [{ messageId: "away" }],
    ),

    // a logical assignment may skip its right side; a member target and computed class names are evaluated
    body(
      "await app.settings.saveButton.click(); let flag = false; flag &&= (await expect(app.settings.panel).toBeVisible(), true); await helper(page);",
      [{ messageId: "away" }],
    ),
    body(
      "await app.settings.saveButton.click(); ({x: slots[(await helper(page), 'key')]} = {x: 1}); await expect(app.settings.panel).toBeVisible();",
      [{ messageId: "away" }],
    ),
    body(
      "await app.settings.saveButton.click(); class C { [(await helper(page), 'method')]() {} } await expect(app.settings.panel).toBeVisible();",
      [{ messageId: "away" }],
    ),

    // `for await` awaits the iterator, class heritage runs with the declaration
    body(
      "await app.settings.saveButton.click(); for await (const item of stream) {} await expect(app.settings.panel).toBeVisible();",
      [{ messageId: "away" }],
    ),
    body(
      "await app.settings.saveButton.click(); class Derived extends (await helper(page), Base) {} await expect(app.settings.panel).toBeVisible();",
      [{ messageId: "away" }],
    ),

    // a catch binding's default runs before the body can observe the click
    body(
      "await app.settings.saveButton.click(); try { throw {}; } catch ({ x = await helper(page) }) { await expect(app.settings.panel).toBeVisible(); }",
      [{ messageId: "away" }],
    ),

    // a synchronous call can throw into the catch; a static block runs with the class; an unawaited observing call
    // observes nothing; a default-exported class's heritage runs
    body("try { await app.settings.saveButton.click(); fail(); } catch { await helper(page); }", [
      { messageId: "away" },
      { messageId: "away" },
    ]),
    body(
      "try { await app.settings.saveButton.click(); class C { static { throw 0; } } } catch { await helper(page); }",
      [{ messageId: "away" }],
    ),
    body("await app.settings.saveButton.click(); app.post('p').menuButton.clickTo(app.postMenu); await helper(page);", [
      { messageId: "away" },
    ]),

    // a constructor can throw into the catch; `while (true)` has no normal exit
    body("try { await app.settings.saveButton.click(); new Failure(); } catch { await helper(page); }", [
      { messageId: "away" },
      { messageId: "away" },
    ]),

    // computed names are evaluated before the static blocks and fields; a property read does not await a call
    body(
      "try { class C { static { throw 0; } [(await app.settings.saveButton.click(), 'm')]() {} } } catch { await helper(page); }",
      [{ messageId: "away" }],
    ),
    body(
      "await app.settings.saveButton.click(); void app.post('p').menuButton.clickTo(app.postMenu).constructor; await helper(page);",
      [{ messageId: "away" }],
    ),

    // a static field's initializer runs with the class definition
    body(
      "try { await app.settings.saveButton.click(); class C { static value = fail(); } } catch { await helper(page); }",
      [{ messageId: "away" }, { messageId: "away" }],
    ),

    // a loop's expression target is evaluated before its body can observe the click
    body(
      "await app.settings.saveButton.click();\nfor (slots[(await helper(page), 'key')] of [1]) {\nawait expect(app.settings.panel).toBeVisible();\n}",
      [{ messageId: "away", line: 4 }],
    ),

    // a `break` runs its `finally` first: what it does reaches the code after the loop
    body(
      "for (const x of xs) { try { break; } finally { await app.settings.saveButton.click(); } } await helper(page);",
      [{ messageId: "away" }],
    ),

    // a destructuring default runs after the initializer: an await in it is a boundary
    body(
      "await app.settings.saveButton.click(); const {x = await helper(page)} = {} as {x?: void}; await expect(app.settings.panel).toBeVisible();",
      [{ messageId: "away" }],
    ),

    // `default` is entered after every selector ran, wherever it is written
    body(
      "switch (flag) {\ndefault:\nawait helper(page);\nbreak;\ncase (await app.settings.saveButton.click(), true):\nawait expect(app.settings.panel).toBeVisible();\nbreak;\n}",
      [{ messageId: "away", line: 5 }],
    ),

    // an awaited assertion that does not observe the page is still an await after the action
    body(
      "await app.settings.saveButton.click(); await expect(Promise.resolve(1)).resolves.toBe(1); await expect(app.settings.panel).toBeVisible();",
      [{ messageId: "away" }],
    ),
    withLocator("await l.setChecked(true); await helper(page);", [{ messageId: "away" }]),
    withLocator('await l.pressSequentially("a"); await helper(page);', [{ messageId: "away" }]),

    // a switch case's expression runs when the case is tested
    body("switch (flag) { case (await app.settings.saveButton.click(), true): break; } await helper(page);", [
      { messageId: "away" },
    ]),

    // an exported declaration runs its initializer
    topLevel("export const saved = await app.settings.saveButton.click();\nawait helper(page);", [
      { messageId: "away" },
    ]),

    // what the waiters and the action of an accepted Promise.all evaluate comes before it
    body(
      "async function findButton() { return app.settings.saveButton; } await app.settings.saveButton.click(); await Promise.all([waitForApi(page, Api.CreatePost), (await findButton()).click()]);",
      [{ messageId: "away" }],
    ),

    // a break leaves a do-while without evaluating its test
    body(
      "await app.settings.saveButton.click(); do { break; } while ((await expect(app.settings.panel).toBeVisible(), flag)); await helper(page);",
      [{ messageId: "away" }],
    ),

    // what an observing assertion is called on runs before it observes
    body(
      "await app.settings.saveButton.click(); await expect((await helper(page), app.settings.panel)).toBeVisible();",
      [{ messageId: "away" }],
    ),

    body('await app.settings.saveButton.click(); await app.sidebar.channel("a").click();', [{ messageId: "away" }]),
    body('await app.settings.saveButton.click(); await app.sidebar.channel("a").click(); await helper(page);', [
      { messageId: "away" },
    ]),
    body(
      'await app.settings.saveButton.click(); await settle(app.settings.saveButton, {wait: Api.CreatePost}).click(); await app.sidebar.channel("a").click(); await helper(page);',
      [{ messageId: "away" }],
    ),

    // the receiver of an action is evaluated before it
    body(
      "async function findButton() { return app.settings.saveButton; } await app.settings.saveButton.click(); await (await findButton()).click(); await expect(app.settings.panel).toBeVisible();",
      [{ messageId: "away" }],
    ),

    // rule 2: turning away
    body("await app.settings.saveButton.click(); await helper(page);", [{ messageId: "away" }]),
    body('await app.settings.nameTextbox.fill("a"); await page.goto("/");', [{ messageId: "away" }]),
    body("await app.settings.saveButton.click();", [{ messageId: "away" }]),
    body('await app.settings.nameTextbox.fill("a"); return;', [{ messageId: "away" }]),
    {
      code: `${IMPORTS}export const f = () => app.settings.saveButton.click();`,
      filename,
      errors: [{ messageId: "away" }],
    },
    body("return app.settings.saveButton.click();", [{ messageId: "away" }]),

    // not observations
    body("await app.settings.saveButton.click(); expect(await app.settings.panel.locator.isVisible()).toBe(true);", [
      { messageId: "away" },
    ]),
    body("await app.settings.saveButton.click(); expect(app.settings.panel).toBeVisible(); await helper(page);", [
      { messageId: "away" },
    ]),
    body(
      "await app.settings.saveButton.click(); await expect.soft(app.settings.panel).toBeVisible(); await helper(page);",
      [{ messageId: "away" }],
    ),

    // paths join by "pending on any path"

    body(
      "await app.settings.saveButton.click(); if (flag) { await expect(app.settings.panel).toBeVisible(); } await helper(page);",
      [{ messageId: "away" }],
    ),
    body(
      "await app.settings.saveButton.click(); flag && await expect(app.settings.panel).toBeVisible(); await helper(page);",
      [{ messageId: "away" }],
    ),

    // a loop body that may run zero times supplies no observation
    body(
      "await app.settings.saveButton.click(); for (const item of items) { await expect(app.sidebar.channel(item)).toBeVisible(); } await helper(page);",
      [{ messageId: "away" }],
    ),
    body(
      'while (flag) { await app.sidebar.channel("a").click(); if (flag) { break; } await expect(app.sidebar).toBeVisible(); } await helper(page);',
      [{ messageId: "away" }],
    ),

    // try/catch: an observation inside try does not clear the catch edge
    body(
      "try { await app.settings.saveButton.click(); await expect(app.settings.panel).toBeVisible(); } catch { await helper(page); }",
      [{ messageId: "away" }],
    ),

    // another module's settle that returns the driver is no settle: its click is an ordinary, unobserved one
    fake("await fakeSettle(app.settings.saveButton).click();", [{ messageId: "away" }]),

    // a finally that returns swallows the throw: what the throw left pending is checked there
    body(
      'try { await app.settings.saveButton.click(); if (flag) { throw new Error("x"); } await expect(app.settings.panel).toBeVisible(); } finally { return; }',
      [{ messageId: "away" }],
    ),
    body(
      'try { await helper(page); } catch { await app.settings.saveButton.click(); throw new Error("x"); } finally { return; }',
      [{ messageId: "away" }],
    ),

    // a composition that is not awaited observes nothing
    body("Promise.all([waitForApi(page, Api.CreatePost), app.settings.saveButton.click()]); await helper(page);", [
      { messageId: "away" },
    ]),

    // switch fall-through
    body(
      'switch (items[0]) { case "a": await app.settings.saveButton.click(); case "b": await helper(page); break; default: break; }',
      [{ messageId: "away" }],
    ),

    // continue skips the observation of its iteration
    body(
      "for (const item of items) { await app.sidebar.channel(item).click(); if (flag) { continue; } await expect(app.sidebar).toBeVisible(); } await helper(page);",
      [{ messageId: "away" }],
    ),

    // rule 2 reports an action once, at its first boundary
    body("await app.settings.saveButton.click(); await helper(page); await helper(page); return;", [
      { messageId: "away", line: 3 },
    ]),

    // unsupported forms
    body(
      "await Promise.race([waitForApi(page, Api.CreatePost), app.settings.saveButton.click()]); await expect(app.sidebar).toBeVisible();",
      [{ messageId: "unsupported" }],
    ),
    body(
      "await Promise.all([app.settings.saveButton.click(), waitForApi(page, Api.CreatePost)]); await expect(app.sidebar).toBeVisible();",
      [{ messageId: "unsupported" }],
    ),
    body("await app.settings.saveButton.click().then(() => 1); await expect(app.sidebar).toBeVisible();", [
      { messageId: "unsupported" },
    ]),
    body('const button = app.settings.saveButton; await button["click"](); await expect(app.sidebar).toBeVisible();', [
      { messageId: "unsupported" },
    ]),
    body("const click = app.settings.saveButton.click; await helper(page); void click;", [
      { messageId: "unsupported" },
    ]),

    // a local `Promise` is not the global one: its `all` consumes nothing
    body(
      "const Promise = {all: (_values: unknown[]) => undefined}; await Promise.all([waitForApi(page, Api.CreatePost), app.settings.saveButton.click()]); await helper(page);",
      [{ messageId: "away" }],
    ),

    // Playwright's own action names count too: an extracted `selectOption` is an action taken off its locator
    body("const pick = page.locator('x').selectOption.bind(page.locator('x')); await helper(page); void pick;", [
      { messageId: "unsupported" },
    ]),
  ],
});

ruleTester.run("e2e-no-floating-actions", noFloatingActions, {
  valid: [
    // the await consumes whichever branch of a conditional runs
    body(
      'await (flag ? app.settings.saveButton.click() : app.sidebar.channel("a").click()); await expect(app.settings.panel).toBeVisible();',
    ),

    // the last operand of a sequence is the value awaited
    body("await (0, app.settings.saveButton.click());"),

    // an awaited `||` hands on its left operand when it is a promise
    body("await (app.settings.saveButton.click() || fallback());"),

    // the right operand of an awaited `&&` is what the await consumes
    body("await (flag && expect(app.settings.panel).toBeVisible());"),

    body("await app.settings.saveButton.click();"),
    body("await settle(app.settings.saveButton, {wait: Api.CreatePost}).click();"),
    body("await Promise.all([waitForApi(page, Api.CreatePost), app.settings.saveButton.click()]);"),
    body("await expect(app.settings.panel).toBeVisible();"),
    body("await expect.poll(() => 1).toBe(1);"),
    body("expect(1).toBe(1); expect(items).toEqual([]);"),
    body("return app.settings.saveButton.click();"),
    { code: `${IMPORTS}export const f = () => app.settings.saveButton.click();`, filename },
    body('const map = new Map<string, string>(); map.set("a", "b"); [1].fill(0);'),
    body("return Promise.all([waitForApi(page, Api.CreatePost), app.settings.saveButton.click()]);"),
    aliased("await hold(app.settings.saveButton, {wait: Api.CreatePost}).click();"),
    namespaced("await runtime.settle(app.settings.saveButton, {wait: Api.CreatePost}).click();"),

    // a local function named settle is not the runtime's: neither an action nor a detached settle
    {
      code: `${LOCAL_SETTLE}export async function f() {\nsettle(app.settings.saveButton).click();\nconst held = settle(app.settings.saveButton);\nawait held.click();\n}`,
      filename,
    },

    // a project type named like a Playwright receiver is not one
    {
      code: "import {keyboard} from './local_types';\nexport async function f() {\nkeyboard.press('a');\n}",
      filename,
    },
  ],
  invalid: [
    // `.resolves` and `.rejects` make every matcher return a promise
    body("expect(Promise.resolve(1)).resolves.toBe(1);", [{ messageId: "assertion" }]),

    body("await (app.settings.saveButton.click(), helper(page));", [{ messageId: "action" }]),

    // `forEach` and a discarded `map` drop the promises their callbacks return
    body("rows.forEach((row) => expect(row).toBeVisible());", [{ messageId: "assertion" }]),
    body("rows.forEach((row) => { return expect(row).toBeVisible(); });", [{ messageId: "assertion" }]),
    body("rows.map((row) => expect(row).toBeVisible());", [{ messageId: "assertion" }]),
    body("app.settings.saveButton.click();", [{ messageId: "action" }]),
    body("void app.settings.saveButton.click();", [{ messageId: "action" }]),
    body('page.keyboard.press("Enter");', [{ messageId: "action" }]),
    body("settle(app.settings.saveButton, {wait: Api.CreatePost}).click();", [{ messageId: "action" }]),
    body("expect(app.settings.panel).toBeVisible();", [{ messageId: "assertion" }]),
    body("expect.poll(() => 1).toBe(1);", [{ messageId: "assertion" }]),
    body("expect(async () => {}).toPass();", [{ messageId: "assertion" }]),
    body("const pending = app.settings.saveButton.click(); await pending;", [{ messageId: "action" }]),
    body("await Promise.race([app.settings.saveButton.click()]);", [{ messageId: "action" }]),

    // the accepted composition is handled only when it is itself awaited or returned
    body("Promise.all([waitForApi(page, Api.CreatePost), app.settings.saveButton.click()]);", [
      { messageId: "action" },
    ]),
    body("void Promise.all([waitForApi(page, Api.CreatePost), app.settings.saveButton.click()]);", [
      { messageId: "action" },
    ]),

    // a settle stored, or with its verb read off, hides the action
    body("const saving = settle(app.settings.saveButton, {wait: Api.CreatePost}); await saving.click();", [
      { messageId: "settled" },
    ]),
    body("const click = settle(app.settings.saveButton, {wait: Api.CreatePost}).click; await click();", [
      { messageId: "settled" },
    ]),
    body("await helper(settle(app.settings.saveButton, {wait: Api.CreatePost}) as never);", [{ messageId: "settled" }]),

    // settle under another name is still an action
    aliased("hold(app.settings.saveButton, {wait: Api.CreatePost}).click();", [{ messageId: "action" }]),

    // another module's settle is no settle: its click is a driver action like any other, and storing it is not a settle
    fake("fakeSettle(app.settings.saveButton).click();", [{ messageId: "action" }]),

    // and through a const alias of the function, called on the spot or stored
    body("const hold = settle; hold(app.settings.saveButton, {wait: Api.CreatePost}).click();", [
      { messageId: "action" },
    ]),
    body(
      "const hold = settle; const saving = hold(app.settings.saveButton, {wait: Api.CreatePost}); await saving.click();",
      [{ messageId: "settled" }],
    ),

    // and through a namespace import, called on the spot or stored
    namespaced("runtime.settle(app.settings.saveButton, {wait: Api.CreatePost}).click();", [{ messageId: "action" }]),
    namespaced(
      "const saving = runtime.settle(app.settings.saveButton, {wait: Api.CreatePost}); await saving.click();",
      [{ messageId: "settled" }],
    ),
  ],
});

ruleTester.run("e2e-no-locator-action", noLocatorAction, {
  valid: [
    // options held in a variable are exempt like options written in place
    body("const opts = {force: true}; await app.settings.titleText.locator.hover(opts);"),

    // options typed as a union of objects are options too
    body(
      "declare const opts: {force: true} | {position: {x: number; y: number}}; await app.settings.titleText.locator.hover(opts);",
    ),
    body("await app.settings.saveButton.click();"),
    body("await expect(app.settings.saveButton.locator).toBeVisible();"),
    body('await page.locator("x").click();'),

    // a scope is no driver: its locator is the only way to act on it
    body("await app.settings.panel.locator.hover();"),

    // a driver without the verb: a text driver has no click, a button no fill
    body("await app.settings.titleText.locator.click();"),
    body('await app.settings.saveButton.locator.fill("a");'),

    // Playwright options: only click takes them, so another action with options stays on the locator
    body("await app.settings.titleText.locator.hover({force: true});"),

    // a click with options needs a driver click: a tab's select() takes none
    body('await app.settings.tab("info").locator.click({button: "right"});'),

    // reads are not actions
    body("const box = await app.settings.saveButton.locator.boundingBox(); void box;"),
    body("const text = await app.settings.saveButton.locator.toString(); void text;"),
  ],
  invalid: [
    body("await app.settings.saveButton.locator.click();", [
      {
        message:
          "Act through the driver: `app.settings.saveButton.click(…)`, not `app.settings.saveButton.locator.click(…)`.",
      },
    ]),
    body('await app.settings.nameTextbox.locator.fill("a");', [{ message: /nameTextbox\.fill/ }]),
    body('await app.settings.nameTextbox.locator.pressSequentially("a");', [{ message: /nameTextbox\.type/ }]),
    body('await app.settings.tab("info").locator.click();', [{ message: /tab\("info"\)\.select/ }]),
    body('await app.sidebar.channel("a").locator.click();', [{ message: /channel\("a"\)\.click/ }]),
    body("await app.settings.titleText.locator.hover();", [{ message: /titleText\.hover/ }]),
    body("await app.settings.notifyButton.locator.focus();", [{ message: /notifyButton\.focus/ }]),
    body('await app.settings.saveButton.locator.click({button: "right"});', [
      {
        message:
          "Act through the driver: `app.settings.saveButton.click(…)`, not `app.settings.saveButton.locator.click(…)`.",
      },
    ]),
    body('await app.sidebar.channel("a").locator.click({modifiers: ["Alt"]});', [{ message: /channel\("a"\)\.click/ }]),
  ],
});

// The guarded rules exist here as no-ops, so the directives under test resolve.
const noop = { create: () => ({}) };
new RuleTester({
  plugins: {
    "test-surface": {
      rules: {
        "e2e-observe-actions": noop,
        "e2e-no-floating-actions": noop,
        "e2e-no-literal-locators": noop,
        "e2e-no-url-assertions": noop,
      },
    },
  },
  linterOptions: { reportUnusedDisableDirectives: "off" },
}).run("e2e-disable-reason", disableReason, {
  valid: [
    { code: "// eslint-disable-next-line test-surface/e2e-observe-actions -- the menu closes itself\nf();" },
    { code: "/* eslint-disable test-surface/e2e-no-floating-actions -- fire and forget by design */" },
    {
      code: "// eslint-disable-next-line test-surface/e2e-no-literal-locators -- the role and name are the subject of this check\nf();",
    },
    {
      code: "// eslint-disable-next-line test-surface/e2e-no-url-assertions -- the redirect target is the subject\nf();",
    },
    { code: "// eslint-disable-next-line no-console\nf();" },
    { code: "// a comment about eslint-disable\nf();" },
  ],
  invalid: [
    { code: "// eslint-disable-next-line test-surface/e2e-observe-actions\nf();", errors: [{ messageId: "reason" }] },
    {
      code: "f(); /* eslint-disable-line test-surface/e2e-no-floating-actions -- */",
      errors: [{ messageId: "reason" }],
    },
    { code: "/* eslint-disable no-console, test-surface/e2e-observe-actions */", errors: [{ messageId: "reason" }] },
    {
      code: "// eslint-disable-next-line test-surface/e2e-no-literal-locators\nf();",
      errors: [{ messageId: "reason" }],
    },
    { code: "// eslint-disable-next-line test-surface/e2e-no-url-assertions\nf();", errors: [{ messageId: "reason" }] },
    { code: "// eslint-disable-next-line\nf();", errors: [{ messageId: "unnamed" }] },

    // the forms that silence this rule too are reported where the directive does not reach
    { code: "f(); // eslint-disable-line", errors: [{ messageId: "unnamed" }] },
    { code: "f();\ng(); /* eslint-disable-line */", errors: [{ messageId: "unnamed", line: 1 }] },
    { code: "/* eslint-disable */\nf();", errors: [{ messageId: "unnamed" }] },
    { code: "f();\n/* eslint-disable -- every rule */\ng();", errors: [{ messageId: "unnamed", line: 1 }] },
  ],
});
