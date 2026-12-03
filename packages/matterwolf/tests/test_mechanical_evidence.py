# Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
# See LICENSE.txt for license information.
"""Mechanical evidence the model cannot overrule: race-detector reports, and eval runs that never hunted."""
from __future__ import annotations

import json
import subprocess
from pathlib import Path

import ctx
import eval_bugs
import hunt
import ledger
import report
import review_threads
import run
import trusted
import verdict

from tests.test_hunt_engine import _eval_manifest, make_hunt

RACE_TEXT = "    testing.go:1617: race detected during execution of test"
TID = "server/channels/app::TestHuntA_Counter"


def _tier(hdir: Path, verdicts: dict | None = None) -> tuple[str, list[str]]:
    counts = {"pass": 1, "fail_3_of_3": 0, "new_pr_bug": 0, "new_api": 0, "pre_existing": 0, "diff": 0,
              "mode_a_empty": 0}
    return ledger._tier_and_gaps(hdir, counts, 0, 0, 0, 1, 1, False, verdicts or {})


def test_a_race_report_on_head_blocks_clean_and_is_named(tmp_path):
    assert _tier(tmp_path) == ("No finding survived vetting", [])
    (tmp_path / "run_A.messages.json").write_text(json.dumps({TID: RACE_TEXT}))
    tier, gaps = _tier(tmp_path)
    assert tier == "Partial or Unverified Coverage"
    assert gaps == [f"race detector fired on head in {TID} (Mode A)"]


def test_a_race_the_merge_base_also_reports_is_not_this_prs(tmp_path):
    (tmp_path / "run_A.messages.json").write_text(json.dumps({TID: RACE_TEXT}))
    (tmp_path / "base_A.json").write_text(json.dumps({TID: "PRE_EXISTING"}))
    assert _tier(tmp_path) == ("No finding survived vetting", [])


def test_a_failure_without_a_race_report_adds_no_race_gap(tmp_path):
    (tmp_path / "run_A.messages.json").write_text(json.dumps({TID: "    a_test.go:9: got 3, want 2"}))
    assert _tier(tmp_path) == ("No finding survived vetting", [])


def _card(errors: list[str], verdict: str) -> dict:
    return {"metrics": {"vetted_recall": 0.0, "vetted_recall_any": 0.0, "fp_rate": 0.0},
            "rows": [{"kind": "case", "id": "c1", "caught": None}],
            "errors": errors, "verdict": verdict}


def test_the_gate_fails_on_a_baseline_scorecard_that_errored():
    good = _card([], "PASS")
    ok = eval_bugs.diff_scorecards(good, good)
    assert ok["verdict"] == "PASS" and ok["base_ok"] is True
    for bad in (_card(["c1"], "PASS"), _card([], "ERROR")):
        res = eval_bugs.diff_scorecards(bad, good)
        assert res["verdict"] == "FAIL" and res["base_ok"] is False


def test_an_entry_no_hunter_answered_is_an_error_not_a_miss(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("HUNT_TRUSTED_REF", trusted.WORKTREE)
    path, _ = _eval_manifest(tmp_path)
    m = json.loads(path.read_text())
    for e in m["cases"] + m["controls"]:
        e.pop("responses")
    path.write_text(json.dumps(m))
    code = eval_bugs.main(["eval_bugs.py", str(path), "--out", str(tmp_path / "out"), "--signals", "hunters"])
    assert code == 2 and "VERDICT: ERROR" in capsys.readouterr().out
    card = json.loads((tmp_path / "out" / "scorecard.json").read_text())
    assert sorted(card["errors"]) == ["clamp", "percent"]
    assert all("no hunter response" in r["error"] for r in card["rows"])


def _keep(source: str, rid: str) -> dict:
    return {"id": rid, "source": source, "decision": "KEEP", "reason": "real", "file_line": "x.go:1", "caller": "api4",
            "entry_point": "api4 GET /x", "repro_cmd": f"go test ./x -run {rid}", "evidence_path": "run_A.json",
            "severity": "major", "fix_check": None}


def _record(tmp_path: Path, run: dict, base: dict, keep: list[dict], diff: dict | None = None,
            coverage: bool = True, cov: str = '{"reached": 1, "executable": 1}', messages: dict | None = None,
            fix: dict | None = None) -> dict:
    h = tmp_path / "h"
    h.mkdir(parents=True)
    (h / "state.json").write_text(json.dumps({"pr": "1", "head": "h", "merge_base": "b", "batches": 1}))
    (h / "run_A.json").write_text(json.dumps(run))
    (h / "run_B.json").write_text(json.dumps({}))
    (h / "base_A.json").write_text(json.dumps(base))
    (h / "diff_D.json").write_text(json.dumps(diff if diff is not None else {"p::D": "SAME"}))
    if coverage:
        (h / "run_A.coverage.json").write_text(cov)
    if messages is not None:
        (h / "run_A.messages.json").write_text(json.dumps(messages))
    if fix is not None:
        (h / "fix_A.json").write_text(json.dumps(fix))
    (h / "vetted.json").write_text(json.dumps({"rows": keep}))
    return ledger.record("1", hdir=h, out_path=h.parent / "l.jsonl")


def test_a_kept_behaviour_change_is_not_bug_proven(tmp_path):
    row = _record(tmp_path, {"p::T": "FAIL_3_OF_3"}, {"p::T": "NEW_API"}, [_keep("A", "p::T")])
    assert row["confidence_tier"] == "Behaviour change, needs review"


def test_a_kept_mode_d_diff_is_not_bug_proven(tmp_path):
    row = _record(tmp_path, {}, {}, [_keep("D", "p::D")], diff={"p::D": "DIFF"})
    assert row["confidence_tier"] == "Behaviour change, needs review"


def test_a_kept_new_pr_bug_is_regression_beside_a_behaviour_change(tmp_path):
    row = _record(tmp_path, {"p::T": "FAIL_3_OF_3", "p::U": "FAIL_3_OF_3"}, {"p::T": "NEW_PR_BUG", "p::U": "NEW_API"},
                  [_keep("A", "p::T"), _keep("A", "p::U")])
    assert row["confidence_tier"] == "Regression, needs review" and row["gaps"] == []


def test_a_mode_a_run_without_changed_line_coverage_blocks_clean(tmp_path):
    row = _record(tmp_path, {"p::T": "PASS"}, {"p::T": "PRE_EXISTING"}, [], coverage=False)
    assert row["confidence_tier"] == "Partial or Unverified Coverage"
    row = _record(tmp_path / "again", {"p::T": "PASS"}, {"p::T": "PRE_EXISTING"}, [], coverage=True)
    assert row["confidence_tier"] == "No finding survived vetting"


def test_the_driver_measures_changed_lines_unless_a_bug_is_kept(tmp_path):
    h = tmp_path / "h"
    h.mkdir()
    assert hunt.cover_done(h, ("A",)) is True  # no Mode A run: nothing to measure
    (h / "run_A.json").write_text(json.dumps({"p::T": "PASS"}))
    assert hunt.cover_done(h, ("A",)) is False
    (h / "run_A.coverage.json").write_text('{"reached": 0, "executable": 0}')
    assert hunt.cover_done(h, ("A",)) is True
    (h / "run_A.coverage.json").unlink()
    (h / "base_A.json").write_text(json.dumps({"p::T": "NEW_PR_BUG"}))
    (h / "run_A.json").write_text(json.dumps({"p::T": "FAIL_3_OF_3"}))
    (h / "vetted.json").write_text(json.dumps({"rows": [_keep("A", "p::T")]}))
    assert hunt.cover_done(h, ("A",)) is True  # a kept NEW_PR_BUG decides the tier: the coverage run is skipped


DISMISSED = "1 mechanical failure(s) dismissed by the skeptic"


def test_a_model_drop_of_a_mechanical_failure_is_partial_not_clean(tmp_path):
    row = _record(tmp_path, {"p::T": "FAIL_3_OF_3"}, {"p::T": "NEW_PR_BUG"}, [_drop("A", "p::T")])
    assert row["confidence_tier"] == "Partial or Unverified Coverage" and row["gaps"] == [DISMISSED]


def test_a_model_drop_of_a_mode_d_diff_is_partial_not_clean(tmp_path):
    row = _record(tmp_path, {}, {}, [_drop("D", "p::D")], diff={"p::D": "DIFF"})
    assert row["confidence_tier"] == "Partial or Unverified Coverage" and row["gaps"] == [DISMISSED]


def test_a_drop_of_a_non_mechanical_row_stays_clean(tmp_path):
    row = _record(tmp_path, {"p::T": "PASS"}, {"p::T": "PRE_EXISTING"}, [_drop("A", "p::T")])
    assert row["confidence_tier"] == "No finding survived vetting" and row["gaps"] == []


def test_a_drop_in_an_archived_batch_is_counted_against_that_batch(tmp_path):
    h = tmp_path / "h"
    h.mkdir()
    (h / "state.json").write_text(json.dumps({"pr": "1", "head": "h", "merge_base": "b", "batches": 2}))
    (h / "run_A.json").write_text(json.dumps({"p::T": "PASS"}))
    (h / "run_B.json").write_text(json.dumps({}))
    (h / "diff_D.json").write_text(json.dumps({"p::D": "SAME"}))
    (h / "run_A.coverage.json").write_text('{"reached": 1, "executable": 1}')
    (h / "base_A.json").write_text(json.dumps({"p::T": "PRE_EXISTING"}))
    b1 = h / "batches" / "batch_1"
    b1.mkdir(parents=True)
    (b1 / "state.json").write_text(json.dumps({"changed": ["a.go"]}))
    (b1 / "base_A.json").write_text(json.dumps({"p::U": "NEW_PR_BUG"}))
    (b1 / "verdict.json").write_text(json.dumps({"vetted_present": True, "keep": [],
                                                  "held": [{"row": _drop("A", "p::U"), "reasons": ["decision=DROP"]}]}))
    row = ledger.record("1", hdir=h, out_path=tmp_path / "l.jsonl")
    assert row["confidence_tier"] == "Partial or Unverified Coverage" and DISMISSED in row["gaps"]
    tier, gaps, _, _ = report._tier(h, {"batches": 2}, [], [])
    assert tier == "Partial or Unverified Coverage" and DISMISSED in gaps


def test_a_drop_is_not_cleared_by_a_newer_batch_that_says_pre_existing(tmp_path):
    h = tmp_path / "h"
    h.mkdir()
    (h / "state.json").write_text(json.dumps({"pr": "1", "head": "h", "merge_base": "b", "batches": 2}))
    (h / "run_A.json").write_text(json.dumps({"p::T": "PASS"}))
    (h / "run_B.json").write_text(json.dumps({}))
    (h / "diff_D.json").write_text(json.dumps({"p::D": "SAME"}))
    (h / "run_A.coverage.json").write_text('{"reached": 1, "executable": 1}')
    (h / "base_A.json").write_text(json.dumps({"p::T": "PRE_EXISTING"}))
    b1 = h / "batches" / "batch_1"
    b1.mkdir(parents=True)
    (b1 / "state.json").write_text(json.dumps({"changed": ["a.go"]}))
    (b1 / "base_A.json").write_text(json.dumps({"p::T": "NEW_PR_BUG"}))
    (b1 / "verdict.json").write_text(json.dumps({"vetted_present": True, "keep": [],
                                                  "held": [{"row": _drop("A", "p::T"), "reasons": ["decision=DROP"]}]}))
    row = ledger.record("1", hdir=h, out_path=tmp_path / "l.jsonl")
    assert row["confidence_tier"] == "Partial or Unverified Coverage" and DISMISSED in row["gaps"]

def test_a_failed_cover_run_is_a_gap_and_the_hunt_reaches_the_verdict(tmp_path, monkeypatch):
    h = tmp_path / "h"
    h.mkdir()
    monkeypatch.setattr(hunt, "script", lambda *a: subprocess.CompletedProcess(a, 1, "", "boom"))
    hunt.stage_cover("target", h)
    gaps = json.loads((h / "driver.json").read_text())["gaps"]
    assert gaps == {"cover:A": "run.py cover A failed (exit 1): changed lines not measured"}


def test_a_race_on_mode_r_is_named_as_a_gap(tmp_path):
    (tmp_path / "run_R.messages.json").write_text(json.dumps({TID: RACE_TEXT}))
    assert _tier(tmp_path) == ("Partial or Unverified Coverage", [f"race detector fired on head in {TID} (Mode R)"])


def test_a_kept_bug_keeps_the_race_gap_of_its_head(tmp_path):
    row = _record(tmp_path, {"p::T": "FAIL_3_OF_3"}, {"p::T": "NEW_PR_BUG"}, [_keep("A", "p::T")],
                  messages={TID: RACE_TEXT})
    assert row["confidence_tier"] == "Regression, needs review"
    assert row["gaps"] == [f"race detector fired on head in {TID} (Mode A)"]


def test_a_kept_behaviour_change_names_the_row_with_no_oracle(tmp_path):
    row = _record(tmp_path, {"p::T": "FAIL_3_OF_3"}, {"p::T": "NEW_API"}, [_keep("A", "p::T")])
    assert row["confidence_tier"] == "Behaviour change, needs review"
    assert row["gaps"] == ["1 kept finding(s) with no merge-base oracle: p::T"]


def test_an_unmeasured_mode_a_test_is_a_gap_not_clean(tmp_path):
    cov = {"tests": {"p::T": {"verdict": "UNKNOWN", "hit": {}}}, "reached": 0, "executable": 0, "unreached": {}}
    row = _record(tmp_path / "unknown", {"p::T": "PASS"}, {"p::T": "PRE_EXISTING"}, [], cov=json.dumps(cov))
    assert row["confidence_tier"] == "Partial or Unverified Coverage"
    assert row["gaps"] == ["changed-line coverage not measured for p::T (Mode A)"]


def test_a_comment_only_cover_with_no_unmeasured_test_stays_clean(tmp_path):
    cov = {"tests": {"p::T": {"verdict": "VACUOUS", "hit": {}}}, "reached": 0, "executable": 0, "unreached": {}}
    row = _record(tmp_path / "vacuous", {"p::T": "PASS"}, {"p::T": "PRE_EXISTING"}, [], cov=json.dumps(cov))
    assert row["confidence_tier"] == "No finding survived vetting"


def _scripted_base(monkeypatch, statuses: list[dict[str, str]]) -> list[dict[str, str]]:
    """run_suite answers with one base status table per call; returns the suite of each call."""
    seen: list[dict[str, str]] = []

    def fake(wt, suite, race, go_timeouts=None):
        seen.append(dict(suite.go_patterns))
        o = run.Outcome()
        o.results = dict(statuses[len(seen) - 1])
        return o

    monkeypatch.setattr(run, "run_suite", fake)
    return seen


NEW_TEST = "calc::TestHuntA_ClampAllClamps"


def _head_fails_on_go_newapi(hdir: Path) -> None:
    files = json.loads((hdir / "A" / "response.json").read_text())["files"]
    (hdir / "run_A.json").write_text(json.dumps({NEW_TEST: "FAIL_3_OF_3", "calc::TestHuntA_ClampAllEmpty": "PASS"}))
    (hdir / "run_A.response.sha256").write_text(run.fingerprint(files))


def test_base_pass_once_is_not_new_pr_bug(tmp_path, monkeypatch):
    hdir, state = make_hunt(tmp_path, "go_newapi")
    _head_fails_on_go_newapi(hdir)
    seen = _scripted_base(monkeypatch, [{NEW_TEST: "PASS"}, {NEW_TEST: "FAIL"}, {NEW_TEST: "PASS"}])
    assert run.cmd_base(hdir, state, "A")[NEW_TEST] == "FLAKY"
    assert len(seen) == 2  # stops at the first rerun that is not a PASS


def test_base_pass_three_times_is_still_new_pr_bug(tmp_path, monkeypatch):
    hdir, state = make_hunt(tmp_path, "go_newapi")
    _head_fails_on_go_newapi(hdir)
    _scripted_base(monkeypatch, [{NEW_TEST: "PASS"}] * 3)
    assert run.cmd_base(hdir, state, "A")[NEW_TEST] == "NEW_PR_BUG"


def test_kept_new_pr_bug_with_strong_fix_is_bug_proven(tmp_path):
    row = _record(tmp_path, {"p::T": "FAIL_3_OF_3"}, {"p::T": "NEW_PR_BUG"}, [_keep("A", "p::T")],
                  fix={"p::T": "STRONG"})
    assert row["confidence_tier"] == "Bug Proven"


def _drop(source: str, rid: str) -> dict:
    return {**_keep(source, rid), "decision": "DROP", "reason": "the PR description announces this change",
            "reason_code": "INTENDED", "evidence_quote": "x" * 40}


def test_strong_fix_does_not_admit_when_the_skeptic_dropped(tmp_path):
    h = tmp_path / "h"
    h.mkdir()
    (h / "base_A.json").write_text(json.dumps({"p::T": "NEW_PR_BUG"}))
    (h / "fix_A.json").write_text(json.dumps({"p::T": "STRONG"}))
    (h / "vetted.json").write_text(json.dumps({"rows": [_drop("A", "p::T")]}))
    adm = verdict.admissibility(h)
    assert adm["keep"] == [] and adm["held"][0]["reasons"] == ["decision=DROP"]


def test_drop_without_a_strong_fix_stays_out_of_the_keep_list(tmp_path):
    h = tmp_path / "h"
    h.mkdir()
    (h / "base_A.json").write_text(json.dumps({"p::T": "NEW_PR_BUG"}))
    (h / "vetted.json").write_text(json.dumps({"rows": [_drop("A", "p::T")]}))
    adm = verdict.admissibility(h)
    assert adm["keep"] == [] and [x["reasons"] for x in adm["held"]] == [["decision=DROP"]]


def _mode_r_thread(hdir: Path, base: str) -> dict:
    (hdir / "R").mkdir(parents=True)
    thread = {"id": "CR1", "path": "p/a.go", "line": 1, "severity": "major", "triage": "open_current",
              "is_resolved": False, "is_outdated": False, "title": "t", "url": ""}
    files = [{"path": "p/hunt_huntr_test.go", "content": "x"}]
    (hdir / "R" / "threads.json").write_text(json.dumps({"pr": "1", "included": [thread], "skipped": []}))
    (hdir / "R" / "response.json").write_text(json.dumps({"files": files, "tests": [], "claims": [
        {"id": "CR1", "testable": True, "tests": ["TestHuntR_CR1"], "reason": ""}]}))
    (hdir / "run_R.json").write_text(json.dumps({"p::TestHuntR_CR1": "FAIL_3_OF_3"}))
    (hdir / "base_R.json").write_text(json.dumps({"p::TestHuntR_CR1": base}))
    for name in ("run_R", "base_R"):
        (hdir / f"{name}.response.sha256").write_text(run.fingerprint(files))
    return review_threads.compute_verdicts(hdir)["verdicts"]


def test_a_mode_r_failure_with_a_flaky_base_is_a_gap_not_clean(tmp_path):
    verdicts = _mode_r_thread(tmp_path / "h", "FLAKY")
    assert verdicts["CR1"]["verdict"] == "UNPROVABLE_DYNAMICALLY" and verdicts["CR1"]["base_verdict"] == "FLAKY"
    assert _tier(tmp_path / "h", verdicts)[0] == "Partial or Unverified Coverage"


def test_a_proven_thread_on_a_flaky_base_is_a_gap_not_clean(tmp_path):
    proven = {"CR1": {"verdict": "PROVEN", "base_verdict": "FLAKY"}}
    assert _tier(tmp_path, proven)[0] == "Partial or Unverified Coverage"


def test_a_mode_r_failure_with_a_new_pr_bug_base_is_still_proven(tmp_path):
    verdicts = _mode_r_thread(tmp_path / "h", "NEW_PR_BUG")
    assert verdicts["CR1"]["verdict"] == "PROVEN" and verdicts["CR1"]["base_verdict"] == "NEW_PR_BUG"


def _strong_bug(h: Path, row: dict) -> None:
    h.mkdir(parents=True)
    (h / "base_A.json").write_text(json.dumps({"p::T": "NEW_PR_BUG"}))
    (h / "run_A.json").write_text(json.dumps({"p::T": "FAIL_3_OF_3"}))
    (h / "fix_A.json").write_text(json.dumps({"p::T": "STRONG"}))
    (h / "vetted.json").write_text(json.dumps({"rows": [row]}))


def test_a_kept_row_of_an_earlier_batch_keeps_its_own_fix_verdict(tmp_path, monkeypatch):
    monkeypatch.setenv("HUNT_TRUSTED_REF", trusted.WORKTREE)
    h = tmp_path / "h"
    _strong_bug(h, _keep("A", "p::T"))
    hunt.stage_verdict(h)
    ctx.archive_batch(h, 1)
    (h / "fix_A.json").write_text(json.dumps({"p::U": "STRONG"}))
    keep, _ = ledger.resolved_verdicts(h)
    assert [r["id"] for r in keep] == ["p::T"]
    assert ledger.keep_tier(h, keep) == "Bug Proven"


def test_a_strong_bug_the_skeptic_dropped_stays_held(tmp_path):
    h = tmp_path / "h"
    _strong_bug(h, _drop("A", "p::T"))
    adm = verdict.admissibility(h)
    assert adm["keep"] == [] and adm["held"][0]["reasons"] == ["decision=DROP"]


def test_a_strong_bug_with_no_entry_point_is_held_for_it(tmp_path):
    h = tmp_path / "h"
    _strong_bug(h, {**_drop("A", "p::T"), "entry_point": None})
    adm = verdict.admissibility(h)
    assert adm["keep"] == [] and adm["held"][0]["reasons"] == ["decision=DROP", "entry_point missing"]


def test_a_strong_bug_the_skeptic_held_stays_out_of_keep(tmp_path):
    h = tmp_path / "h"
    _strong_bug(h, {**_keep("A", "p::T"), "decision": "HELD"})
    adm = verdict.admissibility(h)
    assert adm["keep"] == [] and adm["held"][0]["reasons"] == ["decision=HELD"]


def test_a_kept_new_pr_bug_without_a_strong_fix_still_needs_an_entry_point(tmp_path):
    h = tmp_path / "h"
    _strong_bug(h, {**_keep("A", "p::T"), "entry_point": None})
    (h / "fix_A.json").unlink()
    assert verdict.admissibility(h)["held"][0]["reasons"] == ["entry_point missing"]


def test_one_base_confirmation_per_unit_for_every_new_pr_bug(tmp_path, monkeypatch):
    hdir, state = make_hunt(tmp_path, "go_newapi")
    files = json.loads((hdir / "A" / "response.json").read_text())["files"]
    both = {NEW_TEST: "FAIL_3_OF_3", "calc::TestHuntA_ClampKeepsUpperBound": "FAIL_3_OF_3"}
    (hdir / "run_A.json").write_text(json.dumps({**both, "calc::TestHuntA_ClampAllEmpty": "PASS"}))
    (hdir / "run_A.response.sha256").write_text(run.fingerprint(files))
    seen = _scripted_base(monkeypatch, [dict.fromkeys(both, "PASS")] * 5)
    out = run.cmd_base(hdir, state, "A")
    assert [out[n] for n in both] == ["NEW_PR_BUG", "NEW_PR_BUG"]
    assert len(seen) == run.BASE_RUNS and all(s == seen[0] for s in seen)


def test_one_name_that_fails_a_base_rerun_is_flaky_and_the_other_stays_a_bug(tmp_path, monkeypatch):
    hdir, state = make_hunt(tmp_path, "go_newapi")
    files = json.loads((hdir / "A" / "response.json").read_text())["files"]
    a, b = NEW_TEST, "calc::TestHuntA_ClampKeepsUpperBound"
    (hdir / "run_A.json").write_text(json.dumps({a: "FAIL_3_OF_3", b: "FAIL_3_OF_3", "calc::TestHuntA_ClampAllEmpty": "PASS"}))
    (hdir / "run_A.response.sha256").write_text(run.fingerprint(files))
    _scripted_base(monkeypatch, [{a: "PASS", b: "PASS"}, {a: "PASS", b: "FAIL"}, {a: "PASS", b: "PASS"}])
    out = run.cmd_base(hdir, state, "A")
    assert (out[a], out[b]) == ("NEW_PR_BUG", "FLAKY")


def test_a_kept_row_without_the_fix_stamp_reads_the_fix_file(tmp_path):
    h = tmp_path / "h"
    _strong_bug(h, _keep("A", "p::T"))
    assert ledger.keep_tier(h, [{**_keep("A", "p::T"), "mechanical_verdict": "NEW_PR_BUG"}]) == "Bug Proven"


def test_an_archived_batch_keeps_its_own_fix_file_for_the_tier(tmp_path, monkeypatch):
    monkeypatch.setenv("HUNT_TRUSTED_REF", trusted.WORKTREE)
    h = tmp_path / "h"
    _strong_bug(h, _keep("A", "p::T"))
    hunt.stage_verdict(h)
    ctx.archive_batch(h, 1)
    assert not (h / "fix_A.json").exists() and (h / "batches" / "batch_1" / "fix_A.json").exists()
    keep, _ = ledger.resolved_verdicts(h)
    assert ledger.keep_tier(h, keep) == "Bug Proven"
