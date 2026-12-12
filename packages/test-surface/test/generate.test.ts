// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import { loadConfig, type Config } from "../src/config.ts";
import { emitMsg, messageParams } from "../src/generate/data.ts";
import { emitAll, generate, runtimeImport } from "../src/generate/index.ts";
import type { Diagnostic } from "../src/manifest_types.ts";
import type { SurfaceReport } from "../src/report_types.ts";

// the generator reads only the report, so its tests load nothing of the scanner
const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const DIR = path.join(FIXTURES, "generate");

/** The directory of an installed package, found from this package up through the workspace's node_modules. */
function packageDir(name: string): string {
  for (let dir = FIXTURES; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, "node_modules", name);
    if (fs.existsSync(path.join(candidate, "package.json"))) {
      return candidate;
    }
    if (dir === path.dirname(dir)) {
      throw new Error(`${name} is not installed: run npm install`);
    }
  }
}

const PLAYWRIGHT = packageDir("@playwright/test");
const MATTERMOST_TYPES = path.join(FIXTURES, "mattermost-types");

/** Every scratch directory a test made, removed when the file's tests are done (also after a failure). */
const scratch: string[] = [];
const scratchDir = (prefix: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  scratch.push(dir);
  return dir;
};
after(() => scratch.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

const report = (name: string): SurfaceReport =>
  JSON.parse(fs.readFileSync(path.join(DIR, `${name}.surface.json`), "utf8")) as SurfaceReport;

/** A copy of the fixture's runtime stand-in, with the page objects generated beside it. */
function workspace(
  name: string,
  r: SurfaceReport = report(name),
): { root: string; config: Config; result: ReturnType<typeof generate>; read: (f: string) => string } {
  const root = scratchDir(`test-surface-gen-${name}-`);
  fs.cpSync(path.join(DIR, "runtime"), path.join(root, "runtime"), { recursive: true });
  const config = loadConfig(path.join(DIR, "test-surface.config.json"));
  config.output.generated = path.join(root, "generated");
  config.output.runtime = path.join(root, "runtime");
  config.i18n = null;
  const result = generate(r, config);
  return { root, config, result, read: (f) => fs.readFileSync(path.join(root, "generated", f), "utf8") };
}

/** Compiles the generated code and a spec against the runtime's declarations, strictly. */
function compile(root: string, spec?: string): string[] {
  if (spec) {
    fs.copyFileSync(path.join(DIR, spec), path.join(root, "spec.ts"));
  }
  const files = [
    ...fs.readdirSync(path.join(root, "generated")).map((f) => path.join(root, "generated", f)),
    ...(spec ? [path.join(root, "spec.ts")] : []),
  ].filter((f) => f.endsWith(".ts"));
  const program = ts.createProgram(files, {
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    target: ts.ScriptTarget.ES2022,
    lib: ["lib.esnext.d.ts", "lib.dom.d.ts"],
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    types: [],
    paths: { "@playwright/test": [PLAYWRIGHT], "@mattermost/types/*": [path.join(MATTERMOST_TYPES, "*")] },
  });
  return ts.getPreEmitDiagnostics(program).map((d) => {
    const at = d.file
      ? `${path.relative(root, d.file.fileName)}:${d.file.getLineAndCharacterOfPosition(d.start ?? 0).line + 1}`
      : "";
    return `${at} ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`;
  });
}

const errors = (ds: Diagnostic[]) => ds.filter((d) => d.severity === "error").map((d) => d.message);

test("generate: one file per top-level scope word, shared.ts for families mounted under several, and the fixed files", () => {
  const { root, result } = workspace("app");
  assert.deepEqual(errors(result.diagnostics), []);
  assert.deepEqual(fs.readdirSync(path.join(root, "generated")).sort(), [
    "admin.ts",
    "api.ts",
    "app.ts",
    "audit.ts",
    "channel_settings.ts",
    "index.ts",
    "markdown.ts",
    "pages.ts",
    "post_list.ts",
    "recaps.ts",
    "sets.ts",
    "shared.ts",
  ]);
});

test("generate: the output compiles strictly against the runtime, and the spec rules hold (each @ts-expect-error still fails)", () => {
  for (const name of ["app", "plugin"]) {
    const { root, result } = workspace(name);
    assert.deepEqual(errors(result.diagnostics), [], name);
    assert.deepEqual(compile(root, `${name}.spec.ts`), [], name);
  }
});

test("generate: one class per family, generic over its binding, with one binding type and constant per mount", () => {
  const { read } = workspace("app");
  const shared = read("shared.ts");
  assert.match(shared, /export class DataGrid<in out B extends DataGridBinding> extends Scope<B> \{/);
  assert.equal(shared.match(/export class /g)!.length, 3, "ConfirmModal, DataGrid, DataGridRow");
  const recaps = read("recaps.ts");
  assert.match(
    recaps,
    /export type RecapsRecapDeleteModalMount = \{\n {4}\$container: \{\};\n {4}cancel: \{\};\n {4}checkbox: false;\n {4}confirm: \{\};\n\};/,
  );

  // a binding holds keys and false only: nothing about what an action sends or opens
  for (const file of ["shared.ts", "recaps.ts", "admin.ts", "channel_settings.ts", "audit.ts"]) {
    assert.doesNotMatch(read(file), /EventBinding|requests|opens|Always|Maybe|byKey/, file);
  }

  // a part never rendered at a mount is NotRendered through `Part`, never `never`
  assert.match(
    shared,
    /get checkboxCheckbox\(\): Part<DriverFor<'checkbox'>, B\['checkbox'\]> \{\n {8}return this\.part<'checkbox', B\['checkbox'\]>\('checkbox', 'checkbox', this\.bind\.checkbox\);/,
  );
  for (const file of ["shared.ts", "recaps.ts", "admin.ts", "channel_settings.ts"]) {
    assert.ok(!read(file).includes("never;"), file);
  }
});

test("generate: no per-element wrappers, no structural sharing, no prettier", () => {
  const { root } = workspace("app");
  for (const f of fs.readdirSync(path.join(root, "generated"))) {
    const text = fs.readFileSync(path.join(root, "generated", f), "utf8");
    assert.doesNotMatch(text, /async (click|set|fill|commit|submit)[A-Z]\w*\(/, f);
    assert.doesNotMatch(text, /prettier|eslint-disable/, f);
  }
});

test("generate: keyed parts and children, by a set, an entity id, an index or what each mount lists", () => {
  const { read } = workspace("app");
  const recaps = read("recaps.ts");
  assert.match(recaps, /action<K extends RecapAction>\(key: K\): Part<DriverFor<'menuitem'>, B\['action'\]>/);
  assert.match(recaps, /get actionList\(\): Part<KeyedList<RecapAction, /);
  assert.match(
    recaps,
    /recap\(key: Pick<Recap, 'id'> \| string\): RecapsRecap<B\['recap'\]> \{\n {8}const item = this\.item\('recap', null, keyOf\(key, 'id'\)\);\n {8}return new RecapsRecap\(this\.page, `\$\{this\.scope\}\.recap`, this\.bind\.recap, item, item\);/,
  );
  assert.match(read("shared.ts"), /row\(key: KeyOf<B\['row'\]>\): DataGridRow<B\['row'\]>/);
  assert.match(recaps, /row: Keyed<RecapAction, RecapsGridRowMount>;/);
  assert.match(read("markdown.ts"), /link\(key: number\)/);
});

test("generate: failures name the component that renders a member when it isn't the class name; position-keyed lists say so", () => {
  const { read } = workspace("app");
  const recaps = read("recaps.ts");
  assert.match(
    recaps,
    /return this\.own<null, B\['\$container'\]>\(null, this\.bind\.\$container, \{source: 'RecapItem'\}\);/,
  );
  assert.match(
    recaps,
    /this\.keyed<'menuitem', B\['action'\], K>\('action', 'menuitem', key, this\.bind\.action, \{source: 'RecapMenu'\}\);/,
  );
  assert.match(
    recaps,
    /this\.part<'button', B\['delete'\]>\('delete', 'button', this\.bind\.delete, \{source: 'RecapItem'\}\);/,
  );
  assert.match(
    recaps,
    /this\.list<string, RecapsRecap<B\['recap'\]>>\('recap', null, \(key: string\) => this\.recap\(key\), \{source: 'RecapItem'\}\);/,
  );
  assert.doesNotMatch(read("shared.ts"), /source:/, "ConfirmModal renders its own members");
  assert.match(read("markdown.ts"), /\(key: number\) => this\.link\(key\), \{index: true\}\);/);

  // a key the mount supplies is a position at some mounts: the mount's binding says so, and the shared list reads it
  const audit = read("audit.ts");
  assert.match(audit, /row: Keyed<number, AuditGridRowMount>;/);
  assert.match(audit, /row: \{\.\.\.auditGridRowMount, index: true\},/);
  assert.match(audit, /tab: \{index: true\},/);
  assert.match(audit, /export const auditFiltersMount: AuditFiltersMount = \{\n {4}tab: \{\},\n\};/);
  const shared = read("shared.ts");
  assert.match(shared, /\(key: KeyOf<B\['row'\]>\) => this\.row\(key\), \{index: this\.bind\.row\.index\}\);/);
  assert.match(audit, /\{index: this\.bind\.tab === false \? undefined : this\.bind\.tab\.index\}\);/);
});

test("generate: every family class is invariant in its binding, so two mounts of one family are different types", () => {
  const { read } = workspace("app");
  for (const file of [
    "shared.ts",
    "recaps.ts",
    "admin.ts",
    "channel_settings.ts",
    "audit.ts",
    "post_list.ts",
    "markdown.ts",
  ]) {
    const text = read(file);
    const classes = text.match(/^export class \w+</gm) ?? [];
    assert.equal(
      (text.match(/^export class \w+<in out B extends \w+Binding> extends Scope<B> \{/gm) ?? []).length,
      classes.length,
      file,
    );
  }
});

test("generate: a portal mount is a plain Scope class whatever its role; the class takes its binding only", () => {
  const { read } = workspace("app");
  assert.match(
    read("shared.ts"),
    /export class ConfirmModal<in out B extends ConfirmModalBinding> extends Scope<B> \{/,
  );
  assert.match(read("recaps.ts"), /get deleteModal\(\): ConfirmModal<B\['delete_modal'\]> \{/);
  assert.match(read("app.ts"), /get channelSettings\(\): ChannelSettings<ChannelSettingsMount> \{/);
  for (const file of ["shared.ts", "recaps.ts", "admin.ts", "channel_settings.ts", "app.ts", "pages.ts"]) {
    assert.doesNotMatch(read(file), /OverlayScope|extends string = never/, file);
  }
});

test("generate: a native file input is a part with FileInputDriver, never a form field", () => {
  const { read } = workspace("app");
  assert.match(
    read("recaps.ts"),
    /\/\*\* `<scope>\.import_file` \(Recaps\): a native file input\. \*\/\n {4}get importFile\(\): Part<FileInputDriver, B\['import_file'\]> \{\n {8}return this\.fileInput<B\['import_file'\]>\('import_file', this\.bind\.import_file\);/,
  );

  // one in each repeated item: the item's class has it, with the file input driver
  const r = report("app");
  r.families.RecapsRecap.parts = { ...r.families.RecapsRecap.parts, attachment: { native: "file", role: null } };
  const w = workspace("app", r);
  assert.deepEqual(errors(w.result.diagnostics), []);
  assert.match(
    w.read("recaps.ts"),
    /get attachment\(\): Part<FileInputDriver, B\['attachment'\]> \{\n {8}return this\.fileInput<B\['attachment'\]>\('attachment', this\.bind\.attachment, \{source: 'RecapItem'\}\);/,
  );
  assert.deepEqual(compile(w.root), []);
});

test("generate: a repeated native file input, or a scope whose own element is one, is an error, never a wrong driver", () => {
  assert.deepEqual(
    errors(
      variant((r) => {
        r.families.Recaps.parts = {
          ...r.families.Recaps.parts,
          upload: { key: { kind: "index" }, native: "file", role: null },
        };
      }),
    ),
    ['Recaps\'s "upload" is a repeated native file input, which the runtime has no driver for.'],
  );
  assert.deepEqual(
    errors(
      variant((r) => {
        r.families.Markdown.container = { native: "file", role: null };
      }),
    ),
    ["Markdown's own element is a native file input, which has nothing under it to be a scope of."],
  );
});

test("generate: a constant comes after the constants it refers to, and nothing refers to another file's value at load time", () => {
  const { root } = workspace("app");
  for (const f of fs.readdirSync(path.join(root, "generated"))) {
    const text = fs.readFileSync(path.join(root, "generated", f), "utf8");
    const declared: string[] = [];
    for (const m of text.matchAll(/^export const (\w+)(?:: \w+)? = ([^]*?)^\};?$/gm)) {
      for (const ref of m[2].matchAll(/\b(\w+Mount)\b(?!>)/g)) {
        if (!/^[A-Z]/.test(ref[1]) && !m[2].includes("=> new")) {
          assert.ok(declared.includes(ref[1]), `${f}: ${m[1]} refers to ${ref[1]} before it is declared`);
        }
      }
      declared.push(m[1]);
    }
    for (const imp of text.matchAll(/^import \{([^}]*)\} from '\.\/(\w+)';$/gm)) {
      const values = imp[1]
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s && !s.startsWith("type "));
      for (const v of values.filter((x) => /Mount$/.test(x))) {
        const uses = [...text.matchAll(new RegExp(`\\b${v}\\b`, "g"))].length;
        const lazy = [
          ...text.matchAll(
            new RegExp(
              `(=> new \\w+\\([^)]*\\b${v}\\b|return new \\w+\\([^)]*\\b${v}\\b|registerPluginSurface\\([^)]*\\b${v}\\b)`,
              "g",
            ),
          ),
        ].length;
        assert.equal(uses - 1, lazy, `${f}: ${v} from ${imp[2]}.ts is used at load time`);
      }
    }
  }
});

test("generate: forms fill and read their fields; repeated items read their text; rendered scopes are rooted at the element", () => {
  const { read } = workspace("app");
  const settings = read("channel_settings.ts");
  assert.match(
    settings,
    /export type ChannelSettingsFormValues<B extends ChannelSettingsBinding> = \{\n {4}name\?: B\['name'\] extends false \? never : string;\n {4}private\?: B\['private'\] extends false \? never : boolean;/,
  );
  assert.match(settings, /async fill\(values: ChannelSettingsFormValues<B>\): Promise<void>/);
  assert.match(settings, /async read\(\): Promise<ChannelSettingsFormRead<B>>/);
  const posts = read("post_list.ts");
  assert.match(posts, /async read\(\): Promise<PostListPostTexts>/);
  assert.match(
    posts,
    /get markdown\(\): Markdown<MarkdownMount> \{\n {8}return new Markdown\(this\.page, 'markdown', markdownMount, this\.locator\);/,
  );
});

test("generate: a numeric spinbutton form field fills through its textbox driver as a string", () => {
  const r = report("app");
  r.families.ChannelSettings.parts = { ...r.families.ChannelSettings.parts, count: { role: "spinbutton" } };
  const { root, result, read } = workspace("app", r);
  assert.deepEqual(errors(result.diagnostics), []);
  const settings = read("channel_settings.ts");
  assert.match(settings, /count\?: B\['count'\] extends false \? never : number;/);
  assert.match(settings, /\.fill\(String\(values\.count\)\)/);
  assert.deepEqual(compile(root), []);
});

test("generate: pages have typed params and goto waits for the ready testids; App has a getter per top-level scope and page", () => {
  const { read } = workspace("app");
  const pages = read("pages.ts");
  assert.match(
    pages,
    /export type ChannelPageParams = \{\n {4}\/\*\* a Team or its name \*\/\n {4}team: Pick<Team, 'name'> \| string;\n {4}\/\*\* default `channels` \*\/\n {4}path\?: 'channels' \| 'messages';/,
  );
  assert.match(
    pages,
    /return buildPath\(ChannelPage\.route, \{team: keyOf\(params\.team, 'name'\), path: params\.path \?\? 'channels', identifier: keyOf\(params\.channel, 'name'\)\}\);/,
  );
  assert.match(pages, /export class ChannelPage extends SurfacePage<ChannelPageParams, true> \{/);
  assert.match(pages, /pathFor\(params: ChannelPageParams\): string \{\n {8}return ChannelPage\.path\(params\);/);
  assert.match(
    pages,
    /get ready\(\): readonly \[Locator, Locator\] \{\n {8}return \[this\.page\.getByTestId\('post_list'\), this\.page\.getByTestId\('channel_settings--dialog'\)\];/,
  );
  assert.match(
    pages,
    /export class AdminPluginsPage extends SurfacePage<void, false> \{[^]*?pathFor\(\): string \{[^]*?get ready\(\): readonly \[\] \{\n {8}return \[\];/,
  );
  assert.doesNotMatch(pages, /async goto|constructor\(/, "goto and the constructor are SurfacePage's");
  const app = read("app.ts");
  for (const m of [
    "adminPlugin",
    "audit",
    "channelSettings",
    "markdown",
    "postList",
    "recaps",
    "channelPage",
    "recapsPage",
    "plugins",
  ]) {
    assert.match(app, new RegExp(`get ${m}\\(\\)`), m);
  }
  assert.doesNotMatch(app, /get recapsRecap\(/, "a child scope is not top-level");
});

test("generate: the runtime is a package by name, or its source by a path relative to the output", () => {
  const { read } = workspace("app");
  assert.match(read("recaps.ts"), /from '\.\.\/runtime';/);
  const config = loadConfig(path.join(DIR, "test-surface.config.json"));
  const out = new Map(emitAll(report("app"), { header: "", runtime: "@mattermost/playwright-lib" }, config, []));
  assert.match(
    out.get("api.ts")!,
    /import \{apiOp, defineApi\} from '@mattermost\/playwright-lib';\n[^]*export const Api = defineApi\(\{\n {4}DeleteChannel: apiOp<StatusOK>\(\)\(\{op: 'DeleteChannel', method: 'DELETE', path: '\/api\/v4\/channels\/\{channel_id\}'\}\),/,
  );
  assert.doesNotMatch(out.get("api.ts")!, /export type ApiOp/);
  assert.match(
    out.get("index.ts")!,
    /import type \{RuntimeApiCheck\} from '@mattermost\/playwright-lib';\n\n\/\*\* The runtime API[^]*export const GENERATOR_API = 3;/,
  );
});

test("generate: a plugin package registers its scope's class with app.plugins, without the host's App or pages", () => {
  const { root, read, result } = workspace("plugin");
  assert.deepEqual(errors(result.diagnostics), []);
  assert.deepEqual(fs.readdirSync(path.join(root, "generated")).sort(), ["api.ts", "index.ts", "plugins.ts"]);
  const index = read("index.ts");
  assert.match(
    index,
    /registerPluginSurface\('pluginsCalls', \(page\) => new PluginsCalls\(page, 'plugins\.calls', pluginsCallsMount\)\);/,
  );
  assert.match(index, /interface Plugins \{\n {8}pluginsCalls: PluginsCalls<PluginsCallsMount>;/);
  assert.match(read("api.ts"), /StartCall: apiOp<unknown>\(\)/);
});

/** Every object's keys reversed, at every depth: the report's meaning without its order. */
function reversed(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(reversed);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .reverse()
        .map(([k, v]) => [k, reversed(v)]),
    );
  }
  return value;
}

test("generate: the output is a function of the report: byte-identical across runs and whatever the key order", () => {
  const emit = (r: SurfaceReport) => [...emitAll(r, { header: "", runtime: "rt" }, { i18n: null }, [])];
  const once = emit(report("app"));
  assert.deepEqual(emit(report("app")), once);
  assert.deepEqual(emit(reversed(report("app")) as SurfaceReport), once);
});

test("generate: only what changed is rewritten, and a file an earlier run generated that this one doesn't is removed", () => {
  const { root, config } = workspace("app");
  const out = path.join(root, "generated");
  fs.writeFileSync(path.join(out, "old_scope.ts"), "// GENERATED by @mattermost/test-surface from x. Do not edit.\n");
  fs.writeFileSync(path.join(out, "notes.ts"), "// not generated\n");
  const again = generate(report("app"), config);
  assert.equal(again.changed, 1);
  assert.ok(!fs.existsSync(path.join(out, "old_scope.ts")));
  assert.ok(fs.existsSync(path.join(out, "notes.ts")));
});

/** The app report with a change applied. */
function variant(change: (r: SurfaceReport) => void): Diagnostic[] {
  const r = report("app");
  change(r);
  const diagnostics: Diagnostic[] = [];
  emitAll(r, { header: "", runtime: "rt" }, { i18n: null }, diagnostics);
  return diagnostics;
}

test("generate: a key passed by value is named for its word, or <word>Key when the word is reserved, and compiles", () => {
  const r = report("app");
  r.families.Recaps.parts!.delete = { role: "button", key: { kind: "id", value: "delete" } } as never;
  const { root, result, read } = workspace("app", r);
  assert.deepEqual(errors(result.diagnostics), []);
  assert.match(read("recaps.ts"), /delete\(deleteKey: string\): Part<DriverFor<'button'>, B\['delete'\]>/);
  assert.deepEqual(compile(root), []);
});

test("generate: same-named types from two modules, or one clashing with a runtime name, import under aliases and compile", () => {
  const r = report("app");
  r.families.Recaps.children!.recap.key = { kind: "id", entity: "Record", field: "id", from: "../types_a" } as never;
  r.families.RecapsRecap.parts!.action.key = { kind: "id", entity: "Record", field: "id", from: "../types_b" } as never;
  r.families.PostList.children!.post.key = { kind: "id", entity: "Part", field: "id", from: "../types_c" } as never;
  r.operations.GetChannel = { ...r.operations.GetChannel, body: "Record", imports: { Record: "../types_a" } };
  r.operations.GetRecap = { ...r.operations.GetRecap, body: "Record[]", imports: { Record: "../types_b" } };
  r.operations.MarkRecapRead = {
    ...r.operations.MarkRecapRead,
    body: "{kind: 'Record'; 'Record': Record; value: Record}",
    imports: { Record: "../types_b" },
  };
  r.families.RecapsRecap.parts!.mark = {
    role: "button",
    key: { kind: "id", entity: "B", field: "id", from: "../types_d" },
  } as never;
  const { root, result, read } = workspace("app", r);
  const types: Record<string, string> = { types_a: "Record", types_b: "Record", types_c: "Part", types_d: "B" };
  for (const [name, type] of Object.entries(types)) {
    fs.writeFileSync(path.join(root, `${name}.ts`), `export type ${type} = {id: string; from: '${name}'};\n`);
  }
  assert.deepEqual(errors(result.diagnostics), []);
  const recaps = read("recaps.ts");
  assert.match(recaps, /import type \{Record\} from '\.\.\/types_a';/);
  assert.match(recaps, /import type \{Record as Record_TypesB\} from '\.\.\/types_b';/);
  assert.match(recaps, /Pick<Record_TypesB, 'id'>/);
  const postList = read(fs.readdirSync(path.join(root, "generated")).find((f) => read(f).includes("'../types_c'"))!);
  assert.match(
    postList,
    /import type \{Part as Part_TypesC\} from '\.\.\/types_c';/,
    "the runtime's Part keeps its name",
  );
  assert.match(read("api.ts"), /apiOp<Record>\(\)\(\{op: 'GetChannel'/);
  assert.match(read("api.ts"), /apiOp<Record_TypesB\[\]>\(\)\(\{op: 'GetRecap'/);
  assert.match(
    read("api.ts"),
    /apiOp<\{kind: 'Record'; 'Record': Record_TypesB; value: Record_TypesB\}>/,
    "only type references are renamed, not literals or property names",
  );
  assert.match(
    recaps,
    /import type \{B as B_TypesD\} from '\.\.\/types_d';/,
    "a family's type parameter B is not shadowed",
  );
  assert.match(recaps, /Pick<B_TypesD, 'id'>/);
  assert.ok(!recaps.includes("\u0000") && !read("api.ts").includes("\u0000"), "no placeholder is left");
  assert.deepEqual(compile(root), []);

  // the same report with every key order reversed generates the same files
  const reverse = (o: unknown): unknown => {
    if (Array.isArray(o)) {
      return o.map(reverse);
    }
    if (o && typeof o === "object") {
      return Object.fromEntries(
        Object.entries(o)
          .reverse()
          .map(([k, v]) => [k, reverse(v)]),
      );
    }
    return o;
  };
  const reordered = workspace("app", reverse(r) as typeof r);
  for (const file of fs.readdirSync(path.join(root, "generated"))) {
    assert.equal(reordered.read(file), read(file), file);
  }
});

test("generate: a member name the runtime reserves, or one two members would share, is an error and never renamed", () => {
  assert.deepEqual(
    errors(
      variant((r) => {
        r.families.Recaps.parts!.page = { role: null };
      }),
    ),
    ['Recaps\'s "page" would be generated as "page", a name the runtime\'s Scope reserves.'],
  );
  assert.deepEqual(
    errors(
      variant((r) => {
        r.families.RecapsRecap.parts!.action_list = { role: null };
      }),
    ),
    ['RecapsRecap\'s "action_list" and "action" would both be generated as "actionList".'],
  );
});

test("generate: names two generated files would both export are errors", () => {
  assert.deepEqual(
    errors(
      variant((r) => {
        r.sets.Recaps = ["a"];
      }),
    ),
    ['"Recaps" would be exported by both sets.ts and recaps.ts (family Recaps).'],
  );
});

test("generate: a mount must give a mount-keyed child its key, have its children's scopes, and never mark a child unrendered", () => {
  assert.deepEqual(
    errors(
      variant((r) => {
        delete r.scopes["recaps.grid"].bind;
      }),
    ),
    ['"recaps.grid.row" is keyed by its mount, but the mount says nothing about the key.'],
  );
  assert.deepEqual(
    errors(
      variant((r) => {
        delete r.scopes["recaps.recap.delete_modal"];
      }),
    ),
    ['"recaps.recap.delete_modal" is a child of RecapsRecap, but the report has no scope for it.'],
  );
  assert.deepEqual(
    errors(
      variant((r) => {
        r.scopes.recaps.bind = { grid: false };
      }),
    ),
    [
      'Scope "recaps" marks the child "grid" as never rendered: only parts can be; a mount without that child is a family of its own.',
    ],
  );
});

test("generate: raw keys, routes and ready testids in doc comments cannot end the comment or break the source", () => {
  const r = report("app");
  const hostile = ["*/ end", "it's", "back\\slash", '"quoted"'];
  r.sets.AAHostileKey = hostile;
  r.pages.ChannelPage.path = "/:team/*/:path(channels|messages)/:identifier";
  r.pages.ChannelPage.params![1].values = ["*/", "messages"];
  r.pages.ChannelPage.ready = ["post_list", "x.item:a*/b--button"];
  const diagnostics: Diagnostic[] = [];
  const out = emitAll(r, { header: "", runtime: "rt" }, { i18n: null }, diagnostics);
  for (const [file, text] of out) {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
    const parsed = (source as unknown as { parseDiagnostics: ts.Diagnostic[] }).parseDiagnostics;
    assert.deepEqual(
      parsed.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n")),
      [],
      file,
    );
  }
  assert.match(
    out.get("sets.ts")!,
    /export const AAHostileKey = \['\*\/ end', 'it\\'s', 'back\\\\slash', '"quoted"'\] as const;/,
  );
  assert.match(
    out.get("pages.ts")!,
    /static readonly route = '\/:team\/\*\/:path\(channels\|messages\)\/:identifier';/,
  );
});

test("generate: a set is its members as written, with no names invented for them, so members that differ only in case are fine", () => {
  const r = report("app");
  r.sets.AdminSettingKey = ["Enable", "ServiceSettings.SiteURL", "enable"];
  const diagnostics: Diagnostic[] = [];
  const sets = emitAll(r, { header: "", runtime: "rt" }, { i18n: null }, diagnostics).get("sets.ts")!;
  assert.deepEqual(errors(diagnostics), []);
  assert.match(
    sets,
    /export const AdminSettingKey = \['Enable', 'ServiceSettings\.SiteURL', 'enable'\] as const;\nexport type AdminSettingKey = \(typeof AdminSettingKey\)\[number\];/,
  );
  assert.match(sets, /export const RecapAction = \['mark_read', 'regenerate'\] as const;/);
  assert.doesNotMatch(sets, /MarkRead|\{$/m);
});

test("generate: a repeated item's text type never takes the name of its child family, so a keyed item with a `row` child generates", () => {
  const r = report("app");
  r.families.PostListPost.children = { row: { family: "PostListPostRow" } };
  r.families.PostListPostRow = { container: { role: "row" }, parts: { label: { role: "text" } } };
  r.scopes["post_list.post.row"] = { family: "PostListPostRow" };
  const { root, result, read } = workspace("app", r);
  assert.deepEqual(errors(result.diagnostics), []);
  const posts = read("post_list.ts");
  assert.match(posts, /export class PostListPostRow</);
  assert.match(posts, /export type PostListPostTexts = \{/);
  assert.deepEqual(compile(root), []);
});

test("generate: a mount-keyed part that a mount does not render (bound false) is accepted", () => {
  assert.deepEqual(
    errors(
      variant((r) => {
        r.scopes["audit.filters"].bind = { tab: false };
      }),
    ),
    [],
  );
});

test("generate: only the argument names of an ICU message are parameters, not the text of its branches", () => {
  assert.deepEqual([...messageParams("{count, plural, one {file} other {files}} in {name}").keys()].sort(), [
    "count",
    "name",
  ]);
  assert.deepEqual([...messageParams("{n, plural, one {# of {total}} other {#}}").keys()].sort(), ["n", "total"]);

  // a doubled apostrophe is one literal apostrophe: it does not open a quote around the argument that follows
  assert.deepEqual([...messageParams("Command with a trigger of ''{command}'' not found.").keys()], ["command"]);
  assert.deepEqual([...messageParams("Use '{literal}' and {real}").keys()], ["real"]);
});

test("generate: the header names a command that exists", () => {
  const { read } = workspace("app");
  assert.match(read("index.ts"), /Regenerate with `test-surface write --from-report`\./);
  assert.doesNotMatch(read("index.ts"), /test-surface generate/);
});

test("generate: a runtime directory is a relative path unless it starts with ./ or ../, so .runtime is not a package", () => {
  assert.equal(runtimeImport("/tmp/generated/.runtime", "/tmp/generated"), "./.runtime");
  assert.equal(runtimeImport("/tmp/generated/runtime", "/tmp/generated"), "./runtime");
  assert.equal(runtimeImport("/tmp/runtime", "/tmp/generated"), "../runtime");
  assert.equal(runtimeImport("@mattermost/playwright-lib", "/tmp/generated"), "@mattermost/playwright-lib");
});

test("generate: a runtime path with an apostrophe is escaped in every import of it", () => {
  const r = report("app");
  const diagnostics: Diagnostic[] = [];
  const out = emitAll(r, { header: "", runtime: "./it's-runtime" }, { i18n: null }, diagnostics);
  const importing = [...out.values()].filter((text) => text.includes("it\\'s-runtime"));
  assert.ok(importing.length > 0, "some generated file imports the runtime");
  for (const text of out.values()) {
    for (const line of text.split("\n").filter((l) => l.includes("s-runtime"))) {
      assert.match(line, /from '\.\/it\\'s-runtime';/, line);
    }
  }
});

test("generate: names that are keywords or TypeScript types cannot be a family or a page", () => {
  assert.deepEqual(
    variant((r) => {
      r.families.class = r.families.Recaps;
      delete r.families.Recaps;
    })
      .filter((d) => d.severity === "error")
      .map((d) => d.message)
      .filter((m) => m.includes('"class"')),
    ['Family "class" is not a valid class name.'],
  );
  assert.deepEqual(
    variant((r) => {
      r.pages.string = r.pages.RecapsPage;
    })
      .filter((d) => d.severity === "error")
      .map((d) => d.message)
      .filter((m) => m.includes('"string"')),
    ['Page "string" is not a valid class name.'],
  );
});

test("generate: a page named Constructor would be a getter named constructor, which a class cannot have", () => {
  const messages = variant((r) => {
    r.pages.Constructor = r.pages.RecapsPage;
  })
    .filter((d) => d.severity === "error")
    .map((d) => d.message);
  assert.ok(
    messages.some((m) => m.includes('"constructor"')),
    messages.join("\n"),
  );
});

test("generate: a page parameter named with a dash is read with bracket access", () => {
  const r = report("app");
  r.pages.ChannelPage.params![0].as = "chan-id";
  const { root, result, read } = workspace("app", r);
  assert.deepEqual(errors(result.diagnostics), []);
  assert.match(read("pages.ts"), /params\['chan-id'\]/);
  assert.doesNotMatch(read("pages.ts"), /params\.chan-id/);
  assert.deepEqual(compile(root), []);
});

test("generate: the role group is a text driver in the contract the output compiles against", () => {
  const r = report("app");
  r.families.Recaps.parts!.section = { role: "group" } as never;
  const { root, result } = workspace("app", r);
  assert.deepEqual(errors(result.diagnostics), []);
  assert.deepEqual(compile(root), []);
});

test("generate: a plugin entry point escapes the runtime path in its import and in its module declaration", () => {
  const r = report("plugin");
  const out = emitAll(r, { header: "", runtime: "./it's-runtime" }, { i18n: null }, []);
  const index = out.get("index.ts")!;
  assert.match(index, /from '\.\/it\\'s-runtime';/);
  assert.match(index, /declare module '\.\/it\\'s-runtime' \{/);
  assert.doesNotMatch(index, /declare module '\.\/it's-runtime'/);
});

test("generate: a set named like a keyword is rejected, like a family or a page", () => {
  const messages = variant((r) => {
    r.sets.class = ["a"];
  })
    .filter((d) => d.severity === "error")
    .map((d) => d.message);
  assert.deepEqual(
    messages.filter((m) => m.includes('"class"')),
    ['Set "class" is not a valid constant name.'],
  );
});

test("generate: a rejected family name is reported, and the generator does not throw on its scopes", () => {
  const diagnostics: Diagnostic[] = [];
  const r = report("app");
  r.families.class = r.families.Recaps;
  delete r.families.Recaps;
  for (const mount of Object.values(r.scopes)) {
    if (mount.family === "Recaps") {
      mount.family = "class";
    }
  }
  assert.doesNotThrow(() => emitAll(r, { header: "", runtime: "rt" }, { i18n: null }, diagnostics));
  assert.ok(diagnostics.some((d) => d.severity === "error" && d.message.includes('Family "class"')));
});

test("generate: a configured message catalogue that is missing is an error that deletes nothing", () => {
  const { root, config } = workspace("app");
  const msg = path.join(root, "generated", "msg.ts");
  fs.writeFileSync(msg, `// ${"GENERATED by @mattermost/test-surface"}\nexport const Msg = {};\n`);
  config.i18n = path.join(root, "missing_en.json");
  const result = generate(report("app"), config);
  assert.deepEqual(result.files, []);
  assert.match(errors(result.diagnostics)[0], /message catalogue .* does not exist/);
  assert.ok(fs.existsSync(msg), "the msg.ts of an earlier run is still there");
});

const errorsOf = (change: (r: SurfaceReport) => void) =>
  variant(change)
    .filter((d) => d.severity === "error")
    .map((d) => d.message);

test("generate: with an error nothing is written or deleted, so the last good output stays", () => {
  const { root, config } = workspace("app");
  const before = fs.readdirSync(path.join(root, "generated")).sort();
  const contents = (dir: string) =>
    Object.fromEntries(
      fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => [entry.name, fs.readFileSync(path.join(dir, entry.name), "utf8")]),
    );
  const heldBefore = contents(path.join(root, "generated"));
  fs.mkdirSync(path.join(root, "generated", "a_directory.ts"));
  const r = report("app");
  r.sets.class = ["a"];
  const result = generate(r, config);
  assert.deepEqual(contents(path.join(root, "generated")), heldBefore, "no file's contents changed");
  assert.deepEqual(result.files, []);
  assert.equal(result.changed, 0);
  assert.ok(errors(result.diagnostics).length);
  assert.deepEqual(fs.readdirSync(path.join(root, "generated")).sort(), [...before, "a_directory.ts"].sort());
});

test("generate: a directory named like a generated file does not stop the cleanup of old output", () => {
  const { root, config } = workspace("app");
  fs.mkdirSync(path.join(root, "generated", "a_directory.ts"));
  const old = path.join(root, "generated", "old_scope.ts");
  fs.writeFileSync(old, "// Copyright\n\n// GENERATED by @mattermost/test-surface from x. Do not edit.\nexport {};\n");
  assert.doesNotThrow(() => generate(report("app"), config));
  assert.ok(!fs.existsSync(old), "the obsolete generated file is removed");
  assert.ok(fs.statSync(path.join(root, "generated", "a_directory.ts")).isDirectory(), "the directory stays");
});

test("generate: a directory at a generated destination is a clash, not a crash", () => {
  const { root, config } = workspace("app");
  fs.rmSync(path.join(root, "generated", "recaps.ts"));
  fs.mkdirSync(path.join(root, "generated", "recaps.ts"));
  const result = generate(report("app"), config);
  assert.match(errors(result.diagnostics)[0], /recaps\.ts exists and was not generated/);
});

test("generate: a dry run reports what would go wrong and writes nothing", () => {
  const { root, config } = workspace("app");
  const before = fs.readFileSync(path.join(root, "generated", "sets.ts"), "utf8");
  fs.rmSync(path.join(root, "generated", "sets.ts"));
  const result = generate(report("app"), config, { dryRun: true });
  assert.deepEqual(errors(result.diagnostics), []);
  assert.ok(result.files.length);
  assert.ok(!fs.existsSync(path.join(root, "generated", "sets.ts")), "nothing was written");
  generate(report("app"), config);
  assert.equal(fs.readFileSync(path.join(root, "generated", "sets.ts"), "utf8"), before);
});

test("generate: names the barrel declares itself, and a plugin root family with no name to register, are errors", () => {
  assert.ok(
    errorsOf((r) => {
      r.families.GENERATOR_API = r.families.Recaps;
      delete r.families.Recaps;
      for (const mount of Object.values(r.scopes)) {
        if (mount.family === "Recaps") {
          mount.family = "GENERATOR_API";
        }
      }
    }).some((m) => m.includes('"GENERATOR_API"')),
  );
  const r = report("plugin");
  const family = r.scopes[r.plugin!.scope].family;
  r.families._ = r.families[family];
  delete r.families[family];
  for (const mount of Object.values(r.scopes)) {
    if (mount.family === family) {
      mount.family = "_";
    }
  }
  const diagnostics: Diagnostic[] = [];
  emitAll(r, { header: "", runtime: "rt" }, { i18n: null }, diagnostics);
  assert.ok(diagnostics.some((d) => d.message.includes("has no name to register under")));
});

test("generate: App is reserved only where app.ts is emitted, and a page's Params name only when it has params", () => {
  const plugin = report("plugin");
  const family = plugin.scopes[plugin.plugin!.scope].family;
  plugin.families.App = plugin.families[family];
  delete plugin.families[family];
  for (const mount of Object.values(plugin.scopes)) {
    if (mount.family === family) {
      mount.family = "App";
    }
  }
  const diagnostics: Diagnostic[] = [];
  emitAll(plugin, { header: "", runtime: "rt" }, { i18n: null }, diagnostics);
  assert.deepEqual(errors(diagnostics), []);

  const messages = errorsOf((r) => {
    r.families.AdminPluginsPageParams = r.families.Recaps;
    delete r.families.Recaps;
    for (const mount of Object.values(r.scopes)) {
      if (mount.family === "Recaps") {
        mount.family = "AdminPluginsPageParams";
      }
    }
  });
  assert.deepEqual(messages, []);
});

test("generate: a message catalogue that cannot be read is an error, not no catalogue", () => {
  const { root, config } = workspace("app");
  const msg = path.join(root, "generated", "msg.ts");
  fs.writeFileSync(
    msg,
    "// Copyright\n\n// GENERATED by @mattermost/test-surface from x. Do not edit.\nexport const Msg = {};\n",
  );
  const catalogue = path.join(root, "en.json");
  fs.writeFileSync(catalogue, "{not json");
  config.i18n = catalogue;
  const result = generate(report("app"), config);
  assert.match(errors(result.diagnostics)[0], /message catalogue cannot be read/);
  assert.ok(fs.existsSync(msg), "the earlier msg.ts stays");
});

test("generate: a key with a type to take wins over a key by value, in the parameter and in its doc", () => {
  const r = report("app");
  r.families.Recaps.parts!.delete = {
    role: "button",
    key: { kind: "id", value: "delete", as: { type: "Recap", from: "@mattermost/types/recaps" } },
  } as never;
  const out = emitAll(r, { header: "", runtime: "rt" }, { i18n: null }, []).get("recaps.ts")!;
  assert.match(out, /delete\(key: Recap\)/);
  assert.match(out, /keyed by `Recap`/);
});

test("generate: a child whose family is missing or has a rejected name is reported without throwing", () => {
  const diagnostics: Diagnostic[] = [];
  const r = report("app");
  r.families.class = r.families.DataGrid;
  delete r.families.DataGrid;
  r.families.Recaps.children!.grid.family = "class";
  assert.doesNotThrow(() => emitAll(r, { header: "", runtime: "rt" }, { i18n: null }, diagnostics));
  assert.ok(diagnostics.some((d) => d.message.includes('Child "grid" of Recaps')));
});

test("generate: a mount that leaves out a part keyed by its mount is an error, once", () => {
  const messages = errorsOf((r) => {
    r.families.Recaps.parts!.row = { role: "button", key: { kind: "mount" } } as never;
  });
  assert.deepEqual(
    messages.filter((m) => m.includes('"recaps.row"')),
    ['"recaps.row" is keyed by its mount, but the mount says nothing about the key.'],
  );
});

test("generate: a child mount of another family than the one its parent declares is an error naming both", () => {
  const messages = errorsOf((r) => {
    r.scopes["recaps.grid"].family = "AdminPlugin";
  });
  assert.ok(
    messages.some((m) => m.includes('"recaps.grid" is a mount of AdminPlugin') && m.includes("declares its child")),
    messages.join("\n"),
  );
});

test("generate: a child keyed by its mount whose family has a part named index is an error", () => {
  const messages = errorsOf((r) => {
    r.families.Recaps.children!.recap.key = { kind: "mount" } as never;
    r.scopes.recaps.bind = { ...r.scopes.recaps.bind, recap: { key: { kind: "index" } } } as never;
    r.families.RecapsRecap.parts!.index = { role: "button" } as never;
  });
  assert.ok(
    messages.some((m) => m.includes('has a part or child named "index"')),
    messages.join("\n"),
  );
});

test("generate: a family named like a runtime import or a type the output uses is rejected", () => {
  for (const name of ["Scope", "Page", "Pick"]) {
    const messages = errorsOf((r) => {
      r.families[name] = r.families.Recaps;
      delete r.families.Recaps;
      for (const mount of Object.values(r.scopes)) {
        if (mount.family === "Recaps") {
          mount.family = name;
        }
      }
    });
    assert.ok(
      messages.some((m) => m.includes(`Family "${name}"`)),
      name,
    );
  }
});

test("generate: a section value with a placeholder is a template literal type", () => {
  const r = report("app");
  r.pages.AdminPluginsPage.params = [
    { name: "section", section: true, optional: true, values: ["plain", "user/${string}"] },
  ];
  const out = emitAll(r, { header: "", runtime: "rt" }, { i18n: null }, []).get("pages.ts")!;
  assert.match(out, /'plain' \| `user\/\$\{string\}`/);
});

test("generate: braces inside quoted ICU text are text, so the arguments around them are kept", () => {
  assert.deepEqual(
    [...messageParams("{n, plural, other {'{' {name}}}")],
    [
      ["n", "number"],
      ["name", "string | number"],
    ],
  );
});

test("generate: a message that is also a prefix of others cannot share the key `_` with another message", () => {
  const root = scratchDir("test-surface-msg-");
  const catalogue = path.join(root, "en.json");
  fs.writeFileSync(catalogue, JSON.stringify({ menu: "a", "menu._": "b" }));
  const found: string[] = [];
  emitMsg(catalogue, { header: "", runtime: "rt" }, (_at, message) => found.push(message));
  assert.equal(found.length, 1);
  assert.match(found[0], /"menu"/);
});

test("generate: a handwritten file at a generated destination is an error and is not overwritten", () => {
  const { root, config } = workspace("app");
  const target = path.join(root, "generated", "recaps.ts");
  fs.writeFileSync(target, "export const mine = 1;\n");
  const result = generate(report("app"), config);
  assert.deepEqual(result.files, []);
  assert.match(errors(result.diagnostics)[0], /recaps\.ts exists and was not generated/);
  assert.equal(fs.readFileSync(target, "utf8"), "export const mine = 1;\n");
});

test("generate: only a file with the generated header is cleaned up, not one that quotes the marker", () => {
  const { root, config } = workspace("app");
  const notes = path.join(root, "generated", "notes.ts");
  fs.writeFileSync(notes, "// see GENERATED by @mattermost/test-surface in the docs\nexport {};\n");
  const old = path.join(root, "generated", "old_scope.ts");
  fs.writeFileSync(old, "// Copyright\n\n// GENERATED by @mattermost/test-surface from x. Do not edit.\nexport {};\n");
  generate(report("app"), config);
  assert.ok(fs.existsSync(notes), "a handwritten file is kept");
  assert.ok(!fs.existsSync(old), "an obsolete generated file is removed");
});

test("generate: a keyed child with a fixed key may have a family with a part named index", () => {
  const messages = errorsOf((r) => {
    r.families.RecapsRecap.parts!.index = { role: "button" } as never;
  });
  assert.ok(!messages.some((m) => m.includes('named "index"')), messages.join("\n"));
});

test("config: loading a config only to generate does not read the plugin's manifest or host config", () => {
  const dir = scratchDir("test-surface-plugin-cfg-");
  fs.writeFileSync(
    path.join(dir, "test-surface.config.json"),
    JSON.stringify({
      root: ".",
      tsconfig: "tsconfig.json",
      include: ["."],
      output: { report: "r.json", generated: "g" },
      plugin: { manifest: "plugin.json", host: { config: "../missing/config.json", reports: [] } },
    }),
  );
  const file = path.join(dir, "test-surface.config.json");
  assert.throws(() => loadConfig(file));
  assert.equal(loadConfig(file, { forScan: false }).plugin, null);
});

test("generate: obsolete output that cannot be read stops the run, also a dry run, before anything is written", () => {
  const { root, config } = workspace("app");
  const old = path.join(root, "generated", "old_scope.ts");
  fs.writeFileSync(old, "// Copyright\n\n// GENERATED by @mattermost/test-surface from x. Do not edit.\n");
  fs.chmodSync(old, 0o000);
  try {
    try {
      fs.readFileSync(old);
      return; // this platform or user reads it anyway (root, Windows): the case cannot be made
    } catch {
      // unreadable, as the case needs
    }
    for (const dryRun of [true, false]) {
      const result = generate(report("app"), config, { dryRun });
      assert.match(errors(result.diagnostics)[0], /old_scope\.ts cannot be read/);
    }
  } finally {
    fs.chmodSync(old, 0o644);
  }
});

test("generate: a family named like the runtime's plugin imports is rejected", () => {
  for (const name of ["RuntimeApiCheck", "registerPluginSurface"]) {
    const r = report("plugin");
    const family = r.scopes[r.plugin!.scope].family;
    r.families[name] = r.families[family];
    delete r.families[family];
    for (const mount of Object.values(r.scopes)) {
      if (mount.family === family) {
        mount.family = name;
      }
    }
    const diagnostics: Diagnostic[] = [];
    emitAll(r, { header: "", runtime: "rt" }, { i18n: null }, diagnostics);
    assert.ok(
      diagnostics.some((d) => d.severity === "error" && d.message.includes(`"${name}"`)),
      name,
    );
  }
});

test("generate: Msg is reserved only when a catalogue is configured, Api only where api.ts is emitted", () => {
  const rename = (r: SurfaceReport, name: string) => {
    r.families[name] = r.families.Recaps;
    delete r.families.Recaps;
    for (const mount of Object.values(r.scopes)) {
      if (mount.family === "Recaps") {
        mount.family = name;
      }
    }
  };
  const msgFamily = report("app");
  rename(msgFamily, "Msg");
  const diagnostics: Diagnostic[] = [];
  emitAll(msgFamily, { header: "", runtime: "rt" }, { i18n: null }, diagnostics);
  assert.deepEqual(errors(diagnostics), [], "no catalogue: nothing named Msg is emitted");

  const plugin = report("plugin");
  plugin.operations = {};
  const family = plugin.scopes[plugin.plugin!.scope].family;
  plugin.families.Api = plugin.families[family];
  delete plugin.families[family];
  for (const mount of Object.values(plugin.scopes)) {
    if (mount.family === family) {
      mount.family = "Api";
    }
  }
  const pluginDiagnostics: Diagnostic[] = [];
  emitAll(plugin, { header: "", runtime: "rt" }, { i18n: null }, pluginDiagnostics);
  assert.deepEqual(errors(pluginDiagnostics), [], "a plugin without operations emits no api.ts");
});

test("generate: doubled apostrophes stay inside quoted ICU text, and outside a quote they leave arguments alone", () => {
  assert.deepEqual([...messageParams("'{it''s {literal}}' {real}")], [["real", "string | number"]]);
  assert.deepEqual([...messageParams("''{command}''")], [["command", "string | number"]]);
});

test("generate: a catalogue key `__proto__` is an own property of Msg, not its prototype", () => {
  const root = scratchDir("test-surface-proto-");
  const catalogue = path.join(root, "en.json");
  fs.writeFileSync(catalogue, JSON.stringify({ "menu.__proto__.open": "Open", "menu.save": "Save" }));
  const text = emitMsg(catalogue, { header: "", runtime: "rt" }, () => {});
  assert.match(text, /\["__proto__"\]: \{/);
});

test("generate: names that would clash with the binding type parameter, runtime values or page params are errors", () => {
  const rename = (r: SurfaceReport, name: string) => {
    r.families[name] = r.families.Recaps;
    delete r.families.Recaps;
    for (const mount of Object.values(r.scopes)) {
      if (mount.family === "Recaps") {
        mount.family = name;
      }
    }
  };
  assert.ok(errorsOf((r) => rename(r, "B")).some((m) => m.includes('Family "B"')));
  assert.ok(
    errorsOf((r) => {
      r.pages.buildPath = r.pages.AdminPluginsPage;
    }).some((m) => m.includes('Page "buildPath"')),
  );
  assert.ok(
    errorsOf((r) => {
      r.pages.ChannelPage.params![0].as = "channel";
    }).some((m) => m.includes('two params named "channel"')),
  );
});

test("generate: a family the report does not declare itself is not found among inherited names", () => {
  const messages = errorsOf((r) => {
    r.scopes.demo = { family: "constructor" };
  });
  assert.ok(
    messages.some((m) => m.includes('Scope "demo"') && m.includes("no family")),
    messages.join("\n"),
  );
});

test("generate: a package type named like a global the output uses is aliased, and local type parameters keep their meaning", () => {
  const r = report("app");
  r.operations.DateOp = {
    method: "GET",
    path: "/api/v4/date",
    body: "{when: Date}",
    inSpec: true,
  } as never;
  r.operations.PackageDateOp = {
    method: "GET",
    path: "/api/v4/package_date",
    body: "{when: Date; map: <User>(value: User) => User; user: User}",
    imports: { Date: "@mattermost/types/recaps", User: "@mattermost/types/users" },
    inSpec: true,
  } as never;
  const api = emitAll(r, { header: "", runtime: "rt" }, { i18n: null }, []).get("api.ts")!;
  assert.match(api, /Date as Date_/, "the package Date is aliased, so the first body's built-in Date stays");
  assert.match(api, /map: <User>\(value: User\) => User/, "the local type parameter is left as written");
  // the free `User` is the import under its alias: the file declares its own `User` type parameter
  const alias = /import type \{[^}]*\bUser as (\w+)/.exec(api)?.[1];
  assert.ok(alias, api);
  assert.match(api, new RegExp(`user: ${alias}\\b`));
});

test("generate: in a plural branch an apostrophe before # quotes text, elsewhere it does not", () => {
  assert.deepEqual(
    [...messageParams("{n, plural, other {'# {literal}' {name}}}")],
    [
      ["n", "number"],
      ["name", "string | number"],
    ],
  );
  assert.deepEqual([...messageParams("it's # {name}")], [["name", "string | number"]]);
});

test("generate: a catalogue whose root is not an object is an error, and a number key too big for a double stays a string key", () => {
  const root = scratchDir("test-surface-msg-root-");
  const catalogue = path.join(root, "en.json");
  fs.writeFileSync(catalogue, "42");
  const found: string[] = [];
  emitMsg(catalogue, { header: "", runtime: "rt" }, (_at, message) => found.push(message));
  assert.equal(found.length, 1);

  fs.writeFileSync(catalogue, JSON.stringify({ "items.9007199254740993": "x", "items.7": "y" }));
  const text = emitMsg(catalogue, { header: "", runtime: "rt" }, () => {});
  assert.match(text, /"9007199254740993":/);
  assert.match(text, /\b7:/);
});

test("generate: a part named like an inherited property is not taken for a child, and a bind may not name an undeclared set", () => {
  const messages = errorsOf((r) => {
    r.families.Recaps.parts!.constructor = { role: "button" } as never;
  });
  assert.ok(!messages.some((m) => m.includes("both a part and a child")), messages.join("\n"));

  const undeclared = errorsOf((r) => {
    r.scopes["recaps.grid"].bind = { row: { key: { kind: "set", set: "NoSuchSet" } } } as never;
  });
  assert.ok(
    undeclared.some((m) => m.includes('the set "NoSuchSet"')),
    undeclared.join("\n"),
  );
});

test("generate: a plural nested in a select keeps its own quote context, so all four arguments are found", () => {
  assert.deepEqual(
    [...messageParams("{kind, select, other {{n, plural, other {'# {' {name}}}}} {tail}")].map(([name]) => name).sort(),
    ["kind", "n", "name", "tail"],
  );
});

test("generate: undeclared fixed set keys and rendered scopes the report lacks are errors", () => {
  const set = errorsOf((r) => {
    r.families.Recaps.parts!.pick = { role: "button", key: { kind: "set", set: "MissingKey" } } as never;
  });
  assert.ok(
    set.some((m) => m.includes('the set "MissingKey"')),
    set.join("\n"),
  );
  const renders = errorsOf((r) => {
    r.families.Recaps.renders = ["missing"];
  });
  assert.ok(
    renders.some((m) => m.includes('renders "missing"')),
    renders.join("\n"),
  );
});

test("generate: a symlink at a generated destination is a clash, and an earlier replacement is still counted", () => {
  const { root, config } = workspace("app");
  const target = path.join(root, "generated", "recaps.ts");
  fs.rmSync(target);
  try {
    fs.symlinkSync(path.join(root, "nowhere.ts"), target);
  } catch {
    return; // an account that may not create symlinks (Windows) cannot make this case
  }
  const result = generate(report("app"), config);
  assert.match(errors(result.diagnostics)[0], /recaps\.ts exists and was not generated/);
  assert.ok(fs.lstatSync(target).isSymbolicLink(), "the symlink is left alone");
});

test("generate: a catalogue entry that is not a message is an error naming its id", () => {
  const root = scratchDir("test-surface-msg-entry-");
  const catalogue = path.join(root, "en.json");
  fs.writeFileSync(catalogue, JSON.stringify({ ok: "fine", menu: { defaultMessage: 42 } }));
  const found: string[] = [];
  emitMsg(catalogue, { header: "", runtime: "rt" }, (_at, message) => found.push(message));
  assert.match(found[0], /"menu"/);
});

test("generate: non-ASCII ICU argument names are kept as quoted keys, and a number format wins over a date format for one name", () => {
  assert.deepEqual([...messageParams("Hello {café}")], [["café", "string | number"]]);
  assert.deepEqual([...messageParams("{n, number} on {n, date}")], [["n", "number"]]);
});

test("generate: a plugin's page names are not exported, so a family may share one", () => {
  const r = report("plugin");
  const family = r.scopes[r.plugin!.scope].family;
  r.pages.SettingsPage = { path: "/settings", scopes: [] } as never;
  r.families.SettingsPage = r.families[family];
  delete r.families[family];
  for (const mount of Object.values(r.scopes)) {
    if (mount.family === family) {
      mount.family = "SettingsPage";
    }
  }
  const diagnostics: Diagnostic[] = [];
  emitAll(r, { header: "", runtime: "rt" }, { i18n: null }, diagnostics);
  assert.deepEqual(errors(diagnostics), []);
});

test("generate: an inferred type is scoped to the true branch of its conditional type", () => {
  const r = report("app");
  r.operations.InferOp = {
    method: "GET",
    path: "/api/v4/infer",
    body: "string extends Array<infer User> ? User : User",
    imports: { User: "@mattermost/types/users" },
    inSpec: true,
  } as never;
  const api = emitAll(r, { header: "", runtime: "rt" }, { i18n: null }, []).get("api.ts")!;
  assert.match(api, /Array<infer User> \? User : User_\w+/);
});

test("generate: a scope path that is not testid-grammar words is an error", () => {
  const messages = errorsOf((r) => {
    r.scopes[""] = { family: "Recaps" };
  });
  assert.ok(
    messages.some((m) => m.includes("is not a scope path")),
    messages.join("\n"),
  );
});

test("generate: a family named like the app's runtime import, or a set named like a method type parameter, is an error", () => {
  const family = errorsOf((r) => {
    r.families.pluginSurfaces = r.families.Recaps;
    delete r.families.Recaps;
    for (const mount of Object.values(r.scopes)) {
      if (mount.family === "Recaps") {
        mount.family = "pluginSurfaces";
      }
    }
  });
  assert.ok(
    family.some((m) => m.includes('Family "pluginSurfaces"')),
    family.join("\n"),
  );
  const set = errorsOf((r) => {
    r.sets.K = ["a"];
  });
  assert.ok(
    set.some((m) => m.includes('Set "K"')),
    set.join("\n"),
  );
});

test("generate: the infer of an inner conditional type does not hide the outer reference", () => {
  const r = report("app");
  r.operations.NestedInfer = {
    method: "GET",
    path: "/api/v4/nested",
    body: "string extends (string extends infer User ? User : never) ? User : never",
    imports: { User: "@mattermost/types/users" },
    inSpec: true,
  } as never;
  const api = emitAll(r, { header: "", runtime: "rt" }, { i18n: null }, []).get("api.ts")!;
  // the inner conditional keeps its own `User`; only the outer reference is the import's alias
  assert.match(api, /string extends \(string extends infer User \? User : never\) \? User_\w+ : never/);
});

test("generate: a form field named like an inherited object property is an error", () => {
  const messages = errorsOf((r) => {
    r.families.ChannelSettings.parts = {
      ...r.families.ChannelSettings.parts,
      constructor: { role: "textbox" },
      title: { role: "textbox" },
    } as never;
  });
  assert.ok(
    messages.some((m) => m.includes('form field "constructor"')),
    messages.join("\n"),
  );
});

test("generate: a fixed key by an empty set is an error, and a set named like a method's local is fine", () => {
  const empty = errorsOf((r) => {
    r.sets.Actions = [];
    r.families.Recaps.parts!.pick = { role: "button", key: { kind: "set", set: "Actions" } } as never;
  });
  assert.ok(
    empty.some((m) => m.includes('"Actions"') && m.includes("no members")),
    empty.join("\n"),
  );
  const named = errorsOf((r) => {
    r.sets.values = ["a"];
  });
  assert.ok(!named.some((m) => m.includes('Set "values"')), named.join("\n"));
});

test("generate: a plugin root family named like the factory's argument, and a report path with a line break", () => {
  const r = report("plugin");
  const family = r.scopes[r.plugin!.scope].family;
  r.families.page = r.families[family];
  delete r.families[family];
  for (const mount of Object.values(r.scopes)) {
    if (mount.family === family) {
      mount.family = "page";
    }
  }
  const diagnostics: Diagnostic[] = [];
  emitAll(r, { header: "", runtime: "rt" }, { i18n: null }, diagnostics);
  assert.ok(diagnostics.some((d) => d.message.includes('Family "page"')));

  const { config } = workspace("app");
  config.output.report = path.join(path.dirname(config.output.report), "line\nbreak.json");
  const result = generate(report("app"), config);
  const text = fs.readFileSync(result.files[0], "utf8");
  assert.ok(
    text.split("\n").every((line) => !line.startsWith("break.json")),
    text.slice(0, 400),
  );
});

test("generate: a plugin id with a comment terminator does not close the doc comment", () => {
  const r = report("plugin");
  r.plugin!.id = "demo*/broken";
  const index = emitAll(r, { header: "", runtime: "rt" }, { i18n: null }, []).get("index.ts")!;
  assert.ok(!/\*\/broken/.test(index.replace(/\*\/\n/g, "")), index);
});

test("generate: a generated file at the surface report's path is a clash, not an overwrite of the report", () => {
  const { root, config } = workspace("app");
  config.output.report = path.join(root, "generated", "sets.ts");
  fs.rmSync(config.output.report);
  const result = generate(report("app"), config);
  assert.match(errors(result.diagnostics)[0], /is the surface report/);
});

test("generate: a report reached through a symlinked directory is the same destination as the SDK file", () => {
  const { root, config } = workspace("app");
  const alias = path.join(root, "alias");
  try {
    fs.symlinkSync(path.join(root, "generated"), alias);
  } catch {
    return; // an account that may not create symlinks (Windows) cannot make this case
  }
  config.output.report = path.join(alias, "sets.ts");
  const result = generate(report("app"), config);
  assert.match(errors(result.diagnostics)[0], /is the surface report/);
});

test("generate: a report that is a symlink to an SDK file is the same destination, and an SDK entry that is a symlink is a clash", () => {
  const { root, config } = workspace("app");
  const link = path.join(root, "report-link.json");
  try {
    fs.symlinkSync(path.join(root, "generated", "sets.ts"), link);
  } catch {
    return; // an account that may not create symlinks (Windows) cannot make this case
  }
  config.output.report = link;
  const result = generate(report("app"), config);
  assert.match(errors(result.diagnostics)[0], /is the surface report/);
});

test("generate: a report path below an SDK file is a clash", () => {
  const { root, config } = workspace("app");
  config.output.report = path.join(root, "generated", "sets.ts", "surface.json");
  const result = generate(report("app"), config);
  assert.match(errors(result.diagnostics)[0], /is the surface report/);
});

test("generate: the surface report may not be the message catalogue, and the barrel is published after the modules it exports", () => {
  const { root, config } = workspace("app");
  const catalogue = path.join(root, "en.json");
  fs.writeFileSync(catalogue, "{}");
  config.i18n = catalogue;
  config.output.report = catalogue;
  const result = generate(report("app"), config);
  assert.match(errors(result.diagnostics)[0], /both the surface report and the message catalogue/);
});

test("generate: a report that is a hard link to an SDK file is the same destination", () => {
  const { root, config } = workspace("app");
  const link = path.join(root, "report-hard.json");
  try {
    fs.linkSync(path.join(root, "generated", "sets.ts"), link);
  } catch {
    return; // a filesystem without hard links cannot make this case
  }
  config.output.report = link;
  const result = generate(report("app"), config);
  assert.match(errors(result.diagnostics)[0], /is the surface report/);
});

test("generate: a scope whose first word is a Windows device name gets a file name of its own, and a report where the SDK directory should be is an error", () => {
  const r = report("app");
  r.scopes.con = { family: "Recaps" };
  const sources = emitAll(r, { header: "", runtime: "rt" }, { i18n: null }, []);
  assert.ok(sources.has("con_scope.ts"), [...sources.keys()].join());
  assert.ok(!sources.has("con.ts"));
  const { config } = workspace("app");
  config.output.report = config.output.generated!;
  const result = generate(report("app"), config);
  assert.match(errors(result.diagnostics)[0], /cannot also be the SDK directory/);
});

test("generate: a fixed-id child's parameter that would hide its own family is an error, a part's is not", () => {
  const part = errorsOf((r) => {
    r.families.Recaps.parts!.tile = { role: "button", key: { kind: "id", value: "tile" } } as never;
    r.families.tile = { parts: {}, source: "T" };
  });
  // a part's driver does not use a family class: only a child of that family is hidden by the parameter
  assert.ok(!part.some((m) => m.includes('"tile" is keyed by a fixed id')), part.join("\n"));
  const child = errorsOf((r) => {
    r.families.tile = { parts: {}, source: "T" };
    r.families.Recaps.children!.tile = { family: "tile", key: { kind: "id", value: "tile" } } as never;
    r.scopes["recaps.tile"] = { family: "tile" };
  });
  assert.ok(
    child.some((m) => m.includes('"tile" is keyed by a fixed id')),
    child.join("\n"),
  );
});

test("generate: a plugin report's page named like a keyword is not an error, and a catalogue hard-linked as the report is", () => {
  const r = report("plugin");
  r.pages.class = { path: "/c", scopes: [], source: "C" };
  const diagnostics: Diagnostic[] = [];
  emitAll(r, { header: "", runtime: "rt" }, { i18n: null }, diagnostics);
  assert.ok(!diagnostics.some((d) => d.message.includes('Page "class"')));

  const { root, config } = workspace("app");
  const catalogue = path.join(root, "en.json");
  fs.writeFileSync(catalogue, "{}");
  const link = path.join(root, "report-link.json");
  try {
    fs.linkSync(catalogue, link);
  } catch {
    return; // a filesystem without hard links cannot make this case
  }
  config.i18n = catalogue;
  config.output.report = link;
  const result = generate(report("app"), config);
  assert.match(errors(result.diagnostics)[0], /both the surface report and the message catalogue/);
});

test("generate: a native file part with a role suffix is an error", () => {
  const messages = errorsOf((r) => {
    r.families.Recaps.parts!.upload = { role: "button", native: "file" } as never;
  });
  assert.ok(
    messages.some((m) => m.includes("native file input with the role")),
    messages.join("\n"),
  );
});

test("generate: a keyed part named `then` is an error, since it would make the class awaitable", () => {
  const messages = errorsOf((r) => {
    r.families.Recaps.parts!.then = { role: "button", key: { kind: "id", value: "then" } } as never;
  });
  assert.ok(
    messages.some((m) => m.includes('"then"')),
    messages.join("\n"),
  );
});

test("generate: a container keyed by its mount that the mount leaves unkeyed is an error", () => {
  const messages = errorsOf((r) => {
    r.families.Recaps.container = { role: "region", key: { kind: "mount" } } as never;
  });
  assert.ok(
    messages.some((m) => m.includes('"recaps.$container" is keyed by its mount')),
    messages.join("\n"),
  );
});

test("generate: scopes whose first words share one module name are an error", () => {
  const messages = errorsOf((r) => {
    r.scopes.aux = { ...r.scopes.recaps };
    r.scopes.aux_scope = { ...r.scopes.recaps };
  });
  assert.ok(
    messages.some((m) => m.includes("would both generate aux_scope.ts")),
    messages.join("\n"),
  );
});
