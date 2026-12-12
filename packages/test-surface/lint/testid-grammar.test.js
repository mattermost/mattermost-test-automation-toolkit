// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import parser from "@typescript-eslint/parser";
import { RuleTester } from "eslint";

import grammar from "./testid-grammar.js";
import unscoped from "./testid-no-unscoped-data.js";

const tester = new RuleTester({ languageOptions: { parser, parserOptions: { ecmaFeatures: { jsx: true } } } });

tester.run("testid-grammar", grammar, {
  valid: [
    '<button data-testid="header.save--button"/>',
    '<div data-testid="panel"/>',
    '<span data-testid="x.item:a:b--c--text"/>',
    '<span data-testid="x.item:a--nonsense"/>',
    "<button data-testid={`menu.plugin:${pluginId}--button`}/>",
    "<div data-testid={`admin.setting:${path}`}/>",
    "<div data-testid={testId ? `${testId}.close--button` : undefined}/>",
    "<div data-testid={testId ? `${testId}--dialog` : undefined}/>",
    "<div data-testid={testId ? `${testId}:${id}--listitem` : undefined}/>",
    '<Widget testId="settings.modal"/>',
    'const id = "header.save--button"; <button data-testid={id}/>;',
    '<span data-testid={flag ? "x.first--text" : "x.second--text"}/>',
    // a whole-value fallback behind a known string, and an alias of a testid prop used as a prefix
    '<div data-testid={"x.ok--text" || "BadName"}/>',
    "const scope = props.testId; <div data-testid={`${scope}.close--button`}/>",

    // a number printed in a template is literal text
    "<div data-testid={`x.item:${42}-suffix--text`}/>",

    // an alternative that can never be taken is not checked
    '<div data-testid={`x.${"item" ?? "Bad"}--text`}/>',
    // a same-file const that holds a valid id, or a branch of valid ids
    'const id = flag ? "x.first--text" : "x.second--text"; <span data-testid={id}/>;',
  ],
  invalid: [
    { code: '<button data-testid="BadName"/>', errors: [{ message: /lower_snake_case/ }] },
    // a regular expression with the g flag must not remember where the last attribute matched
    {
      // a non-default attribute: the selector in the options is what finds it, and `/g` must not skip the second
      code: '<><div data-qa-id="x.ok--text"/><div data-qa-id="BadName"/><div data-qa-id="WorseName"/></>',
      options: [{ props: { "/^data-qa-id$/g": "full" } }],
      errors: [{ message: /lower_snake_case/ }, { message: /lower_snake_case/ }],
    },
    // a same-file const is checked where it is used, on every branch
    { code: 'const id = "BadName"; <div data-testid={id}/>', errors: [{ message: /lower_snake_case/ }] },
    {
      code: 'const id = flag ? "x.ok--text" : "BadName"; <div data-testid={id}/>',
      errors: [{ message: /lower_snake_case/ }],
    },
    // inside a template an undefined branch is the text "undefined", not an omitted attribute
    {
      code: '<div data-testid={`${flag ? "x.item" : undefined}--button`}/>',
      errors: [{ message: /undefined--button/ }],
    },
    // an optional call and a computed literal key are as much a call and a testid as their plain forms
    { code: "<div data-testid={getTestId?.()}/>", errors: [{ message: /string literals or template literals/ }] },
    { code: 'const props = {["data-testid"]: "BadName"};', errors: [{ message: /lower_snake_case/ }] },
    // a sticky selector matches only at the start of a name, so `data-qa-id` is not `qa…`
    {
      code: '<><div qaId="BadName"/><div data-qa-id="AlsoBad"/></>',
      options: [{ props: { "/qa/y": "full" } }],
      errors: [{ message: /lower_snake_case/ }],
    },

    // inside a template a falsy `&&` operand is rendered
    { code: '<div data-testid={`${flag && "x.item"}--button`}/>', errors: [{ message: /false--button/ }] },

    // a missing-scope guard nested in a conditional, and a string held in a const used with "+"
    {
      code: "<div data-testid={flag ? (testId && `${testId}.close--button`) : undefined}/>",
      errors: [{ message: /Guard a missing scope/ }],
    },
    { code: 'const prefix = "x.item:"; <div data-testid={prefix + id}/>', errors: [{ message: /template literal/ }] },

    // a pass-through name that is a same-file const is checked like any other const
    { code: 'const testId = "BadName"; <div data-testid={testId}/>', errors: [{ message: /lower_snake_case/ }] },
    // a missing-scope guard behind a const or a cast
    {
      code: "const id = testId && `${testId}.close--button`; <div data-testid={id}/>",
      errors: [{ message: /Guard a missing scope/ }],
    },
    {
      code: "<div data-testid={(testId && `${testId}.close--button`) as string}/>",
      errors: [{ message: /Guard a missing scope/ }],
    },
    // a template with more alternatives than are checked says so instead of passing silently
    {
      code: '<div data-testid={`x.${a ? "ok" : "Bad"}${b ? "a" : "b"}${c ? "a" : "b"}${d ? "a" : "b"}${e ? "a" : "b"}${f ? "a" : "b"}--text`}/>',
      errors: [{ message: /more than 32 variants/ }],
    },
    { code: '<button data-testid="x.save--buton"/>', errors: [{ message: /unknown role/ }] },
    { code: '<button data-testid="x.item:--button"/>', errors: [{ message: /empty key/ }] },
    {
      code: "<span data-testid={`x.item:${parent}-${child}--text`}/>",
      errors: [{ message: /exactly one interpolation/ }],
    },
    { code: "<span data-testid={`x.item:${id}.label--text`}/>", errors: [{ message: /exactly one interpolation/ }] },
    { code: "<Widget testId={`x.row:${id}`}/>", errors: [{ message: /path only/ }] },
    { code: '<Widget testId="x.modal--dialog"/>', errors: [{ message: /path only/ }] },
    {
      code: "<div data-testid={testId && `${testId}.close--button`}/>",
      errors: [{ message: /conditional expression/ }],
    },
    { code: "<button data-testid={buildId()}/>", errors: [{ message: /string literals or template literals/ }] },
    { code: '<span data-testid={flag ? "x.ok--text" : "BadName"}/>', errors: [{ message: /lower_snake_case/ }] },
  ],
});

tester.run("testid-no-unscoped-data", unscoped, {
  valid: [
    // a same-file const holding literal alternatives is fine
    'const id = flag ? "x.first--text" : "x.second--text"; <div data-testid={id}/>',
    '<span data-testid="header.name--text"/>',
    "<div data-testid={testId}/>",
    "<div data-testid={props.testId}/>",
    "<span data-testid={`header.item:${id}--text`}/>",
    // literal content spread over interpolations, and a constant alias
    'const prefix = "x.item:"; <div data-testid={`${prefix}${id}--text`}/>',

    // a literal inside a sole interpolation
    '<div data-testid={`${"x.item--text"}`}/>',

    // a testid handed down inside a template
    "<div data-testid={`${testId}`}/>",
    // two branches that name one const are not a cycle
    'const base = "x.item--text"; const id = flag ? base : base; <div data-testid={id}/>',
  ],
  invalid: [
    { code: "<span data-testid={props.id}/>", errors: [{ message: /entirely of runtime data/ }] },
    { code: '<span data-testid={count * "2"}/>', errors: [{ message: /entirely of runtime data/ }] },
    { code: "<span data-testid={buildId()}/>", errors: [{ message: /entirely of runtime data/ }] },
    { code: "<span data-testid={`${props.id}`}/>", errors: [{ message: /entirely of runtime data/ }] },

    // an empty literal is no evidence, and a const named like a testid prop is checked for what it holds
    { code: '<span data-testid={`${props.id}${""}`}/>', errors: [{ message: /entirely of runtime data/ }] },
    {
      code: "const testId = props.id; <span data-testid={testId}/>",
      errors: [{ message: /entirely of runtime data/ }],
    },
  ],
});
