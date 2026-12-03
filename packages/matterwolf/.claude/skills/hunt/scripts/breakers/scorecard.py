# Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
# See LICENSE.txt for license information.
"""Stage0 / dual-lane scorecard helpers (no live LLM).

usage: python3 breakers/scorecard.py <hunt_dir>
"""
from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

SCRIPTS = Path(__file__).resolve().parents[1]
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))

from hunt_common import read_dict, read_optional_json  # noqa: E402


def score_hunt_dir(hdir: Path) -> dict[str, Any]:
    """Summarize Stage0 + lane artifacts for eval / CI smoke."""
    stage0 = read_dict(hdir / "breakers" / "stage0.json")
    findings_raw = read_optional_json(hdir / "findings.json")
    findings = findings_raw if isinstance(findings_raw, list) else []
    triage_raw = read_optional_json(hdir / "triage.json")
    triage_list = triage_raw if isinstance(triage_raw, list) else (
        triage_raw.get("items") if isinstance(triage_raw, dict) else []) or []
    post = [f for f in findings if isinstance(f, dict) and f.get("lane", "post") == "post"]
    return {
        "stage0_present": bool(stage0),
        "promises": len(stage0.get("promises") or []),
        "reliability_emitted": sum(1 for r in stage0.get("reliability") or [] if r.get("status") == "emitted"),
        "reliability_untemplated": sum(
            1 for r in stage0.get("reliability") or [] if r.get("status") == "untemplated"),
        "sibling": len(stage0.get("sibling_differential") or []),
        "stage0_gaps": list(stage0.get("gaps") or []),
        "post_findings": len(post),
        "triage_items": len(triage_list) if isinstance(triage_list, list) else 0,
        "post_fp_proxy": len(post),  # on clean controls this must stay 0
        "llm_skipped": not (hdir / "A" / "response.json").is_file(),
    }


def main(argv: list[str]) -> int:
    if len(argv) != 2 or argv[1] in ("-h", "--help"):
        print(__doc__)
        return 0 if len(argv) == 2 else 1
    doc = score_hunt_dir(Path(argv[1]))
    print(json.dumps(doc, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
