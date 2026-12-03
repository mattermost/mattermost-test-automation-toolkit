#!/usr/bin/env python3
# Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
# See LICENSE.txt for license information.
"""Mutation-gate request builder and scorer.

usage: mutants.py build <pr>                  -> M/ (3 visible faults)
       mutants.py heldout <pr>                -> M2/ (2 held-back faults; needs M/response.json)
       mutants.py strengthen <pr> <ids>       -> A2/ (needs A/response.json; ids = surviving mutants, e.g. M1,M3)
       mutants.py regen <pr> <id> <tag>       -> R_<id>/ (replant NEEDS_REGENERATION mutant from mutants_<tag>.json)
       mutants.py score <pr> <A|A2|PR>        -> compile-check and score mutants (via run.py's sandboxed runners);
                                                 writes mutants_<tag>.json
"""
from __future__ import annotations

import sys

sys.dont_write_bytecode = True
if not sys.pycache_prefix:
    sys.pycache_prefix = "/dev/null/hunt-pyc"

from pathlib import Path

EVAL_DIR = Path(__file__).resolve().parent
PROMPTS_DIR = EVAL_DIR / "prompts"
SCRIPTS_DIR = EVAL_DIR.parent / ".claude" / "skills" / "hunt" / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import hashlib
import json
import math
import tempfile
from typing import Any

import build_requests
import run
from hunt_common import (
    InfraError,
    hunt_dir,
    load_json,
    read_state,
    require_disk,
    run_locked_cli,
    scratch,
    under,
    wrap_untrusted,
    write_json,
)
from verdicts import Verdict

MUTANT_SCHEMA: dict[str, Any] = {
    "type": "object",
    "required": ["mutants"],
    "properties": {"mutants": {"type": "array"}},
}
MUTANT_TIMEOUT_FACTOR = 5
MUTANT_TIMEOUT_MIN_S = 60


def _prompt(name: str) -> str:
    path = PROMPTS_DIR / f"{name}.md"
    if not path.is_file():
        raise InfraError(f"eval prompt missing: {path}")
    return path.read_text(encoding="utf-8")


def mutant_user(ctx: dict[str, Any]) -> dict[str, Any]:
    """Planters never see tests, callers or the PR description: only what the faults must be planted in."""
    return {
        "pr_title": wrap_untrusted(str(ctx["pr"]["title"]), "pr_title"),
        "diff_production_code": ctx["diff_production_code"],
        "changed_files_head_source": ctx["changed_files_head_source"],
    }


def mutant_system(state: dict[str, Any], count: int, ids: str, avoid: str = "") -> str:
    lang_name = " / ".join({"go": "valid Go", "jest": "valid TypeScript"}[lang] for lang in build_requests.langs(state))
    return (
        _prompt("mutants")
        .replace("{count}", str(count))
        .replace("{ids}", ids)
        .replace("{lang_name}", lang_name)
        .replace("{avoid}", avoid)
    )


def build_mutants(pr: str) -> Path:
    hdir = hunt_dir(pr)
    state = read_state(hdir)
    ctx = json.loads((hdir / "ctx.json").read_text())
    return build_requests.write(hdir, "M", mutant_system(state, 3, "M1, M2, M3"), mutant_user(ctx), MUTANT_SCHEMA)


def build_heldout(pr: str) -> Path:
    hdir = hunt_dir(pr)
    state = read_state(hdir)
    ctx = json.loads((hdir / "ctx.json").read_text())
    planted = load_json(hdir / "M" / "response.json")["mutants"]
    user = {**mutant_user(ctx), "already_planted": planted}
    avoid = " They must differ in location and kind from every fault in `already_planted`."
    return build_requests.write(hdir, "M2", mutant_system(state, 2, "M4, M5", avoid), user, MUTANT_SCHEMA)


def build_strengthen(pr: str, ids: str) -> Path:
    hdir = hunt_dir(pr)
    state = read_state(hdir)
    ctx = json.loads((hdir / "ctx.json").read_text())
    survivors = {s.strip() for s in ids.split(",") if s.strip()}
    planted = load_json(hdir / "M" / "response.json")["mutants"]
    user = {
        **build_requests.hunter_user("A", ctx),
        "your_previous_tests": load_json(hdir / "A" / "response.json")["files"],
        "surviving_faults": [m["what_breaks"] for m in planted if m["id"] in survivors],
    }
    cov = hdir / "run_A.coverage.json"
    if cov.exists():  # from `run.py cover <pr> A`; context for the survivors, never a target on its own
        user["unreached_changed_lines"] = load_json(cov)["unreached"]
    return build_requests.write(
        hdir,
        "A2",
        build_requests.hunter_system("A", state, ctx) + _prompt("strengthen"),
        user,
        build_requests.HUNTER_SCHEMA,
    )


def build_regen(pr: str, mutant_id: str, tag: str) -> Path:
    hdir = hunt_dir(pr)
    state = read_state(hdir)
    ctx = json.loads((hdir / "ctx.json").read_text())
    scores = hdir / f"mutants_{tag}.json"
    if not tag or not scores.exists():
        raise InfraError(f"mutants_{tag}.json missing in {hdir}; run `mutants.py score {pr} {tag}` first")
    bad = next(
        (v for v in json.loads(scores.read_text()) if v["id"] == mutant_id and v["verdict"] == Verdict.NEEDS_REGENERATION),
        None,
    )
    if bad is None:
        raise InfraError(f"no NEEDS_REGENERATION verdict for {mutant_id} in {scores}")
    user = {**mutant_user(ctx), "previous_attempt": bad["mutant"], "compiler_error": bad["detail"]}
    system = mutant_system(state, 1, mutant_id, " Fix the previous attempt so it compiles and keeps its intent.")
    return build_requests.write(hdir, f"R_{mutant_id}", system, user, MUTANT_SCHEMA)


def all_mutants(hdir: Path) -> list[dict[str, Any]]:
    ms = [{**m, "held_back": False} for m in load_json(hdir / "M" / "response.json")["mutants"]]
    if (hdir / "M2" / "response.json").exists():
        ms += [{**m, "held_back": True} for m in load_json(hdir / "M2" / "response.json")["mutants"]]
    for i, m in enumerate(ms):  # a regenerated mutant (R_<id>) replaces the one that did not compile
        regen = hdir / f"R_{m['id']}" / "response.json"
        if regen.exists():
            ms[i] = {**load_json(regen)["mutants"][0], "id": m["id"], "held_back": m["held_back"]}
    return ms


def is_kill(name: str, status: str, base: run.Outcome) -> bool:
    return status == Verdict.FAIL and run.base_passes(base, name)


def mutant_timeouts(base: run.Outcome) -> dict[str, int]:
    """Per Go package, the `go test -timeout` (seconds) for a mutant run, from the baseline run of the same suite."""
    return {d: max(MUTANT_TIMEOUT_MIN_S, math.ceil(MUTANT_TIMEOUT_FACTOR * t)) for d, t in base.runtimes.items()}


def _covering_units(hdir: Path, tag: str) -> dict[str, set[str]]:
    """Map changed source file -> set of test unit keys (Go package dir or Jest file) that hit it in coverage."""
    cov_path = hdir / f"run_{tag}.coverage.json"
    if not cov_path.exists():
        return {}
    out: dict[str, set[str]] = {}
    for ident, t in load_json(cov_path).get("tests", {}).items():
        if t.get("verdict") != Verdict.REACHES:
            continue
        loc = ident.split("::", 1)[0]
        for f in t.get("hit", {}):
            out.setdefault(f, set()).add(loc)
    return out


def _ordered_mutant_units(suite: run.Suite, m_file: str, covering: dict[str, set[str]] | None) -> list[tuple[str, run.Suite]]:
    m_dir = str(Path(m_file).parent)
    cov_locs = (covering or {}).get(m_file, set())
    units = ([(d, run.Suite(go_patterns={d: pat})) for d, pat in suite.go_patterns.items()]
             + [(rel, run.Suite(jest_files=[rel], jest_prefix=suite.jest_prefix)) for rel in suite.jest_files])
    return sorted(units, key=lambda u: 0 if u[0] == m_dir else (1 if u[0] in cov_locs else 2))


def score_mutant(
    wt: Path, state: dict[str, Any], suite: run.Suite, base: run.Outcome,
    m: dict[str, Any], vacuous: frozenset[str] = frozenset(),
    covering: dict[str, set[str]] | None = None,
) -> dict[str, Any]:
    v: dict[str, Any] = {
        "id": m["id"],
        "held_back": m["held_back"],
        "file": m["file"],
        "what_breaks": m["what_breaks"],
        "killers": [],
        "mutant": m,
    }
    if m["file"] not in state["changed"]:
        return {
            **v,
            "verdict": Verdict.NEEDS_REGENERATION,
            "detail": f"{m['file']} is not one of the hunted files {state['changed']}",
        }
    path = under(wt, m["file"])
    orig = path.read_text()
    if orig.count(m["old"]) != 1:
        return {
            **v,
            "verdict": Verdict.NEEDS_REGENERATION,
            "detail": f"`old` occurs {orig.count(m['old'])} times in {m['file']}; it must occur exactly once",
        }
    m_dir = str(Path(m["file"]).parent)
    try:
        path.write_text(orig.replace(m["old"], m["new"], 1))
        with tempfile.TemporaryDirectory() as bin_td:
            bins: dict[str, Path] = {}
            try:
                if m["file"].endswith(".go") and suite.go_patterns and run.compiles is run._REAL_COMPILES:
                    for d in sorted(suite.go_patterns):
                        bins[d] = run.go_compile_binary(
                            wt, d, False, Path(bin_td) / f"{hashlib.sha256(d.encode()).hexdigest()[:8]}.test",
                        )
                    if m_dir not in suite.go_patterns:
                        err = run.compiles(wt, m["file"])
                        if err:
                            return {**v, "verdict": Verdict.NEEDS_REGENERATION, "detail": err}
                else:
                    err = run.compiles(wt, m["file"])
                    if err:
                        return {**v, "verdict": Verdict.NEEDS_REGENERATION, "detail": err}
                timeouts = mutant_timeouts(base)
                for u_key, u_suite in _ordered_mutant_units(suite, m["file"], covering):
                    ff = (all(base.results.get(n) == Verdict.PASS for n in base.results if n.startswith(f"{u_key}::"))
                          and not any(vac.startswith(f"{u_key}::") for vac in vacuous))
                    u_bins = {u_key: bins[u_key]} if u_key in bins else None
                    r = run.run_suite(
                        wt, u_suite, race=False, go_timeouts=timeouts, go_bins=u_bins, failfast=ff,
                    ).results
                    killers = sorted(n for n, s in r.items() if is_kill(n, s, base) and n not in vacuous)
                    if killers:
                        return {**v, "verdict": Verdict.KILLED, "killers": killers}
            except run.CompileError as e:
                return {**v, "verdict": Verdict.NEEDS_REGENERATION, "detail": str(e)[-1500:]}
            except InfraError as e:
                return {**v, "verdict": Verdict.ERROR, "detail": str(e)[-1500:]}
        return {**v, "verdict": Verdict.SURVIVED, "killers": []}
    finally:
        path.write_text(orig)


def cmd_mutants(hdir: Path, state: dict[str, Any], tag: str) -> list[dict[str, Any]]:
    wt = Path(state["wt"])
    run.ensure_clean(wt)
    require_disk(scratch())
    files = [] if tag == "PR" else load_json(hdir / tag / "response.json")["files"]
    placed: list[Path] = []
    verdicts: list[dict[str, Any]] = []
    try:
        placed = run.place(wt, files, {t["dir"] for t in state["targets"]})
        suite = run.suite_for(tag, state, placed, wt)
        if suite.empty():
            verdicts = [
                {
                    "id": m["id"],
                    "held_back": m["held_back"],
                    "file": m["file"],
                    "what_breaks": m["what_breaks"],
                    "killers": [],
                    "mutant": m,
                    "verdict": Verdict.SURVIVED,
                    "detail": "no tests to score",
                }
                for m in all_mutants(hdir)
            ]
        else:
            base = run.run_suite(wt, suite, race=False)
            vacuous = frozenset(run.vacuous_tests(hdir, tag))
            covering = _covering_units(hdir, tag)
            verdicts = [score_mutant(wt, state, suite, base, m, vacuous, covering) for m in all_mutants(hdir)]
    finally:
        run.unplace(placed)
    write_json(hdir / f"mutants_{tag}.json", verdicts)
    return verdicts


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv[1:])
    if "--help" in args or "-h" in args:
        print(__doc__)
        return 0
    if not args:
        print(__doc__)
        return 1
    cmd = args[0]
    try:
        if cmd == "build" and len(args) == 2:
            print(build_mutants(args[1]))
            return 0
        if cmd == "heldout" and len(args) == 2:
            print(build_heldout(args[1]))
            return 0
        if cmd == "strengthen" and len(args) == 3:
            print(build_strengthen(args[1], args[2]))
            return 0
        if cmd == "regen" and len(args) == 4:
            print(build_regen(args[1], args[2], args[3]))
            return 0
        if cmd == "score" and len(args) == 3 and args[2] in ("A", "A2", "PR"):
            pr, tag = args[1], args[2]
            hdir = hunt_dir(pr)

            def _run_cmd() -> int:
                try:
                    state = read_state(hdir)
                    for v in cmd_mutants(hdir, state, tag):
                        extra = v["killers"] or v.get("detail", "")[:160]
                        print(f"{v['id']}{' (held back)' if v['held_back'] else ''}: {v['verdict']} {extra}")
                except run.CompileError as e:
                    (hdir / f"compile_{tag}.log").write_text(str(e))
                    print(f"COMPILE_ERROR {e}")
                    return 3
                return 0

            return run_locked_cli(pr, hdir, _run_cmd, scope="all", tag=tag)
    except InfraError as e:
        print(f"INFRA_ERROR {e}")
        return 2
    print(__doc__)
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
