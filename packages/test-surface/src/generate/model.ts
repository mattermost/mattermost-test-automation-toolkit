// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import { camel, isBindingName, own, paramName, pageGetter, RESERVED_MEMBERS, roleWord, scopeName } from "./names.ts";

import { cmp } from "../compare.ts";
import type { Diagnostic } from "../manifest_types.ts";
import {
  CONTAINER,
  type Child,
  type Family,
  type Key,
  type Mount,
  type Part,
  type SurfaceReport,
} from "../report_types.ts";
import { ROLE_TABLE } from "../role_table.ts";

/**
 * What the generator emits, decided from the report before any code is written: which file each family and mount goes
 * to, every member's name, and which scopes the app roots. Every clash is found here, so emitting never renames.
 */

/** A module a generated file imports from, without `.ts`: `api`, `recaps`, `shared`. */
export type FileName = string;

/** Files the generator always owns: a top-level scope with one of these names goes to `<word>_scope.ts`. */
const FIXED_FILES = new Set(["api", "sets", "shared", "app", "pages", "msg", "index"]);

export type Member =
  | { kind: "container"; member: "container"; part: Part }
  | { kind: "part"; name: string; member: string; part: Part }
  | { kind: "keyedPart"; name: string; member: string; list: string; part: Part; key: Key | { kind: "mount" } }
  | { kind: "child"; name: string; member: string; child: Child; portal: boolean }
  | {
      kind: "keyedChild";
      name: string;
      member: string;
      list: string;
      child: Child;
      key: Key | { kind: "mount" };
      portal: boolean;
    }
  | { kind: "renders"; scope: string; member: string };

export type FamilyModel = {
  name: string;
  family: Family;
  file: FileName;

  /** Every scope that is a mount of this family, sorted. */
  mounts: string[];
  members: Member[];

  /** The element names the binding has: `$container`, the parts, the children. */
  bindingNames: string[];

  /** Whether some family has this one as a keyed child (its own element is a repeated item). */
  item: boolean;

  /** Two or more fields a value can be set on: `fill(values)`, and `read()` when every field can be read back. */
  form?: { fields: Array<Extract<Member, { kind: "part" }>>; readable: boolean };

  /** A repeated item's text parts, when it has no readable form: `read()` returns them. */
  row?: Array<Extract<Member, { kind: "part" }>>;
};

export type Model = {
  report: SurfaceReport;
  families: Map<string, FamilyModel>;

  /** The file each scope's mount type and constant go to. */
  scopeFile: Map<string, FileName>;

  /** Scopes no family has as a child: the app (and pages) root them. Sorted. */
  topLevel: string[];

  /** Every name a generated file exports, and where: `index.ts` re-exports them all, so each must be unique. */
  exported: Map<string, FileName>;
};

export const mountType = (scope: string) => `${scopeName(scope)}Mount`;
export const mountConst = (scope: string) => `${camel(scopeName(scope))}Mount`;
export const bindingType = (family: string) => `${family}Binding`;

/** The file a scope's mount goes to: its first word's. */
export function fileOfScope(scope: string): FileName {
  const word = scope.split(".")[0];
  if (FIXED_FILES.has(word)) {
    return `${word}_scope`;
  }
  // a Windows device name (`con`, `aux`, `com1`) cannot be a file name there: the module takes a name of its own, and
  // the testids keep theirs
  return WINDOWS_DEVICE.test(word) ? `${word}_scope` : word;
}

const WINDOWS_DEVICE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/;

/** A top-level scope's accessor: `admin.plugin` -> `adminPlugin`. */
export const scopeAccessor = (scope: string) => camel(scopeName(scope));

/** A family the report declares itself: an inherited name (`constructor`) is not one. */
const hasFamily = (report: SurfaceReport, name: string) => Object.hasOwn(report.families, name);

export function buildModel(report: SurfaceReport, diagnostics: Diagnostic[], { msg = true } = {}): Model {
  const error = (at: string, message: string, fix?: string) =>
    diagnostics.push({ rule: "generate", severity: "error", at, message, ...(fix ? { fix } : {}) });

  // a scope path is words of the testid grammar: an empty or odd one has no module or accessor name to derive
  for (const scope of Object.keys(report.scopes)) {
    if (!/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/.test(scope)) {
      error(scope, `"${scope}" is not a scope path (lower_snake_case words joined by dots).`);
    }
  }

  const mountsOf = new Map<string, string[]>();
  for (const [scope, mount] of Object.entries(report.scopes).sort((a, b) => cmp(a[0], b[0]))) {
    if (!hasFamily(report, mount.family)) {
      error(scope, `Scope "${scope}" is a mount of "${mount.family}", which the report has no family for.`);
      continue;
    }
    mountsOf.set(mount.family, [...(mountsOf.get(mount.family) ?? []), scope]);
  }

  const keyedChildren = new Set<string>();
  const childScopes = new Set<string>();
  for (const [name, family] of Object.entries(report.families)) {
    for (const [word, child] of Object.entries(family.children ?? {})) {
      if (child.key) {
        keyedChildren.add(child.family);
      }
      for (const at of mountsOf.get(name) ?? []) {
        childScopes.add(`${at}.${word}`);
      }
    }
  }

  const families = new Map<string, FamilyModel>();
  for (const name of Object.keys(report.families).sort(cmp)) {
    const family = report.families[name];
    if (!isBindingName(name)) {
      error(name, `Family "${name}" is not a valid class name.`, "Name it in familyNames in the surface config.");
      continue;
    }
    const mounts = mountsOf.get(name) ?? [];
    const words = new Set(mounts.map(fileOfScope));
    const file = words.size === 1 ? [...words][0] : "shared";
    const members = membersOf(report, name, family, mounts, error);
    const parts = members.filter((m): m is Extract<Member, { kind: "part" }> => m.kind === "part");
    const fields = parts.filter((m) => m.part.role && !m.part.native && ROLE_TABLE[m.part.role].fill);

    // a form field is read off a plain object the caller passes: a name an object already has (`constructor`) would
    // read the inherited function when the caller leaves it out
    for (const m of fields.length >= 2 ? fields : []) {
      if (m.name in Object.prototype) {
        error(
          name,
          `${name}'s form field "${m.name}" is a name every object has, so fill() cannot tell if it was given.`,
          "Rename the testid word.",
        );
      }
    }
    const form =
      fields.length >= 2 ? { fields, readable: fields.every((m) => ROLE_TABLE[m.part.role!].read) } : undefined;
    const texts = parts.filter((m) => m.part.role === "text");
    const row = keyedChildren.has(name) && texts.length && !form?.readable ? texts : undefined;
    families.set(name, {
      name,
      family,
      file,
      mounts,
      members,
      bindingNames: bindingNames(report, family),
      item: keyedChildren.has(name),
      ...(form ? { form } : {}),
      ...(row ? { row } : {}),
    });
  }

  // a fixed-id key is passed as a parameter named for its word: a family class of that name would be shadowed by it
  for (const f of families.values()) {
    for (const m of f.members) {
      if ((m.kind === "keyedPart" || m.kind === "keyedChild") && m.key.kind === "id" && "value" in m.key && !m.key.as) {
        // only the family this accessor builds is hidden by its parameter: another family of that name is not used there
        if (m.kind === "keyedChild" && m.child.family === paramName(m.name)) {
          error(
            f.name,
            `${f.name}'s "${m.name}" is keyed by a fixed id, and its parameter "${paramName(m.name)}" would hide the family of that name.`,
            "Rename the family in familyNames.",
          );
        }
      }
    }
  }

  const scopeFile = new Map<string, FileName>();
  // two first words can share one module name (`aux` takes `aux_scope`, which a scope `aux_scope` also is)
  const wordOfFile = new Map<string, string>();
  for (const scope of Object.keys(report.scopes)) {
    const file = fileOfScope(scope);
    scopeFile.set(scope, file);
    const word = scope.split(".")[0];
    const prev = wordOfFile.get(file);
    if (prev === undefined) {
      wordOfFile.set(file, word);
    } else if (prev !== word) {
      error(scope, `Scopes "${prev}" and "${word}" would both generate ${file}.ts.`, "Rename a testid scope word.");
    }
  }
  for (const [scope, mount] of Object.entries(report.scopes)) {
    checkBind(report, scope, mount, error);
  }

  const topLevel = Object.keys(report.scopes)
    .filter((s) => !childScopes.has(s) && families.has(report.scopes[s].family))
    .sort(cmp);
  const exported = exportedNames(report, families, scopeFile, error, msg);
  return { report, families, scopeFile, topLevel, exported };
}

/** The binding's property names, sorted: `$container` first (it sorts before letters). */
function bindingNames(report: SurfaceReport, family: Family): string[] {
  return [
    ...(family.container ? [CONTAINER] : []),
    ...Object.keys(family.parts ?? {}),
    ...Object.entries(family.children ?? {})
      .filter(([, child]) => hasFamily(report, child.family) && isBindingName(child.family))
      .map(([word]) => word),
  ].sort(cmp);
}

function membersOf(
  report: SurfaceReport,
  name: string,
  family: Family,
  mounts: string[],
  error: (at: string, message: string, fix?: string) => void,
): Member[] {
  const members: Member[] = [];
  if (family.container?.native) {
    error(
      name,
      `${name}'s own element is a native file input, which has nothing under it to be a scope of.`,
      "Give the file input its own testid word inside the scope.",
    );
  } else if (family.container) {
    members.push({ kind: "container", member: "container", part: family.container });
  }
  for (const [word, part] of Object.entries(family.parts ?? {}).sort((a, b) => cmp(a[0], b[0]))) {
    if (own(family.children, word)) {
      error(name, `"${word}" is both a part and a child of ${name}.`);
      continue;
    }

    // the runtime has a file input driver for a part, not for a repeated one: a wrong driver would compile
    // a native file input is a file input, not a `--button` or `--textbox`: it has no role of its own
    if (part.native && part.role) {
      error(
        name,
        `${name}'s "${word}" is a native file input with the role "${part.role}": a file input has no role suffix.`,
        "Give it no role (`role: null`) in the report.",
      );
      continue;
    }
    if (part.native && part.key) {
      error(
        name,
        `${name}'s "${word}" is a repeated native file input, which the runtime has no driver for.`,
        "Give each file input a testid word of its own, or wrap the repeated items in a keyed child that holds one.",
      );
      continue;
    }
    if (
      part.key?.kind === "set" &&
      Object.hasOwn(report.sets, part.key.set) &&
      report.sets[part.key.set].length === 0
    ) {
      error(name, `${name}'s "${word}" is keyed by the set "${part.key.set}", which has no members to key by.`);
      continue;
    }
    if (part.key?.kind === "set" && !Object.hasOwn(report.sets, part.key.set)) {
      error(name, `${name}'s "${word}" is keyed by the set "${part.key.set}", which the report does not declare.`);
      continue;
    }
    if (part.key) {
      members.push({
        kind: "keyedPart",
        name: word,
        member: camel(word),
        list: `${camel(word)}List`,
        part,
        key: part.key,
      });
    } else {
      members.push({ kind: "part", name: word, member: camel(word) + roleWord(part.role), part });
    }
  }
  for (const [word, child] of Object.entries(family.children ?? {}).sort((a, b) => cmp(a[0], b[0]))) {
    if (!hasFamily(report, child.family) || !isBindingName(child.family)) {
      error(
        name,
        `Child "${word}" of ${name} is a mount of "${child.family}", which the report has no usable family for.`,
      );
      continue;
    }
    // a mount gives a position key as `index: true` beside the child's own bindings, so none of them can be named `index`
    const target = report.families[child.family];
    // a mount-keyed child's mounts hand it a key (a position among them) beside its family's own bindings, which a part or child named `index` would collide with
    if (child.key?.kind === "mount" && (own(target.parts, "index") || own(target.children, "index"))) {
      error(
        name,
        `Child "${word}" of ${name} is keyed by its mount, and its family ${child.family} has a part or child named "index", which a mount's position key would overwrite.`,
        "Rename the testid word.",
      );
    }
    if (
      child.key?.kind === "set" &&
      Object.hasOwn(report.sets, child.key.set) &&
      report.sets[child.key.set].length === 0
    ) {
      error(name, `${name}'s child "${word}" is keyed by the set "${child.key.set}", which has no members to key by.`);
      continue;
    }
    if (child.key?.kind === "set" && !Object.hasOwn(report.sets, child.key.set)) {
      error(
        name,
        `${name}'s child "${word}" is keyed by the set "${child.key.set}", which the report does not declare.`,
      );
      continue;
    }
    const portal = childPortal(report, name, word, mounts, error);
    if (child.key) {
      members.push({
        kind: "keyedChild",
        name: word,
        member: camel(word),
        list: `${camel(word)}List`,
        child,
        key: child.key,
        portal,
      });
    } else {
      members.push({ kind: "child", name: word, member: camel(word), child, portal });
    }
  }
  for (const scope of family.renders ?? []) {
    if (!Object.hasOwn(report.scopes, scope) || !hasFamily(report, report.scopes[scope].family)) {
      error(name, `${name} renders "${scope}", which the report has no scope with a family for.`);
      continue;
    }
    members.push({ kind: "renders", scope, member: scopeAccessor(scope) });
  }

  const seen = new Map<string, string>();
  for (const m of members) {
    // a member named `then` would make every instance of the generated class awaitable as a promise
    if (m.kind !== "container" && m.member === "then") {
      error(
        name,
        `${name}'s ${labelOf(m)} would be generated as "then", which would make the class awaitable.`,
        "Rename the testid word.",
      );
    }
    const label = labelOf(m);
    const names = "list" in m ? [m.member, m.list] : [m.member];
    for (const n of names) {
      if (m.kind !== "container" && RESERVED_MEMBERS.has(n)) {
        error(
          name,
          `${name}'s ${label} would be generated as "${n}", a name the runtime's Scope reserves.`,
          "Rename the testid word (the collisions rule lists the reserved names).",
        );
      }
      const prev = seen.get(n);
      if (prev) {
        error(
          name,
          `${name}'s ${label} and ${prev} would both be generated as "${n}".`,
          "Rename one of the testid words.",
        );
      }
      seen.set(n, label);
    }
  }
  return members;
}

function labelOf(m: Member): string {
  if (m.kind === "renders") {
    return `rendered scope "${m.scope}"`;
  }
  return m.kind === "container" ? "its own element" : `"${m.name}"`;
}

/**
 * Whether a child is found from the page (a modal, a menu) or inside its parent's root. The parent's class says it once
 * for every mount, so the mounts must agree.
 */
function childPortal(
  report: SurfaceReport,
  family: string,
  word: string,
  mounts: string[],
  error: (at: string, message: string) => void,
): boolean {
  const portals = new Set(mounts.map((m) => Boolean(report.scopes[`${m}.${word}`]?.portal)));
  if (portals.size > 1) {
    error(
      family,
      `Child "${word}" of ${family} is in a portal at some mounts and not at others (${mounts.map((m) => `${m}.${word}`).join(", ")}).`,
    );
  }
  return portals.has(true);
}

/** A mount's `bind` names only members of its family, gives keys only where the family leaves them to it, and has its children's scopes. */
function checkBind(report: SurfaceReport, scope: string, mount: Mount, error: (at: string, message: string) => void) {
  if (!hasFamily(report, mount.family)) {
    return;
  }
  const family = report.families[mount.family];
  for (const [word, pb] of Object.entries(mount.bind ?? {})) {
    const part = word === CONTAINER ? family.container : own(family.parts, word);
    const child = own(family.children, word);
    if (!part && !child) {
      error(scope, `Scope "${scope}" binds "${word}", which ${mount.family} has no part or child of that name.`);
      continue;
    }
    if (pb !== false && pb.key?.kind === "set" && !Object.hasOwn(report.sets, pb.key.set)) {
      error(scope, `Scope "${scope}" keys "${word}" by the set "${pb.key.set}", which the report does not declare.`);
    } else if (pb !== false && pb.key?.kind === "set" && report.sets[pb.key.set].length === 0) {
      error(scope, `Scope "${scope}" keys "${word}" by the set "${pb.key.set}", which has no members to key by.`);
    }
    if (!((part ?? child)!.key?.kind === "mount") && pb !== false && pb.key) {
      error(scope, `Scope "${scope}" gives "${word}" a key, but ${mount.family} fixes that key itself.`);
    }
    if (child && pb === false) {
      error(
        scope,
        `Scope "${scope}" marks the child "${word}" as never rendered: only parts can be; a mount without that child is a family of its own.`,
      );
    }
  }

  // a part or child keyed by its mount needs the mount's key, also when the mount leaves it out of `bind` entirely
  const keyless = (word: string) => {
    const pb = own(mount.bind, word);
    return pb !== false && !pb?.key;
  };
  if (family.container?.key?.kind === "mount" && keyless(CONTAINER)) {
    error(scope, `"${scope}.${CONTAINER}" is keyed by its mount, but the mount says nothing about the key.`);
  }
  for (const [word, part] of Object.entries(family.parts ?? {})) {
    if (part.key?.kind === "mount" && keyless(word)) {
      error(scope, `"${scope}.${word}" is keyed by its mount, but the mount says nothing about the key.`);
    }
  }
  for (const [word, child] of Object.entries(family.children ?? {})) {
    if (child.key?.kind === "mount" && keyless(word)) {
      error(scope, `"${scope}.${word}" is keyed by its mount, but the mount says nothing about the key.`);
    }
    const at = report.scopes[`${scope}.${word}`];
    if (!at) {
      error(scope, `"${scope}.${word}" is a child of ${mount.family}, but the report has no scope for it.`);
    } else if (at.family !== child.family) {
      error(
        scope,
        `"${scope}.${word}" is a mount of ${at.family}, but ${mount.family} declares its child "${word}" as ${child.family}.`,
      );
    }
  }
}

function exportedNames(
  report: SurfaceReport,
  families: Map<string, FamilyModel>,
  scopeFile: Map<string, FileName>,
  error: (at: string, message: string, fix?: string) => void,
  msg: boolean,
): Map<string, FileName> {
  const out = new Map<string, FileName>();
  const add = (name: string, file: FileName, what: string) => {
    const prev = out.get(name);
    if (prev !== undefined) {
      error(
        what,
        `"${name}" would be exported by both ${prev}.ts and ${file}.ts (${what}).`,
        "Rename one of them (familyNames or pageNames in the surface config).",
      );
      return;
    }
    out.set(name, file);
  };
  // only the modules this run emits: a plugin package has api.ts only with operations, msg.ts only with a catalogue
  if (!report.plugin || Object.keys(report.operations).length) {
    add("Api", "api", "the operations");
  }
  // the barrel declares the API version itself, so a family of that name would be hidden behind it
  add("GENERATOR_API", "index", "the API version");
  add("GeneratorApiCheck", "index", "the API version");

  // only the modules this run emits: a plugin package has no app.ts
  if (!report.plugin) {
    add("App", "app", "the app");
  }
  if (msg) {
    add("Msg", "msg", "the i18n catalog");
  }
  for (const set of Object.keys(report.sets).sort(cmp)) {
    if (!isBindingName(set, { classLike: false })) {
      error(set, `Set "${set}" is not a valid constant name.`, "Name it in setNames in the surface config.");
      continue;
    }
    add(set, "sets", `set ${set}`);
  }
  for (const [name, f] of families) {
    add(name, f.file, `family ${name}`);
    add(bindingType(name), f.file, `family ${name}`);
    if (f.form) {
      add(`${name}FormValues`, f.file, `family ${name}`);
    }
    if (f.form?.readable) {
      add(`${name}FormRead`, f.file, `family ${name}`);
    }
    if (f.row) {
      add(`${name}Texts`, f.file, `family ${name}`);
    }
  }
  for (const scope of [...scopeFile.keys()].sort(cmp)) {
    add(mountType(scope), scopeFile.get(scope)!, `scope ${scope}`);
    add(mountConst(scope), scopeFile.get(scope)!, `scope ${scope}`);
  }
  for (const page of Object.keys(report.pages).sort(cmp)) {
    // a plugin package has no pages.ts: its pages are not declared, so their names are not checked
    if (report.plugin) {
      continue;
    }
    if (!isBindingName(page)) {
      error(page, `Page "${page}" is not a valid class name.`, "Name it in pageNames in the surface config.");
      continue;
    }
    // a plugin package has no pages.ts: its pages are not exported
    if (!report.plugin) {
      add(page, "pages", `page ${page}`);
      if (report.pages[page].params?.length) {
        add(`${page}Params`, "pages", `page ${page}`);
      }
    }
  }
  return out;
}

/** The App's members: one accessor per top-level scope, one getter per page, and `plugins`. Clashes are errors. */
export function appMembers(
  model: Model,
  diagnostics: Diagnostic[],
): { scopes: Array<{ scope: string; member: string }>; pages: Array<{ page: string; member: string }> } {
  const seen = new Map<string, string>([
    ["page", "the page"],
    ["plugins", "the plugin surfaces"],
    // a getter named `constructor` is a syntax error in a class
    ["constructor", "the class constructor"],
  ]);
  const take = (member: string, what: string) => {
    const prev = seen.get(member);
    if (prev) {
      diagnostics.push({
        rule: "generate",
        severity: "error",
        at: what,
        message: `App's ${what} and ${prev} would both be "${member}".`,
        fix: "Rename the scope, or the page in pageNames.",
      });
      return false;
    }
    seen.set(member, what);
    return true;
  };
  const scopes = model.topLevel
    .filter((s) => take(scopeAccessor(s), `scope ${s}`))
    .map((scope) => ({ scope, member: scopeAccessor(scope) }));
  const pages = Object.keys(model.report.pages)
    .sort(cmp)
    .filter((p) => model.exported.get(p) === "pages" && take(pageGetter(p), `page ${p}`))
    .map((page) => ({ page, member: pageGetter(page) }));
  return { scopes, pages };
}
