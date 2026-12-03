# Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
# See LICENSE.txt for license information.
"""Mechanical S1 sibling-guard and S3 differential stubs from ctx.json (no LLM)."""
from __future__ import annotations

import re
from pathlib import Path
from typing import Any

_GO_FUNC = re.compile(r"^func\s+(\w+)")
_JS_EXPORT = re.compile(r"(?:export\s+)?(?:async\s+)?function\s+(\w+)|(?:export\s+const\s+(\w+)\s*=)")


def _iter_code_blocks(ctx: dict[str, Any], *keys: str) -> list[dict[str, Any]]:
    blocks: list[Any] = []
    for k in keys:
        v = ctx.get(k)
        if isinstance(v, list):
            blocks.extend(v)
        elif isinstance(v, dict):
            blocks.append(v)
    return [b for b in blocks if b is not None]


def _neighbour_names(ctx: dict[str, Any]) -> list[dict[str, str]]:
    out: list[dict[str, str]] = []
    for block in _iter_code_blocks(ctx, "neighbors_same_file", "neighbour_functions", "neighbours"):
        if isinstance(block, dict):
            file = str(block.get("file") or block.get("path") or "")
            text = str(block.get("text") or block.get("content") or block.get("snippet")
                       or block.get("source") or "")
            for line in text.splitlines():
                m = _GO_FUNC.match(line.strip()) or _JS_EXPORT.search(line)
                if not m:
                    continue
                name = next(g for g in m.groups() if g)
                out.append({"file": file, "name": name, "kind": "neighbour"})
        elif isinstance(block, str):
            out.append({"file": "", "name": block, "kind": "neighbour"})
    return out


def _changed_symbols(ctx: dict[str, Any]) -> list[dict[str, str]]:
    out: list[dict[str, str]] = []
    for c in ctx.get("changed_files_head_source") or []:
        if not isinstance(c, dict):
            continue
        file = str(c.get("file") or "")
        text = str(c.get("source") or c.get("head") or c.get("content") or "")
        for line in text.splitlines():
            s = line[1:] if line[:1] in "+-" else line
            m = _GO_FUNC.match(s.strip()) or _JS_EXPORT.search(s)
            if m:
                name = next(g for g in m.groups() if g)
                out.append({"file": file, "name": name, "kind": "changed"})
    if not out:
        for c in ctx.get("changed_files_head_source") or []:
            if isinstance(c, dict) and c.get("file"):
                out.append({"file": str(c["file"]), "name": Path(str(c["file"])).stem, "kind": "changed"})
    return out


def _go_s1(changed: dict[str, str], neighbour: dict[str, str]) -> str:
    return f'''package huntbreaker

// Stage0 S1 sibling-guard stub: neighbour {neighbour.get("name")} vs changed {changed.get("name")}
//go:build hunt_breaker
// +build hunt_breaker

import "testing"

func TestHuntBreaker_S1_{changed.get("name", "X")}_AppliesNeighbourGuard(t *testing.T) {{
\tt.Skip("assert the guard used by {neighbour.get("file")}:{neighbour.get("name")} also wraps {changed.get("file")}:{changed.get("name")}")
}}
'''


def _jest_s3(changed: dict[str, str]) -> str:
    name = changed.get("name") or "symbol"
    return f'''// Stage0 S3 differential stub for {changed.get("file")}:{name}
describe('HuntBreaker_S3_{name}_matches_base_on_unchanged_inputs', () => {{
    test('unchanged-line inputs match merge-base behaviour', () => {{
        expect(false).toBe(true); // bind inputs that reach no changed line
    }});
}});
'''


def emit(hdir: Path, ctx: dict[str, Any]) -> dict[str, Any]:
    """Write up to a few S1/S3 stub files from neighbour + changed symbols in ctx."""
    neighbours = _neighbour_names(ctx)
    changed = _changed_symbols(ctx)
    emitted: list[dict[str, Any]] = []
    out_dir = hdir / "breakers" / "emitted"
    out_dir.mkdir(parents=True, exist_ok=True)
    # Pair first changed Go/TS symbol with first neighbour for S1.
    go_changed = [c for c in changed if str(c.get("file", "")).endswith(".go")]
    jest_changed = [c for c in changed if str(c.get("file", "")).endswith((".ts", ".tsx", ".js", ".jsx"))]
    if go_changed and neighbours:
        c0, n0 = go_changed[0], neighbours[0]
        rel = f"breakers/emitted/S1_{c0['name']}_guard_test.go"
        (hdir / rel).write_text(_go_s1(c0, n0), encoding="utf-8")
        emitted.append({"strategy": "S1", "path": rel, "changed": c0, "neighbour": n0, "status": "emitted"})
    if jest_changed:
        c0 = jest_changed[0]
        rel = f"breakers/emitted/S3_{c0['name']}_diff.test.ts"
        (hdir / rel).write_text(_jest_s3(c0), encoding="utf-8")
        emitted.append({"strategy": "S3", "path": rel, "changed": c0, "status": "emitted"})
    elif go_changed and not neighbours:
        c0 = go_changed[0]
        rel = f"breakers/emitted/S3_{c0['name']}_diff_test.go"
        content = f'''package huntbreaker
//go:build hunt_breaker
// +build hunt_breaker
import "testing"
func TestHuntBreaker_S3_{c0["name"]}_MatchesBase(t *testing.T) {{
\tt.Skip("differential: inputs that hit no changed line must match merge-base")
}}
'''
        (hdir / rel).write_text(content, encoding="utf-8")
        emitted.append({"strategy": "S3", "path": rel, "changed": c0, "status": "emitted"})
    return {"sibling_differential": emitted}
