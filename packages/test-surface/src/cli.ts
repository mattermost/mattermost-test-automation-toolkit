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
              (container.role !== null &&
                container.role !== undefined &&
                (typeof container.role !== "string" || !Object.hasOwn(ROLE_TABLE, container.role))))
          ) {
            return `has family "${family}" with an invalid container`;
          }
          // a key's `as` type is imported from a module: both have to be there
          const badKey = isObject(members)
            ? Object.entries(members as Record<string, unknown>).find(([, m]) => incompleteKeyType(m))
            : undefined;
          if (badKey) {
            return `has ${group === "parts" ? "part" : "child"} "${badKey[0]}" of family "${family}" whose key type has no module`;
          }
          // the scopes a family renders inside its own element are a list of scope paths
          const renders = declared.renders;
          if (
            renders !== undefined &&
            (!Array.isArray(renders) || renders.some((scope) => typeof scope !== "string"))
          ) {
            return `has family "${family}" whose renders are not a list of scope paths`;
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

    // the keys a mount gives its members carry their types the same way
    if (name === "scopes") {
      for (const [scope, mount] of Object.entries(value as Record<string, { bind?: unknown }>)) {
        const bad = isObject(mount.bind)
          ? Object.entries(mount.bind as Record<string, unknown>).find(([, b]) => incompleteKeyType(b))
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
      if (!isObject(param)) {
        problems.push(`has page ${page} with a param that is not an object`);
        continue;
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
