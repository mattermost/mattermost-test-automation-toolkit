// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

/* eslint-disable no-console */

import fs from "node:fs";
import { parseArgs } from "node:util";

import { runChecks } from "./checks.ts";
import { findConfig, loadConfig, relativeToRoot, type Config } from "./config.ts";
import { readVersioned } from "./input.ts";
import type { Diagnostic, Manifest } from "./manifest_types.ts";
import { loadProgram } from "./program.ts";
import { ROLE_TABLE } from "./role_table.ts";
import { formatDiagnostic, summary, writeIfChanged } from "./report.ts";
import { REPORT_VERSION, serialize, type SurfaceReport } from "./report_types.ts";
import { Scanner, type ScanResult } from "./scan.ts";
import { staleReferences } from "./stale_refs.ts";
import { buildSurfaceReport } from "./surface_report.ts";

const USAGE = `test-surface <command> [--config <path>]

Commands:
  check    Scan and run the checks without writing; exit 1 on errors or when the committed report is stale.
  write    Scan, run the checks and write the surface report, then generate the typed Playwright page objects from it.
           --from-report skips the scan and generates from the committed report (a library build).
  parts    Library mode: write test-parts.json (the testids each component derives from testId).

Options:
  --config <path>   Surface config (default: nearest test-surface.config.json at or above cwd)
  --quiet           Only print errors.
  --all             Print every diagnostic, not just errors.
`;

export type ScanOutput = { result: ScanResult; manifest: Manifest; report: SurfaceReport; diagnostics: Diagnostic[] };

export function scanProject(config: Config): ScanOutput {
  const loaded = loadProgram(config);
  const scanner = new Scanner(loaded, config);
  const result = scanner.scan();
  const report = buildSurfaceReport(result, config);
  const diagnostics = runChecks(result, {
    ...config.checks,
    keyValues: config.keyValues,
    plugin: config.plugin,
    pluginSlots: config.pluginSlots,
    configAt: relativeToRoot(config, config.configPath),
  });
  return { result, manifest: result.manifest, report, diagnostics };
}

export async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      config: { type: "string" },
      quiet: { type: "boolean", default: false },
      all: { type: "boolean", default: false },
      "from-report": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const cmd = positionals[0];
  if (!cmd || values.help) {
    console.log(USAGE);
    return values.help ? 0 : 1;
  }
  const config = loadConfig(findConfig(values.config), { forScan: !(cmd === "write" && values["from-report"]) });
  const log = (s: string) => {
    if (!values.quiet) {
      console.log(s);
    }
  };
  const printDiagnostics = (ds: Diagnostic[]) => {
    for (const d of ds) {
      if (d.severity === "error" || (values.all && !values.quiet)) {
        console.log(formatDiagnostic(d));
      }
    }
  };

  switch (cmd) {
    case "check":
    case "write": {
      if (cmd === "write" && values["from-report"]) {
        return generateFromReport(config, log);
      }
      const { result, manifest, report, diagnostics } = scanProject(config);
      const text = serialize(report);

      // tests that query testids the app no longer renders: errors with the rest, but not stored in the manifest,
      // so they fail the command without keeping `write` from writing the report (which depends on the app only)
      const stale = staleReferences(manifest, config);
      printDiagnostics([...diagnostics, ...stale]);
      log(summary(result, [...diagnostics, ...stale]));
      const errors = diagnostics.filter((d) => d.severity === "error").length;
      const staleErrors = stale.filter((d) => d.severity === "error").length;
      if (cmd === "check") {
        const current = fs.existsSync(config.output.report) ? fs.readFileSync(config.output.report, "utf8") : "";
        if (current !== text) {
          console.log(
            `✗ ${relativeToRoot(config, config.output.report)} is stale. Run \`test-surface write\` and commit the result.`,
          );
          return 1;
        }
        return errors || staleErrors ? 1 : 0;
      }
      if (errors) {
        return 1;
      }

      // the page objects must be generatable from this report before it replaces the committed one
      if (config.output.generated) {
        const { generate } = await import("./generate/index.ts");
        const plan = generate(report, config, { dryRun: true });
        printDiagnostics(plan.diagnostics);
        if (plan.diagnostics.some((d) => d.severity === "error")) {
          return 1;
        }
      }
      const changed = writeIfChanged(config.output.report, text);
      log(`${changed ? "wrote" : "unchanged"} ${relativeToRoot(config, config.output.report)}`);
      const generated = config.output.generated ? await generateFromReport(config, log) : 0;
      return generated || staleErrors ? 1 : 0;
    }
    case "parts": {
      const { writeParts } = await import("./parts_cli.ts");
      const out = writeParts(config);
      printDiagnostics(out.diagnostics);
      log(
        `${out.changed ? "wrote" : "unchanged"} ${relativeToRoot(config, config.output.parts!)}: ${out.components} components, ${out.parts} parts`,
      );
      return out.diagnostics.some((d) => d.severity === "error") ? 1 : 0;
    }
    default:
      console.log(USAGE);
      return 1;
  }
}

/** Generates the page objects from the committed report, which `write` has just refreshed or `--from-report` trusts. */
async function generateFromReport(config: Config, log: (s: string) => void): Promise<number> {
  if (!config.output.generated) {
    console.log(
      formatDiagnostic({
        rule: "generate",
        severity: "error",
        at: relativeToRoot(config, config.configPath),
        message: "output.generated is not set in the config, so there is nowhere to generate the page objects.",
        fix: "Set output.generated in the surface config.",
      }),
    );
    return 1;
  }
  const { generate } = await import("./generate/index.ts");
  const read = readVersioned<SurfaceReport>(
    config.output.report,
    REPORT_VERSION,
    "The surface report",
    relativeToRoot(config, config.output.report),
  );
  if ("diagnostic" in read) {
    console.log(formatDiagnostic(read.diagnostic));
    return 1;
  }
  const sections = ["families", "scopes", "operations", "sets", "pages"] as const;
  const isObject = (v: unknown) => typeof v === "object" && v !== null && !Array.isArray(v);

  /** An entity key (`{kind: "id", entity, field, from}`) with a part missing: generation reads all three. */
  const incompleteEntityKey = (entry: unknown): boolean => {
    const key = isObject(entry) ? (entry as { key?: unknown }).key : undefined;
    if (!isObject(key) || (key as { kind?: unknown }).kind !== "id" || !("entity" in (key as object))) {
      return false;
    }
    const { entity, field, from } = key as { entity?: unknown; field?: unknown; from?: unknown };
    return typeof entity !== "string" || typeof field !== "string" || typeof from !== "string";
  };

  /** A key whose kind the report does not have: the emitter would take its fallback for it. */
  const unknownKeyKind = (entry: unknown, kinds = ["id", "set", "index", "mount"]): boolean => {
    const key = isObject(entry) ? (entry as { key?: unknown }).key : undefined;
    if (key === undefined) {
      return false;
    }
    // a key is an object with a kind: `true` would make a keyed member the emitter has no kind for
    const kind = isObject(key) ? (key as { kind?: unknown }).kind : undefined;
    // a set key names its set, and the name is text
    const setName = isObject(key) ? (key as { set?: unknown }).set : undefined;
    return (
      !isObject(key) ||
      typeof kind !== "string" ||
      !kinds.includes(kind) ||
      (kind === "set" && typeof setName !== "string") ||
      // an id key is an entity's field or a fixed value
      (kind === "id" && !("entity" in (key as object)) && typeof (key as { value?: unknown }).value !== "string")
    );
  };

  /** A part's or family's `source` names the component it comes from: text, when it is there. */
  const badSource = (entry: unknown) =>
    isObject(entry) && "source" in (entry as object) && typeof (entry as { source?: unknown }).source !== "string";

  /** A part's `portal` is `true` and its `native` is `"file"`, when present: the string "false" would be taken for true. */
  const badFlag = (entry: unknown) => {
    if (!isObject(entry)) {
      return false;
    }
    const { portal, native, conditional } = entry as { portal?: unknown; native?: unknown; conditional?: unknown };
    return (
      (portal !== undefined && portal !== true) ||
      (native !== undefined && native !== "file") ||
      (conditional !== undefined && conditional !== true)
    );
  };

  /** A part or child name is a word of the testid grammar: it is written into the member's accessor and its testid. */
  const badMemberName = (name: string) => !/^[a-z][a-z0-9_]*$/.test(name);

  /** A member or bind whose key names a type to import (`as`) without both its name and its module. */
  const incompleteKeyType = (entry: unknown): boolean => {
    const key = isObject(entry) ? (entry as { key?: unknown }).key : undefined;
    const as = isObject(key) ? (key as { as?: unknown }).as : undefined;
    return (
      isObject(as) &&
      (typeof (as as { type?: unknown }).type !== "string" || typeof (as as { from?: unknown }).from !== "string")
    );
  };
  const section = (name: (typeof sections)[number]): string | null => {
    const value: unknown = read.value[name];
    if (!isObject(value)) {
      return `has no ${name}`;
    }

    // `sets` hold lists of members; every other section holds one object per entry
    const bad = Object.entries(value as Record<string, unknown>).find(([, v]) =>
      name === "sets" ? !Array.isArray(v) || v.some((member) => typeof member !== "string") : !isObject(v),
    );
    if (bad) {
      return `has a malformed ${name} entry "${bad[0]}"`;
    }

    // a family's parts and children are objects too
    if (name === "families") {
      for (const [family, declared] of Object.entries(value as Record<string, Record<string, unknown>>)) {
        for (const group of ["parts", "children"]) {
          const members = declared[group];
          if (members !== undefined && !isObject(members)) {
            return `has ${group} of family "${family}" that is not an object`;
          }
          // a part says its role, `null` for none: a part that lost its `role` would otherwise be taken for a plain one
          const roleless =
            group === "parts" && isObject(members)
              ? Object.entries(members as Record<string, unknown>).find(
                  ([, m]) => isObject(m) && !("role" in (m as object)),
                )
              : undefined;
          if (roleless) {
            return `has part "${roleless[0]}" of family "${family}" with no role (null, or a role)`;
          }
          // a part's role is null or one the generator has a driver for
          const unknownRole =
            group === "parts" && isObject(members)
              ? Object.entries(members as Record<string, { role?: unknown }>).find(
                  ([, m]) =>
                    isObject(m) &&
                    m.role !== null &&
                    m.role !== undefined &&
                    (typeof m.role !== "string" || !Object.hasOwn(ROLE_TABLE, m.role)),
                )
              : undefined;
          if (unknownRole) {
            return `has part "${unknownRole[0]}" of family "${family}" with an unknown role`;
          }
          // a family's own element has a role too
          const container = declared.container as { role?: unknown } | undefined;
          if (
            container !== undefined &&
            (!isObject(container) ||
              !("role" in (container as object)) ||
              (container.role !== null &&
                container.role !== undefined &&
                (typeof container.role !== "string" || !Object.hasOwn(ROLE_TABLE, container.role))))
          ) {
            return `has family "${family}" with an invalid container`;
          }
          // a child names the family it mounts
          const oddFamily =
            group === "children" && isObject(members)
              ? Object.entries(members as Record<string, unknown>).find(
                  ([, m]) => isObject(m) && typeof (m as { family?: unknown }).family !== "string",
                )
              : undefined;
          if (oddFamily) {
            return `has child "${oddFamily[0]}" of family "${family}" whose family is not a name`;
          }
          // a key's `as` type is imported from a module: both have to be there
          const badKey = isObject(members)
            ? Object.entries(members as Record<string, unknown>).find(
                ([, m]) => incompleteKeyType(m) || unknownKeyKind(m),
              )
            : undefined;
          if (badKey) {
            return `has ${group === "parts" ? "part" : "child"} "${badKey[0]}" of family "${family}" whose key type has no module`;
          }
          const incompleteEntity = isObject(members)
            ? Object.entries(members as Record<string, unknown>).find(([, m]) => incompleteEntityKey(m))
            : undefined;
          if (incompleteEntity) {
            return `has ${group === "parts" ? "part" : "child"} "${incompleteEntity[0]}" of family "${family}" whose entity key lacks its entity, field or module`;
          }
          // the scopes a family renders inside its own element are a list of scope paths
          const renders = declared.renders;
          if (
            renders !== undefined &&
            (!Array.isArray(renders) || renders.some((scope) => typeof scope !== "string"))
          ) {
            return `has family "${family}" whose renders are not a list of scope paths`;
          }
          const oddName = isObject(members) ? Object.keys(members as object).find(badMemberName) : undefined;
          if (oddName !== undefined) {
            return `has ${group === "parts" ? "part" : "child"} "${oddName}" of family "${family}" that is not a testid word (lower_snake_case)`;
          }
          const oddFlag = isObject(members)
            ? Object.entries(members as Record<string, unknown>).find(([, m]) => badFlag(m))
            : undefined;
          if (oddFlag !== undefined) {
            return `has ${group === "parts" ? "part" : "child"} "${oddFlag[0]}" of family "${family}" whose portal or native flag is not valid`;
          }
          const oddSource = isObject(members)
            ? Object.entries(members as Record<string, unknown>).find(([, m]) => badSource(m))
            : undefined;
          if (oddSource !== undefined) {
            return `has ${group === "parts" ? "part" : "child"} "${oddSource[0]}" of family "${family}" whose source is not a name`;
          }
          const hole = isObject(members)
            ? Object.entries(members as Record<string, unknown>).find(([, m]) => !isObject(m))
            : undefined;
          if (hole) {
            return `has ${group.slice(0, -1) === "part" ? "part" : "child"} "${hole[0]}" of family "${family}" that is not an object`;
          }
        }
      }
    }

    // a mount's `portal` is `true` when present: "false" would be taken for true
    if (name === "scopes") {
      const oddPortal = Object.entries(value as Record<string, { portal?: unknown }>).find(
        ([, mount]) => mount.portal !== undefined && mount.portal !== true,
      );
      if (oddPortal) {
        return `has scopes entry "${oddPortal[0]}" whose portal flag is not true`;
      }
    }

    // the keys a mount gives its members carry their types the same way
    if (name === "scopes") {
      for (const [scope, mount] of Object.entries(value as Record<string, { bind?: unknown }>)) {
        const bad = isObject(mount.bind)
          ? Object.entries(mount.bind as Record<string, unknown>).find(
              ([, b]) => incompleteKeyType(b) || incompleteEntityKey(b) || unknownKeyKind(b, ["id", "set", "index"]),
            )
          : undefined;
        if (bad) {
          return `has scopes entry "${scope}" whose "${bad[0]}" key type has no module`;
        }
      }
    }

    // an operation's imports map type names to the modules they come from
    if (name === "operations") {
      for (const [key, op] of Object.entries(value as Record<string, { imports?: unknown }>)) {
        const imports = op.imports;
        if (
          imports !== undefined &&
          (!isObject(imports) ||
            Object.values(imports as Record<string, unknown>).some((module) => typeof module !== "string"))
        ) {
          return `has operations entry "${key}" whose imports are not a map of type names to modules`;
        }
      }
    }

    // the fields every entry of a section needs for generation to read it
    const needs: Record<string, string[]> = { operations: ["method", "path"], pages: ["path"], scopes: ["family"] };
    for (const [key, entry] of Object.entries(value as Record<string, Record<string, unknown>>)) {
      const missing = (needs[name] ?? []).find((field) => typeof entry[field] !== "string");
      if (
        name === "operations" &&
        !missing &&
        !["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"].includes(entry.method as string)
      ) {
        return `has operations entry "${key}" with the method "${String(entry.method)}", which the runtime has no request type for`;
      }
      if (missing) {
        return `has ${name} entry "${key}" with no ${missing}`;
      }
    }
    return null;
  };
  const problems = sections.map(section).filter((p): p is string => p !== null);

  // `plugin` is absent for an app report; present, it must say which plugin (null would be taken for an app)
  const plugin = (read.value as { plugin?: unknown }).plugin;
  if (
    "plugin" in read.value &&
    (!isObject(plugin) ||
      typeof (plugin as { id?: unknown }).id !== "string" ||
      typeof (plugin as { scope?: unknown }).scope !== "string")
  ) {
    problems.push("has a plugin that is not an object with an id and a scope");
  }

  // a page parameter with an empty list of values has nothing to default to
  for (const [page, decl] of Object.entries(
    (isObject(read.value.pages) ? read.value.pages : {}) as Record<
      string,
      { scopes?: unknown[]; params?: Array<{ name: string; values?: unknown[] }> }
    >,
  )) {
    if (decl?.params !== undefined && !Array.isArray(decl.params)) {
      problems.push(`has page ${page} whose params are not a list`);
      continue;
    }
    if (!Array.isArray(decl?.scopes) || decl.scopes.some((scope) => typeof scope !== "string")) {
      problems.push(`has page ${page} whose scopes are not a list of scope paths`);
      continue;
    }
    if (typeof (decl as { source?: unknown }).source !== "string") {
      problems.push(`has page ${page} with no source`);
      continue;
    }
    const ready = (decl as { ready?: unknown }).ready;
    if (ready !== undefined && (!Array.isArray(ready) || ready.some((id) => typeof id !== "string"))) {
      problems.push(`has page ${page} whose ready list is not a list of test ids`);
      continue;
    }
    for (const param of Array.isArray(decl?.params) ? decl.params : []) {
      // flags are booleans: the string "false" would be taken for true
      const flags = isObject(param) ? (param as { section?: unknown; optional?: unknown }) : {};
      if (
        (flags.section !== undefined && typeof flags.section !== "boolean") ||
        (flags.optional !== undefined && typeof flags.optional !== "boolean")
      ) {
        problems.push(`has page ${page} with a param whose section or optional flag is not true or false`);
        continue;
      }

      // the name tests call the param by: a string when it is given
      const alias = isObject(param) ? (param as { as?: unknown }).as : undefined;
      if (alias !== undefined && typeof alias !== "string") {
        problems.push(`has page ${page} with a param whose alias is not a name`);
        continue;
      }
      const entity = isObject(param) ? (param as { entity?: unknown }).entity : undefined;
      if (
        entity !== undefined &&
        (!isObject(entity) ||
          ["type", "field", "from"].some((part) => typeof (entity as Record<string, unknown>)[part] !== "string"))
      ) {
        problems.push(`has page ${page} with a param whose entity lacks a type, field or module`);
        continue;
      }
      if (!isObject(param)) {
        problems.push(`has page ${page} with a param that is not an object`);
        continue;
      }
      if (param?.values !== undefined && !Array.isArray(param.values)) {
        problems.push(`has page ${page} with param "${param.name}" whose values are not a list`);
      }
      if (Array.isArray(param?.values) && param.values.some((value) => typeof value !== "string")) {
        problems.push(`has page ${page} with param "${param.name}" whose values are not all strings`);
      }
      if (Array.isArray(param?.values) && param.values.length === 0) {
        problems.push(`has page ${page} with param "${param.name}" that has an empty list of values`);
      }
    }
  }
  if (problems.length) {
    const at = relativeToRoot(config, config.output.report);
    console.log(
      formatDiagnostic({
        rule: "input",
        severity: "error",
        at,
        message: `The surface report ${at} ${problems.join(" and ")}, so it is not a complete v${REPORT_VERSION} report.`,
        fix: "Run `test-surface write` to regenerate it.",
      }),
    );
    return 1;
  }
  const out = generate(read.value, config);
  for (const d of out.diagnostics) {
    console.log(formatDiagnostic(d));
  }
  log(
    `generated ${out.files.length} files into ${relativeToRoot(config, config.output.generated)} (${out.changed} changed)`,
  );
  return out.diagnostics.some((d) => d.severity === "error") ? 1 : 0;
}
