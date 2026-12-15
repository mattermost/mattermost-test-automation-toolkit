// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import assert from "node:assert/strict";
import { test } from "node:test";

import { scanSource } from "./helpers.ts";

const head = "import React from 'react';\n";
const duplicates = (files: Record<string, string>) =>
  scanSource(files).diagnostics.filter((d) => d.rule === "duplicates");

const MIN =
  "export function Min({scope, section}: {scope: string; section: string}) {\n  return <div data-testid={`${scope}:${section}--group`}/>;\n}\n";
const MAX =
  "export function Max({scope, section}: {scope: string; section: string}) {\n  return <div data-testid={`${scope}:${section}--group`}/>;\n}\n";

/** Master's `injectIntl` shape: a project-local wrapper that only forwards its props, with overload signatures and a `forwardRef` form. */
const LOCAL_HOC = [
  "const intl = {};",
  "export function injectIntl<P>(WrappedComponent: (props: P) => any, options?: {forwardRef?: false}): (props: any) => any;",
  "export function injectIntl<P>(WrappedComponent: (props: P) => any, options: {forwardRef: true}): any;",
  "export function injectIntl<P>(WrappedComponent: (props: P) => any, options?: {forwardRef?: boolean}) {",
  "  const forwardRef = options?.forwardRef ?? false;",
  "  const WithIntl = (props: any) => {",
  "    const {forwardedRef, ...rest} = props;",
  "    return <WrappedComponent {...(rest as unknown as P)} intl={intl} ref={forwardRef ? forwardedRef : undefined}/>;",
  "  };",
  "  if (forwardRef) {",
  "    return React.forwardRef((props: any, ref: any) => <WithIntl {...(props as P)} forwardedRef={ref}/>);",
  "  }",
  "  return WithIntl;",
  "}",
].join("\n");

test("duplicates: the collapsed and the expanded view of one section, in the opposite arms of one conditional, are not duplicates", () => {
  const parent = (arms: string) =>
    head +
    "import {Min} from './min';\nimport {Max} from './max';\n" +
    `export const P = ({open}: {open: boolean}) => <div>${arms}</div>;\n`;
  for (const arms of [
    "{open ? <Max scope='s' section='languages'/> : <Min scope='s' section='languages'/>}",
    "{open && <Max scope='s' section='languages'/>}{!open && <Min scope='s' section='languages'/>}",
  ]) {
    assert.deepEqual(duplicates({ "min.tsx": head + MIN, "max.tsx": head + MAX, "p.tsx": parent(arms) }), [], arms);
  }
  const early = [
    head,
    "import {Min} from './min';\nimport {Max} from './max';\n",
    "export function P({open}: {open: boolean}) {\n  if (open) {\n    return <Max scope='s' section='languages'/>;\n  }\n  return <Min scope='s' section='languages'/>;\n}\n",
  ].join("");
  assert.deepEqual(duplicates({ "min.tsx": head + MIN, "max.tsx": head + MAX, "p.tsx": early }), []);
});

test("duplicates: the expanded view built by the caller and rendered by the item the caller mounts is exclusive with the collapsed one, also through a wrapper", () => {
  const files = (wrapped: boolean) => ({
    "min.tsx": head + MIN,
    "max.tsx": head + MAX,
    "hoc.tsx": head + LOCAL_HOC,
    "item.tsx":
      head +
      "import {Min} from './min';\nexport function SettingItem({active, section, max}: {active: boolean; section: string; max?: React.ReactNode}) {\n  if (active) {\n    return <>{max}</>;\n  }\n  return <Min scope='s' section={section}/>;\n}\n",
    "lang.tsx":
      head +
      "import {Max} from './max';\nimport {injectIntl} from './hoc';\n" +
      `function Languages(props: {intl?: unknown}) {\n  return <Max scope='s' section='languages'/>;\n}\nexport default ${wrapped ? "injectIntl(Languages)" : "Languages"};\n`,
    "p.tsx":
      head +
      "import {SettingItem} from './item';\nimport Languages from './lang';\nexport const P = ({open}: {open: string}) => <SettingItem active={open === 'languages'} section='languages' max={<Languages/>}/>;\n",
  });
  assert.deepEqual(duplicates(files(false)), [], "unwrapped");
  assert.deepEqual(duplicates(files(true)), [], "wrapped by a project-local forwarding wrapper");
});

test("duplicates: two views that can render together are still reported", () => {
  const found = duplicates({
    "min.tsx": head + MIN,
    "max.tsx": head + MAX,
    "p.tsx":
      head +
      "import {Min} from './min';\nimport {Max} from './max';\nexport const P = () => <div><Max scope='s' section='languages'/><Min scope='s' section='languages'/></div>;\n",
  });
  assert.equal(found.length, 1, JSON.stringify(found));
});

test("duplicates: an expanded view that is also mounted somewhere without the collapsed one is still reported", () => {
  const found = duplicates({
    "min.tsx": head + MIN,
    "max.tsx": head + MAX,
    "item.tsx":
      head +
      "import {Min} from './min';\nexport function SettingItem({active, max}: {active: boolean; max?: React.ReactNode}) {\n  if (active) {\n    return <>{max}</>;\n  }\n  return <Min scope='s' section='languages'/>;\n}\n",
    "lang.tsx":
      head +
      "import {Max} from './max';\nexport function Languages() {\n  return <Max scope='s' section='languages'/>;\n}\n",
    "p.tsx":
      head +
      "import {SettingItem} from './item';\nimport {Languages} from './lang';\nexport const P = ({open}: {open: boolean}) => <SettingItem active={open} max={<Languages/>}/>;\nexport const Q = () => <Languages/>;\n",
  });
  assert.equal(found.length, 1, JSON.stringify(found));
});
