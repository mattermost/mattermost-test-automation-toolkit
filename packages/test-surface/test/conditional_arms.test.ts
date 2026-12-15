// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import assert from "node:assert/strict";
import { test } from "node:test";

import { scanSource } from "./helpers.ts";

const MENU = [
  "import React from 'react';",
  "type Button = {testId: string};",
  "function Menu({menuButton}: {menuButton?: Button | null}) {",
  "  return <div>{menuButton ? <button data-testid={menuButton.testId}/> : null}</div>;",
  "}",
].join("\n");

const templates = (source: string) => scanSource({ "a.tsx": source }).manifest.elements.map((e) => e.template);

test("values: an object prop given in one arm of a ternary resolves, whichever arm holds it", () => {
  assert.deepEqual(
    templates(
      `${MENU}\nexport const P = ({mobile}: {mobile: boolean}) => <Menu menuButton={mobile ? undefined : {testId: 'picker.open--button'}}/>;\n`,
    ),
    ["picker.open--button"],
  );
  assert.deepEqual(
    templates(
      `${MENU}\nexport const P = ({mobile}: {mobile: boolean}) => <Menu menuButton={mobile ? {testId: 'picker.open--button'} : null}/>;\n`,
    ),
    ["picker.open--button"],
  );
});

test("values: both arms of a ternary that each hold an object give both ids", () => {
  assert.deepEqual(
    templates(
      `${MENU}\nexport const P = ({mobile}: {mobile: boolean}) => <Menu menuButton={mobile ? {testId: 'picker.touch--button'} : {testId: 'picker.open--button'}}/>;\n`,
    ).sort(),
    ["picker.open--button", "picker.touch--button"],
  );
});

test("values: an object behind && resolves", () => {
  assert.deepEqual(
    templates(
      `${MENU}\nexport const P = ({on}: {on: boolean}) => <Menu menuButton={on && {testId: 'picker.open--button'}}/>;\n`,
    ),
    ["picker.open--button"],
  );
});

test("values: a fallback object with ?? or || is read where the first is not given", () => {
  for (const op of ["??", "||"]) {
    const given = (init: string) =>
      `${MENU}\nconst GIVEN: Button | undefined = ${init};\nexport const P = () => <Menu menuButton={GIVEN ${op} {testId: 'picker.fallback--button'}}/>;\n`;
    assert.deepEqual(templates(given("undefined")), ["picker.fallback--button"], op);
    const both = scanSource({ "a.tsx": given("{testId: 'picker.custom--button'}") });
    const found = both.manifest.elements.map((e) => e.template);
    assert.ok(found.includes("picker.custom--button"), `${op}: ${found.join(", ")}`);
    assert.ok(!found.includes("{key}"), `${op}: ${found.join(", ")}`);
  }
});

test("values: a conditional object carried in a const and a prop still resolves where it is spread", () => {
  const source = [
    "import React from 'react';",
    "type Props = {testIdScope?: string};",
    "function Menu({testIdScope}: Props) {",
    "  return <button data-testid={testIdScope ? `${testIdScope}.open--button` : undefined}/>;",
    "}",
    "function Toolbar({actions}: {actions: Props | null}) {",
    "  return actions ? <Menu {...actions}/> : null;",
    "}",
    "export function Editor({scope, inToolbar}: {scope: string; inToolbar: boolean}) {",
    "  const props = {testIdScope: `${scope}.ai_actions`};",
    "  return <Toolbar actions={inToolbar ? null : props}/>;",
    "}",
    "export const Root = () => <Editor scope='center' inToolbar={false}/>;",
  ].join("\n");
  assert.deepEqual(templates(source), ["center.ai_actions.open--button"]);
});

test("values: a mount that gives no object, or one arm that gives none, adds no instance", () => {
  const out = scanSource({
    "a.tsx": [
      MENU,
      "export const A = ({mobile}: {mobile: boolean}) => <Menu menuButton={mobile ? undefined : {testId: 'a.open--button'}}/>;",
      "export const B = () => <Menu menuButton={undefined}/>;",
      "export const C = () => <Menu/>;",
      "",
    ].join("\n"),
  });
  const element = out.manifest.elements.find((e) => e.template === "a.open--button");
  assert.ok(element, "the element is found");
  assert.equal(element.instances.length, 1, JSON.stringify(element.instances));
  assert.equal(out.manifest.elements.length, 1);
});

test("values: an arm that does not hold the object adds no unresolved id", () => {
  const out = scanSource({
    "a.tsx": `${MENU}\nexport const P = ({mobile}: {mobile: boolean}) => <Menu menuButton={mobile ? undefined : {testId: 'picker.open--button'}}/>;\n`,
  });
  assert.equal(
    out.diagnostics.filter((d) => d.rule === "unscoped" || d.rule === "unresolved").length,
    0,
    JSON.stringify(out.diagnostics),
  );
});

test("values: an object that is the same in both arms of a prop path is not read twice", () => {
  assert.deepEqual(
    templates(
      `${MENU}\nexport const P = ({mobile}: {mobile: boolean}) => <Menu menuButton={mobile ? {testId: 'picker.open--button'} : {testId: 'picker.open--button'}}/>;\n`,
    ),
    ["picker.open--button"],
  );
});

test("values: a null arm that a later filter removes is not read as a missing id", () => {
  const out = scanSource({
    "a.tsx": [
      "import React from 'react';",
      "type Row = {field: {name: string}};",
      "const ITEMS = [{on: true, name: 'a'}, {on: false, name: 'b'}];",
      "export function List() {",
      "  const rows = ITEMS.map((item) => (item.on ? {field: {name: item.name}} : null)).filter((row): row is Row => row !== null);",
      "  return <div>{rows.map(({field}) => <i key={field.name} data-testid={`list.row:${field.name}`}/>)}</div>;",
      "}",
      "",
    ].join("\n"),
  });
  assert.deepEqual(
    out.diagnostics.filter((d) => d.rule === "undefined" || d.severity === "error"),
    [],
  );
});
