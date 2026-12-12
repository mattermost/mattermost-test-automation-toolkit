// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import { constInit, unwrapCasts } from "./ast-utils.js";
import {
  isPassThroughName,
  OPTIONS_SCHEMA,
  propKinds,
  testIdKind,
  testIdValueNode,
  valueLeaves,
} from "./testid-utils.js";

// A testid passed down from a testid prop or scope is fine (`data-testid={props.testId}`, or `${props.testId}`); a
// call is not (a testid is a string or a template literal); one made entirely of runtime data is not
// (`data-testid={setting.key}`, `data-testid={props.id}`): its scope and name must be literal in the source. Every
// branch that can render is checked.

function hasLiteralPart(context, leaf, seen = new Set(), done = new Map()) {
  switch (leaf.type) {
    case "Literal":
      // an empty string is no evidence of where the rest of the value comes from
      return (typeof leaf.value === "string" && leaf.value !== "") || leaf.value === null;
    case "TemplateLiteral":
      // `${testId}` alone is a testid handed down, as the bare name is
      return (
        leaf.quasis.some((q) => (q.value.cooked ?? q.value.raw).length > 0) ||
        (leaf.expressions.length === 1 && isPassThroughName(unwrapCasts(leaf.expressions[0]))) ||
        // literal content in an interpolation (`${"x.item--text"}`, or `${prefix}${id}` with a literal const prefix)
        leaf.expressions.some((expression) =>
          valueLeaves(unwrapCasts(expression)).every((inner) => hasLiteralPart(context, inner, seen, done)),
        )
      );
    case "BinaryExpression": {
      // only concatenation builds text: `count * "2"` is a number, whatever its operands say
      if (leaf.operator !== "+") {
        return false;
      }
      // `null` and `undefined` added to a value say nothing about where the value comes from
      const evidence = (operand) =>
        !(operand.type === "Literal" && operand.value === null) &&
        !(operand.type === "Identifier" && operand.name === "undefined") &&
        hasLiteralPart(context, operand, seen, done);
      return evidence(leaf.left) || evidence(leaf.right);
    }
    case "Identifier": {
      if (leaf.name === "undefined") {
        return true;
      }
      const init = unwrapCasts(constInit(context, leaf));
      if (!init || seen.has(init)) {
        return false;
      }
      // a constant already settled is not walked again: sibling references to it cost nothing
      if (done.has(init)) {
        return done.get(init);
      }
      // `seen` holds the consts being followed right now, so two branches may name the same const (only a cycle is stopped)
      seen.add(init);
      // a const holding `flag ? "a.b--text" : "c.d--text"` is fine when every branch it can render is
      const ok = valueLeaves(init).every(
        (branch) => hasLiteralPart(context, branch, seen, done) || isPassThroughName(branch),
      );
      seen.delete(init);
      done.set(init, ok);
      return ok;
    }
    default:
      return false;
  }
}

export default {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow testids made entirely of runtime data; the scope and name must be literal",
    },
    schema: OPTIONS_SCHEMA,
  },
  create: (context) => {
    const kindOf = propKinds(context.options[0]);
    const check = (node) => {
      if (!testIdKind(node, kindOf)) {
        return;
      }
      const value = testIdValueNode(node);
      if (!value) {
        return;
      }
      for (const leaf of valueLeaves(value)) {
        // a const named like a testid prop is exempt only when it holds no value of its own (`const testId = props.id` does)
        const passes = isPassThroughName(leaf) && !(leaf.type === "Identifier" && constInit(context, leaf));
        if (!hasLiteralPart(context, leaf) && !passes) {
          context.report({
            node: leaf,
            message:
              "testid is made entirely of runtime data. Write the scope and name as literals and put the data in the key (`scope.name:${value}--role`), or pass it down from a prop named testId/testIdScope.",
          });
        }
      }
    };
    return {
      JSXAttribute: check,
      Property: check,
    };
  },
};
