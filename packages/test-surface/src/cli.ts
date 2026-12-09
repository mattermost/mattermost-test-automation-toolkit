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
  const config = loadConfig(findConfig(values.config));
  const log = (s: string) => {
    if (!values.quiet) {
      console.log(s);
    }
  };
  const printDiagnostics = (ds: Diagnostic[]) => {
    for (const d of ds) {
      if (d.severity === "error" || values.all) {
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
  const out = generate(read.value, config);
  for (const d of out.diagnostics) {
    console.log(formatDiagnostic(d));
  }
  log(
    `generated ${out.files.length} files into ${relativeToRoot(config, config.output.generated!)} (${out.changed} changed)`,
  );
  return out.diagnostics.some((d) => d.severity === "error") ? 1 : 0;
}
