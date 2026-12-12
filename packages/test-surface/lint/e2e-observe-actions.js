// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

// The last action is observed before the function turns away from the page.
//
// After an action, turning away (any other awaited call, `return`, the end of the function) is an error unless an
// observation came between. Actions in a chain need nothing between them: Playwright waits for the target of each
// next action, so an earlier action followed directly by another is no longer pending; only the last one is.
//
// An observation is an awaited retrying assertion, `expect.poll`, `toPass`, an action made through `settle(...)`, a
// `clickTo`/`pressTo`, or `await Promise.all([<waiters>, <one action>])` (awaited or returned: a floating one observes
// nothing). Each function is checked on its own, on every path: paths join by "pending on any path", loops run to a
// fixed point, and a `catch` starts from every state its `try` passed through. A `finally` continues the normal exit:
// on a throw the function fails right after it, so what the throw left pending is not checked there, unless the
// `finally` returns and so swallows the throw.
import { assertionOf, classifier, isObservation, label, usedBy } from "./actions.js";
import { TS_CASTS, unwrap } from "./ast-utils.js";

const FUNCTION = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
const LOOP = new Set(["WhileStatement", "DoWhileStatement", "ForStatement", "ForInStatement", "ForOfStatement"]);
const MAX_ITERATIONS = 32;

/** Whether a statement returns from its own function (a `return` not inside a nested function). */
function returnsIn(node) {
  if (!node || typeof node.type !== "string" || FUNCTION.has(node.type)) {
    return false;
  }
  if (node.type === "ReturnStatement") {
    return true;
  }
  return Object.entries(node).some(
    ([key, value]) =>
      key !== "parent" &&
      (Array.isArray(value) ? value.some(returnsIn) : value && typeof value === "object" && returnsIn(value)),
  );
}

/**
 * States are maps from the pending action's call to the action: immutable, joined by union. An action carries whether
 * it was already reported at a boundary on the path to this state; after a join it counts as reported only when every
 * path reported it, so a boundary on another path still gets its own report.
 */
function join(...states) {
  const live = states.filter(Boolean);
  if (!live.length) {
    return null;
  }
  if (live.length === 1) {
    return live[0];
  }
  const out = new Map();
  for (const state of live) {
    for (const [key, value] of state) {
      const earlier = out.get(key);
      out.set(key, earlier && !earlier.reported ? earlier : value.reported && earlier ? earlier : value);
    }
  }
  return out;
}

function same(a, b) {
  if (a === b) {
    return true;
  }
  if (!a || !b || a.size !== b.size) {
    return false;
  }
  for (const key of a.keys()) {
    if (!b.has(key)) {
      return false;
    }
  }
  return true;
}

const EMPTY = new Map();

/** A state without the actions of these calls. */
function without(state, calls) {
  if (!state) {
    return state;
  }
  const out = new Map(state);
  calls.forEach((call) => out.delete(call));
  return out;
}

export default {
  meta: {
    type: "problem",
    docs: { description: "Observe the last action before turning away from the page" },
    schema: [],
    messages: {
      away: "observe `{{earlier}}` before {{what}}: `settle` if it saves, otherwise an `expect` on what it changed.",
      unsupported:
        "{{form}} holding an action is not a supported form: await the action, or use `await Promise.all([waitForApi(...), <one action>])`.",
    },
  },
  create(context) {
    const sourceCode = context.sourceCode;
    const { actionOf, compositionOf, isAliasedVerb } = classifier(context);
    const keys = sourceCode.visitorKeys;
    const reported = new Set();

    const report = (node, messageId, data) => {
      const key = `${messageId}:${node.range[0]}:${data.earlier ?? data.form}`;
      if (!reported.has(key)) {
        reported.add(key);
        context.report({ node, messageId, data });
      }
    };

    /** Checks one function body. */
    const analyze = (body, isExpression) => {
      const collectors = [];

      // an action is reported once on a path, at its first boundary there: the fix is the same wherever it is reported
      const frames = [];
      // the `finally` blocks a `return` passes through, innermost last
      const finalizers = [];
      const note = (state) => collectors.forEach((states) => states.push(state));

      /**
       * An action performed. An earlier action that is not preparing is chained into this one and no longer
       * pending (Playwright waits for this action's target); the preparing actions before it were part of its
       * step. This action is pending unless it observes itself. A report never clears anything, so a disabled
       * report leaves the state as it was.
       */
      const act = (action, state) => {
        note(state);
        const chained = [...state.values()].filter((earlier) => !earlier.preparing).map((earlier) => earlier.call);
        if (action.observed) {
          return new Map();
        }
        const next = without(state, chained);
        next.set(action.call, action);
        return next;
      };

      const observe = (state) => {
        note(state);
        return EMPTY;
      };

      /**
       * Turning away with actions pending reports those not reported at an earlier boundary. They stay pending,
       * whether or not this report is disabled.
       */
      const away = (node, what, state, record = true) => {
        if (record) {
          note(state);
        }
        const unreported = [...state.values()].filter((pending) => !pending.reported);
        if (!unreported.length) {
          return state;
        }
        // every action left pending is named: they are all marked reported below
        report(node, "away", {
          earlier: unreported.map((pending) => label(sourceCode, pending)).join("`, `"),
          what,
        });
        const next = new Map(state);
        unreported.forEach((pending) => next.set(pending.call, { ...pending, reported: true }));
        return next;
      };

      const children = (node, state) => {
        let current = state;
        for (const key of keys[node.type] ?? []) {
          const value = node[key];
          for (const child of Array.isArray(value) ? value : [value]) {
            if (child && typeof child.type === "string" && current) {
              current = expression(child, current);
            }
          }
        }
        return current;
      };

      /** An expression evaluated from `state`; returns the state after it. */
      const expression = (node, state) => {
        if (FUNCTION.has(node.type) || (node.type.startsWith("TS") && !TS_CASTS.has(node.type))) {
          return state;
        }
        switch (node.type) {
          case "ConditionalExpression": {
            const tested = expression(node.test, state);
            return join(expression(node.consequent, tested), expression(node.alternate, tested));
          }
          case "LogicalExpression": {
            const left = expression(node.left, state);

            // a known left operand settles which side runs: `true || x`, `false && x` and `"a" ?? x` never run `x`
            const known = unwrap(node.left);
            if (known.type === "Literal") {
              const settles =
                node.operator === "||"
                  ? Boolean(known.value)
                  : node.operator === "&&"
                    ? !known.value
                    : known.value !== null;
              if (settles) {
                return left;
              }
              return left && expression(node.right, left);
            }
            return join(left, expression(node.right, left));
          }
          case "AssignmentExpression": {
            // the right side is evaluated before a destructuring target binds (its computed keys and defaults run after)
            if (node.left.type === "ObjectPattern" || node.left.type === "ArrayPattern") {
              const right = expression(node.right, state);
              return right && bindingDefaults(node.left, right);
            }
            // `a &&= b`, `a ||= b`, `a ??= b` run `b` only when `a` lets them: the skipped path keeps the state
            if (["&&=", "||=", "??="].includes(node.operator)) {
              const left = expression(node.left, state);
              return left && join(left, expression(node.right, left));
            }
            return children(node, state);
          }
          case "AwaitExpression":
            return awaited(node, unwrap(node.argument), state);
          case "CallExpression": {
            const handled = call(node, state);
            if (handled) {
              return handled.state;
            }
            // an ordinary call can throw (synchronously) where it stands: a catch can start from here
            const after = children(node, state);
            if (after) {
              note(after);
            }
            return after;
          }
          case "NewExpression": {
            // a constructor can throw where it stands, as a call can
            const built = children(node, state);
            if (built) {
              note(built);
            }
            return built;
          }
          case "MemberExpression":
            if (isAliasedVerb(node)) {
              report(node, "unsupported", {
                form: `\`${sourceCode.getText(node)}\` read without calling it`,
              });
            }
            return children(node, state);
          default:
            return children(node, state);
        }
      };

      /** The defaults of a destructuring pattern (`const {x = await helper(page)} = obj`) run after the initializer, or not at all. */
      /** What a class declaration evaluates when it runs: its superclass and its computed member names. */
      const classHeritage = (node, state) => {
        let current = node.superClass ? expression(node.superClass, state) : state;

        // computed member names are evaluated in order as the class is defined...
        for (const member of node.body.body) {
          if (current && member.computed && member.key) {
            current = expression(member.key, current);
          }
        }

        // ...and then the static fields and blocks run, in order
        for (const member of node.body.body) {
          if (current && member.type === "PropertyDefinition" && member.static && member.value) {
            current = expression(member.value, current);
          }
          if (current && member.type === "StaticBlock") {
            current = member.body.reduce(
              (inside, statementNode) => (inside ? statement(statementNode, inside) : inside),
              current,
            );
          }
        }
        return current;
      };

      const bindingDefaults = (pattern, state) => {
        switch (pattern.type) {
          case "AssignmentPattern": {
            // the default is evaluated before the pattern it fills is bound
            const defaulted = join(state, expression(pattern.right, state));
            return bindingDefaults(pattern.left, defaulted);
          }
          case "ObjectPattern":
            return pattern.properties.reduce((current, property) => {
              // a computed key is evaluated before the value it names is bound
              const keyed =
                current && property.type === "Property" && property.computed
                  ? expression(property.key, current)
                  : current;
              return keyed && bindingDefaults(property.type === "Property" ? property.value : property.argument, keyed);
            }, state);
          case "ArrayPattern":
            return pattern.elements.reduce(
              (current, element) => (current && element ? bindingDefaults(element, current) : current),
              state,
            );
          case "RestElement":
            return bindingDefaults(pattern.argument, state);
          case "MemberExpression":
            // `({x: slots[(await f(), "key")]} = …)`: the target's own expressions run when it is assigned
            return expression(pattern, state);
          default:
            return state;
        }
      };

      /** The value a `return` hands on: a branch of a conditional is returned as a composition is, not evaluated apart. */
      const returned = (argument, state) => {
        if (argument.type === "SequenceExpression") {
          const before = argument.expressions
            .slice(0, -1)
            .reduce((current, operand) => (current ? expression(operand, current) : current), state);
          return before && returned(unwrap(argument.expressions.at(-1)), before);
        }
        if (argument.type === "LogicalExpression") {
          // `a || b` returns `a` when it is a promise (an action or a composition): `b` never runs
          const first = unwrap(argument.left);
          if (first.type === "Literal") {
            const settles =
              argument.operator === "||"
                ? Boolean(first.value)
                : argument.operator === "&&"
                  ? !first.value
                  : first.value !== null;
            if (settles) {
              return expression(first, state);
            }
          }
          if (
            argument.operator !== "&&" &&
            first.type === "CallExpression" &&
            (actionOf(first) || compositionOf(first))
          ) {
            return returned(first, state);
          }
          // the right operand is what is returned when the left lets it through; the left is evaluated either way
          const left = expression(argument.left, state);
          return join(
            argument.operator === "&&" ? left : returned(unwrap(argument.left), state),
            returned(unwrap(argument.right), left),
          );
        }
        if (argument.type === "ConditionalExpression") {
          const tested = expression(argument.test, state);
          return join(returned(unwrap(argument.consequent), tested), returned(unwrap(argument.alternate), tested));
        }
        if (argument.type === "CallExpression") {
          const handled = call(argument, state, true);
          if (handled) {
            return handled.state;
          }
        }
        return expression(argument, state);
      };

      /**
       * What an `await` of `argument` does from `state`. A conditional or `&&` is awaited per branch: the await consumes
       * whichever branch runs, and a branch that is not an action or an observation is an unrelated await.
       */
      const awaited = (node, argument, state) => {
        if (argument.type === "SequenceExpression") {
          // the earlier operands run for their effects; the last one is the value awaited
          const before = argument.expressions
            .slice(0, -1)
            .reduce((current, operand) => (current ? expression(operand, current) : current), state);
          return before && awaited(node, unwrap(argument.expressions.at(-1)), before);
        }
        if (argument.type === "ConditionalExpression") {
          const tested = expression(argument.test, state);
          return join(
            awaited(node, unwrap(argument.consequent), tested),
            awaited(node, unwrap(argument.alternate), tested),
          );
        }
        if (argument.type === "LogicalExpression") {
          // `a || b` and `a ?? b` hand on `a` when it is set: then `a` is what the await consumes
          const left = expression(argument.left, state);
          const literal = unwrap(argument.left);
          if (argument.operator !== "&&" && literal.type === "Literal") {
            // a known left operand picks the one operand awaited: `false || x` is `x`, `"a" ?? x` is `"a"`
            const takesLeft = argument.operator === "||" ? Boolean(literal.value) : literal.value !== null;
            return takesLeft ? awaited(node, literal, state) : awaited(node, unwrap(argument.right), left);
          }
          if (argument.operator !== "&&") {
            // an action or a composition is a promise, which is always set: the right operand never runs
            const first = unwrap(argument.left);
            if (first.type === "CallExpression" && (actionOf(first) || compositionOf(first))) {
              return awaited(node, first, state);
            }
            return join(awaited(node, unwrap(argument.left), state), awaited(node, unwrap(argument.right), left));
          }
          // a known truthy guard always lets the right operand run: there is no skipped path to report
          const guard = unwrap(argument.left);
          const known = guard.type === "Literal" && Boolean(guard.value);

          // a known falsy guard never runs the right operand: only the skipped path exists
          if (guard.type === "Literal" && !guard.value) {
            return away(node, "the next awaited call", left);
          }
          return known
            ? awaited(node, unwrap(argument.right), left)
            : join(away(node, "the next awaited call", left), awaited(node, unwrap(argument.right), left));
        }
        if (argument.type === "CallExpression") {
          if (isObservation(argument)) {
            // `expect((await helper(page), panel))`: what the assertion is called on runs before it observes
            const evaluated = children(argument, state);
            return evaluated && observe(evaluated);
          }
          if (assertionOf(argument)) {
            // an awaited assertion that does not observe the page (`.toBe`) is still an await: a boundary after its operands
            const evaluated = children(argument, state);
            return evaluated && away(node, "the next awaited call", evaluated);
          }
          const handled = call(argument, state, true);
          if (handled) {
            return handled.state;
          }
        }
        return away(node, "the next awaited call", expression(argument, state));
      };

      /** A call that is an action or a composition: `{state}` after it, or null for any other call. */
      const call = (node, state, consumed = false) => {
        const composed = compositionOf(node);
        if (composed) {
          if (composed.accepted) {
            const { child, parent } = usedBy(node);
            // `consumed`: an enclosing await already chose this branch (`await (flag ? Promise.all([…]) : …)`)
            const awaited =
              consumed ||
              parent?.type === "AwaitExpression" ||
              parent?.type === "ReturnStatement" ||
              (parent?.type === "ArrowFunctionExpression" && parent.body === child);
            // what the waiters and the action evaluate (`(await findButton()).click()`) comes before the composition
            const elements = unwrap(node.arguments[0]).elements ?? [];
            const through = (list) =>
              list.reduce(
                (current, element) => (current && element ? children(unwrap(element), current) : current),
                state,
              );
            const evaluated = through(elements);
            const acted = evaluated && act({ ...composed.action, observed: awaited }, evaluated);

            // an optional action may not run, but the waiters before it always do
            const waiters = through(elements.filter((element) => !element || unwrap(element) !== composed.action.call));
            return { state: composed.action.optional ? join(waiters, acted) : acted };
          }

          // Reported once as the form; the actions in it are checked against what came before, then dropped.
          report(node, "unsupported", { form: `\`${sourceCode.getText(unwrap(node.callee))}\`` });
          return { state: without(children(node, state), composed.elements) };
        }
        const action = actionOf(node);
        if (!action) {
          return null;
        }
        const { parent } = usedBy(node);
        const chained =
          parent?.type === "MemberExpression" && ["then", "catch", "finally"].includes(parent.property?.name);
        if (chained) {
          report(node, "unsupported", { form: `\`.${parent.property.name}\`` });
        }
        if (action.unsupported) {
          report(node, "unsupported", { form: "A computed method name" });
        }

        // what the receiver evaluates (`(await findButton()).click()`) comes before the action
        const callee = unwrap(node.callee);
        const received = callee.type === "MemberExpression" ? expression(callee.object, state) : state;
        const evaluated = node.arguments.reduce(
          (current, argument) => (current ? expression(argument, current) : current),
          received,
        );
        // an observing call that nothing awaits (`button.clickTo(menu);`) observes nothing before the next line
        const { child: here, parent: holder } = usedBy(node);
        const awaitedHere =
          consumed ||
          holder?.type === "AwaitExpression" ||
          holder?.type === "ReturnStatement" ||
          (holder?.type === "ArrowFunctionExpression" && holder.body === here);
        const after = evaluated && act(awaitedHere ? action : { ...action, observed: false }, evaluated);

        // an optional call that does not run leaves everything as it was
        // the skipped path forks before the operands the optional call may never evaluate
        const result = action.optional ? join(received, after) : after;
        return { state: chained ? without(result, [node]) : result };
      };

      const loop = (node, state, labels) => {
        const frame = { loop: true, labels, breaks: [], continues: [] };
        frames.push(frame);
        let entry = state;
        if (node.type === "DoWhileStatement") {
          // the body runs first; a `break` leaves the loop without evaluating the test, and only normal exits and
          // `continue`s reach it
          let head = entry;
          let tested = null;
          const exits = [];
          for (let i = 0; i < MAX_ITERATIONS; i++) {
            frame.breaks = [];
            frame.continues = [];
            const out = join(statement(node.body, head), ...frame.continues);
            exits.push(...frame.breaks);
            tested = out ? expression(node.test, out) : null;
            const widened = join(head, tested);
            if (same(widened, head)) {
              break;
            }
            head = widened;
          }
          frames.pop();
          // `do … while (true)` leaves only through a `break`: the test never sends it on
          const alwaysAgain = unwrap(node.test).type === "Literal" && Boolean(unwrap(node.test).value);
          return join(alwaysAgain ? null : tested, ...exits);
        }
        if (node.type === "ForStatement" && node.init) {
          entry = node.init.type === "VariableDeclaration" ? statement(node.init, entry) : expression(node.init, entry);
        }
        if (node.type === "ForOfStatement" || node.type === "ForInStatement") {
          entry = expression(node.right, entry);

          // an expression target (`for (slots[key()] of list)`) is evaluated before the body; a declaration is not
          if (node.left.type !== "VariableDeclaration" && entry) {
            entry = expression(node.left, entry);
          }

          // `for await` awaits the iterator's `next()` on every turn, the first one included
          if (node.await && entry) {
            entry = away(node, "the next awaited call", entry);
          }
        }
        // a test that is the literal `false` never lets the body run
        const test = node.test && unwrap(node.test);
        if (test && test.type === "Literal" && !test.value && entry) {
          frames.pop();
          return expression(test, entry);
        }
        let head = entry;
        let tested = head;
        for (let i = 0; i < MAX_ITERATIONS; i++) {
          frame.breaks = [];
          frame.continues = [];
          tested = node.test ? expression(node.test, head) : head;
          const out = join(statement(node.body, tested), ...frame.continues);
          const updated = out && node.type === "ForStatement" && node.update ? expression(node.update, out) : out;
          const widened = join(head, updated);
          if (same(widened, head)) {
            break;
          }
          head = widened;
        }
        frames.pop();
        // `for (;;)` and `while (true)` leave only through a `break`
        const runsForever =
          (node.type === "ForStatement" && !node.test) ||
          (node.test && unwrap(node.test).type === "Literal" && Boolean(unwrap(node.test).value));
        return join(runsForever ? null : tested, ...frame.breaks);
      };

      const target = (node, kind) => {
        for (let i = frames.length - 1; i >= 0; i--) {
          const frame = frames[i];
          const unlabeled = kind === "continue" ? frame.loop : frame.loop || frame.switch;
          if (node.label ? frame.labels.includes(node.label.name) : unlabeled) {
            return frame;
          }
        }
        return null;
      };

      /** Whether a statement is a loop, under any number of labels. */
      const stackedOnLoop = (node) => {
        let inner = node;
        while (inner.type === "LabeledStatement") {
          inner = inner.body;
        }
        return LOOP.has(inner.type);
      };

      /** A statement executed from `state`; returns the state after it, or null when no path continues. */
      const statement = (node, state, labels = []) => {
        if (!state) {
          return null;
        }
        if (LOOP.has(node.type)) {
          return loop(node, state, labels);
        }
        switch (node.type) {
          case "BlockStatement":
          case "StaticBlock": {
            let current = state;
            for (const child of node.body) {
              current = statement(child, current);
              if (!current) {
                return null;
              }
            }
            return current;
          }
          case "ExpressionStatement":
            return expression(node.expression, state);
          case "ClassDeclaration":
            // `class A extends (await f(), Base) {}` evaluates its heritage when the declaration runs
            return classHeritage(node, state);
          case "VariableDeclaration":
            return node.declarations.reduce((current, declarator) => {
              const initialized = current && declarator.init ? expression(declarator.init, current) : current;
              return initialized && bindingDefaults(declarator.id, initialized);
            }, state);
          case "ReturnStatement": {
            let evaluated = node.argument ? returned(unwrap(node.argument), state) : state;
            // the `finally` blocks around it run before the function turns away, innermost first
            for (let i = finalizers.length - 1; i >= 0 && evaluated; i--) {
              const outer = finalizers.splice(i);
              evaluated = statement(outer[0].block, evaluated);
              finalizers.push(...outer);
            }
            if (evaluated) {
              // a bare return cannot throw into a catch: the state it turns away with is not one a catch can start from
              away(node, "returning", evaluated, Boolean(node.argument));
            }
            return null;
          }
          case "ThrowStatement": {
            // where an enclosing catch, or a finally that returns, starts from
            const thrown = node.argument ? expression(node.argument, state) : state;
            if (thrown) {
              note(thrown);
            }
            return null;
          }
          case "IfStatement": {
            const tested = expression(node.test, state);
            return join(
              statement(node.consequent, tested),
              node.alternate ? statement(node.alternate, tested) : tested,
            );
          }
          case "LabeledStatement": {
            // `outer: inner: while (…)`: the loop answers to every label stacked on it
            if (stackedOnLoop(node.body)) {
              return statement(node.body, state, [...labels, node.label.name]);
            }
            const frame = { labels: [...labels, node.label.name], breaks: [] };
            frames.push(frame);
            const out = statement(node.body, state);
            frames.pop();
            return join(out, ...frame.breaks);
          }
          case "BreakStatement":
          case "ContinueStatement": {
            const frame = target(node, node.type === "BreakStatement" ? "break" : "continue");
            // the `finally` blocks between the jump and what it leaves run first, innermost first
            const inside = frame ? frames.indexOf(frame) : -1;
            let jumped = state;
            for (let i = finalizers.length - 1; i >= 0 && jumped && inside >= 0; i--) {
              if (finalizers[i].depth <= inside) {
                break;
              }
              const outer = finalizers.splice(i);
              jumped = statement(outer[0].block, jumped);
              finalizers.push(...outer);
            }
            if (jumped) {
              frame?.[node.type === "BreakStatement" ? "breaks" : "continues"]?.push(jumped);
            }
            return null;
          }
          case "SwitchStatement": {
            const tested = expression(node.discriminant, state);
            const frame = { switch: true, labels, breaks: [] };
            frames.push(frame);
            let fall = null;
            // each case's expression is evaluated, in order, until one matches; falling through skips the next one
            let selecting = tested;
            // `default` is entered when every selector has been evaluated, wherever it is written
            let unmatched = tested;

            // a literal discriminant that equals a literal case always matches there: later selectors never run,
            // and `default` is not entered by selection
            const subject = unwrap(node.discriminant);
            const matchAt =
              subject.type === "Literal"
                ? node.cases.findIndex((branch) => {
                    const candidate = branch.test && unwrap(branch.test);
                    return candidate?.type === "Literal" && candidate.value === subject.value;
                  })
                : -1;
            node.cases.forEach((branch, index) => {
              if (branch.test && unmatched && (matchAt < 0 || index <= matchAt)) {
                unmatched = expression(branch.test, unmatched);
              }
            });
            for (const [index, branch] of node.cases.entries()) {
              if (branch.test && selecting && (matchAt < 0 || index <= matchAt)) {
                selecting = expression(branch.test, selecting);
              }
              // after a guaranteed match only a fall-through reaches a later case
              // (and a case whose literal differs from the literal subject is not entered by selection at all)
              const cannotMatch =
                subject.type === "Literal" &&
                branch.test &&
                unwrap(branch.test).type === "Literal" &&
                unwrap(branch.test).value !== subject.value;
              const selected = (matchAt >= 0 && index > matchAt) || cannotMatch ? null : selecting;
              let current = join(branch.test ? selected : matchAt >= 0 ? null : unmatched, fall);
              for (const child of branch.consequent) {
                current = statement(child, current);
              }
              fall = current;
            }
            frames.pop();
            return join(
              fall,
              ...frame.breaks,
              node.cases.some((branch) => !branch.test) || matchAt >= 0 ? null : unmatched,
            );
          }
          case "TryStatement": {
            const seen = [];
            collectors.push(seen);
            if (node.finalizer) {
              finalizers.push({ block: node.finalizer, depth: frames.length });
            }
            const tried = statement(node.block, state);
            collectors.pop();
            let caught = null;
            // a catch starts from where something threw (the states `seen` at each place that can throw), not from the
            // state the `try` ends in: a completed click is not what a rejected one leaves
            const catchEntry = node.handler ? join(state, ...seen) : null;
            const seenInCatch = [];
            // an empty `try` cannot throw: its catch is never entered
            if (node.handler && node.block.body.length > 0) {
              collectors.push(seenInCatch);
              // the binding's defaults (`catch ({x = await f()})`) run before the body
              const bound =
                node.handler.param && catchEntry ? bindingDefaults(node.handler.param, catchEntry) : catchEntry;
              caught = statement(node.handler.body, bound);
              collectors.pop();
            }
            if (node.finalizer) {
              finalizers.pop();
            }
            const entry = node.handler ? join(tried, caught) : tried;
            if (node.finalizer) {
              // A finally that returns swallows a throw, so the function goes on from what the throw left
              // pending: check it from those states too. One that only cleans up is checked from the normal
              // exit, since on a throw the function fails right after it.
              const thrown = node.handler ? join(catchEntry, ...seenInCatch) : join(state, ...seen);
              if (returnsIn(node.finalizer) && thrown) {
                statement(node.finalizer, thrown);
              }

              // with no normal exit, the finally's own actions are still checked
              const finished = statement(node.finalizer, entry ?? EMPTY);
              return entry ? finished : null;
            }
            return entry;
          }
          case "ExportNamedDeclaration":
            // `export const saved = await d.click()` runs its initializer; `export {a}` names a binding
            return node.declaration ? statement(node.declaration, state) : state;
          case "ExportDefaultDeclaration":
            if (node.declaration.type === "ClassDeclaration") {
              return classHeritage(node.declaration, state);
            }
            return /Declaration$/.test(node.declaration.type) ? state : expression(node.declaration, state);
          default:
            return state;
        }
      };

      const end = isExpression ? returned(unwrap(body), EMPTY) : statement(body, EMPTY);
      if (isExpression && end) {
        away(body, "returning", end);
      } else if (end) {
        for (const pending of end.values()) {
          if (!pending.reported) {
            report(pending.call, "away", { earlier: label(sourceCode, pending), what: "the function ends" });
          }
        }
      }
    };

    return {
      Program(node) {
        analyze({ type: "BlockStatement", body: node.body.filter((child) => !FUNCTION.has(child.type)) }, false);
      },
      ":function"(node) {
        analyze(node.body, node.body.type !== "BlockStatement");
      },
    };
  },
};
