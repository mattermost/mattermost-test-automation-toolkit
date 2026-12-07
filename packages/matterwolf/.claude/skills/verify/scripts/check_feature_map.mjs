#!/usr/bin/env node
// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

// Fails when FEATURE_MAP.md names a `testid X` or `css #X` that the Mattermost webapp source does not contain.
// usage: [FEATURE_MAP_REF=<ref>] check_feature_map.mjs <mattermost checkout> [FEATURE_MAP.md]
// Reads the map's pinned commit ("mattermost/mattermost@<sha>") or FEATURE_MAP_REF with git grep; the working tree is
// never read. `<placeholder>` locators are skipped. Exit 0 all found, 1 some missing, 2 usage or git error.
// ponytail: any quoted literal in non-test webapp source counts, so a common word ("about") can pass without being the
// real attribute; running the map's plans on the image is the check for that.

import {spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const [repo, mapArg, extra] = process.argv.slice(2);
if (!repo || mapArg === '' || extra) {
    console.error('usage: check_feature_map.mjs <mattermost checkout> [FEATURE_MAP.md]');
    process.exit(2);
}
const mapFile = mapArg ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'FEATURE_MAP.md');
let text;
try {
    text = readFileSync(mapFile, 'utf8');
} catch (err) {
    console.error(`cannot read ${mapFile}: ${err.message}`);
    process.exit(2);
}
const ref = process.env.FEATURE_MAP_REF || text.match(/mattermost\/mattermost@([0-9a-f]{7,40})/)?.[1];
if (!ref) {
    console.error(`no "mattermost/mattermost@<sha>" pin in ${mapFile}`);
    process.exit(2);
}

const values = new Set();
const body = text.slice(text.search(/^## /m) >>> 0); // sections only: the header prose names locator kinds
for (const [, kind, loc] of body.matchAll(/`(testid|css) ([^`]+)`/g)) {
    if (loc.includes('<')) {
        continue;
    }
    const v = kind === 'testid' ? loc : (loc.match(/^#([\w-]+)$/) ?? loc.match(/^\[id="([^"]+)"\]$/))?.[1];
    if (v) {
        values.add(v);
    }
}

// :(top) keeps paths root-relative even when <checkout> is a subdirectory; glob magic ignores $GIT_GLOB_PATHSPECS.
if (spawnSync('git', ['-C', repo, 'cat-file', '-e', `${ref}:webapp`]).status !== 0) {
    console.error(`${repo} has no webapp/ at ${ref} (not a mattermost checkout, or the pin is unknown)`);
    process.exit(2);
}
const missing = [];
for (const v of values) {
    const p = spawnSync('git', ['-C', repo, 'grep', '-qF', '-e', `'${v}'`, '-e', `"${v}"`, '-e', `\`${v}\``, ref, '--',
        ':(top)webapp', ...['**/*.test.*', '**/*.spec.*', '**/__snapshots__/**', '**/i18n/**'].map((g) => `:(top,exclude,glob)${g}`)],
        {encoding: 'utf8'});
    if (p.status === 1) {
        missing.push(v);
    } else if (p.status !== 0) {
        console.error(`git grep failed in ${repo} at ${ref}: ${(p.stderr || p.error?.message || '').trim()}`);
        process.exit(2);
    }
}
console.log(`${values.size - missing.length}/${values.size} locators found in webapp source at ${ref}`);
for (const v of missing) {
    console.log(`MISSING ${v}`);
}
process.exit(missing.length ? 1 : 0);
