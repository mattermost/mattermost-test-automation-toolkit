# Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
# See LICENSE.txt for license information.
"""Review fixes: Mode D repair prompt, stale BASE_SUBSTITUTION, PR-comment hardening, sticky-comment clearing,
dispositions for PRE_EXISTING / skeptic HELD rows, and the workflow's comment lookup."""
from __future__ import annotations

import json
import re
import shutil
import subprocess
from pathlib import Path

import build_requests
import diff_mode
import ledger
import pytest
import report
import trusted
import verdict
from conftest import EVAL_DIR, ROOT
from hunt_common import InfraError, write_json

WORKFLOW = ROOT.parents[1] / ".github" / "workflows" / "matterwolf.yml"
MARKER = "<!-- matterwolf-report -->"


def _hunt(tmp_path: Path, monkeypatch, head: str = "h") -> Path:
    hdir = tmp_path / "hunt"
    write_json(hdir / "state.json", {
        "pr": "1", "wt": str(tmp_path), "wt_base": str(tmp_path), "head": head, "merge_base": "b",
        "targets": [{"lang": "go", "dir": "calc", "path": "calc/hunt_hunt<mode>_test.go", "package": "calc"}],
    })
    write_json(hdir / "ctx.json", {
        "pr": {"number": 1, "title": "t", "description": "d"},
        "diff_production_code": "", "changed_files_head_source": [],
        "sibling_tests_and_helpers": [], "callers": [], "your_test_files": [],
        "all_changed_files": [], "pr_tests_diff": [], "neighbors_same_file": [], "changed_functions_base_source": [],
    })
    monkeypatch.setenv("HUNT_TRUSTED_REF", trusted.WORKTREE)
    monkeypatch.setattr(build_requests, "hunt_dir", lambda pr: hdir)
    monkeypatch.setattr(diff_mode, "hunt_dir", lambda pr: hdir)
    return hdir


# ------------------------------------------------------------------ 1: Mode D repair keeps the Mode D prompt

def test_mode_d_repair_reuses_the_mode_d_system_prompt(tmp_path, monkeypatch):
    hdir = _hunt(tmp_path, monkeypatch)
    diff_mode.build_request("1")
    mode_d = (EVAL_DIR / "prompts" / "mode_d.md").read_text()
    write_json(hdir / "D" / "response.json", {"files": [{"path": "calc/hunt_huntd_test.go", "content": "x"}]})
    (hdir / "compile_D.log").write_text("calc/hunt_huntd_test.go:3: undefined: Oops")
    build_requests.main("1", "repair", "D")
    req = json.loads((hdir / "D" / "request.repair.json").read_text())
    assert req["system"].startswith(mode_d) and req["system"].endswith(build_requests.prompt("repair"))
    user = json.loads(req["user"])
    assert "undefined: Oops" in user["compiler_error"] and user["your_previous_files"][0]["content"] == "x"


def test_mode_d_repair_and_retry_fail_loudly_without_a_mode_d_request(tmp_path, monkeypatch):
    hdir = _hunt(tmp_path, monkeypatch)
    write_json(hdir / "D" / "response.json", {"files": []})
    (hdir / "compile_D.log").write_text("err")
    with pytest.raises(InfraError, match="diff_mode.py build"):
        build_requests.main("1", "repair", "D")
    # retry falls back to hunter_system("D"): prompts/mode_d.md is not a skill prompt, so it must not be silently ""
    with pytest.raises(InfraError, match="mode_d"):
        build_requests.main("1", "retry", "D")


def test_prompt_refuses_a_missing_prompt(monkeypatch):
    monkeypatch.setenv("HUNT_TRUSTED_REF", trusted.WORKTREE)
    with pytest.raises(InfraError, match="no_such_prompt"):
        build_requests.prompt("no_such_prompt")


# ------------------------------------------------------------------ 2 + 11: one BASE_SUBSTITUTION reader, stale-safe

SUB = "BASE_SUBSTITUTION requested=r:aaaaaaa using=r:bbbbbbb first_parent_ancestor=1"


@pytest.mark.parametrize("images, expected", [
    ({"head": "r:abcdef1", "base": "r:bbbbbbb"}, [SUB]),   # recorded for this head
    ({"head": "r:1234567", "base": "r:bbbbbbb"}, []),      # recorded for an older head: stale, ignored
    (None, [SUB]),                                          # no images recorded: keep the gap (conservative)
])
def test_base_substitution_gap_ignores_a_record_for_another_head(tmp_path, images, expected):
    hdir = tmp_path / "h"
    write_json(hdir / "state.json", {"head": "abcdef1234567890"})
    rec = {"base_substitution": SUB, **({"images": images} if images else {})}
    write_json(hdir / "verify_server.json", rec)
    assert ledger.base_substitution_gap(hdir) == expected


def test_base_substitution_gap_prefixes_a_bare_note(tmp_path):
    write_json(tmp_path / "verify_server.json", {"base_substitution": " older base "})
    assert ledger.base_substitution_gap(tmp_path) == ["BASE_SUBSTITUTION: older base"]
    write_json(tmp_path / "verify_server.json", {"base_substitution": None})
    assert ledger.base_substitution_gap(tmp_path) == []


# ------------------------------------------------------------------ 3b: model text cannot break out of the comment

HOSTILE = ("ok ``` \\`` ```` @evil @org/team &#64;user [x](http://evil.example) ![i](http://evil.example/i.png) "
           "<img src=x onerror=alert(1)> </details> <!-- matterwolf-report -->\n# heading\n````\n@evil2")


def _outside_code(body: str) -> list[str]:
    """Lines outside fenced blocks, with inline code spans removed."""
    out, fence = [], 0
    for line in body.split("\n"):
        m = re.fullmatch(r"(`{3,})[^`]*", line)
        if fence:
            if re.fullmatch(r"`{%d,}\s*" % fence, line):
                fence = 0
            continue
        if m:
            fence = len(m.group(1))
            continue
        out.append(re.sub(r"(?<!`)(`+)(?!`)(.*?)(?<!`)\1(?!`)", "", line))
    assert fence == 0, "a fence was left open"
    return out


def _comment_hdir(tmp_path: Path, findings: list[dict[str, str]]) -> Path:
    hdir = tmp_path / "h"
    write_json(hdir / "findings.json", findings)
    (hdir / "audit.md").write_text("- Confidence tier: **Bug Proven**\n")
    return hdir


def test_pr_comment_includes_reaction_feedback_marker(tmp_path):
    f = dict.fromkeys(("root_cause", "severity", "disposition", "entry_point", "impact", "repro_cmd"), "x")
    body = report.format_pr_comment(_comment_hdir(tmp_path, [f]), "1")
    assert report.REACTION_FEEDBACK_MARKER in body


def test_pr_comment_neutralises_hostile_model_text(tmp_path, monkeypatch):
    for k in ("GITHUB_SERVER_URL", "GITHUB_REPOSITORY", "GITHUB_RUN_ID"):
        monkeypatch.delenv(k, raising=False)
    f = dict.fromkeys(("root_cause", "severity", "disposition", "entry_point", "impact", "repro_cmd"), HOSTILE)
    body = report.format_pr_comment(_comment_hdir(tmp_path, [f]), "1")
    assert body.startswith(MARKER + "\n")
    visible = _outside_code(body.rstrip("\n"))
    assert visible[-1].startswith("_Full audit"), "the footer must be outside every fence"
    rest = "\n".join(visible[1:])  # the marker line itself is ours
    for bad in ("@evil", "@org", "<img", "</details>", "<!--", "](", "\n# heading"):
        assert bad not in rest, f"{bad!r} reached rendered markdown"
    assert "@evil2" in body  # the text is still shown, inside code


def test_pr_comment_stays_under_githubs_size_limit(tmp_path):
    big = "`" * 3000 + "a" * 9000
    f = dict.fromkeys(("root_cause", "severity", "disposition", "entry_point", "impact", "repro_cmd"), big)
    body = report.format_pr_comment(_comment_hdir(tmp_path, [f] * 40), "1")
    assert len(body) < 65536 and "more finding(s)" in body
    _outside_code(body)


# ------------------------------------------------------------------ 4: a clean re-hunt clears the sticky comment

def test_clear_comment_names_the_hunted_head(tmp_path, monkeypatch, capsys):
    write_json(tmp_path / "prepare.json", {"head": "abcdef1234567890"})
    body = report.format_clear_comment(tmp_path, "1")
    assert body.startswith(MARKER + "\n") and "No high-signal findings as of `abcdef1234`" in body
    assert "Clean" not in body
    monkeypatch.setattr(report, "hunt_dir", lambda t: tmp_path)
    assert report.main(["comment-clear", "1"]) == 0
    assert capsys.readouterr().out == body


# ------------------------------------------------------------------ 5 + ponytail 4: dispositions

@pytest.mark.parametrize("row, reasons, expected", [
    ({"decision": "KEEP"}, ["mechanical=PRE_EXISTING (need NEW_PR_BUG, Mode A/B NEW_API, or Mode D DIFF)"], "defect"),
    ({"decision": "HELD"}, ["decision=HELD", "mechanical=PRE_EXISTING (need NEW_PR_BUG)"], "defect"),
    ({"decision": "DROP", "reason_code": "WRONG_ASSERTION"}, ["decision=DROP", "mechanical=PRE_EXISTING (x)"], "test"),
    ({"decision": "HELD", "reason_code": "NEEDS_INPUT"}, ["decision=HELD"], "environment"),
    ({"decision": "HELD"}, ["decision=HELD", "entry_point missing"], "test"),
    ({"decision": "DROP"}, ["decision=DROP"], "test"),
])
def test_disposition_for_held_rows(row, reasons, expected):
    assert verdict.disposition_for(row, reasons) == expected


def test_one_disposition_counter_serves_report_and_ledger():
    keep = [{"decision": "KEEP", "mechanical_verdict": "NEW_PR_BUG"}, "not a row"]
    held = [{"row": {"decision": "DROP", "reason_code": "WRONG_ASSERTION"}, "reasons": []},
            {"row": {"decision": "HELD"}, "reasons": ["NOT_RUN_ON_BASE"]}, {"row": "bad"}]
    counts = verdict.disposition_counts(keep, held, {"A": "db down", "B": ""})
    assert counts == {"defect": 1, "environment": 2, "test": 1}
    assert not hasattr(report, "_disposition_counts")
    assert not hasattr(report, "_base_substitution_gaps")


# ------------------------------------------------------------------ 3a: the workflow only edits its own comment

def _comment_step() -> str:
    text = WORKFLOW.read_text()
    return text[text.index("- name: ci/comment-pr"):]


def test_workflow_comments_only_with_a_dedicated_token():
    step = _comment_step()
    assert "secrets.MATTERWOLF_COMMENT_TOKEN" in step and "github.token" not in step
    assert "--paginate" in step and "head -n" not in step


def test_workflow_comment_lookup_picks_the_first_own_marker_comment():
    jq = shutil.which("jq")
    if not jq:
        pytest.skip("jq not installed")
    m = re.search(r"jq -rs --arg l \"\$login\" '([^']+)'", _comment_step())
    assert m, "comment lookup filter not found"
    pages = (json.dumps([{"id": 1, "user": {"login": "someone"}, "body": f"quoting {MARKER}"},
                         {"id": 2, "user": {"login": "wolf-bot[bot]"}, "body": "unrelated"}])
             + json.dumps([{"id": 3, "user": {"login": "wolf-bot[bot]"}, "body": f"{MARKER}\nreport"},
                           {"id": 4, "user": {"login": "wolf-bot[bot]"}, "body": None}])
             + json.dumps([{"id": 5, "user": {"login": "wolf-bot[bot]"}, "body": f"{MARKER}\nolder dup"}]))

    def lookup(login: str) -> str:
        return subprocess.run([jq, "-rs", "--arg", "l", login, m.group(1)], input=pages, capture_output=True,
                              text=True, check=True).stdout.strip()

    assert lookup("wolf-bot[bot]") == "3"
    assert lookup("nobody") == ""
