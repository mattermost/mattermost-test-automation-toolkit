// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import fs from "node:fs";
import path from "node:path";

import { escapeRegExp } from "./ast.ts";
import { KEY_PLACEHOLDER } from "./grammar.ts";
import type { Diagnostic } from "./manifest_types.ts";
import type { ScanResult } from "./scan.ts";

export function writeIfChanged(file: string, text: string): boolean {
  if (fs.existsSync(file) && fs.readFileSync(file, "utf8") === text) {
    return false;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return true;
}

const pct = (a: number, b: number) => (b ? `${((100 * a) / b).toFixed(1)}%` : "-");

export function summary(result: ScanResult, diagnostics: Diagnostic[]): string {
  const s = result.stats;
  const n = (k: string) => (typeof s[k] === "number" ? (s[k] as number) : 0);
  const byRule = new Map<string, { error: number; warning: number }>();
  for (const d of diagnostics) {
    const r = byRule.get(d.rule) ?? { error: 0, warning: 0 };
    r[d.severity]++;
    byRule.set(d.rule, r);
  }
  const lines = [
    `program: ${n("files")} files in scope, ${n("components")} components with usages`,
    `testid sites: ${n("sites")} (${n("domSites")} on DOM elements, ${n("componentSites")} on components [${n("forwardedComponentSites")} forwarded], ${n("objectSites")} object props)`,
    `DOM sites resolved: ${n("domResolved")}/${n("domSites")} (${pct(n("domResolved"), n("domSites"))}); from props ${n("domFromPropsResolved")}/${n("domFromProps")} (${pct(n("domFromPropsResolved"), n("domFromProps"))})`,
    `elements: ${n("elements")} templates, ${n("grammarElements")} follow the grammar; ${n("elementsWithRole")} with an ARIA role`,
    `  render conditions ${n("elementsWithConditions")}`,
    `client: ${n("apiCalls")} ${result.urlVersion ?? "API"} fetches, ${n("matchedToOpenAPI")} match an OpenAPI operation (${pct(n("matchedToOpenAPI"), n("apiCalls"))}); ${result.specGaps.length} endpoints missing from the spec`,
    `diagnostics: ${diagnostics.filter((d) => d.severity === "error").length} errors, ${diagnostics.filter((d) => d.severity === "warning").length} warnings`,
    ...[...byRule.entries()]
      .sort()
      .map(
        ([r, c]) => `  ${r.padEnd(12)} ${String(c.error).padStart(5)} errors ${String(c.warning).padStart(5)} warnings`,
      ),
    `timings ms: ${JSON.stringify(s.timings)}`,
  ];
  return lines.join("\n");
}

/** One diagnostic as printed: where, the rule, what is wrong, and how to fix it. */
export function formatDiagnostic(d: Diagnostic): string {
  const mark = d.severity === "error" ? "✗" : "!";
  const waived = d.waived ? ` ${d.waived.by === "allow" ? "Allowed" : "Not strict"}: ${d.waived.reason}` : "";
  return `${mark} ${d.at}  [${d.rule}]\n  ${d.message}${waived}${d.fix ? `\n  ${d.fix}` : ""}`;
}

/**
 * The testids a template renders, as a regular expression (`{key}` is one or more characters). Null for a template
 * that is mostly runtime data, so it would match nearly anything: one that starts with its key, or whose literal text
 * is shorter than `minLiteral`.
 */
export function templateMatcher(template: string, { minLiteral = 0 } = {}): RegExp | null {
  const literals = template.split(KEY_PLACEHOLDER);
  if (literals.length > 1 && (!literals[0] || literals.join("").length < minLiteral)) {
    return null;
  }
  return new RegExp("^" + literals.map(escapeRegExp).join(".+") + "$");
}
