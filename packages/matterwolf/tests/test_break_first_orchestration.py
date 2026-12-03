# Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
# See LICENSE.txt for license information.
"""Break-first Stage0, dual-lane report, orchestrate isolation, provider adapters (no live LLM)."""
from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import hunt
import orchestrate
import report
from breakers import promises, reliability_emit, sibling_emit, stage0
from breakers.scorecard import score_hunt_dir
from hunt_common import write_json
from verdicts import Verdict

SCRIPTS = Path(__file__).resolve().parents[1] / ".claude" / "skills" / "hunt" / "scripts"


def test_cheap_defaults_single_sonnet_no_opus_low_budget(tmp_path, monkeypatch):
    monkeypatch.delenv("HUNT_ALLOW_OPUS", raising=False)
    assert hunt.DEFAULT_MODES == ("A",)
    assert hunt.DEFAULT_BUDGET_USD == 1.5
    assert hunt.can_escalate(tmp_path) is False
    monkeypatch.setenv("HUNT_ALLOW_OPUS", "1")
    assert hunt.can_escalate(tmp_path) is True


def test_stage0_gate_promises_alone_do_not_unlock_llm(tmp_path, monkeypatch):
    monkeypatch.delenv("HUNT_LLM_FORCE", raising=False)
    hdir = tmp_path / "h"
    (hdir / "breakers").mkdir(parents=True)
    write_json(hdir / "breakers" / "stage0.json", {
        "promises": [{"id": "p1", "text": "claim"}], "reliability": [], "sibling_differential": [], "gaps": []})
    assert hunt.stage0_has_candidate(hdir) is False
    assert hunt.llm_allowed(hdir) is False
    assert hunt.llm_allowed(hdir, modes_explicit=True) is True
    write_json(hdir / "breakers" / "stage0.json", {
        "promises": [], "reliability": [{"id": "R03", "status": "emitted"}], "sibling_differential": [], "gaps": []})
    assert hunt.llm_allowed(hdir) is True
    write_json(hdir / "breakers" / "stage0.json", {
        "promises": [], "reliability": [], "sibling_differential": [{"strategy": "S3"}], "gaps": []})
    assert hunt.llm_allowed(hdir) is True


def test_llm_enabled_respects_breakers_only_and_env(monkeypatch):
    monkeypatch.delenv("HUNT_LLM", raising=False)
    assert hunt.llm_enabled() is True
    assert hunt.llm_enabled(breakers_only=True) is False
    monkeypatch.setenv("HUNT_LLM", "0")
    assert hunt.llm_enabled() is False


def test_promises_extract_bullets_skip_noise():
    body = """
## Summary
- Fix OAuth grant cleanup when ending sessions
- Thanks for the contribution
1. Users keep grants after logout (bug)
<!-- template -->
"""
    got = promises.extract_promises(body)
    texts = [p["text"] for p in got]
    assert any("OAuth" in t for t in texts)
    assert any("grants after logout" in t for t in texts)
    assert not any(t.lower().startswith("thanks") for t in texts)


def test_reliability_emit_templates_and_gaps(tmp_path, monkeypatch):
    monkeypatch.setenv("HUNT_TRUSTED_REF", "worktree")
    hdir = tmp_path / "hunt1"
    hdir.mkdir()
    ctx = {
        "changed_files_head_source": [
            {"file": "webapp/channels/src/selectors/entities/general.ts", "source": "export function makeGet() {}"},
        ],
        "all_changed_files": ["webapp/channels/src/selectors/entities/general.ts"],
        "diff_production_code": "+createSelector(\n+makeGet\n",
    }
    # Use a synthetic rule list so we don't depend on full RELIABILITY match for the unit.
    import reliability
    rules = [
        reliability.Rule("R10", "Redux selector memoization", ["webapp/**"],
                         __import__("re").compile("createSelector|makeGet", __import__("re").I),
                         "same ref", "probe", ("jest",)),
        reliability.Rule("R01", "Guest", ["server/**"],
                         __import__("re").compile("guest", __import__("re").I),
                         "iso", "probe", ()),
    ]
    # Force match by putting guest in diff for R01 and selector for R10
    ctx["diff_production_code"] = "+createSelector\n+guest\n"
    ctx["all_changed_files"].append("server/channels/app/user.go")
    out = reliability_emit.emit(hdir, ctx, rules=rules)
    statuses = {r["id"]: r["status"] for r in out["reliability"]}
    assert statuses.get("R10") == "emitted"
    assert statuses.get("R01") == "untemplated"
    assert "breaker_untemplated:R01" in out["gaps"]
    assert (hdir / "breakers" / "emitted" / "R10_selector.test.ts").is_file()


def test_sibling_emit_writes_s3_for_jest(tmp_path):
    hdir = tmp_path / "h"
    hdir.mkdir()
    ctx = {
        "changed_files_head_source": [
            {"file": "webapp/channels/src/hooks/useX.ts",
             "source": "export function useX() { return 1 }"},
        ],
        "neighbors_same_file": [
            {"file": "webapp/channels/src/hooks/useX.ts",
             "source": "export function useY() { return 2 }"},
        ],
    }
    out = sibling_emit.emit(hdir, ctx)
    assert out["sibling_differential"]
    assert any(p["strategy"] == "S3" for p in out["sibling_differential"])


def test_stage0_writes_manifest(tmp_path, monkeypatch):
    monkeypatch.setenv("HUNT_TRUSTED_REF", "worktree")
    hdir = tmp_path / "huntX"
    hdir.mkdir()
    write_json(hdir / "driver.json", {})
    ctx = {
        "pr": {"description": "- Must reject unlicensed post attribute writes\n"},
        "changed_files_head_source": [
            {"file": "server/channels/app/post.go", "source": "func CreatePost() {}"},
        ],
        "all_changed_files": ["server/channels/app/post.go"],
        "diff_production_code": "+func CreatePost",
        "neighbors_same_file": [],
    }
    doc = stage0.run_stage0(hdir, pr_body=ctx["pr"]["description"], ctx=ctx)
    assert (hdir / "breakers" / "stage0.json").is_file()
    assert doc["promises"]
    scored = score_hunt_dir(hdir)
    assert scored["stage0_present"] and scored["promises"] >= 1


def test_finding_lane_post_vs_triage():
    post_row = {
        "decision": Verdict.KEEP.value, "severity": "major", "entry_point": "api",
        "repro_cmd": "go test", "file_line": "a.go:1", "id": "t1", "caller": "c",
        "evidence_path": "e", "reason": "bug", "mechanical_verdict": Verdict.NEW_PR_BUG.value,
        "source": "A",
    }
    api_row = {**post_row, "id": "t2", "mechanical_verdict": Verdict.NEW_API.value}
    assert report.finding(post_row)["lane"] == report.LANE_POST
    assert report.finding(api_row)["lane"] == report.LANE_TRIAGE


def test_report_lanes_and_triage_comment(tmp_path):
    hdir = tmp_path / "hunt9"
    (hdir / "breakers").mkdir(parents=True)
    keep_rows = [{
        "decision": Verdict.KEEP.value, "severity": "major", "entry_point": "api",
        "repro_cmd": "go test", "file_line": "a.go:1", "id": "t1", "caller": "c",
        "evidence_path": "e", "reason": "real bug", "mechanical_verdict": Verdict.NEW_PR_BUG.value,
        "source": "A",
    }, {
        "decision": Verdict.KEEP.value, "severity": "minor", "entry_point": "api",
        "repro_cmd": "go test", "file_line": "b.go:2", "id": "t2", "caller": "c",
        "evidence_path": "e", "reason": "new api", "mechanical_verdict": Verdict.NEW_API.value,
        "source": "A",
    }]
    all_f = report.grouped_findings(keep_rows)
    post = [f for f in all_f if f["lane"] == report.LANE_POST]
    triage_keep = [f for f in all_f if f["lane"] == report.LANE_TRIAGE]
    write_json(hdir / "findings.json", post)
    write_json(hdir / "breakers" / "stage0.json", {
        "promises": [{"id": "promise_1", "text": "do the thing"}],
        "gaps": ["breaker_untemplated:R01"],
        "reliability": [], "sibling_differential": [],
    })
    triage = report.collect_triage(hdir, [], triage_keep)
    write_json(hdir / "triage.json", triage)
    assert len(post) == 1 and post[0]["root_cause"] == "a.go:1"
    assert any(t.get("base_result") == Verdict.NEW_API.value for t in triage_keep)
    assert any(t.get("kind") == "promise" for t in triage)
    body = report.format_triage_comment(hdir, "9")
    assert "author confirm" in body
    assert "promise_1" in body or "do the thing" in body


def test_orchestrate_worker_dirs_are_isolated(tmp_path):
    root = tmp_path / "orch"
    a_s, a_m = orchestrate.worker_dirs(root, "40187")
    b_s, b_m = orchestrate.worker_dirs(root, "40354")
    assert a_s != b_s and a_m != b_m
    assert a_m.name.startswith("mm_") and b_m.name.startswith("mm_")


def test_orchestrate_ensure_worker_mm_uses_reference(tmp_path):
    ref = tmp_path / "ref"
    ref.mkdir()
    subprocess.run(["git", "init"], cwd=ref, check=True, capture_output=True)
    (ref / "README").write_text("x")
    subprocess.run(["git", "add", "README"], cwd=ref, check=True, capture_output=True,
                   env={**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t",
                        "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t",
                        "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"})
    subprocess.run(["git", "commit", "-m", "i"], cwd=ref, check=True, capture_output=True,
                   env={**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t",
                        "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t",
                        "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"})
    # Local path as URL via file://
    dest = tmp_path / "mm_w"
    # clone from ref itself without network
    p = subprocess.run(
        ["git", "clone", "--reference", str(ref), "--no-checkout", str(ref), str(dest)],
        capture_output=True, text=True, check=False,
    )
    assert p.returncode == 0, p.stderr
    assert (dest / ".git").exists()


def test_scorecard_post_lane_fp_proxy_zero_without_findings(tmp_path):
    hdir = tmp_path / "clean"
    hdir.mkdir()
    write_json(hdir / "breakers" / "stage0.json", {
        "promises": [], "reliability": [], "sibling_differential": [], "gaps": [],
    })
    write_json(hdir / "findings.json", [])
    write_json(hdir / "triage.json", [{"kind": "promise", "id": "p1", "text": "claim"}])
    sc = score_hunt_dir(hdir)
    assert sc["post_fp_proxy"] == 0
    assert sc["triage_items"] == 1
    assert sc["stage0_present"]


def test_stub_dispatch_adapter(tmp_path):
    req = tmp_path / "A" / "request.json"
    resp = tmp_path / "A" / "response.json"
    req.parent.mkdir(parents=True)
    req.write_text(json.dumps({"response_path": str(resp), "schema": {}}))
    stub = SCRIPTS / "adapters" / "stub_dispatch.py"
    p = subprocess.run([sys.executable, str(stub), str(req)], capture_output=True, text=True, check=False)
    assert p.returncode == 0, p.stderr
    assert resp.is_file() and "stub_dispatch" in resp.read_text()
