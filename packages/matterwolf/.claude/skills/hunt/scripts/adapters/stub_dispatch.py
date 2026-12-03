#!/usr/bin/env python3
# Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
# See LICENSE.txt for license information.
"""Test/CI stub HUNT_DISPATCH_CMD: writes an empty hunter response so Stage0+report can finish without an LLM."""
from __future__ import annotations

import json
import sys
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parents[1]
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))

import dispatch  # noqa: E402


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        print("usage: stub_dispatch.py <request.json>", file=sys.stderr)
        return 1
    req = Path(argv[1]).resolve()
    try:
        resp = dispatch.response_path(req)
    except Exception:
        resp = req.parent / "response.json"
    # Minimal valid-ish empty hunter payload; run.py treats empty tests as EMPTY_RESPONSE.
    payload = {"tests": [], "files": [], "notes": "stub_dispatch: no LLM"}
    name = req.name
    if "skeptic" in name or req.parent.name == "" and "vet" in str(req):
        payload = {"decisions": []}
    resp.write_text(json.dumps(payload) + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
