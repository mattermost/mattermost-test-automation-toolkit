#!/usr/bin/env python3
# Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
# See LICENSE.txt for license information.
"""Mode D (differential recorders) evaluation runner and request builder.

usage: diff_mode.py build <pr>
       diff_mode.py run <pr> [--only <ident>]

`build` writes D/request.json and D/request.md using eval/prompts/mode_d.md.
`run` executes Mode D recorders on the PR head twice and on the merge-base once
(via run.py's sandboxed runners), then compares their recorded outputs:
SAME | DIFF | NONDETERMINISTIC | BASE_UNCOMPILABLE | BASE_FAILED | RECORDER_FAILED | NO_RECORDS.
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

import contextlib
import json
import os
import re
import tempfile
from collections.abc import Iterator
from typing import Any

import build_requests
import run
from hunt_common import (
    InfraError,
    hunt_dir,
    load_json,
    read_state,
    read_text_lossy,
    require_disk,
    run_locked_cli,
    scratch,
    write_json,
)
from verdicts import Verdict

DIFF_EXAMPLES = 5
# A recorder whose two head runs agree on fewer records than this (or on fewer than all of them, when it wrote fewer)
# is NONDETERMINISTIC: too little stable evidence to compare. Records that differ between the runs are dropped.
MIN_STABLE_RECORDS = 3
NO_RECORD = "<no record>"
TARGET_MISSING = re.compile(r"target missing", re.I)


def _prompt(name: str) -> str:
    path = PROMPTS_DIR / f"{name}.md"
    if not path.is_file():
        raise InfraError(f"eval prompt missing: {path}")
    return path.read_text(encoding="utf-8")


def diff_system(state: dict[str, Any]) -> str:
    """System prompt for Mode D: loads mode_d.md from eval/prompts and shared rules via build_requests.prompt."""
    lang_rules = "".join(build_requests.prompt(f"lang_{lang}") for lang in build_requests.langs(state))
    common = build_requests.prompt("common").replace("{lang_rules}", lang_rules).replace("{lessons}", "")
    return _prompt("mode_d") + common


def build_request(pr: str) -> Path:
    """Write D/request.json and D/request.md for `pr`."""
    hdir = hunt_dir(pr)
    state = read_state(hdir)
    ctx = json.loads((hdir / "ctx.json").read_text())
    return build_requests.write(
        hdir,
        "D",
        diff_system(state),
        build_requests.hunter_user("D", ctx),
        build_requests.HUNTER_SCHEMA,
    )


def _clear_adjudication(hdir: Path) -> None:
    for name in ("vetted.json", "verdict.json", "findings.json", "audit.md", "hunt_done.json"):
        (hdir / name).unlink(missing_ok=True)


@contextlib.contextmanager
def diff_out(path: Path) -> Iterator[None]:
    """HUNT_DIFF_OUT=<path> for sandboxed test processes started inside the block."""
    old = os.environ.get("HUNT_DIFF_OUT")
    os.environ["HUNT_DIFF_OUT"] = str(path)
    try:
        yield
    finally:
        if old is None:
            os.environ.pop("HUNT_DIFF_OUT", None)
        else:
            os.environ["HUNT_DIFF_OUT"] = old


def canon_record_name(name: str) -> str:
    """One spelling for a recorder's name: TestHuntD_X and HuntD_X are the same recorder."""
    return name[4:] if name.startswith("TestHuntD_") else name


def record_name(identity: str) -> str:
    """The canonical `test` for a run.py identity: "<dir>::TestHuntD_X" -> HuntD_X, and for Jest
    "<file>::HuntD HuntD_x" (describe + title) -> HuntD_x."""
    return canon_record_name(identity.split("::", 1)[1].split(" ")[-1])


def read_records(path: Path) -> dict[str, dict[int, dict[str, Any]]]:
    """{test name: {i: record without test and i}} from one HUNT_DIFF_OUT file. A line that is not a JSON object with a
    test and an integer i is skipped; a repeated (test, i) keeps the last."""
    out: dict[str, dict[int, dict[str, Any]]] = {}
    if not path.exists():
        return out
    for line in read_text_lossy(path).splitlines():
        try:
            rec = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(rec, dict) or not isinstance(rec.get("test"), str) or not isinstance(rec.get("i"), int):
            continue
        out.setdefault(canon_record_name(rec["test"]), {})[rec["i"]] = {
            k: v for k, v in rec.items() if k not in ("test", "i")
        }
    return out


def _json_eq(a: Any, b: Any) -> bool:
    """Compare decoded JSON values strictly by JSON type/structure (unlike Python's == where True == 1)."""
    return json.dumps(a, sort_keys=True) == json.dumps(b, sort_keys=True)


def stable_indices(x: dict[int, dict[str, Any]], y: dict[int, dict[str, Any]]) -> set[int]:
    """The record indices two runs of one recorder agree on (written by both, equal)."""
    return {i for i in set(x) | set(y) if _json_eq(x.get(i), y.get(i))}


def diff_records(head: dict[int, dict[str, Any]], base: dict[int, dict[str, Any]]) -> list[dict[str, Any]]:
    """Every (test, i) whose record differs, smallest input (by JSON length) first. An input that differs between the two
    sides (a generator that reads the code under test) is shown as `base_input` next to `input`."""
    def side(rec: dict[str, Any] | None) -> Any:
        if rec is None:
            return NO_RECORD
        return {"panic": rec["panic"]} if "panic" in rec else rec.get("output")

    found = []
    for i in sorted(set(head) | set(base)):
        h, b = head.get(i), base.get(i)
        if _json_eq(h, b):
            continue
        ex: dict[str, Any] = {"i": i, "input": (h or b or {}).get("input"), "base": side(b), "head": side(h)}
        if h is not None and b is not None and not _json_eq(h.get("input"), b.get("input")):
            ex["base_input"] = b.get("input")
        found.append(ex)
    return sorted(found, key=lambda e: (len(json.dumps(e["input"], sort_keys=True)), e["i"]))


def _diff_unit_pass(
    wt: Path, state: dict[str, Any], tag: str, units: list[tuple[str, list[Path]]],
    td: Path, stem: str, *, base: bool = False, only: str | None = None,
    go_bins: dict[str, Path] | None = None,
) -> tuple[run.Outcome, dict[tuple[str, str], dict[int, dict[str, Any]]], dict[str, str], dict[str, list[str]], list[str]]:
    """Execute Mode D units one at a time so identically named recorders across packages never overwrite each other."""
    merged = run.Outcome()
    recs: dict[tuple[str, str], dict[int, dict[str, Any]]] = {}
    errors: dict[str, str] = {}
    gone: dict[str, list[str]] = {}
    raw_lines: list[str] = []
    only_set = {only} if only else None
    for idx, (u_key, u_placed) in enumerate(units):
        uf = td / f"{stem}_{idx}.jsonl"
        try:
            with diff_out(uf):
                if base:
                    o, u_gone = run.salvage_go(wt, state, tag, u_placed, race=False, failing=only_set)
                    gone.update(u_gone)
                else:
                    suite = run.suite_for(tag, state, u_placed, wt)
                    if only_set is not None:
                        suite = run._filter_base_suite(suite, only_set, {})
                    o = (
                        run.run_suite(wt, suite, race=False, go_bins=go_bins)
                        if go_bins is not None
                        else run.run_suite(wt, suite, race=False)
                    )
            run._merge_outcome(merged, o)
            if uf.exists():
                text = read_text_lossy(uf)
                if text:
                    raw_lines.append(text.rstrip("\n") + "\n")
            for cname, u_recs in read_records(uf).items():
                recs[(u_key, cname)] = u_recs
        except run.CompileError as e:
            if not base:
                raise
            errors[u_key] = str(e)[-800:]
        except InfraError as e:
            if not (base and stem == "base2"):
                raise
            errors[u_key] = str(e)[-800:]
    return merged, recs, errors, gone, raw_lines


def _confirm_diff_on_base(
    wt_base: Path, state: dict[str, Any], tag: str, by_unit: dict[str, list[dict[str, str]]], targets: set[str],
    pending: list[tuple[str, str, tuple[str, str], dict[int, dict[str, Any]], set[int],
                        dict[int, dict[str, Any]], set[int]]],
    verdicts: dict[str, str], detail: dict[str, Any], *, only: str | None = None,
) -> None:
    """R5: rerun the merge-base once, only for the units that hold a DIFF recorder, and keep the DIFF only on records
    the two base runs agree on. A DIFF whose every differing record is unstable on base becomes NONDETERMINISTIC; a
    unit that cannot be rerun keeps its first-run verdict."""
    unit_paths = run._place_units(wt_base, by_unit, targets, sorted({u for _, u, *_ in pending}))
    kw: dict[str, Any] = {"only": only} if only is not None else {}
    try:
        with tempfile.TemporaryDirectory() as td:
            try:
                base2_out, recs2, errors2, gone2, _ = _diff_unit_pass(
                    wt_base, state, tag, unit_paths, Path(td), "base2", base=True, **kw,
                )
            except InfraError:
                base2_out, recs2, errors2, gone2 = (
                    run.Outcome(), {}, {u: "base rerun failed" for u, _ in unit_paths}, {},
                )
    finally:
        run.unplace([p for _, ps in unit_paths for p in ps])
    for ident, u_key, rkey, a, stable, base1, cmp_idx in pending:
        if (u_key in errors2 or ident in gone2 or base2_out.results.get(ident) != Verdict.PASS
                or base2_out.results.get(f"{u_key}::{run.PACKAGE_FAILED}") == Verdict.FAIL):
            detail[ident]["base_rerun"] = "not available; DIFF from one base run"
            continue
        base2 = recs2.get(rkey, {})
        base_ok = stable_indices(base1, base2)
        keep = {i for i in cmp_idx if i in base_ok or (i not in base1 and i not in base2)}
        unstable = len(cmp_idx - keep)
        diffs = diff_records({i: a[i] for i in stable if i in keep}, {i: r for i, r in base1.items() if i in keep})
        if diffs:
            detail[ident].update({"differing": len(diffs), "compared": len(keep), "examples": diffs[:DIFF_EXAMPLES]})
        else:
            prior_dropped = detail[ident].get("dropped", 0)
            verdicts[ident] = Verdict.NONDETERMINISTIC
            detail[ident] = {
                "detail": f"the {detail[ident]['differing']} differing record(s) are not stable between two "
                          "runs on the merge-base; dropped",
                "dropped": prior_dropped + unstable,
            }
            continue
        if unstable:
            detail[ident]["dropped"] = detail[ident].get("dropped", 0) + unstable


def cmd_diff(hdir: Path, state: dict[str, Any], tag: str = "D", *,
             only: str | None = None, write_outputs: bool = True,
             detail_out: dict[str, Any] | None = None) -> dict[str, str]:
    """Run the Mode D recorders on the PR head (twice) and on the merge-base (once), then compare their records."""
    if tag != "D":
        raise InfraError(f"diff is for the Mode D tag (D), not {tag}")
    wt, wt_base = Path(state["wt"]), Path(state["wt_base"])
    run.ensure_clean(wt)
    run.ensure_clean(wt_base)
    require_disk(scratch())
    files = load_json(hdir / tag / "response.json")["files"]
    verdicts: dict[str, str] = {}
    detail: dict[str, Any] = detail_out if detail_out is not None else {}
    if write_outputs:
        for stale in (f"diff_{tag}.json", f"diff_{tag}.examples.json", f"diff_{tag}.response.sha256"):
            (hdir / stale).unlink(missing_ok=True)
        _clear_adjudication(hdir)
    if not files:
        if write_outputs:
            write_json(hdir / f"diff_{tag}.json", verdicts)
            write_json(hdir / f"diff_{tag}.examples.json", detail)
            (hdir / f"diff_{tag}.response.sha256").write_text(run.fingerprint(files))
            _clear_adjudication(hdir)
        return verdicts
    targets = {t["dir"] for t in state["targets"]}
    by_unit = run.group_by_unit(files)
    if only is not None:
        only_unit = only.split("::", 1)[0]
        by_unit = {k: v for k, v in by_unit.items() if k == only_unit}
        if not by_unit:
            raise InfraError(f"no Mode D unit found for {only!r} in {hdir / tag / 'response.json'}")

    with tempfile.TemporaryDirectory() as td_str:
        td = Path(td_str)
        runs: list[run.Outcome] = []
        head_recs: list[dict[tuple[str, str], dict[int, dict[str, Any]]]] = []
        head_raw: list[str] = []
        head_units = run._place_units(wt, by_unit, targets)
        kw: dict[str, Any] = {"only": only} if only is not None else {}
        try:
            head_bins: dict[str, Path] | None = None
            if _diff_unit_pass is _REAL_DIFF_UNIT_PASS:
                go_dirs = sorted({d for _, ps in head_units for d in run.suite_for(tag, state, ps, wt).go_patterns})
                head_bins = run._precompile_go_bins(wt, dict.fromkeys(go_dirs, "^TestHunt"), False, td)
            for pass_i in range(2):
                pass_kw = {
                    **kw,
                    **({"go_bins": head_bins} if head_bins is not None and _diff_unit_pass is _REAL_DIFF_UNIT_PASS else {}),
                }
                o, recs, _, _, raw = _diff_unit_pass(wt, state, tag, head_units, td, f"head{pass_i + 1}", **pass_kw)
                runs.append(o)
                head_recs.append(recs)
                if pass_i == 0:
                    head_raw = raw
        finally:
            run.unplace([p for _, ps in head_units for p in ps])

        gone: dict[str, list[str]] = {}
        base_errors: dict[str, str] = {}
        base = run.Outcome()
        base_recs: dict[tuple[str, str], dict[int, dict[str, Any]]] = {}
        base_raw: list[str] = []
        base_units = run._place_units(wt_base, by_unit, targets)
        try:
            base, base_recs, base_errors, gone, base_raw = _diff_unit_pass(
                wt_base, state, tag, base_units, td, "base", base=True, **kw,
            )
        finally:
            run.unplace([p for _, ps in base_units for p in ps])

        if write_outputs:
            (hdir / f"diff_{tag}.head.jsonl").write_text("".join(head_raw))
            (hdir / f"diff_{tag}.base.jsonl").write_text("".join(base_raw))
    pending_diff: list[tuple[str, str, tuple[str, str], dict[int, dict[str, Any]], set[int],
                             dict[int, dict[str, Any]], set[int]]] = []
    for ident in sorted(set(runs[0].results) | set(runs[1].results)):
        if only is not None and ident != only:
            continue
        u_key = ident.split("::", 1)[0]
        rkey = (u_key, record_name(ident))
        statuses = [r.results.get(ident, Verdict.MISSING) for r in runs]
        a, b = head_recs[0].get(rkey, {}), head_recs[1].get(rkey, {})
        stable = stable_indices(a, b)
        head_pkg_failed = any(r.results.get(f"{u_key}::{run.PACKAGE_FAILED}") == Verdict.FAIL for r in runs)
        if any(s != Verdict.PASS for s in statuses) or head_pkg_failed:
            verdicts[ident] = Verdict.RECORDER_FAILED
            msg = (runs[0].messages.get(ident) or runs[1].messages.get(ident)
                   or runs[0].messages.get(f"{u_key}::{run.PACKAGE_FAILED}")
                   or runs[1].messages.get(f"{u_key}::{run.PACKAGE_FAILED}", ""))
            detail[ident] = {"detail": f"head runs: {statuses}; {run.normalize_failure(msg, wt)[-600:]}"}
        elif not a and not b:
            verdicts[ident] = Verdict.NO_RECORDS
        elif len(stable) < min(MIN_STABLE_RECORDS, len(set(a) | set(b))) or not stable:
            verdicts[ident] = Verdict.NONDETERMINISTIC
            keys = set(a) | set(b)
            detail[ident] = {
                "detail": f"{len(keys) - len(stable)} of {len(keys)} records differ between two runs on the "
                          f"PR head; only {len(stable)} stable (need {MIN_STABLE_RECORDS}); dropped",
                "dropped": len(keys) - len(stable),
            }
        elif u_key in base_errors:
            verdicts[ident] = Verdict.BASE_UNCOMPILABLE
            detail[ident] = {"detail": base_errors[u_key]}
        elif ident in gone:
            verdicts[ident] = Verdict.BASE_UNCOMPILABLE
            detail[ident] = {"detail": "undefined on the merge-base: " + ", ".join(gone[ident])}
        else:
            status = base.results.get(ident, Verdict.MISSING)
            pkg_failed = base.results.get(f"{u_key}::{run.PACKAGE_FAILED}") == Verdict.FAIL
            msg = base.messages.get(ident) or base.messages.get(f"{u_key}::{run.PACKAGE_FAILED}", "")
            if status != Verdict.PASS or pkg_failed:
                missing = run.MISSING_ON_BASE.search(msg) or TARGET_MISSING.search(msg)
                verdicts[ident] = Verdict.BASE_UNCOMPILABLE if missing else Verdict.BASE_FAILED
                detail[ident] = {"detail": f"base run: {status}; {run.normalize_failure(msg, wt_base)[-600:]}"}
            elif not base_recs.get(rkey):
                verdicts[ident] = Verdict.BASE_FAILED
                detail[ident] = {"detail": "the recorder passed on the merge-base but wrote no records"}
            else:
                head_keys = set(a) | set(b)
                cmp_idx = stable | (set(base_recs[rkey]) - head_keys)
                dropped = len(head_keys) - len(stable)
                diffs = diff_records(
                    {i: a[i] for i in stable},
                    {i: r for i, r in base_recs[rkey].items() if i in cmp_idx},
                )
                verdicts[ident] = Verdict.DIFF if diffs else Verdict.SAME
                if diffs:
                    detail[ident] = {
                        "differing": len(diffs),
                        "compared": len(cmp_idx),
                        "examples": diffs[:DIFF_EXAMPLES],
                    }
                    pending_diff.append((ident, u_key, rkey, a, stable, base_recs[rkey], cmp_idx))
                if dropped:
                    detail.setdefault(ident, {})["dropped"] = dropped
    if pending_diff:
        _confirm_diff_on_base(wt_base, state, tag, by_unit, targets, pending_diff, verdicts, detail, only=only)
    if write_outputs:
        write_json(hdir / f"diff_{tag}.json", verdicts)
        write_json(hdir / f"diff_{tag}.examples.json", detail)
        (hdir / f"diff_{tag}.response.sha256").write_text(run.fingerprint(files))
        _clear_adjudication(hdir)
    return verdicts


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv[1:])
    if "--help" in args or "-h" in args:
        print(__doc__)
        return 0
    only: str | None = None
    if "--only" in args:
        idx = args.index("--only")
        if idx + 1 >= len(args):
            print(__doc__)
            return 1
        only = args[idx + 1]
        del args[idx:idx + 2]
    if len(args) != 2 or args[0] not in ("build", "run") or (only and args[0] != "run"):
        print(__doc__)
        return 1
    cmd, pr = args[0], args[1]
    if cmd == "build":
        try:
            print(build_request(pr))
        except InfraError as e:
            print(f"INFRA_ERROR {e}")
            return 2
        return 0

    tag = "D"
    hdir = hunt_dir(pr)

    def _run_cmd() -> int:
        try:
            state = read_state(hdir)
            if only is not None:
                bdir = run._diff_dir_for(hdir, tag, only)
                bstate = read_state(bdir) if bdir != hdir else state
                info: dict[str, Any] = {}
                verdicts = cmd_diff(bdir, bstate, tag, only=only, write_outputs=False, detail_out=info)
            else:
                verdicts = cmd_diff(hdir, state, tag)
                info = load_json(hdir / f"diff_{tag}.examples.json")
            for n, verdict in verdicts.items():
                d = info.get(n, {})
                count = f" ({d['differing']} of {d['compared']} inputs differ)" if verdict == Verdict.DIFF else ""
                count += f" [{d['dropped']} unstable record(s) dropped]" if d.get("dropped") else ""
                print(f"[{tag} diff] {n}: {verdict}{count}" + (f" {d['detail'][:300]}" if "detail" in d else ""))
                for ex in d.get("examples", []):
                    print(f"    input: {json.dumps(ex['input'], sort_keys=True)[:300]}")
                    print(f"    base:  {json.dumps(ex['base'], sort_keys=True)[:300]}")
                    print(f"    head:  {json.dumps(ex['head'], sort_keys=True)[:300]}")
            if not verdicts:
                print(f"[{tag} diff] no recorders in the hunter response")
        except run.CompileError as e:
            if only is None:
                (hdir / f"compile_{tag}.log").write_text(str(e))
            print(f"COMPILE_ERROR {e}")
            return 3
        return 0

    return run_locked_cli(pr, hdir, _run_cmd, scope="all", tag=tag)


_REAL_DIFF_UNIT_PASS = _diff_unit_pass


if __name__ == "__main__":
    sys.exit(main(sys.argv))
