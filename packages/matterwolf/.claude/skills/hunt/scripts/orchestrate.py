#!/usr/bin/env python3
# Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
# See LICENSE.txt for license information.
"""Fan-out /hunt across isolated workers (map-reduce). Each target gets its own HUNT_SCRATCH and HUNT_MM.

usage: orchestrate.py <pr> [<pr> ...] [--workers N] [--ref-mm <path>] [--root <dir>]
                       [--first-batch] [--breakers-only] [--force] [--fresh]
                       [--hunt-args '...']

Environment:
  HUNT_MAX_WORKERS     default concurrency (default 2; ignored when --workers is set)
  HUNT_MM_REF          reference clone for `git clone --reference` (else --ref-mm, else $HUNT_MM)
  HUNT_ORCHESTRATE_ROOT  default --root (else <tmp>/hunt_orch_<pid>)

Workers never share a git directory: prepares cannot race on one mmfull index.lock.
"""
from __future__ import annotations

import sys

sys.dont_write_bytecode = True
if not sys.pycache_prefix:
    sys.pycache_prefix = "/dev/null/hunt-pyc"

import argparse
import json
import os
import subprocess
import tempfile
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Any

from hunt_common import InfraError, REPO, mm_clone, target_key, write_atomic

SCRIPTS = Path(__file__).resolve().parent
HUNT_PY = SCRIPTS / "hunt.py"


def worker_dirs(root: Path, target: str) -> tuple[Path, Path]:
    """Return (worker_scratch, worker_mm) for one target under the orchestrate root."""
    key = target_key(target)
    return root / f"w_{key}", root / f"mm_{key}"


def ensure_worker_mm(dest: Path, *, ref_mm: Path | None, url: str | None = None) -> Path:
    """Create or reuse a per-worker clone. Prefer --reference against ref_mm when present."""
    dest = dest.resolve()
    if (dest / ".git").exists() or (dest / ".git").is_file():
        return dest
    dest.parent.mkdir(parents=True, exist_ok=True)
    remote = url or f"https://github.com/{REPO}"
    cmd = ["git", "clone", "--filter=blob:none", "--no-checkout"]
    if ref_mm is not None and ref_mm.exists() and (ref_mm / ".git").exists():
        cmd.extend(["--reference", str(ref_mm.resolve())])
    cmd.extend([remote, str(dest)])
    p = subprocess.run(cmd, capture_output=True, text=True, errors="replace", check=False)
    if p.returncode != 0:
        raise InfraError(f"worker clone failed for {dest}: {(p.stderr or p.stdout)[-500:]}")
    return dest


def _hunt_cmd(target: str, extra: list[str]) -> list[str]:
    return [sys.executable, str(HUNT_PY), target, *extra]


def run_worker(
    target: str,
    *,
    root: Path,
    ref_mm: Path | None,
    hunt_args: list[str],
    base_env: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Run one hunt.py in an isolated scratch + mm. Returns a result dict (never raises for hunt exit≠0)."""
    w_scratch, w_mm = worker_dirs(root, target)
    w_scratch.mkdir(parents=True, exist_ok=True)
    try:
        ensure_worker_mm(w_mm, ref_mm=ref_mm)
    except InfraError as e:
        return {"target": target, "ok": False, "exit": 2, "error": str(e),
                "scratch": str(w_scratch), "mm": str(w_mm)}
    env = dict(os.environ if base_env is None else base_env)
    env["HUNT_SCRATCH"] = str(w_scratch)
    env["HUNT_MM"] = str(w_mm)
    # Isolation: do not inherit a parent POSTING_DISABLED unless the worker scratch has one.
    p = subprocess.run(
        _hunt_cmd(target, hunt_args),
        cwd=str(SCRIPTS),
        env=env,
        capture_output=True,
        text=True,
        errors="replace",
        check=False,
    )
    log_path = w_scratch / "orchestrate.log"
    log_path.write_text((p.stdout or "") + (p.stderr or ""), encoding="utf-8")
    return {
        "target": target,
        "ok": p.returncode == 0,
        "exit": p.returncode,
        "scratch": str(w_scratch),
        "mm": str(w_mm),
        "log": str(log_path),
        "tail": ((p.stdout or "") + (p.stderr or ""))[-800:],
    }


def run_many(
    targets: list[str],
    *,
    root: Path | None = None,
    workers: int | None = None,
    ref_mm: Path | None = None,
    hunt_args: list[str] | None = None,
) -> dict[str, Any]:
    """Map targets onto isolated workers; fan-in results to summary.json under root."""
    if not targets:
        raise InfraError("orchestrate.py: need at least one target")
    root = (root or Path(os.environ.get("HUNT_ORCHESTRATE_ROOT") or
                         Path(tempfile.gettempdir()) / f"hunt_orch_{os.getpid()}")).resolve()
    root.mkdir(parents=True, exist_ok=True)
    n = workers if workers is not None else int(os.environ.get("HUNT_MAX_WORKERS") or "2")
    n = max(1, min(n, len(targets)))
    if ref_mm is None:
        raw = os.environ.get("HUNT_MM_REF") or os.environ.get("HUNT_MM") or ""
        ref_mm = Path(raw).resolve() if raw else (mm_clone() if (mm_clone()).exists() else None)
        if ref_mm is not None and not ref_mm.exists():
            ref_mm = None
    args = list(hunt_args or [])
    results: list[dict[str, Any]] = []
    # Assert isolation before launch: every worker mm path is distinct.
    mms = [worker_dirs(root, t)[1] for t in targets]
    if len(set(mms)) != len(mms):
        raise InfraError("orchestrate.py: duplicate worker mm paths")
    with ThreadPoolExecutor(max_workers=n) as pool:
        futs = {
            pool.submit(run_worker, t, root=root, ref_mm=ref_mm, hunt_args=args): t
            for t in targets
        }
        for fut in as_completed(futs):
            results.append(fut.result())
    results.sort(key=lambda r: str(r.get("target")))
    summary = {
        "root": str(root),
        "workers": n,
        "ref_mm": str(ref_mm) if ref_mm else None,
        "results": results,
        "ok": all(bool(r.get("ok")) for r in results),
    }
    write_atomic(root / "summary.json", summary)
    return summary


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("targets", nargs="+", help="PR numbers or base..head ranges")
    p.add_argument("--workers", type=int, default=None)
    p.add_argument("--ref-mm", type=Path, default=None)
    p.add_argument("--root", type=Path, default=None)
    p.add_argument("--first-batch", action="store_true")
    p.add_argument("--breakers-only", action="store_true")
    p.add_argument("--force", action="store_true")
    p.add_argument("--fresh", action="store_true")
    p.add_argument("--hunt-args", default="", help="extra args passed to each hunt.py (shell-split)")
    ns = p.parse_args(argv)
    hunt_args: list[str] = []
    if ns.first_batch:
        hunt_args.append("--first-batch")
    if ns.breakers_only:
        hunt_args.append("--breakers-only")
    if ns.force:
        hunt_args.append("--force")
    if ns.fresh:
        hunt_args.append("--fresh")
    if ns.hunt_args.strip():
        import shlex
        hunt_args.extend(shlex.split(ns.hunt_args))
    try:
        summary = run_many(
            list(ns.targets),
            root=ns.root,
            workers=ns.workers,
            ref_mm=ns.ref_mm.resolve() if ns.ref_mm else None,
            hunt_args=hunt_args,
        )
    except InfraError as e:
        print(f"INFRA_ERROR {e}", file=sys.stderr)
        return 2
    print(json.dumps({"root": summary["root"], "ok": summary["ok"],
                      "exits": {r["target"]: r["exit"] for r in summary["results"]}}, indent=2))
    return 0 if summary["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
