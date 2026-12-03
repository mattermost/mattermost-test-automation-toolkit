#!/usr/bin/env python3
# Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
# See LICENSE.txt for license information.
"""HUNT_DISPATCH_CMD adapter for Anthropic Claude CLI (writes response.json beside the request)."""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parents[1]
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))

import dispatch  # noqa: E402


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        print("usage: claude_dispatch.py <request.json>", file=sys.stderr)
        return 1
    req = Path(argv[1]).resolve()
    resp = dispatch.response_path(req)
    text = req.read_text(encoding="utf-8", errors="replace")
    p = subprocess.run(
        [
            "claude", "-p", "--output-format", "json", "--tools", "",
            "--strict-mcp-config", "--disable-slash-commands", "--setting-sources", "",
        ],
        input=text,
        capture_output=True,
        text=True,
        check=False,
    )
    if p.returncode != 0:
        sys.stderr.write(p.stderr or p.stdout or "claude failed\n")
        return p.returncode or 1
    out = p.stdout.strip()
    # Claude --output-format json wraps the model text; prefer parsing result field when present.
    try:
        wrapped = json.loads(out)
        if isinstance(wrapped, dict) and isinstance(wrapped.get("result"), str):
            # Model should have returned a JSON object as the result string.
            body = wrapped["result"].strip()
            if body.startswith("```"):
                body = body.strip("`")
                if body.startswith("json"):
                    body = body[4:].lstrip()
            json.loads(body)  # validate
            resp.write_text(body + ("\n" if not body.endswith("\n") else ""), encoding="utf-8")
            return 0
        if isinstance(wrapped, dict) and ("tests" in wrapped or "files" in wrapped or "findings" in wrapped):
            resp.write_text(json.dumps(wrapped) + "\n", encoding="utf-8")
            return 0
    except json.JSONDecodeError:
        pass
    resp.write_text(out + ("\n" if out and not out.endswith("\n") else ""), encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
