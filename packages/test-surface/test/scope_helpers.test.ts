// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import assert from "node:assert/strict";
import { test } from "node:test";

import { scanSource } from "./helpers.ts";

const MOUNTS = [
  "export const A = () => (",
  "  <div>",
  "    <Editor location='center'/>",
  "    <Editor location='rhs'/>",
  "    <Editor location='modal'/>",
  "  </div>",
  ");",
].join("\n");

/** An `Editor` whose element id starts with the scope `chooser` picks for its `location`; the mounts follow it. */
const editor = (chooser: string, body = "") =>
  [
    "import React from 'react';",
    "type Loc = 'center' | 'rhs' | 'modal';",
    chooser,
    "function Editor({location}: {location: Loc}) {",
    body || "  const scope = scopeOf(location);",
    "  return <button data-testid={`${scope}.send--button`}/>;",
    "}",
    MOUNTS,
    "",
  ].join("\n");

/** Each template with the locations of the `<Editor location='…'/>` mounts it is attributed to (none when no mount is). */
const mountsOf = (source: string): Record<string, string[]> => {
  const out = scanSource({ "a.tsx": source });
  const lines = source.split("\n");
  return Object.fromEntries(
    out.manifest.elements.map((e) => [
      e.template,
      [
        ...new Set(
          e.instances.flatMap((instance) =>
            instance.via.flatMap((at) => {
              const line = lines[Number(at.split(":")[1]) - 1] ?? "";
              return [...line.matchAll(/location='(\w+)'/g)].map((match) => match[1]);
            }),
          ),
        ),
      ].sort(),
    ]),
  );
};

const PER_MOUNT = {
  "center.post.send--button": ["center"],
  "rhs.post.send--button": ["rhs"],
  "modal.post.send--button": ["modal"],
};

test("values: a scope chosen by a ternary chain on a comparison belongs to the mount that chose it", () => {
  assert.deepEqual(
    mountsOf(
      editor("const scopeOf = (l: Loc) => (l === 'center' ? 'center.post' : l === 'rhs' ? 'rhs.post' : 'modal.post');"),
    ),
    PER_MOUNT,
  );
});

test("values: a comparison in a ternary written inline in the component picks the mount too", () => {
  assert.deepEqual(
    mountsOf(
      editor(
        "",
        "  const scope = location === 'center' ? 'center.post' : location === 'rhs' ? 'rhs.post' : 'modal.post';",
      ),
    ),
    PER_MOUNT,
  );
});

test("values: a helper that returns a scope from if statements, with an early return, picks the mount", () => {
  assert.deepEqual(
    mountsOf(
      editor(
        [
          "function scopeOf(l: Loc) {",
          "  if (l === 'center') {",
          "    return 'center.post';",
          "  }",
          "  if (l === 'rhs') {",
          "    return 'rhs.post';",
          "  }",
          "  return 'modal.post';",
          "}",
        ].join("\n"),
      ),
    ),
    PER_MOUNT,
  );
});

test("values: a helper that returns a scope from if / else if / else picks the mount", () => {
  assert.deepEqual(
    mountsOf(
      editor(
        [
          "function scopeOf(l: Loc) {",
          "  if (l === 'center') {",
          "    return 'center.post';",
          "  } else if (l === 'rhs') {",
          "    return 'rhs.post';",
          "  } else {",
          "    return 'modal.post';",
          "  }",
          "}",
        ].join("\n"),
      ),
    ),
    PER_MOUNT,
  );
});

test("values: a helper that returns a scope from a switch, with a default, picks the mount", () => {
  assert.deepEqual(
    mountsOf(
      editor(
        [
          "function scopeOf(l: Loc) {",
          "  switch (l) {",
          "    case 'center':",
          "      return 'center.post';",
          "    case 'rhs':",
          "      return 'rhs.post';",
          "    default:",
          "      return 'modal.post';",
          "  }",
          "}",
        ].join("\n"),
      ),
    ),
    PER_MOUNT,
  );
});

test("values: cases that share a return in a switch pick every mount they name", () => {
  assert.deepEqual(
    mountsOf(
      editor(
        [
          "function scopeOf(l: Loc) {",
          "  switch (l) {",
          "    case 'center':",
          "    case 'modal':",
          "      return 'page.post';",
          "    default:",
          "      return 'rhs.post';",
          "  }",
          "}",
        ].join("\n"),
      ),
    ),
    { "page.post.send--button": ["center", "modal"], "rhs.post.send--button": ["rhs"] },
  );
});

test("values: a scope looked up in a table by the location belongs to the mount that chose it", () => {
  assert.deepEqual(
    mountsOf(
      editor(
        [
          "const SCOPES: Record<Loc, string> = {center: 'center.post', rhs: 'rhs.post', modal: 'modal.post'};",
          "const scopeOf = (l: Loc) => SCOPES[l];",
        ].join("\n"),
      ),
    ),
    PER_MOUNT,
  );
});

test("values: a scope passed on to a child as a prop keeps the mount that chose it", () => {
  const source = [
    "import React from 'react';",
    "type Loc = 'center' | 'rhs' | 'modal';",
    "function scopeOf(l: Loc) {",
    "  if (l === 'center') {",
    "    return 'center.post';",
    "  }",
    "  return l === 'rhs' ? 'rhs.post' : 'modal.post';",
    "}",
    "function Send({scope}: {scope: string}) {",
    "  return <button data-testid={`${scope}.send--button`}/>;",
    "}",
    "function Editor({location}: {location: Loc}) {",
    "  return <Send scope={scopeOf(location)}/>;",
    "}",
    MOUNTS,
    "",
  ].join("\n");
  assert.deepEqual(mountsOf(source), PER_MOUNT);
});

test("values: a location that is only known at run time still reaches every scope the helper can choose", () => {
  const source = [
    "import React from 'react';",
    "type Loc = 'center' | 'rhs' | 'modal';",
    "const scopeOf = (l: Loc) => (l === 'center' ? 'center.post' : l === 'rhs' ? 'rhs.post' : 'modal.post');",
    "export function Editor({location}: {location: Loc}) {",
    "  return <button data-testid={`${scopeOf(location)}.send--button`}/>;",
    "}",
    "",
  ].join("\n");
  assert.deepEqual(Object.keys(mountsOf(source)).sort(), [
    "center.post.send--button",
    "modal.post.send--button",
    "rhs.post.send--button",
  ]);
});

test("values: a scope chosen for a location belongs to each mount of that location", () => {
  const source = editor("const scopeOf = (l: Loc) => (l === 'center' ? 'center.post' : 'other.post');").replace(
    "    <Editor location='modal'/>",
    "    <Editor location='center'/>",
  );
  assert.deepEqual(mountsOf(source), { "center.post.send--button": ["center"], "other.post.send--button": ["rhs"] });
});

const elements = (...lines: string[]) =>
  scanSource({ "a.tsx": ["import React, {useState} from 'react';", ...lines, ""].join("\n") })
    .manifest.elements.map((e) => e.template)
    .sort();

test("values: a comparison on state keeps both arms, as state can change after the mount", () => {
  assert.deepEqual(
    elements(
      "function Tabs({scope}: {scope: string}) {",
      "  const [tab, setTab] = useState('general');",
      "  const id = tab === 'general' ? 'general' : 'advanced';",
      "  return <i onClick={() => setTab('advanced')} data-testid={`${scope}.${id}--button`}/>;",
      "}",
      "export const A = () => <Tabs scope='settings'/>;",
    ),
    ["settings.advanced--button", "settings.general--button"],
  );
});

test("values: a message guarded by a label that state or a prop can supply is kept at a mount that gives no prop", () => {
  const found = elements(
    "type Label = {type: 'error' | 'info'; value: string} | null;",
    "function Input({testId, customMessage}: {testId: string; customMessage?: Label}) {",
    "  const [validation, setValidation] = useState<Label>(null);",
    "  const given = customMessage?.value ? customMessage : null;",
    "  const label = given?.type === 'error' ? given : validation;",
    "  const kind = label?.type === 'error' ? 'validation--alert' : 'message--text';",
    "  return <div onBlur={() => setValidation({type: 'error', value: 'x'})}>{label && <span data-testid={`${testId}.${kind}`}/>}</div>;",
    "}",
    "export const A = () => <Input testId='form.name'/>;",
    "export const B = () => <Input testId='form.other' customMessage={{type: 'info', value: 'hint'}}/>;",
  );
  assert.deepEqual(found, [
    "form.name.message--text",
    "form.name.validation--alert",
    "form.other.message--text",
    "form.other.validation--alert",
  ]);
});

test("values: a comparison read through an optional chain on a missing object is not used to drop a mount", () => {
  const found = elements(
    "type Info = {type: 'a' | 'b'} | undefined;",
    "function Row({scope, info}: {scope: string; info?: Info}) {",
    "  const kind = info?.type === 'a' ? 'first' : 'second';",
    "  return <i data-testid={`${scope}.${kind}--text`}/>;",
    "}",
    "export const A = () => <Row scope='one'/>;",
    "export const B = () => <Row scope='two' info={{type: 'a'}}/>;",
  );
  assert.ok(found.includes("one.second--text") && found.includes("two.first--text"), found.join(", "));
});
