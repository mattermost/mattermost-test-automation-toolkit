// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

// Emits a standalone @playwright/test spec from a passing /verify plan so it can rerun in CI without a model.

import {
    ACTION_TIMEOUT_MS,
    API_TIMEOUT_MS,
    DEFAULT_SETTLE_MS,
    MAX_BODY_BYTES,
    QUIET_MS,
    SERVER_PATH_RE,
    apiLogin,
    attachPageGuards,
    expandBody,
    expandPath,
    landingPageSeen,
    locatorCall,
    matchesAny,
    normApi,
    originOf,
    readJsonPath,
    sendApiRequest,
    startOriginGuard,
    subset,
    waitSettle,
} from './verify_ui.mjs';

function locatorCode(loc) {
    const [method, args] = locatorCall(loc);
    return `page.${method}(${args.map((a) => JSON.stringify(a)).join(', ')})`;
}

const one = (loc) => (loc.nth === undefined ? locatorCode(loc) : `${locatorCode(loc)}.nth(${Number(loc.nth)})`);

function typedFn(fn, ...replacements) {
    let src = fn.toString();
    for (const [from, to] of replacements) {
        const next = src.replace(from, to);
        if (next === src) {
            throw new Error(`${fn.name}() changed; update typedFn()`);
        }
        src = next;
    }
    return src;
}

export function freeze(plan, base, allowOrigins = [], authed = false) {
    const q = JSON.stringify;
    const lines = [];
    const emittedSteps = (plan.steps ?? []).filter((s) => !('snapshot' in s));
    const domSteps = emittedSteps.filter((s) => !('capture' in s)).length;
    const targetDrags = emittedSteps.filter((s) => 'drag' in s && s.drag.to).length;
    const captureSteps = emittedSteps.filter((s) => 'capture' in s).length;
    const domExpects = plan.expect.filter((e) => !('api' in e)).length;
    const apiExpects = plan.expect.filter((e) => 'api' in e).length;
    const frozenSimple = {
        click: (s) => `${one(s.click)}.click()`,
        fill: (s) => `${one(s.fill)}.fill(${q(s.value)})`,
        press: (s) => (s.on ? `${one(s.on)}.press(${q(s.press)})` : `page.keyboard.press(${q(s.press)})`),
        select: (s) => `${one(s.select)}.selectOption(${q(s.value)})`,
        check: (s) => `${one(s.check)}.check()`,
        wait_for: (s) => `${one(s.wait_for)}.waitFor({state: 'visible'})`,
        mouse_up: () => 'page.mouse.up()',
    };
    for (const s of plan.steps ?? []) {
        const simpleKey = Object.keys(frozenSimple).find((k) => k in s);
        if ('goto' in s) {
            lines.push(`await page.goto(new URL(expandPath(${q(s.goto)}, BASE_ORIGIN, vars, false), BASE).toString(), {waitUntil: 'domcontentloaded'});`);
        } else if ('type' in s) {
            lines.push(`await ${one(s.type)}.fill('');`,
                `await ${one(s.type)}.pressSequentially(${q(s.value)}, {delay: ${Number(s.delay ?? 0)}});`);
        } else if ('reload' in s) {
            lines.push("await page.reload({waitUntil: 'domcontentloaded'});");
        } else if (simpleKey) {
            lines.push(`await ${frozenSimple[simpleKey](s)};`);
        } else if ('drag' in s) {
            const d = s.drag;
            lines.push('{',
                `  const src = await ${one(d.from)}.boundingBox();`,
                "  expect(src, 'drag source has bounding box').not.toBeNull();",
                '  const sx = src!.x + src!.width / 2, sy = src!.y + src!.height / 2;');
            if (d.to) {
                lines.push(`  const dst = await ${one(d.to)}.boundingBox();`,
                    "  expect(dst, 'drag target has bounding box').not.toBeNull();",
                    '  const tx = dst!.x + dst!.width / 2, ty = dst!.y + dst!.height / 2;');
            } else {
                lines.push(`  const tx = sx + ${Number(d.dx ?? 0)}, ty = sy + ${Number(d.dy ?? 0)};`);
            }
            lines.push('  await page.mouse.move(sx, sy);',
                '  await page.mouse.down();',
                '  await page.mouse.move(tx, ty, {steps: 5});');
            if (d.release !== false) {
                lines.push('  await page.mouse.up();');
            }
            lines.push('}');
        } else if ('capture' in s) {
            const rawApi = normApi(s.capture.api);
            const method = (rawApi.method ?? 'GET').toUpperCase();
            const bodyArg = 'body' in rawApi ? `, expandBody(JSON.parse(${q(q(rawApi.body))}), vars)` : '';
            lines.push('{', `  const res = await sendApiRequest(context, BASE, ${q(method)}, expandPath(${q(rawApi.path)}, BASE_ORIGIN, vars, true), ${bodyArg ? bodyArg.slice(2) : 'undefined'}, AUTHED ? process.env : {}, MAX_BODY_BYTES, API_TIMEOUT);`);
            lines.push("  expect(res.status(), 'no server error').toBeLessThan(500);");
            const saveEntries = Object.entries(s.capture.save ?? {});
            if (saveEntries.length > 0) {
                lines.push('  const data: unknown = await res.json();');
                for (const [k, dotPath] of saveEntries) {
                    lines.push(`  { const v = readJsonPath(data, ${q(dotPath)}); expect(v !== undefined && v !== null && typeof v !== 'object', ${q(`capture.save.${k}`)}).toBe(true); vars[${q(k)}] = String(v); }`);
                }
            }
            lines.push('}');
            continue;
        } else {
            continue;
        }
        if (!s._fast) {
            lines.push('await settle();');
        }
    }
    for (const e of plan.expect) {
        if (e.visible) {
            lines.push(`await expect(${one(e.visible)}).toBeVisible({timeout: TIMEOUT});`);
        } else if (e.text) {
            lines.push(`await expect.poll(() => ${one(e.text)}.innerText(), {timeout: TIMEOUT}).toContain(${q(e.contains)});`);
        } else if (e.count) {
            const hasMax = 'max' in e;
            if (hasMax) {
                lines.push('await settle();');
            }
            if (hasMax && 'min' in e) {
                lines.push(`await expect.poll(async () => { const n = await ${locatorCode(e.count)}.count(); return n >= ${Number(e.min)} && n <= ${Number(e.max)}; }, {timeout: TIMEOUT}).toBe(true);`);
            } else if (!hasMax || 'min' in e) {
                lines.push(`await expect.poll(() => ${locatorCode(e.count)}.count(), {timeout: TIMEOUT}).toBeGreaterThanOrEqual(${Number(e.min ?? 1)});`);
            } else {
                lines.push(`await expect.poll(() => ${locatorCode(e.count)}.count(), {timeout: TIMEOUT}).toBeLessThanOrEqual(${Number(e.max)});`);
            }
        } else {
            const method = (e.api.method ?? 'GET').toUpperCase();
            const bodyArg = 'body' in e.api ? `expandBody(JSON.parse(${q(q(e.api.body))}), vars)` : 'undefined';
            lines.push('{', `  const res = await sendApiRequest(context, BASE, ${q(method)}, expandPath(${q(e.api.path)}, BASE_ORIGIN, vars, true), ${bodyArg}, AUTHED ? process.env : {}, MAX_BODY_BYTES, API_TIMEOUT);`,
                "  expect(res.status(), 'no server error').toBeLessThan(500);",
                `  expect(res.status()).toBe(${Number(e.api.status ?? 200)});`);
            if (e.api.json_has || e.api.json_lacks) {
                lines.push('  const body: unknown = await res.json();');
            }
            if (e.api.json_has) {
                lines.push(`  expect(subset(expandBody(JSON.parse(${q(q(e.api.json_has))}), vars), body, ${Array.isArray(e.api.json_has)})).toBe(true);`);
            }
            if (e.api.json_lacks) {
                lines.push(`  expect(matchesAny(expandBody(JSON.parse(${q(q(e.api.json_lacks))}), vars), body)).toBe(false);`);
            }
            lines.push('}');
        }
    }
    const needsBrowser = (plan.steps ?? []).some((s) => !('capture' in s)) || plan.expect.some((e) => !e.api);
    if (needsBrowser) {
        lines.push('await settle(); // late events count too');
    }
    const needsLogin = plan.login || authed;
    const login = needsLogin ? `
  expect(Boolean(process.env.VERIFY_TOKEN || (process.env.VERIFY_USER && process.env.VERIFY_PASSWORD)),
    'set VERIFY_TOKEN or VERIFY_USER + VERIFY_PASSWORD').toBe(true);
  const host = new URL(BASE).hostname;
  const sameHost = [...ALLOWED].filter((o) => o !== BASE_ORIGIN && new URL(o).hostname === host);
  expect(Boolean(process.env.VERIFY_TOKEN) || sameHost.length === 0,
    \`allowed origins \${sameHost.join(', ')} share the host of \${BASE}; with password login the session cookie would be sent there\`).toBe(true);
  await apiLogin(context, BASE, process.env);` : '';
    const loginFn = needsLogin ? `
const apiLogin: (context: BrowserContext, base: string, env: NodeJS.ProcessEnv) => Promise<string> = ${apiLogin.toString()};
` : '';
    const metaLines = [
        ...(plan.covers?.length ? [`// covers: ${plan.covers.join(', ')}`] : []),
        ...(plan.verified_at ? [`// verified-at: ${plan.verified_at}`] : []),
    ];
    const metaBlock = metaLines.length ? `${metaLines.join('\n')}\n` : '';
    const sharedHelpers = `${typedFn(subset, ['function subset(want, got, contains = false) {', 'function subset(want: any, got: any, contains = false): boolean {'], ['const take = (i, seen) => {', 'const take = (i: number, seen: boolean[]): boolean => {'])}
${typedFn(matchesAny, ['function matchesAny(want, got) {', 'function matchesAny(want: any, got: any): boolean {'])}
const sendApiRequest: (reqHost: BrowserContext, base: string, method: string, apiPath: string, body: unknown, env: NodeJS.ProcessEnv, maxBytes: number, timeoutMs: number) => Promise<APIResponse> = ${typedFn(sendApiRequest, ["const headers = {'X-Requested-With': 'XMLHttpRequest'};", "const headers: Record<string, string> = {'X-Requested-With': 'XMLHttpRequest'};"])};
const readJsonPath: (obj: unknown, dotPath: string) => unknown = ${typedFn(readJsonPath, ['cur = cur[seg];', 'cur = (cur as Record<string, unknown>)[seg];'])};
const expandPath: (raw: string, origin: string, vars: Record<string, string>, mustBeApi: boolean) => string = ${expandPath.toString()};
${typedFn(expandBody, ['function expandBody(val, vars) {', 'function expandBody(val: unknown, vars: Record<string, string>): unknown {'], ['Object.entries(val)', 'Object.entries(val as Record<string, unknown>)'])}${loginFn}`;
    if (!needsBrowser) {
        return `// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

// Frozen by verify_ui.mjs from a passing plan, with the same oracle. Set VERIFY_REPLAY_BASE_URL to retarget.
${metaBlock}import {expect, request, test, type APIRequestContext, type APIResponse, type BrowserContext} from '@playwright/test';

const BASE = process.env.VERIFY_REPLAY_BASE_URL || ${q(base)};
const BASE_ORIGIN = new URL(BASE).origin;
const AUTHED = ${needsLogin ? 'true' : 'false'};
const ALLOWED = new Set([BASE_ORIGIN, ...${q(allowOrigins)}.map((o: string) => new URL(o).origin)]);
const API_TIMEOUT = ${API_TIMEOUT_MS};
const MAX_BODY_BYTES = ${MAX_BODY_BYTES};

${sharedHelpers}
let apiCtx: APIRequestContext | undefined;
test.afterEach(async () => {
  try {
    await apiCtx?.dispose();
  } finally {
    apiCtx = undefined;
  }
});

test(${q(plan.name ?? 'frozen /verify plan')}, async () => {
  test.setTimeout(60000 + ${captureSteps + apiExpects} * API_TIMEOUT);
  const vars: Record<string, string> = {};
  apiCtx = await request.newContext();
  const context = {request: apiCtx, storageState: () => apiCtx!.storageState()} as unknown as BrowserContext;${login}
${lines.map((l) => `  ${l}`).join('\n')}
});
`;
    }
    return `// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

// Frozen by verify_ui.mjs from a passing plan, with the same oracle. Set VERIFY_REPLAY_BASE_URL to retarget.
${metaBlock}import {chromium, expect, test, type APIResponse, type Browser, type BrowserContext, type Page, type Request} from '@playwright/test';
import * as http from 'node:http';
import * as net from 'node:net';

const BASE = process.env.VERIFY_REPLAY_BASE_URL || ${q(base)};
const BASE_ORIGIN = new URL(BASE).origin;
const AUTHED = ${needsLogin ? 'true' : 'false'};
const ALLOWED = new Set([BASE_ORIGIN, ...${q(allowOrigins)}.map((o: string) => new URL(o).origin)]);
const SETTLE_MS = Number(process.env.VERIFY_SETTLE_MS ?? ${DEFAULT_SETTLE_MS});
const QUIET_MS = ${QUIET_MS};
const TIMEOUT = ${ACTION_TIMEOUT_MS};
const API_TIMEOUT = ${API_TIMEOUT_MS};
const MAX_BODY_BYTES = ${MAX_BODY_BYTES};
const SERVER_PATH_RE = ${SERVER_PATH_RE};

const originOf: (url: string) => string | null = ${originOf.toString()};
${sharedHelpers}
const startOriginGuard: (httpMod: typeof http, netMod: typeof net, allowed: Set<string>, onBlocked: (origin: string) => void) =>
  Promise<{port: number, close: () => void}> = ${typedFn(startOriginGuard, ['const strip = (h) => {', 'const strip = (h: Record<string, string | string[] | undefined>) => {'])};
const attachPageGuards: (context: BrowserContext, page: Page, allowedSet: Set<string>, originOfFn: (url: string) => string | null, timeoutMs: number, problems: string[], soft: string[], onBlocked: (origin: string) => void, diagnostics: string[] | null) => Promise<{inflight: Set<Request>; lastAt: () => number}> = ${typedFn(attachPageGuards, ['const inflight = new Set();', 'const inflight = new Set<Request>();'], ['const navFrames = new Map();', 'const navFrames = new Map<ReturnType<Page["mainFrame"]>, Set<Request>>();'], ['const frameOf = (r) => {', 'const frameOf = (r: Request) => {'], ['const done = (r) => {', 'const done = (r: Request) => {'])};
const waitSettle: (page: Page, inflight: Set<Request>, lastAt: () => number, limit: number, quietMs: number) => Promise<string | null> = ${waitSettle.toString()};

let browser: Browser | undefined;
let guard: {port: number, close: () => void} | undefined;
test.afterEach(async () => {
  try {
    await browser?.close();
  } finally {
    guard?.close();
    browser = undefined;
    guard = undefined;
  }
});

test(${q(plan.name ?? 'frozen /verify plan')}, async () => {
  expect(Number.isFinite(SETTLE_MS) && SETTLE_MS > 0, 'VERIFY_SETTLE_MS must be a positive number').toBe(true);
  test.setTimeout(60000 + ${domSteps} * (TIMEOUT + SETTLE_MS) + ${captureSteps} * API_TIMEOUT + ${domExpects + targetDrags} * TIMEOUT + ${apiExpects} * API_TIMEOUT + SETTLE_MS);
  const vars: Record<string, string> = {};
  guard = await startOriginGuard(http, net, ALLOWED, () => {});
  browser = await chromium.launch({args: [\`--proxy-server=http://127.0.0.1:\${guard.port}\`, '--proxy-bypass-list=<-loopback>']});
  const context = await browser.newContext({viewport: ${plan.viewport ? q(plan.viewport) : '{width: 1280, height: 800}'}});
  await context.addInitScript(${landingPageSeen.toString().replace('(origin)', '(origin: string)')}, BASE_ORIGIN);
  const page = await context.newPage();
  const problems: string[] = [];
  const tracker = await attachPageGuards(context, page, ALLOWED, originOf, TIMEOUT, problems, problems, () => {}, null);
  const settle = async () => {
    const late = await waitSettle(page, tracker.inflight, tracker.lastAt, SETTLE_MS, QUIET_MS);
    expect(tracker.inflight.size, late ?? 'requests still in flight at the settle deadline').toBe(0);
    const origin = originOf(page.url());
    expect(!page.url().startsWith('chrome-error:') && (origin === null || ALLOWED.has(origin)),
      \`the page left the allowed origins: \${page.url()}\`).toBe(true);
    expect(problems).toEqual([]);
  };${login}
${lines.map((l) => `  ${l}`).join('\n')}
});
`;
}
