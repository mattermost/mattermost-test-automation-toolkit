# Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
# See LICENSE.txt for license information.
"""Wave 2 oracles: A8 (BASE_UNCOMPILABLE evidence, auto NEW_API), R5 (Mode D stability), C2 (lazy confirmation), Mode V."""
from __future__ import annotations

import json

import diff_mode
from conftest import assert_clean_wts as _clean
from conftest import make_hunt
from test_hunt_engine import run  # imports the scripts

# ------------------------------------------------------------------ C2: lazy confirmation

HEAD_TESTS = ("calc::TestHuntA_ClampAllClamps", "calc::TestHuntA_ClampAllEmpty", "calc::TestHuntA_ClampKeepsUpperBound")


def _scripted_run_suite(monkeypatch, script: list[dict[str, str]]):
    """Replace run_suite with one that answers from `script` (one status table per call) and records each suite."""
    seen: list[dict[str, str]] = []

    def fake(wt, suite, race, go_timeouts=None):
        seen.append(dict(suite.go_patterns))
        o = run.Outcome()
        o.results = dict(script[len(seen) - 1])
        return o

    monkeypatch.setattr(run, "run_suite", fake)
    return seen


def test_c2_passing_tests_run_once_and_only_failures_are_rerun(tmp_path, monkeypatch):
    hdir, state = make_hunt(tmp_path, "go_newapi")
    a, b, c = HEAD_TESTS
    seen = _scripted_run_suite(monkeypatch, [
        {a: "FAIL", b: "PASS", c: "FAIL"},
        {a: "FAIL", c: "PASS"},   # c passes on filtered rerun: confirm against full suite before marking FLAKY
        {a: "FAIL", b: "PASS", c: "PASS"},
        {a: "FAIL"},
    ])
    table = run.cmd_run(hdir, state, "A")
    assert table == {a: "FAIL_3_OF_3", b: "PASS", c: "FLAKY"}
    assert len(seen) == 4
    assert seen[0] == {"calc": "^TestHuntA_"}
    assert seen[1] == {"calc": "^(TestHuntA_ClampAllClamps|TestHuntA_ClampKeepsUpperBound)$"}
    assert seen[2] == {"calc": "^TestHuntA_"}
    assert seen[3] == {"calc": "^(TestHuntA_ClampAllClamps)$"}
    _clean(state)


def test_c2_all_passing_is_one_run(tmp_path, monkeypatch):
    hdir, state = make_hunt(tmp_path, "go_newapi")
    seen = _scripted_run_suite(monkeypatch, [dict.fromkeys(HEAD_TESTS, "PASS")])
    assert run.cmd_run(hdir, state, "A") == dict.fromkeys(HEAD_TESTS, "PASS")
    assert len(seen) == 1
    _clean(state)


def test_c2_a_failure_that_passes_on_the_first_rerun_stops_there(tmp_path, monkeypatch):
    hdir, state = make_hunt(tmp_path, "go_newapi")
    a, b, c = HEAD_TESTS
    seen = _scripted_run_suite(monkeypatch, [
        {a: "FAIL", b: "PASS", c: "SKIP"},
        {a: "PASS"},
        {a: "PASS", b: "PASS", c: "SKIP"},
    ])
    assert run.cmd_run(hdir, state, "A") == {a: "FLAKY", b: "PASS", c: "SKIP"}
    assert seen == [{"calc": "^TestHuntA_"}, {"calc": "^(TestHuntA_ClampAllClamps)$"}, {"calc": "^TestHuntA_"}]
    _clean(state)


def test_c2_package_order_dependent_failure_is_confirmed_under_original_suite(tmp_path, monkeypatch):
    hdir, state = make_hunt(tmp_path, "go_newapi")
    a, b, c = HEAD_TESTS
    seen = _scripted_run_suite(monkeypatch, [
        {a: "PASS", b: "PASS", c: "FAIL"},
        {c: "PASS"},                        # filtered rerun drops b, so c passes
        {a: "PASS", b: "PASS", c: "FAIL"},  # full suite confirmation reproduces c failing
        {a: "PASS", b: "PASS", c: "FAIL"},  # 3rd attempt stays on full suite
    ])
    assert run.cmd_run(hdir, state, "A") == {a: "PASS", b: "PASS", c: "FAIL_3_OF_3"}
    assert seen == [{"calc": "^TestHuntA_"}, {"calc": "^(TestHuntA_ClampKeepsUpperBound)$"},
                    {"calc": "^TestHuntA_"}, {"calc": "^TestHuntA_"}]
    _clean(state)


# ------------------------------------------------------------------ R5: Mode D stability

def rec(i: int, out: object = None) -> dict:
    return {"input": i, "output": i if out is None else out}


def _scripted_diff(monkeypatch, passes: list[dict[int, dict]]):
    """Answer each _diff_unit_pass call (head1, head2, base, optional base2) with one record set for the recorder."""
    calls: list[str] = []

    def fake(wt, state, tag, units, td, stem, *, base=False):
        calls.append(stem)
        o = run.Outcome()
        o.results = {"calc::TestHuntD_Scale": "PASS"}
        return o, {("calc", "HuntD_Scale"): passes[len(calls) - 1]}, {}, {}, []

    monkeypatch.setattr(diff_mode, "_diff_unit_pass", fake)
    return calls


def test_r5_stable_indices_are_those_both_runs_wrote_and_agree_on():
    assert diff_mode.stable_indices({0: rec(0), 1: rec(1), 2: rec(2)}, {0: rec(0), 1: rec(1, "x"), 3: rec(3)}) == {0}


def test_r5_unstable_head_records_are_dropped_not_the_whole_recorder(tmp_path, monkeypatch):
    hdir, state = make_hunt(tmp_path, "diff_same")
    h1 = {i: rec(i) for i in range(6)}
    h2 = {**h1, 5: rec(5, "other")}                        # index 5 differs between the two head runs
    base = {**h1, 1: rec(1, "old"), 5: rec(5, "old")}      # base differs at 1 (stable) and 5 (dropped)
    calls = _scripted_diff(monkeypatch, [h1, h2, base, base])
    assert diff_mode.cmd_diff(hdir, state) == {"calc::TestHuntD_Scale": "DIFF"}
    d = json.loads((hdir / "diff_D.examples.json").read_text())["calc::TestHuntD_Scale"]
    assert d["differing"] == 1 and d["compared"] == 5 and d["dropped"] == 1
    assert [e["i"] for e in d["examples"]] == [1]
    assert calls == ["head1", "head2", "base", "base2"]    # base reran because of the DIFF
    _clean(state)


def test_r5_base_is_not_rerun_without_a_diff(tmp_path, monkeypatch):
    hdir, state = make_hunt(tmp_path, "diff_same")
    h1 = {i: rec(i) for i in range(5)}
    h2 = {**h1, 4: rec(4, "other")}
    calls = _scripted_diff(monkeypatch, [h1, h2, {i: rec(i) for i in range(4)}])
    assert diff_mode.cmd_diff(hdir, state) == {"calc::TestHuntD_Scale": "SAME"}
    assert calls == ["head1", "head2", "base"]
    assert json.loads((hdir / "diff_D.examples.json").read_text())["calc::TestHuntD_Scale"] == {"dropped": 1}
    _clean(state)


def test_r5_too_few_stable_head_records_is_nondeterministic(tmp_path, monkeypatch):
    hdir, state = make_hunt(tmp_path, "diff_same")
    h1 = {i: rec(i) for i in range(5)}
    h2 = {0: rec(0), 1: rec(1), **{i: rec(i, "x") for i in range(2, 5)}}  # only 2 stable of 5 (< MIN_STABLE_RECORDS)
    _scripted_diff(monkeypatch, [h1, h2, h1])
    assert diff_mode.cmd_diff(hdir, state) == {"calc::TestHuntD_Scale": "NONDETERMINISTIC"}
    assert json.loads((hdir / "diff_D.examples.json").read_text())["calc::TestHuntD_Scale"]["dropped"] == 3
    _clean(state)


def test_r5_a_recorder_with_fewer_records_than_the_minimum_needs_all_of_them_stable(tmp_path, monkeypatch):
    hdir, state = make_hunt(tmp_path, "diff_same")
    _scripted_diff(monkeypatch, [{0: rec(0), 1: rec(1)}, {0: rec(0), 1: rec(1)}, {0: rec(0), 1: rec(1, "old")}, {0: rec(0), 1: rec(1, "old")}])
    assert diff_mode.cmd_diff(hdir, state) == {"calc::TestHuntD_Scale": "DIFF"}
    _clean(state)


def test_r5_a_diff_that_is_unstable_between_two_base_runs_is_nondeterministic(tmp_path, monkeypatch):
    hdir, state = make_hunt(tmp_path, "diff_same")
    h = {i: rec(i) for i in range(4)}
    _scripted_diff(monkeypatch, [h, h, {**h, 2: rec(2, "b1")}, {**h, 2: rec(2, "b2")}])
    assert diff_mode.cmd_diff(hdir, state) == {"calc::TestHuntD_Scale": "NONDETERMINISTIC"}
    assert json.loads((hdir / "diff_D.examples.json").read_text())["calc::TestHuntD_Scale"]["dropped"] == 1
    _clean(state)
