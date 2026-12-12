// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type { TestIdRole } from "../../lint/grammar.js";
import { ROLE_TABLE } from "../role_table.ts";

/** `join_leave_messages` -> `joinLeaveMessages` */
export function camel(s: string): string {
  const p = pascal(s);
  return p.charAt(0).toLowerCase() + p.slice(1);
}

/** `join_leave_messages` -> `JoinLeaveMessages`; `access-rules` -> `AccessRules`; `9am` -> `N9am` */
export function pascal(s: string): string {
  const out = s
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join("");
  return /^[0-9]/.test(out) ? "N" + out : out;
}

/** `recaps.recap.delete_modal` -> `RecapsRecapDeleteModal` */
export function scopeName(scope: string): string {
  return scope.split(".").map(pascal).join("");
}

/** The role in member names: `Button` in `saveButton`; nothing for an element without a role. */
export function roleWord(role: TestIdRole | null): string {
  return role ? ROLE_TABLE[role].word : "";
}

/**
 * Names a generated member may not take: the runtime `Scope`'s own members, the own element's getter, and a form's
 * methods. A testid that would produce one is an error, never renamed.
 */
export const RESERVED_MEMBERS: ReadonlySet<string> = new Set([
  // a member named `then` would make every instance of the class awaitable as a promise
  "then",
  "page",
  "scope",
  "root",
  "bind",
  "locator",
  "part",
  "keyed",
  "list",
  "partList",
  "own",
  "item",
  "fileInput",
  "container",
  "fill",
  "read",
  "constructor",
]);

export const isIdentifier = (s: string) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(s);

/** Words that cannot name a class, a type or a constant in a strict module, or that TypeScript reserves for its own types. */
const NOT_BINDING_NAMES: ReadonlySet<string> = new Set([
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "import",
  "in",
  "instanceof",
  "new",
  "null",
  "return",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield",
  "let",
  "static",
  "implements",
  "interface",
  "package",
  "private",
  "protected",
  "public",
  "await",
  "arguments",
  "eval",
  "any",
  "bigint",
  "boolean",
  "never",
  "number",
  "object",
  "string",
  "symbol",
  "undefined",
  "unknown",
]);

/** Global types the generated code names without importing: a package type or a declaration of that name would shadow them. */
export const GLOBAL_TYPE_NAMES: ReadonlySet<string> = new Set(["Exclude", "Pick", "Promise", "String"]);

/** What generated files import from Playwright and from the runtime: a family of such a name would clash with the import. */
const IMPORTED_NAMES: ReadonlySet<string> = new Set([
  // the type parameters of generated classes and methods (the binding, a fixed-set key)
  "B",
  "K",
  "apiOp",
  "buildPath",
  "defineApi",
  "keyOf",
  "msg",
  "pluginSurfaces",
  "RuntimeApiCheck",
  "registerPluginSurface",
  "DriverFor",
  "FileInputDriver",
  "KeyOf",
  "Keyed",
  "KeyedList",
  "Locator",
  "Page",
  "Part",
  "PartBinding",
  "Plugins",
  "Scope",
  "SurfacePage",
]);

/** Names generated methods use for their own arguments and locals: a class of that name would be shadowed inside them. */
const LOCAL_NAMES: ReadonlySet<string> = new Set(["found", "item", "key", "page", "params", "values"]);

/** Whether a name can be declared in generated code: an identifier that is not a keyword, an imported name or a global type. */
export const isBindingName = (s: string, { classLike = true } = {}) =>
  isIdentifier(s) &&
  !NOT_BINDING_NAMES.has(s) &&
  !IMPORTED_NAMES.has(s) &&
  !GLOBAL_TYPE_NAMES.has(s) &&
  // a class is shadowed by a method's locals of its name; a constant (a set) is not declared in those methods
  !(classLike && LOCAL_NAMES.has(s));

/** How generated code reads a property: `.name` for an identifier, a quoted index for anything else (`["chan-id"]`). */
export const member = (name: string) => (isIdentifier(name) ? `.${name}` : `[${str(name)}]`);

/** Words a parameter can't be named in strict-mode TypeScript. */
const RESERVED_WORDS: ReadonlySet<string> = new Set([
  "arguments",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "eval",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "implements",
  "import",
  "in",
  "instanceof",
  "interface",
  "let",
  "new",
  "null",
  "package",
  "private",
  "protected",
  "public",
  "return",
  "static",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield",
]);

/** A parameter named for a testid word: the word itself, or `<word>Key` when the word is reserved. */
export const paramName = (word: string) => (RESERVED_WORDS.has(word) ? `${word}Key` : word);

/** A property key, quoted when it isn't an identifier. */
export function propKey(s: string): string {
  // `__proto__` written as a plain key sets the prototype instead of defining a property: it is computed
  if (s === "__proto__") {
    return '["__proto__"]';
  }
  // a number written as a key is rounded to what a double holds: only an integer that survives is left bare
  const bareNumber = /^(0|[1-9][0-9]*)$/.test(s) && Number.isSafeInteger(Number(s));
  return isIdentifier(s) || bareNumber ? s : JSON.stringify(s);
}

/** A string literal in generated code: single-quoted, escaped. */
export function str(s: string): string {
  return `'${JSON.stringify(s).slice(1, -1).replace(/\\"/g, '"').replace(/'/g, "\\'")}'`;
}

/** `MFAPage` -> `mfaPage`, `ChannelsPage` -> `channelsPage` */
export function pageGetter(cls: string): string {
  const lead = /^[A-Z]+(?=[A-Z][a-z]|$)/.exec(cls)?.[0] ?? cls.charAt(0);
  return lead.toLowerCase() + cls.slice(lead.length);
}

/** Text safe inside a `/** … *\/` comment. */
export function docText(s: string): string {
  return s.replace(/\*\//g, "*\\/");
}

/** A property the object declares itself: an inherited name (`constructor`) is not one. */
export function own<T>(record: Record<string, T> | undefined, key: string): T | undefined {
  return record && Object.hasOwn(record, key) ? record[key] : undefined;
}
