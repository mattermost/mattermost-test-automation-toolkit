// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

// An action, or an assertion that returns a promise, is awaited, returned, or an element of the one accepted
// `Promise.all([<waiters>, <one action>])` that is itself awaited or returned. `d.click();`, `void d.click()` and
// `expect(x).toBeVisible();` are errors; a synchronous `expect(value).toBe(...)` is not. A `settle(...)` is called on
// the spot (`settle(d, {wait}).click()`): storing it or reading its verb off hides the action from both rules.
import { classifier, isAssertionPromise, usedBy } from "./actions.js";
import { unwrap } from "./ast-utils.js";

export default {
  meta: {
    type: "problem",
    docs: { description: "Await every action and every retrying assertion" },
    schema: [],
    messages: {
      action: "await `{{text}}`: an action that is not awaited runs past the next line.",
      settled:
        "call the verb on `settle(...)` directly (`await settle(d, {wait}).click()`): a stored or passed settle hides its action.",
      assertion: "await `{{text}}`: a retrying assertion that is not awaited checks nothing.",
    },
  },
  create(context) {
    const { actionOf, compositionOf, isDetachedSettle } = classifier(context);

    /** Whether a function is passed to a method that drops what it returns (`rows.forEach(cb)`, a `map` left as a statement). */
    const isDroppedCallback = (fn) => {
      const consumer = usedBy(fn).parent;
      const callee = consumer?.type === "CallExpression" ? unwrap(consumer.callee) : null;
      return Boolean(
        callee?.type === "MemberExpression" &&
        consumer.arguments.includes(usedBy(fn).child) &&
        !callee.computed &&
        // `map` collects the promises: dropped only when the collection is itself a statement
        (callee.property.name === "forEach" ||
          (callee.property.name === "map" && usedBy(consumer).parent?.type === "ExpressionStatement")),
      );
    };

    const handled = (node) => {
      const { child, parent } = usedBy(node);
      if (!parent) {
        return false;
      }
      if (parent.type === "AwaitExpression") {
        return true;
      }
      if (parent.type === "ReturnStatement") {
        // what a callback returns goes to its consumer: `forEach` drops it
        const callback = context.sourceCode
          .getAncestors(parent)
          .reverse()
          .find((ancestor) => ancestor.type === "ArrowFunctionExpression" || ancestor.type.startsWith("Function"));
        return !(callback && isDroppedCallback(callback));
      }
      if (parent.type === "ArrowFunctionExpression" && parent.body === child) {
        return !isDroppedCallback(parent);
      }
      // `await (flag ? a.click() : b.click())`: the await consumes whichever branch runs; the condition is not consumed
      if (parent.type === "ConditionalExpression" && (parent.consequent === child || parent.alternate === child)) {
        return handled(parent);
      }
      // `await (flag && expect(x).toBeVisible())`: the right operand is what the expression evaluates to; the left is not consumed
      // `await (0, button.click())`: the last operand of a sequence is its value
      if (parent.type === "SequenceExpression" && parent.expressions.at(-1) === child) {
        return handled(parent);
      }
      // (`||` and `??` hand on their left operand when it is truthy or not nullish, as a promise is)
      if (
        parent.type === "LogicalExpression" &&
        (parent.right === child || (parent.left === child && parent.operator !== "&&"))
      ) {
        return handled(parent);
      }
      if (parent.type === "ArrayExpression") {
        const combinator = usedBy(parent).parent;
        return (
          combinator?.type === "CallExpression" && Boolean(compositionOf(combinator)?.accepted) && handled(combinator)
        );
      }
      return false;
    };

    const text = (node) => {
      const source = context.sourceCode.getText(unwrap(node.callee)).replace(/\s+/g, " ");
      return `${source.length > 60 ? `…${source.slice(-59)}` : source}()`;
    };

    return {
      CallExpression(node) {
        if (isDetachedSettle(node)) {
          context.report({ node, messageId: "settled" });
          return;
        }
        const kind = (isAssertionPromise(node) && "assertion") || (actionOf(node) && "action");
        if (kind && !handled(node)) {
          context.report({ node, messageId: kind, data: { text: text(node) } });
        }
      },
    };
  },
};
