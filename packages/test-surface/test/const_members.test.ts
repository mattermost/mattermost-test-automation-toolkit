// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import assert from "node:assert/strict";
import { test } from "node:test";

import { scanSource } from "./helpers.ts";

const MOUNTS = [
  "export const A = () => (",
  "  <div>",
  "    <Editor location={Locations.CENTER}/>",
  "    <Editor location={Locations.RHS_COMMENT}/>",
  "  </div>",
  ");",
].join("\n");

const EDITOR_BODY = [
  "function Editor({location}: {location: string}) {",
  "  const scope = location === Locations.CENTER ? 'center.post' : 'rhs.post';",
  "  return <button data-testid={`${scope}.send--button`}/>;",
  "}",
].join("\n");

/** Each template with the mounts (`location={Locations.X}`) it is attributed to. */
const mountsOf = (files: Record<string, string>): Record<string, string[]> => {
  const out = scanSource(files);
  const sources = Object.entries(files).map(([name, text]) => [name, text.split("\n")] as const);
  return Object.fromEntries(
    out.manifest.elements.map((e) => [
      e.template,
      [
        ...new Set(
          e.instances.flatMap((i) =>
            i.via.flatMap((at) => {
              const [file, line] = at.split(":");
              const text = sources.find(([name]) => name === file)?.[1][Number(line) - 1] ?? "";
              return [...text.matchAll(/location=\{Locations\.(\w+)\}/g)].map((m) => m[1]);
            }),
          ),
        ),
      ].sort(),
    ]),
  );
};

const PER_MOUNT = { "center.post.send--button": ["CENTER"], "rhs.post.send--button": ["RHS_COMMENT"] };
const head = "import React from 'react';\n";

test("values: a scope chosen by comparing with a member of a constant object belongs to the mount that chose it", () => {
  const constants = "const Locations = {CENTER: 'CENTER', RHS_COMMENT: 'RHS_COMMENT'};\n";
  assert.deepEqual(mountsOf({ "a.tsx": head + constants + EDITOR_BODY + "\n" + MOUNTS + "\n" }), PER_MOUNT);
});

test("values: the same with an `as const` object and with an enum", () => {
  const asConst = "const Locations = {CENTER: 'CENTER', RHS_COMMENT: 'RHS_COMMENT'} as const;\n";
  assert.deepEqual(mountsOf({ "a.tsx": head + asConst + EDITOR_BODY + "\n" + MOUNTS + "\n" }), PER_MOUNT);
  const enumeration = "enum Locations {CENTER = 'CENTER', RHS_COMMENT = 'RHS_COMMENT'}\n";
  assert.deepEqual(mountsOf({ "a.tsx": head + enumeration + EDITOR_BODY + "\n" + MOUNTS + "\n" }), PER_MOUNT);
});

test("values: the same with the constant imported from another file", () => {
  assert.deepEqual(
    mountsOf({
      "locations.ts": "export const Locations = {CENTER: 'CENTER', RHS_COMMENT: 'RHS_COMMENT'} as const;\n",
      "a.tsx": head + "import {Locations} from './locations';\n" + EDITOR_BODY + "\n" + MOUNTS + "\n",
    }),
    PER_MOUNT,
  );
});

test("values: a helper with an if chain and a switch compare with the constant the same way", () => {
  const constants = "const Locations = {CENTER: 'CENTER', RHS_COMMENT: 'RHS_COMMENT'} as const;\n";
  const viaIf = [
    "function scopeOf(l: string) {",
    "  if (l === Locations.RHS_COMMENT) {",
    "    return 'rhs.post';",
    "  }",
    "  return 'center.post';",
    "}",
    "function Editor({location}: {location: string}) {",
    "  return <button data-testid={`${scopeOf(location)}.send--button`}/>;",
    "}",
  ].join("\n");
  assert.deepEqual(mountsOf({ "a.tsx": head + constants + viaIf + "\n" + MOUNTS + "\n" }), PER_MOUNT);
  const viaSwitch = [
    "function scopeOf(l: string) {",
    "  switch (l) {",
    "    case Locations.RHS_COMMENT:",
    "      return 'rhs.post';",
    "    default:",
    "      return 'center.post';",
    "  }",
    "}",
    "function Editor({location}: {location: string}) {",
    "  return <button data-testid={`${scopeOf(location)}.send--button`}/>;",
    "}",
  ].join("\n");
  assert.deepEqual(mountsOf({ "a.tsx": head + constants + viaSwitch + "\n" + MOUNTS + "\n" }), PER_MOUNT);
});

test("values: a constant object that is written to is not trusted, so both arms are kept", () => {
  const written =
    "const Locations: Record<string, string> = {CENTER: 'CENTER', RHS_COMMENT: 'RHS_COMMENT'};\nLocations.CENTER = 'OTHER';\n";
  const found = Object.keys(mountsOf({ "a.tsx": head + written + EDITOR_BODY + "\n" + MOUNTS + "\n" })).sort();
  assert.deepEqual(found, ["center.post.send--button", "rhs.post.send--button"]);
});
