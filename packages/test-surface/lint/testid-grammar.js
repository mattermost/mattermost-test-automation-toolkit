// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

// The testid grammar is defined in the sibling grammar.js:
//
//     testid  := path [ ":" KEY ] [ "--" ROLE ]
//     path    := WORD ( "." WORD )*        leading WORDs = scope, last WORD = name
//     WORD    := [a-z][a-z0-9_]*
//
// In a template literal, runtime data may fill the key (`a.b.item:${id}--button`) or, in a component that composes
// its parts from a testId prop, the whole leading path (`${testId}.close--button`). Every branch that can render is
// checked (`?:`, `||`, `??`, the right of `&&`). A call (the testid helpers `part`, `keyed`, `withRole`, `pluginSlotTestId`,
// `pluginSlotPath`, or any other) is reported: a testid is declared as a string or a template literal.

import { constInit, isStringLiteral, stringValue, unwrapCasts } from "./ast-utils.js";
import { isTestIdProblem, parseTestId, TEST_ID_ROLES } from "./grammar.js";
import {
  isNothing,
  isPassThroughName,
  OPTIONS_SCHEMA,
  propKinds,
  testIdKind,
  testIdValueNode,
  valueLeaves,
} from "./testid-utils.js";

const KEY = "\u0000";
const PREFIX = "\u0001";
const MAX_VARIANTS = 32;

/** One message per `TestIdProblem` kind; `problemMessage` falls back for a kind added later. */
export const MESSAGES = {
  dashes_in_path: () => '"--" may only precede the role',
  empty_key: () => 'empty key after ":"',
  data_outside_key: () => "runtime data may only fill the key of the last word (`scope.name:${value}`)",
  composed_without_separator: () => 'a composed testid continues its prefix with "." (`${testId}.part--role`)',
  unknown_role: (p) => `unknown role "--${p.role}"; use one of ${TEST_ID_ROLES.join(", ")}`,
  word: (p) => `"${p.word}" is not a lower_snake_case word`,
  unscoped: () => "a testid needs a scope (`area.name--role`)",
};

export function problemMessage(p) {
  const message = MESSAGES[p.problem];
  return message ? message(p) : `breaks the testid grammar (${p.problem})`;
}

const PATH_ONLY = 'a testId prop is the path only; the component appends "--<role>"';

/**
 * Checks a testid written as literal text, where KEY marks runtime data after ":" and PREFIX marks a leading
 * composed path. Returns an error message, or null when it follows the grammar.
 */
export function grammarError(text, { withRole = true } = {}) {
  const parsed = parseTestId(text, { key: KEY, prefix: PREFIX });
  if (!withRole && !isTestIdProblem(parsed) && (parsed.role || parsed.hasKey)) {
    return PATH_ONLY;
  }
  const p = parseTestId(text, { key: KEY, prefix: PREFIX });
  if (!isTestIdProblem(p) && p.hasKey && p.key === null) {
    const suffix = p.role ? `--${p.role}` : "";
    const key = text.slice(text.indexOf(":") + 1, suffix ? -suffix.length : undefined);
    if (key !== KEY) {
      return "a runtime key must be exactly one interpolation; use one id or nest scopes";
    }
  }
  return isTestIdProblem(p) ? problemMessage(p) : null;
}

const show = (text) => JSON.stringify(text.replaceAll(KEY, "${…}").replaceAll(PREFIX, "${…}"));

/**
 * The texts an expression can produce inside a testid, with runtime data marked: string literals, nested templates,
 * the branches of `?:` / `||` / `??` / `&&` (an `undefined` branch renders nothing) and same-file consts expand to
 * every alternative; anything else is runtime data (PREFIX at the start, KEY elsewhere). `badPrefixes` collects
 * leading expressions that don't come from a testid prop or scope.
 */
function expressionTexts(context, node, atStart, badPrefixes, depth = 0, inTemplate = false) {
  const expr = unwrapCasts(node);
  if (isStringLiteral(expr)) {
    return [stringValue(expr)];
  }
  // inside a template a number or boolean literal is the text it prints (`${42}` is "42")
  if (inTemplate && expr.type === "Literal" && expr.value !== null && typeof expr.value !== "object") {
    return [String(expr.value)];
  }
  if (depth < 4) {
    let branches = null;
    if (expr.type === "ConditionalExpression") {
      branches = [expr.consequent, expr.alternate];
    } else if (expr.type === "LogicalExpression") {
      // a left operand that is a known string settles `??` (never nullish) and `||` (when not empty)
      const left = unwrapCasts(expr.left);
      const known =
        isStringLiteral(left) && (expr.operator === "??" || (expr.operator === "||" && stringValue(left) !== ""));
      branches = expr.operator === "&&" ? [expr.right] : known ? [expr.left] : [expr.left, expr.right];
    }
    // an `undefined` branch of the whole value renders no attribute; inside a template it is the text "undefined"
    branches = branches && branches.map(unwrapCasts).filter((b) => inTemplate || !isNothing(b));
    if (branches && branches.length) {
      const all = branches.map((b) =>
        inTemplate && isNothing(b)
          ? [b.type === "Literal" ? "null" : "undefined"]
          : expressionTexts(context, b, atStart, badPrefixes, depth + 1, inTemplate),
      );
      // inside a template `a && b` renders the falsy `a` when it is falsy: "false" stands for what that renders
      const falsy = inTemplate && expr.type === "LogicalExpression" && expr.operator === "&&" ? ["false"] : [];
      const texts = [...all.flat(), ...falsy];
      return limited(texts, all.some((alternatives) => alternatives.truncated) || texts.length > MAX_VARIANTS);
    }
    if (expr.type === "TemplateLiteral") {
      return templateTexts(context, expr, atStart, badPrefixes, depth + 1);
    }
    const init = constInit(context, expr);
    if (
      init &&
      [
        "Literal",
        "TemplateLiteral",
        "ConditionalExpression",
        "LogicalExpression",
        "Identifier",
        "MemberExpression",
      ].includes(unwrapCasts(init).type)
    ) {
      return expressionTexts(context, init, atStart, badPrefixes, depth + 1, inTemplate);
    }
  }
  if (atStart && !isPassThroughName(expr)) {
    badPrefixes.push(expr);
  }
  return [atStart ? PREFIX : KEY];
}

/** At most MAX_VARIANTS texts; `truncated` says that some alternatives were left out, so the check is incomplete. */
function limited(texts, truncated) {
  const kept = texts.slice(0, MAX_VARIANTS);
  kept.truncated = truncated;
  return kept;
}

function templateTexts(context, node, atStart, badPrefixes, depth = 0) {
  let texts = [""];
  let truncated = false;
  node.quasis.forEach((q, i) => {
    const quasi = q.value.cooked ?? q.value.raw;
    texts = texts.map((t) => t + quasi);
    if (i < node.expressions.length) {
      const start = atStart && texts.every((t) => t === "");
      const alternatives = expressionTexts(context, node.expressions[i], start, badPrefixes, depth, true);
      // distinct texts only: six choices between "a" and "a" are one text, not 64
      const next = [];
      const seen = new Set();
      for (const t of texts) {
        for (const a of alternatives) {
          if (seen.has(t + a)) {
            continue;
          }
          if (next.length < MAX_VARIANTS) {
            seen.add(t + a);
            next.push(t + a);
          } else {
            truncated = true;
          }
        }
      }
      truncated ||= Boolean(alternatives.truncated);
      texts = next;
    }
  });
  return limited(texts, truncated);
}

function isStringConcat(context, node, depth = 0) {
  if (node.type !== "BinaryExpression" || node.operator !== "+") {
    return false;
  }
  // a string held in a same-file const counts as the literal it is (`const prefix = "x.item:"; prefix + id`)
  const stringy = (n) => {
    const held = n.type === "Identifier" && depth < 4 ? constInit(context, n) : null;
    return (
      isStringLiteral(n) ||
      n.type === "TemplateLiteral" ||
      isStringConcat(context, n, depth + 1) ||
      Boolean(held && isStringLiteral(unwrapCasts(held)))
    );
  };
  return stringy(node.left) || stringy(node.right);
}

export default {
  meta: {
    type: "problem",
    docs: {
      description: "Require testids to follow the testid grammar (scope.name:key--role)",
    },
    schema: OPTIONS_SCHEMA,
  },
  create: (context) => {
    const kindOf = propKinds(context.options[0]);

    const checkText = (node, text, withRole) => {
      const error = grammarError(text, { withRole });
      if (error) {
        context.report({ node, message: `testid ${show(text)}: ${error}.` });
      }
    };

    // `&&` on a missing scope can leave an empty testid: said where the guard is written, also behind a const or a cast
    const checkGuard = (node, depth = 0) => {
      const value = unwrapCasts(node);
      if (depth > 4) {
        return;
      }
      if (value.type === "ConditionalExpression") {
        checkGuard(value.consequent, depth + 1);
        checkGuard(value.alternate, depth + 1);
      } else if (value.type === "LogicalExpression") {
        if (value.operator === "&&" && isPassThroughName(unwrapCasts(value.left))) {
          context.report({
            node: value,
            message:
              "Guard a missing scope with a conditional expression returning undefined; && can render an empty testid.",
          });
        }
        if (value.operator !== "&&") {
          checkGuard(value.left, depth + 1);
        }
        checkGuard(value.right, depth + 1);
      }
    };

    // `at` is where a finding is reported: the attribute's own value, even when the text came from a same-file const.
    const checkLeaf = (leaf, withRole, at = leaf, seen = new Set()) => {
      if (leaf.type === "Identifier") {
        // `const id = "BadName"; <div data-testid={id}/>`: check what the const holds, each branch of it; a name that is
        // not a same-file const (a prop, a scope) is passed through
        const init = constInit(context, leaf);
        if (init && !seen.has(init)) {
          seen.add(init);
          checkGuard(init);
          for (const inner of valueLeaves(init)) {
            checkLeaf(inner, withRole, at, seen);
          }
        }
        return;
      }
      if (isStringLiteral(leaf)) {
        checkText(at, stringValue(leaf), withRole);
        return;
      }
      if (leaf.type === "TemplateLiteral") {
        const badPrefixes = [];
        const texts = templateTexts(context, leaf, true, badPrefixes);
        if (texts.truncated) {
          context.report({
            node: at,
            message: `testid template has more than ${MAX_VARIANTS} variants, so only the first ${MAX_VARIANTS} were checked against the grammar; split it into smaller templates or helpers.`,
          });
        }
        for (const prefix of badPrefixes) {
          context.report({
            node: prefix,
            message: `testid ${show(texts[0])}: a composed testid starts from a testid prop or scope (\`\${testId}.part\`, \`\${testIdScope}.part\`), not \`${context.sourceCode.getText(prefix)}\`; put other runtime data in the key.`,
          });
        }
        const seen = new Set();
        for (const text of texts) {
          const error = grammarError(text, { withRole });
          if (error && !seen.has(error)) {
            seen.add(error);
            context.report({ node: at, message: `testid ${show(text)}: ${error}.` });
          }
        }
        return;
      }
      if (isStringConcat(context, leaf)) {
        context.report({
          node: leaf,
          message:
            'testid built with "+": write it as a template literal (`scope.name:${key}--role`) with a literal scope and name.',
        });
        return;
      }
      // an optional call (`getTestId?.()`) is a call inside a chain
      if (
        leaf.type === "CallExpression" ||
        (leaf.type === "ChainExpression" && leaf.expression.type === "CallExpression")
      ) {
        context.report({ node: leaf, message: "Declare testids as string literals or template literals." });
      }
    };

    const checkTarget = (node) => {
      const kind = testIdKind(node, kindOf);
      if (!kind) {
        return;
      }
      const value = testIdValueNode(node);
      if (!value) {
        return;
      }
      checkGuard(value);
      for (const leaf of valueLeaves(value)) {
        checkLeaf(leaf, kind === "full");
      }
    };

    return {
      JSXAttribute: checkTarget,
      Property: checkTarget,
    };
  },
};
