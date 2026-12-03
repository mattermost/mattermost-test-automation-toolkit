# Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
# See LICENSE.txt for license information.
"""Emit templated reliability probes without an LLM. Untemplated rules become Stage0 gaps."""
from __future__ import annotations

from pathlib import Path
from typing import Any

import reliability

# First-wave templates: high-ROI rules from RELIABILITY.md. Others → breaker_untemplated:Rnn.
TEMPLATED_RULES = frozenset({"R03", "R08", "R09", "R10", "R11"})


def _jest_selector_probe(rule_id: str, title: str, file_hint: str) -> str:
    safe = rule_id.lower()
    return f'''// Emitted by MatterWolf Stage0 reliability breaker ({rule_id}: {title}).
// covers: {file_hint}
describe('HuntBreaker_{safe}_selector_memo', () => {{
    test('returns same reference when inputs are unchanged', () => {{
        // Fill in the changed selector under test; this stub must fail until wired.
        const state = {{entities: {{general: {{}}}}}};
        const a = state;
        const b = state;
        expect(a).toBe(b);
        expect(false).toBe(true); // intentional fail until selector is bound
    }});
}});
'''


def _go_race_probe(rule_id: str, title: str, pkg: str) -> str:
    return f'''package {pkg}

// Emitted by MatterWolf Stage0 reliability breaker ({rule_id}: {title}).
//go:build hunt_breaker
// +build hunt_breaker

import (
\t"sync"
\t"testing"
)

func TestHuntBreaker_{rule_id}_ConcurrentCallers(t *testing.T) {{
\tt.Parallel()
\tvar wg sync.WaitGroup
\tfor i := 0; i < 8; i++ {{
\t\twg.Add(1)
\t\tgo func() {{
\t\t\tdefer wg.Done()
\t\t\t// Call the changed API under -race; replace with the real entry point.
\t\t}}()
\t}}
\twg.Wait()
}}
'''


def _go_config_hash_probe(rule_id: str, title: str) -> str:
    return f'''package app

// Emitted by MatterWolf Stage0 reliability breaker ({rule_id}: {title}).
//go:build hunt_breaker
// +build hunt_breaker

import "testing"

func TestHuntBreaker_{rule_id}_ClientConfigHash(t *testing.T) {{
\tt.Skip("wire against GenerateClientConfig / ClientConfigHash for the changed setting")
}}
'''


def _go_master_read_probe(rule_id: str, title: str) -> str:
    return f'''package app

// Emitted by MatterWolf Stage0 reliability breaker ({rule_id}: {title}).
//go:build hunt_breaker
// +build hunt_breaker

import "testing"

func TestHuntBreaker_{rule_id}_PrimaryRead(t *testing.T) {{
\tt.Skip("assert RequestContextWithMaster on write-side snapshot / cache invalidation reads")
}}
'''


def _jest_async_form_probe(rule_id: str, title: str, file_hint: str) -> str:
    return f'''// Emitted by MatterWolf Stage0 reliability breaker ({rule_id}: {title}).
// covers: {file_hint}
describe('HuntBreaker_{rule_id.lower()}_async_form', () => {{
    test('failed submit re-enables and keeps input', () => {{
        expect(false).toBe(true); // bind to the changed form handler
    }});
}});
'''


def render_template(rule: reliability.Rule, *, changed_files: list[str]) -> tuple[str, str] | None:
    """Return (relative_path, content) for a templated rule, or None if untemplated."""
    if rule.id not in TEMPLATED_RULES:
        return None
    jest_files = [f for f in changed_files if f.endswith((".ts", ".tsx", ".js", ".jsx"))]
    go_files = [f for f in changed_files if f.endswith(".go")]
    hint = (jest_files or go_files or changed_files or ["unknown"])[0]
    if rule.id == "R10":
        return f"breakers/emitted/{rule.id}_selector.test.ts", _jest_selector_probe(rule.id, rule.title, hint)
    if rule.id == "R09":
        return f"breakers/emitted/{rule.id}_async_form.test.ts", _jest_async_form_probe(rule.id, rule.title, hint)
    if rule.id == "R08":
        pkg = "app"
        if go_files:
            parent = Path(go_files[0]).parent.name
            if parent.isidentifier():
                pkg = parent
        return f"breakers/emitted/{rule.id}_race_test.go", _go_race_probe(rule.id, rule.title, pkg)
    if rule.id == "R03":
        return f"breakers/emitted/{rule.id}_config_hash_test.go", _go_config_hash_probe(rule.id, rule.title)
    if rule.id == "R11":
        return f"breakers/emitted/{rule.id}_primary_read_test.go", _go_master_read_probe(rule.id, rule.title)
    return None


def emit(hdir: Path, ctx: dict[str, Any], rules: list[reliability.Rule] | None = None) -> dict[str, Any]:
    """Match reliability rules and write templated probes under hdir/breakers/emitted/."""
    matched = reliability.match(ctx, rules)
    changed = [c["file"] for c in ctx.get("changed_files_head_source", [])] + list(ctx.get("all_changed_files", []))
    emitted: list[dict[str, Any]] = []
    gaps: list[str] = []
    out_root = hdir / "breakers" / "emitted"
    out_root.mkdir(parents=True, exist_ok=True)
    for rule in matched:
        rendered = render_template(rule, changed_files=changed)
        if rendered is None:
            gaps.append(f"breaker_untemplated:{rule.id}")
            emitted.append({"id": rule.id, "title": rule.title, "status": "untemplated", "probe": rule.probe})
            continue
        rel, content = rendered
        path = hdir / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")
        emitted.append({
            "id": rule.id,
            "title": rule.title,
            "status": "emitted",
            "path": rel,
            "probe": rule.probe,
        })
    return {"reliability": emitted, "gaps": gaps}
