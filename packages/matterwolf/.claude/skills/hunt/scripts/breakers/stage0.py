# Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
# See LICENSE.txt for license information.
"""Stage0 entry: run model-free breakers and write breakers/stage0.json."""
from __future__ import annotations

from pathlib import Path
from typing import Any

from breakers import promises, reliability_emit, sibling_emit
from hunt_common import read_dict, write_atomic


def run_stage0(hdir: Path, *, pr_body: str = "", ctx: dict[str, Any] | None = None) -> dict[str, Any]:
    """Emit reliability / sibling / promise artifacts under hdir/breakers/."""
    ctx = ctx if ctx is not None else read_dict(hdir / "ctx.json")
    (hdir / "breakers").mkdir(parents=True, exist_ok=True)
    rel = reliability_emit.emit(hdir, ctx)
    sib = sibling_emit.emit(hdir, ctx)
    prom = promises.extract_promises(pr_body or str(ctx.get("pr_description") or ctx.get("pr_body") or ""))
    gaps = list(rel.get("gaps") or [])
    doc: dict[str, Any] = {
        "schema": 1,
        "promises": prom,
        "reliability": rel.get("reliability") or [],
        "sibling_differential": sib.get("sibling_differential") or [],
        "gaps": gaps,
    }
    write_atomic(hdir / "breakers" / "stage0.json", doc)
    # Also copy gaps into driver for audit visibility.
    driver = read_dict(hdir / "driver.json")
    gaps_map = dict(driver.get("gaps") or {})
    for g in gaps:
        gaps_map[g] = "Stage0: no mechanical template for this RELIABILITY rule yet"
    driver["gaps"] = gaps_map
    driver["stage0"] = {
        "promises": len(prom),
        "reliability_emitted": sum(1 for r in doc["reliability"] if r.get("status") == "emitted"),
        "reliability_untemplated": sum(1 for r in doc["reliability"] if r.get("status") == "untemplated"),
        "sibling": len(doc["sibling_differential"]),
    }
    write_atomic(hdir / "driver.json", driver)
    print(f"[stage0] promises={len(prom)} reliability={len(doc['reliability'])} "
          f"sibling={len(doc['sibling_differential'])} gaps={len(gaps)}")
    return doc
