// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import assert from "node:assert/strict";
import { test } from "node:test";

import { scanSource } from "./helpers.ts";

const INNER = [
  "import React from 'react';",
  "type Props = {testIdScope?: string; intl?: unknown};",
  "function Inner({testIdScope}: Props) {",
  "  return <button data-testid={testIdScope ? `${testIdScope}.open--button` : undefined}/>;",
  "}",
].join("\n");

const OTHER = [
  "function Other({testIdScope}: Props) {",
  "  return <a data-testid={testIdScope ? `${testIdScope}.go--link` : undefined}/>;",
  "}",
].join("\n");

/**
 * A project-local wrapper that forwards every prop to the component it wraps, shaped like master's `injectIntl`: a
 * generic factory, a spread that is cast, an injected prop, and a `forwardRef` form that renders the first wrapper.
 */
const FORWARDING_HOC = [
  "const intl = {};",
  "type Component<P> = (props: P) => any;",
  "function injectIntl<P extends {intl?: unknown}>(WrappedComponent: Component<P>, options?: {forwardRef?: boolean}) {",
  "  const forwardRef = options?.forwardRef ?? false;",
  "  const WithIntl = (props: any) => {",
  "    const {forwardedRef, ...rest} = props;",
  "    return <WrappedComponent {...(rest as unknown as P)} intl={intl} ref={forwardRef ? forwardedRef : undefined}/>;",
  "  };",
  "  if (forwardRef) {",
  "    const WithIntlForwardRef = React.forwardRef((props: any, ref: any) => (",
  "      <WithIntl {...(props as P)} forwardedRef={ref}/>",
  "    ));",
  "    return WithIntlForwardRef;",
  "  }",
  "  return WithIntl;",
  "}",
].join("\n");

const out = (...lines: string[]) =>
  scanSource({
    "a.tsx": [INNER, lines.some((line) => line.includes("Other")) ? OTHER : "", FORWARDING_HOC, ...lines, ""].join(
      "\n",
    ),
  });

/** The diagnostics about ids the scan could not read: a wrapper's pass-through must not add any. */
const unread = (...lines: string[]) =>
  out(...lines).diagnostics.filter((d) => d.rule === "unresolved" || d.rule === "unscoped");

const templates = (...lines: string[]) =>
  out(...lines)
    .manifest.elements.map((e) => e.template)
    .sort();

test("values: a component wrapped by a forwarding wrapper takes its props from the mounts of the wrapped result", () => {
  const mounts = ["const Wrapped = injectIntl(Inner);", "export const A = () => <Wrapped testIdScope='a.b'/>;"];
  assert.deepEqual(templates(...mounts), ["a.b.open--button"]);
  assert.deepEqual(unread(...mounts), []);
});

test("values: each component a wrapper wraps keeps its own mounts", () => {
  const found = out(
    "const WrappedInner = injectIntl(Inner);",
    "const WrappedOther = injectIntl(Other);",
    "export const A = () => <div><WrappedInner testIdScope='first'/><WrappedOther testIdScope='second'/></div>;",
  );
  assert.deepEqual(found.manifest.elements.map((e) => e.template).sort(), ["first.open--button", "second.go--link"]);
  assert.deepEqual(
    found.diagnostics.filter((d) => d.rule === "unresolved" || d.rule === "unscoped"),
    [],
  );
});

test("values: a wrapper that is itself used keeps passing its props through to the component it wraps", () => {
  const found = scanSource({
    "a.tsx": [
      INNER,
      "function withBox(Wrapped: any) {",
      "  function Box(props: any) {",
      "    return <div><Wrapped {...props}/></div>;",
      "  }",
      "  return Box;",
      "}",
      "const Boxed = withBox(Inner);",
      "export const A = () => <Boxed testIdScope='boxed'/>;",
      "",
    ].join("\n"),
  });
  assert.deepEqual(
    found.manifest.elements.map((e) => e.template),
    ["boxed.open--button"],
  );
});

test("values: a prop a wrapper adds itself is still read", () => {
  assert.deepEqual(
    scanSource({
      "a.tsx": [
        INNER,
        "function withScope(Wrapped: any) {",
        "  const Scoped = (props: any) => <Wrapped {...props} testIdScope='added.by.wrapper'/>;",
        "  return Scoped;",
        "}",
        "const Wrapped = withScope(Inner);",
        "export const A = () => <Wrapped/>;",
        "",
      ].join("\n"),
    }).manifest.elements.map((e) => e.template),
    ["added.by.wrapper.open--button"],
  );
});

test("values: a polymorphic component that renders the component it is given still reaches that component's mounts", () => {
  assert.deepEqual(
    scanSource({
      "a.tsx": [
        INNER,
        "function Row({as: As, ...rest}: {as: any; testIdScope?: string}) {",
        "  return <As {...rest}/>;",
        "}",
        "export const A = () => <Row as={Inner} testIdScope='row'/>;",
        "",
      ].join("\n"),
    }).manifest.elements.map((e) => e.template),
    ["row.open--button"],
  );
});

test("values: a wrapped component that is never mounted is still unresolved data, not a made-up scope", () => {
  assert.deepEqual(templates("export const Wrapped = injectIntl(Inner);"), ["{key}.open--button"]);
});

test("values: a class wrapper that the function may return in two forms passes its props to the wrapped component's mounts", () => {
  const mounts = [
    "function withClass(Wrapped: any, plain?: boolean) {",
    "  if (plain) {",
    "    return class Plain extends React.Component<any> {",
    "      render() {",
    "        return <Wrapped {...this.props}/>;",
    "      }",
    "    };",
    "  }",
    "  return class Boxed extends React.Component<any> {",
    "    render() {",
    "      return <div><Wrapped {...this.props}/></div>;",
    "    }",
    "  };",
    "}",
    "const Wrapped = withClass(Inner);",
    "export const A = () => <Wrapped testIdScope='cls'/>;",
  ];
  assert.deepEqual(templates(...mounts), ["cls.open--button"]);
  assert.deepEqual(unread(...mounts), []);
});

test("values: a class wrapper that is the only thing the function returns keeps passing its props through", () => {
  assert.deepEqual(
    templates(
      "function withOnly(Wrapped: any) {",
      "  return class Only extends React.Component<any> {",
      "    render() {",
      "      return <Wrapped {...this.props}/>;",
      "    }",
      "  };",
      "}",
      "const Wrapped = withOnly(Inner);",
      "export const A = () => <Wrapped testIdScope='only'/>;",
    ),
    ["only.open--button"],
  );
});
