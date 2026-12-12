// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import fs from "node:fs";

import { Imports, renameTypeReferences } from "./imports.ts";
import { docText, propKey, str } from "./names.ts";

import { cmp } from "../compare.ts";
import type { SurfaceReport } from "../report_types.ts";

/** What every generated file starts with, and where it imports the runtime from. */
export type Output = { header: string; runtime: string };

/**
 * `Api`: every request the client can send, each with its literal path and its response body type. A spec names one in
 * `settle(driver, {wait: Api.X})` or `waitForApi(page, Api.X)`; `defineApi` links each to the whole catalog, against
 * which a request is matched.
 */
export function emitApi(report: SurfaceReport, out: Output): string {
  const imp = new Imports("api", out.runtime);
  const lines = Object.keys(report.operations)
    .sort(cmp)
    .map((op) => {
      const o = report.operations[op];

      // the body names its imports as written: each type reference to one becomes the import's local name (an alias
      // when it clashes); literals and property names are left as they are
      const locals = new Map(Object.entries(o.imports ?? {}).map(([name, module]) => [name, imp.type(name, module)]));
      const body = locals.size ? renameTypeReferences(o.body ?? "unknown", locals) : (o.body ?? "unknown");
      return `    ${propKey(op)}: apiOp<${body}>()({op: ${str(op)}, method: ${str(o.method)}, path: ${str(o.path)}}),`;
    });
  imp.value("apiOp");
  imp.value("defineApi");
  const file = imp.finish(`/** The requests the webapp's client can send, by operation id. */
export const Api = defineApi({
${lines.join("\n")}
});`);
  return `${out.header}
${file.imports}

${file.body}
`;
}

/** The fixed sets keys are drawn from (`ChannelSettingsTab`): each a readonly array of its members, and the union type of them. */
export function emitSets(report: SurfaceReport, out: Output): string {
  const blocks = Object.keys(report.sets)
    .sort(cmp)
    .map((name) => {
      const members = report.sets[name];
      const example = members.length ? `: \`${docText(str(members[0]))}\`` : "";
      return `/** The members of ${name}, as testids write them. A spec passes the literal${example}. */
export const ${name} = [${members.map(str).join(", ")}] as const;
export type ${name} = (typeof ${name})[number];`;
    });
  return `${out.header}
${blocks.length ? blocks.join("\n\n") : "export {};"}
`;
}

type MsgNode = { leaf?: { id: string; text: string }; children: Map<string, MsgNode> };

/**
 * ICU argument names and their value types: `{name}`, `{n, plural, …}`, `{x, select, …}`. Read as ICU reads a message:
 * text with quoted runs (`'{'`, and `'#` in a plural branch), arguments, and the branches of plural and select, each
 * a message of its own that knows whether it is in a plural.
 */
export function messageParams(text: string): Map<string, string> {
  const out = new Map<string, string>();
  const note = (name: string, kind?: string) => {
    // any ICU argument name (`café` too): emitted as a quoted property key where it is not an identifier
    if (!name || /[\s{}#']/.test(name)) {
      return;
    }
    let t = "string | number";
    if (kind === "plural" || kind === "selectordinal" || kind === "number") {
      t = "number";
    } else if (kind === "select") {
      t = "string";
    } else if (kind === "date" || kind === "time") {
      t = "Date | number";
    }
    // one argument used as a number and as a date: the number is what both accept
    const earlier = out.get(name);
    if (earlier === "number" && t === "Date | number") {
      return;
    }
    if (!earlier || t !== "string | number") {
      out.set(name, t);
    }
  };
  let i = 0;

  /** At an apostrophe: past `''`, past a quoted run (`'{'`), or just the apostrophe, which is plain text. */
  const quote = (plural: boolean) => {
    const next = text[i + 1];
    if (next === "'") {
      i += 2;
    } else if (next === "{" || next === "}" || (plural && next === "#")) {
      // the quote ends at the first apostrophe that is not half of a doubled one
      i++;
      while (i < text.length) {
        if (text[i] === "'") {
          if (text[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          return;
        }
        i++;
      }
    } else {
      i++;
    }
  };
  const until = (stops: string) => {
    const start = i;
    while (i < text.length && !stops.includes(text[i])) {
      i++;
    }
    return text.slice(start, i).trim();
  };
  const message = (plural: boolean, nested: boolean) => {
    while (i < text.length) {
      if (text[i] === "'") {
        quote(plural);
      } else if (text[i] === "}" && nested) {
        return;
      } else if (text[i] === "{") {
        i++;
        argument();
      } else {
        i++;
      }
    }
  };
  const argument = () => {
    const name = until(",}");
    if (text[i] !== ",") {
      note(name);
      i++;
      return;
    }
    i++;
    const kind = until(",}");
    note(name, kind);
    if (text[i] !== ",") {
      i++;
      return;
    }
    i++;
    if (kind === "plural" || kind === "selectordinal" || kind === "select") {
      // `selector {message}` branches; only the messages hold more arguments
      while (i < text.length && text[i] !== "}") {
        if (text[i] === "{") {
          i++;
          message(kind !== "select", true);
          i++;
        } else {
          i++;
        }
      }
      i++;
      return;
    }
    // a number, date or time style: skipped to the closing brace
    for (let depth = 1; i < text.length && depth > 0;) {
      if (text[i] === "'") {
        quote(false);
        continue;
      }
      depth += text[i] === "{" ? 1 : text[i] === "}" ? -1 : 0;
      i++;
    }
  };
  message(false, false);
  return out;
}

/** `Msg`: the i18n catalog as a nested object (`Msg.api.channel.join_channel.post_and_forget`). */
export function emitMsg(catalogPath: string, out: Output, error: (at: string, message: string) => void): string {
  const catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8")) as Record<
    string,
    string | { defaultMessage: string }
  >;
  if (typeof catalog !== "object" || catalog === null || Array.isArray(catalog)) {
    error(catalogPath, "The message catalogue must be a JSON object of message ids to messages.");
    return "";
  }
  for (const [id, entry] of Object.entries(catalog)) {
    const defaultMessage = typeof entry === "object" && entry !== null ? entry.defaultMessage : undefined;
    if (typeof entry !== "string" && typeof defaultMessage !== "string") {
      error(catalogPath, `The message "${id}" is neither a string nor an object with a string defaultMessage.`);
      return "";
    }
  }
  const root: MsgNode = { children: new Map() };
  for (const id of Object.keys(catalog).sort()) {
    const entry = catalog[id];
    const text = typeof entry === "string" ? entry : entry.defaultMessage;
    let n = root;
    for (const w of id.split(".")) {
      let c = n.children.get(w);
      if (!c) {
        c = { children: new Map() };
        n.children.set(w, c);
      }
      n = c;
    }
    n.leaf = { id, text };
  }
  const render = (n: MsgNode, indent: string): string => {
    const lines: string[] = [];
    for (const [k, c] of [...n.children.entries()].sort((a, b) => cmp(a[0], b[0]))) {
      if (c.leaf && c.children.has("_")) {
        error(
          catalogPath,
          `The message "${c.leaf.id}" is also a prefix of other ids, so it goes under "_", where the id "${c.leaf.id}._" already is.`,
        );
      }
      if (c.leaf && !c.children.size) {
        lines.push(`${indent}${propKey(k)}: ${leaf(c.leaf)},`);
        continue;
      }
      const inner = [...(c.leaf ? [`${indent}    _: ${leaf(c.leaf)},`] : []), render(c, indent + "    ")]
        .filter(Boolean)
        .join("\n");
      lines.push(`${indent}${propKey(k)}: {\n${inner}\n${indent}},`);
    }
    return lines.join("\n");
  };
  const leaf = (l: { id: string; text: string }) => {
    const params = messageParams(l.text);
    const p = params.size ? `<{${[...params.entries()].map(([k, t]) => `${propKey(k)}: ${t}`).join("; ")}}>` : "";
    return `msg${p}(${JSON.stringify(l.id)}, ${JSON.stringify(l.text)})`;
  };
  return `${out.header}
import {msg} from ${str(out.runtime)};

/**
 * The webapp's i18n catalog (en.json), so tests format what the UI renders instead of retyping English. A message
 * whose id is also a prefix of other ids is under \`_\`.
 */
export const Msg = {
${render(root, "    ")}
} as const;
`;
}
