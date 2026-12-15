// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import { scanSource } from "./helpers.ts";

import { strictAtFor } from "../src/checks/policy.ts";
import { entityTypeModule } from "../src/config.ts";
import { displayPath } from "../src/pages.ts";

const roleOf = (source: string, template: string) =>
  scanSource({
    "a.tsx": `import React from 'react';\nexport function A() {\n  return ${source};\n}\n`,
  }).manifest.elements.find((e) => e.template === template)?.aria.role;

test("config: an entity declared in a .d.ts file maps to the module without the extension", () => {
  const config = { entityTypeModules: { [path.resolve("/app/types")]: "@acme/types" } };
  assert.equal(entityTypeModule(config, "/app/types", "/app/types/users.d.ts"), "@acme/types/users");
  assert.equal(entityTypeModule(config, "/app/types", "/app/types/users.ts"), "@acme/types/users");
  assert.equal(entityTypeModule(config, "/app/types", "/app/types/users/index.tsx"), "@acme/types/users");
});

test("roles: input type keywords are case-insensitive, an image input is a button", () => {
  assert.equal(roleOf("<input type='CHECKBOX' data-testid='a.pick--checkbox'/>", "a.pick--checkbox"), "checkbox");
  assert.equal(roleOf("<input type='image' data-testid='a.go--button'/>", "a.go--button"), "button");
});

test("roles: a select that lists its options is a listbox, a drop-down a combobox", () => {
  assert.equal(roleOf("<select multiple data-testid='a.many--listbox'/>", "a.many--listbox"), "listbox");
  assert.equal(roleOf("<select size={4} data-testid='a.some--listbox'/>", "a.some--listbox"), "listbox");
  assert.equal(roleOf("<select data-testid='a.one--combobox'/>", "a.one--combobox"), "combobox");
});

test('roles: contentEditable given as the string "false" is not a textbox', () => {
  assert.equal(roleOf("<div contentEditable='false' data-testid='a.chip--text'/>", "a.chip--text"), null);
  assert.equal(roleOf("<div contentEditable='true' data-testid='a.editor--textbox'/>", "a.editor--textbox"), "textbox");
});

test("values: a compound assignment to a let is reported as unresolved, not read as its initializer", () => {
  const out = scanSource({
    "a.tsx": [
      "import React from 'react';",
      "export function A() {",
      "  let id = 'panel.';",
      "  id += 'save--button';",
      "  return <button data-testid={id}/>;",
      "}",
    ].join("\n"),
  });
  assert.ok(out.diagnostics.some((d) => d.rule === "unresolved"));
});

test("scan: an entry that matches no file is reported by name instead of marking everything unreachable", () => {
  const out = scanSource(
    { "a.tsx": "import React from 'react';\nexport const A = () => <button data-testid='x.go--button'/>;\n" },
    { config: { entries: ["nope.tsx"] } },
  );
  assert.ok(out.diagnostics.some((d) => d.rule === "input" && d.message.includes("nope.tsx")));
});

test("scan: an include entry may be a file, and a sibling that shares its prefix is not taken", () => {
  const out = scanSource(
    {
      "a.tsx": "import React from 'react';\nexport const A = () => <button data-testid='x.go--button'/>;\n",
      "a.tsx.bak.tsx": "import React from 'react';\nexport const B = () => <button data-testid='x.other--button'/>;\n",
    },
    { config: { include: ["a.tsx"] } },
  );
  const templates = out.manifest.elements.map((e) => e.template);
  assert.ok(templates.includes("x.go--button"), templates.join());
  assert.ok(!templates.includes("x.other--button"), templates.join());
});

test("policy: a strict exception covers its directory or file, not a sibling that shares the prefix", () => {
  const strictAt = strictAtFor({
    strictPaths: ["src/"],
    strictScopes: [],
    strictExceptions: [{ path: "src/app", reason: "allowed" }],
  });
  assert.equal(strictAt("src/app/view.tsx:3:5"), false);
  assert.equal(strictAt("src/app.tsx:3:5"), true);
  assert.equal(strictAt("src/application/view.tsx:3:5"), true);
  const file = strictAtFor({
    strictPaths: ["src/"],
    strictScopes: [],
    strictExceptions: [{ path: "src/app.tsx", reason: "allowed" }],
  });
  assert.equal(file("src/app.tsx:3:5"), false);
});

test("config: a barrel at the root of an entity directory is the bare module", () => {
  const config = { entityTypeModules: { [path.resolve("/app/types")]: "@acme/types" } };
  assert.equal(entityTypeModule(config, "/app/types", "/app/types/index.ts"), "@acme/types");
});

test("pages: an escaped parenthesis does not close a route pattern", () => {
  assert.equal(displayPath("/:id(foo\\)bar)/edit"), "/:id/edit");
});

test("scan: a part named `then` is a valid testid word; only the generator refuses it", () => {
  const out = scanSource({
    "a.tsx": "import React from 'react';\nexport const A = () => <button data-testid='x.then--button'/>;\n",
  });
  assert.ok(out.manifest.elements.some((e) => e.template === "x.then--button"));
});

test("a route whose `path` is an array of patterns is one page, its extra trailing params optional", () => {
  const out = scanSource(
    {
      "src/routes.tsx": `
        import React from 'react';
        import {Route} from 'react-router-dom';

        function ChannelController() {
          return <div data-testid='channel.title--text'/>;
        }

        export function Root() {
          return (
            <Route
              path={['/:team/:path(channels|messages)/:identifier/:postid', '/:team/:path(channels|messages)/:identifier', '/:team/channels/:identifier/:subpath(.+)']}
              component={ChannelController}
            />
          );
        }
      `,
    },
    { include: ["src"] },
  );
  const paths = out.manifest.pages.map((p) => p.path).sort();
  assert.deepEqual(paths, [
    "/:team/:path(channels|messages)/:identifier/:postid?",
    "/:team/channels/:identifier/:subpath",
  ]);
});
