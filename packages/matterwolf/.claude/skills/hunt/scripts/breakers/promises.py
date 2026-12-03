# Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
# See LICENSE.txt for license information.
"""Heuristic (model-free) extraction of PR promise bullets for Mode B / triage."""
from __future__ import annotations

import re
from typing import Any

_BULLET = re.compile(r"^\s*(?:[-*]|\d+[.)])\s+(\S.*\S)\s*$")
_HEADING = re.compile(r"^\s{0,3}#{1,6}\s+")
# Skip boilerplate Mattermost PR template noise.
_SKIP = re.compile(
    r"^(?:<!--|please |thanks|signed-off|release note|checklist|test plan|"
    r"\[ |\( |https?://)",
    re.I,
)


def extract_promises(pr_body: str, *, limit: int = 40) -> list[dict[str, Any]]:
    """Return structured claims from markdown bullets / numbered lists in a PR body."""
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for raw in (pr_body or "").splitlines():
        if _HEADING.match(raw):
            continue
        m = _BULLET.match(raw)
        if not m:
            continue
        text = m.group(1).strip()
        if len(text) < 12 or _SKIP.match(text):
            continue
        key = text.casefold()
        if key in seen:
            continue
        seen.add(key)
        out.append({"id": f"promise_{len(out) + 1}", "text": text, "source": "pr_body_bullet"})
        if len(out) >= limit:
            break
    return out
