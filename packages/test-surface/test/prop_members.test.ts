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

const templates = (lines: string[]) =>
  scanSource({ "a.tsx": [MENU, ...lines, ""].join("\n") }).manifest.elements.map((e) => e.template);

test("values: a member of an object prop passed on by a destructured prop is read at the mount that gave it", () => {
  assert.deepEqual(
    templates([
      "function Outer({given}: {given?: Button}) {",
      "  return <Menu menuButton={given}/>;",
      "}",
      "export const A = () => <Outer given={{testId: 'a.open--button'}}/>;",
    ]),
    ["a.open--button"],
  );
});

test("values: a member of an object prop passed on as props.name is read at the mount that gave it", () => {
  assert.deepEqual(
    templates([
      "function Outer(props: {given?: Button}) {",
      "  return <Menu menuButton={props.given}/>;",
      "}",
      "export const A = () => <Outer given={{testId: 'a.open--button'}}/>;",
    ]),
    ["a.open--button"],
  );
});

test("values: an object prop passed on through two components keeps its members", () => {
  assert.deepEqual(
    templates([
      "function Inner({button}: {button?: Button}) {",
      "  return <Menu menuButton={button}/>;",
      "}",
      "function Outer({given}: {given?: Button}) {",
      "  return <Inner button={given}/>;",
      "}",
      "export const A = () => <Outer given={{testId: 'a.open--button'}}/>;",
    ]),
    ["a.open--button"],
  );
});

test("values: each mount of the outer component gives its own object, and a mount that gives none adds nothing", () => {
  const out = scanSource({
    "a.tsx": [
      MENU,
      "function Outer({given}: {given?: Button}) {",
      "  return <Menu menuButton={given}/>;",
      "}",
      "export const A = () => <Outer given={{testId: 'a.open--button'}}/>;",
      "export const B = () => <Outer given={{testId: 'b.open--button'}}/>;",
      "export const C = () => <Outer/>;",
      "",
    ].join("\n"),
  });
  assert.deepEqual(out.manifest.elements.map((e) => e.template).sort(), ["a.open--button", "b.open--button"]);
  assert.equal(out.diagnostics.filter((d) => d.rule === "unscoped").length, 0, JSON.stringify(out.diagnostics));
});

test("values: a fallback object with ?? or || beside a prop is read where the prop is not given, with the prop where it is", () => {
  for (const op of ["??", "||"]) {
    const outer = [
      "function Outer({given}: {given?: Button}) {",
      `  return <Menu menuButton={given ${op} {testId: 'fallback--button'}}/>;`,
      "}",
    ];
    assert.deepEqual(templates([...outer, "export const A = () => <Outer/>;"]), ["fallback--button"], op);
    const both = templates([
      ...outer,
      "export const A = () => <Outer given={{testId: 'custom--button'}}/>;",
      "export const B = () => <Outer/>;",
    ]);
    assert.ok(both.includes("custom--button") && both.includes("fallback--button"), `${op}: ${both.join(", ")}`);
    assert.ok(!both.includes("{key}"), `${op}: ${both.join(", ")}`);
  }
});

test("values: a prop whose object is not known at any mount is still unresolved data", () => {
  const found = templates([
    "function Outer({given}: {given?: Button}) {",
    "  return <Menu menuButton={given}/>;",
    "}",
    "export const A = ({button}: {button: Button}) => <Outer given={button}/>;",
  ]);
  assert.deepEqual(found, ["{key}"]);
});

test("values: a component that renders itself with its own prop does not loop", () => {
  const found = templates([
    "function Tree({node, depth}: {node?: Button; depth: number}) {",
    "  return <div><Menu menuButton={node}/>{depth > 0 && <Tree node={node} depth={depth - 1}/>}</div>;",
    "}",
    "export const A = () => <Tree node={{testId: 'a.open--button'}} depth={2}/>;",
  ]);
  assert.ok(found.includes("a.open--button"), found.join(", "));
});
