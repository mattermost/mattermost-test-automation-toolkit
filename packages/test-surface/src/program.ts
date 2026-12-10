// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import path from "node:path";

import type ts from "typescript";

import type { Config } from "./config.ts";
import { typescript, useProjectTypeScript } from "./typescript.ts";

export type LoadedProgram = {
  program: ts.Program;
  checker: ts.TypeChecker;
  options: ts.CompilerOptions;
  rootNames: string[];
  timings: { createProgram: number; getChecker: number };
};

/**
 * Compiler options from the project's tsconfig, with `paths` overridden so workspace packages
 * resolve to their source (the scan needs real code, e.g. Client4 URL templates, not built .d.ts).
 */
export function compilerSetup(config: Config): { options: ts.CompilerOptions; rootNames: string[] } {
  useProjectTypeScript(config.tsconfig);
  const read = typescript.readConfigFile(config.tsconfig, (file) => typescript.sys.readFile(file));
  if (read.error) {
    throw new Error(typescript.flattenDiagnosticMessageText(read.error.messageText, "\n"));
  }
  const parsed = typescript.parseJsonConfigFileContent(read.config, typescript.sys, path.dirname(config.tsconfig));
  assertDiagnostics(parsed.errors);
  const options: ts.CompilerOptions = {
    ...parsed.options,
    paths: { ...(parsed.options.paths ?? {}), ...config.pathOverrides },
    composite: false,
    incremental: false,
    noEmit: true,
    declaration: false,

    // options that only make sense with declarations (a library's tsconfig may set them) would be errors without
    declarationMap: false,
    declarationDir: undefined,
    emitDeclarationOnly: false,
    tsBuildInfoFile: undefined,
  };
  return { options, rootNames: parsed.fileNames };
}

export function loadProgram(config: Config): LoadedProgram {
  const { options, rootNames } = compilerSetup(config);
  const t0 = Date.now();
  const host = typescript.createCompilerHost(options);
  host.getCurrentDirectory = () => path.dirname(config.tsconfig);
  const program = typescript.createProgram({ rootNames, options, host });
  const t1 = Date.now();
  assertDiagnostics([...program.getOptionsDiagnostics(), ...program.getSyntacticDiagnostics()]);
  const checker = program.getTypeChecker();
  const t2 = Date.now();
  return { program, checker, options, rootNames, timings: { createProgram: t1 - t0, getChecker: t2 - t1 } };
}

function assertDiagnostics(diagnostics: readonly ts.Diagnostic[]): void {
  const errors = diagnostics.filter((d) => d.category === typescript.DiagnosticCategory.Error);
  if (errors.length) {
    throw new Error(
      typescript.formatDiagnosticsWithColorAndContext(errors, {
        getCanonicalFileName: (file) => file,
        getCurrentDirectory: () => process.cwd(),
        getNewLine: () => "\n",
      }),
    );
  }
}
