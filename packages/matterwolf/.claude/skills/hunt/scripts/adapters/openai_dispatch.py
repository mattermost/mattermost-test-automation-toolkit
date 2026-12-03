#!/usr/bin/env python3
# Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
# See LICENSE.txt for license information.
"""HUNT_DISPATCH_CMD adapter for OpenAI Chat Completions API.

Requires OPENAI_API_KEY. Optional: OPENAI_MODEL (default gpt-4.1), OPENAI_BASE_URL.

usage: openai_dispatch.py <request.json>
"""
from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parents[1]
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))

import dispatch  # noqa: E402

OUTPUT_RULE = (
    "Answer with exactly one JSON object that matches the JSON schema in the Schema section. "
    "No prose, no markdown fences."
)


def _split_request(text: str) -> tuple[str, str]:
    """Best-effort split of MatterWolf request.md-style sections into system + user."""
    system, user = "", text
    for marker in ("## System", "# System", "System:"):
        if marker in text:
            _, rest = text.split(marker, 1)
            if "## User" in rest or "# User" in rest:
                sys_part, user_part = rest.split("## User", 1) if "## User" in rest else rest.split("# User", 1)
                return sys_part.strip(), user_part.strip()
            return rest.strip(), ""
    return system, user


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        print("usage: openai_dispatch.py <request.json>", file=sys.stderr)
        return 1
    key = os.environ.get("OPENAI_API_KEY", "").strip()
    if not key:
        print("OPENAI_API_KEY is required", file=sys.stderr)
        return 2
    req = Path(argv[1]).resolve()
    resp = dispatch.response_path(req)
    raw = req.read_text(encoding="utf-8", errors="replace")
    system, user = _split_request(raw)
    model = os.environ.get("OPENAI_MODEL", "gpt-4.1")
    base = os.environ.get("OPENAI_BASE_URL", "https://api.openai.com/v1").rstrip("/")
    payload = {
        "model": model,
        "temperature": 0,
        "response_format": {"type": "json_object"},
        "messages": [
            {"role": "system", "content": (system + "\n\n" + OUTPUT_RULE).strip()},
            {"role": "user", "content": user or raw},
        ],
    }
    data = json.dumps(payload).encode()
    http_req = urllib.request.Request(
        f"{base}/chat/completions",
        data=data,
        headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(http_req, timeout=1800) as r:
            body = json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        sys.stderr.write(e.read().decode(errors="replace")[:2000] + "\n")
        return 1
    content = body["choices"][0]["message"]["content"]
    json.loads(content)  # validate
    resp.write_text(content if content.endswith("\n") else content + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
