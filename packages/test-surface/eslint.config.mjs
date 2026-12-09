// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import js from "@eslint/js";
import typescriptParser from "@typescript-eslint/parser";
import globals from "globals";

// Self-contained on purpose: the package is built and linted outside the monorepo, so it cannot use the monorepo's
// internal `@mattermost/eslint-plugin`. Prettier owns formatting; these are the rules the code relies on.
export default [
  { ignores: ["dist/**", "spike/**", "test/fixtures/**"] },
  js.configs.recommended,
  {
    files: ["**/*.js", "**/*.mjs", "**/*.ts"],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: "module",
      globals: { ...globals.node },
      parser: typescriptParser,
    },
    rules: {
      "no-console": "error",
      "no-process-env": "error",
      "no-process-exit": "error",
      // the generator and its tests write `${…}` inside plain strings on purpose
      "no-template-curly-in-string": "off",
      "no-undef": "off",
      "no-unused-vars": "off",
    },
  },
];
