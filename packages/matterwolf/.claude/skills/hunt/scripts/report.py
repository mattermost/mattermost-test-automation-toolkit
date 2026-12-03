#!/usr/bin/env python3
# Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
# See LICENSE.txt for license information.
"""Driver output: findings.json (author-facing KEEP items only), audit.md (tiers, gaps, HELD, telemetry), and PR comments.

usage: report.py <pr | base..head | base...head>
       report.py comment <pr | base..head | base...head>        the sticky PR comment, empty when not high-signal
       report.py comment-clear <pr | base..head | base...head>  the note that replaces it after a later clean hunt

findings.json is a JSON array; each item matches finding.schema.json. It is built from the rows verdict.json keeps, so
every item already passed verdict.admissibility(). Kept rows are grouped by root cause before they reach the author:
rows that name the exact same file_line are one bug. The group's most severe row is the item; the others go in its
`related` list. Rows on different lines are never merged, so a duplicate can remain but a distinct bug is never
hidden. The skeptic's `reason` is the impact sentence, except on a row admitted by its STRONG fix over the skeptic's
decision, whose impact is the mechanical result; NOT_CHECKED lists what the driver does not verify.
audit.md keeps everything else: the confidence tier with its gaps, HELD rows with reasons, coverage floor, and the
telemetry summary (wall seconds, tokens and cost per stage and in total).
"""
from __future__ import annotations

import sys

sys.dont_write_bytecode = True
if not sys.pycache_prefix:
    sys.pycache_prefix = "/dev/null/hunt-pyc"

import os
import re
from pathlib import Path
from typing import Any

import ledger
import telemetry
from hunt_common import hunt_dir, read_dict, read_optional_json, read_state, write_json
from verdict import disposition_counts, disposition_for
from verdicts import Verdict

FINDING_KEYS = ("impact", "severity", "disposition", "actor_roles", "entry_point", "repro_cmd", "base_result",
                "head_result", "contradicts", "file_line", "checked", "not_checked", "root_cause")
_SEVERITY_RANK = {"critical": 0, "major": 1, "minor": 2}
NOT_CHECKED = ["actor roles: the role matrix is not run by the driver",
               "PR text: no check of the description or commit message (contradicts is null)"]
_HIGH_SIGNAL_TIERS = frozenset({"Bug Proven", "Regression, needs review", "Behaviour change, needs review"})
COMMENT_MARKER = "<!-- matterwolf-report -->"
_TIER_LINE_RE = re.compile(r"^- Confidence tier:\s+\*\*(.+?)\*\*", re.M)


def _impact(row: dict[str, Any]) -> str:
    if row.get("decision") == Verdict.KEEP.value:
        return str(row.get("reason", ""))
    return f"{row.get('id')}: fails 3/3 on head, passes 3/3 on the merge-base and 3/3 on the fix commit (STRONG)"


def finding(row: dict[str, Any]) -> dict[str, Any]:
    """One author-facing item from a KEEP row. Test rows fail 3 of 3 on head."""
    is_diff = row.get("source") == "D"
    mech = str(row.get("mechanical_verdict") or "")
    base_result = "DIFF" if is_diff else (Verdict.NEW_API.value if mech == Verdict.NEW_API.value else Verdict.NEW_PR_BUG.value)
    checked = [f"mechanical verdict {row.get('mechanical_verdict')} for {row.get('id')}",
               f"caller: {row.get('caller')}", f"evidence: {row.get('evidence_path')}"]
    if row.get("fix_check"):
        checked.append(f"fix check: {row['fix_check']}")
    return {
        "impact": _impact(row),
        "severity": row["severity"],
        "disposition": disposition_for(row),
        "actor_roles": [],
        "entry_point": row["entry_point"],
        "repro_cmd": row["repro_cmd"],
        "base_result": base_result,
        "head_result": "DIFF" if is_diff else Verdict.FAIL_3_OF_3.value,
        "contradicts": None,
        "file_line": row["file_line"],
        "checked": checked,
        "not_checked": list(NOT_CHECKED),
    }


def group_root_causes(rows: list[dict[str, Any]]) -> list[list[dict[str, Any]]]:
    """Kept rows grouped by root cause: rows that name the exact same file_line are one bug. Rows on different lines
    stay separate, even in one function, so a distinct bug is never folded under another (PR 40336: a BOM-trim bug
    and a truncation bug 3 lines apart). Within a group the most severe row leads, then the lowest id."""
    groups: dict[str, list[dict[str, Any]]] = {}
    for n, r in enumerate(rows):  # a row with no file_line is its own group: nothing proves it shares a cause
        key = str(r.get("file_line", "")).strip()
        groups.setdefault(key or f"\0{n}", []).append(r)
    out = [sorted(g, key=lambda r: (_SEVERITY_RANK.get(str(r.get("severity")), 9), str(r.get("id", ""))))
           for _, g in sorted(groups.items())]
    return out


def grouped_findings(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    out = []
    for g in group_root_causes(rows):
        item = finding(g[0])
        item["root_cause"] = str(g[0].get("file_line", "")).strip() or str(g[0].get("id", "unknown"))
        if len(g) > 1:
            item["related"] = [{"id": str(r.get("id", "")), "file_line": str(r.get("file_line", "")),
                                "repro_cmd": str(r.get("repro_cmd", "")), "impact": _impact(r)}
                               for r in g[1:]]
        out.append(item)
    return out


def _tier(hdir: Path, state: dict[str, Any], keep: list[dict[str, Any]], driver_gaps: list[str],
          held: int = 0) -> tuple[str, list[str], int, int]:
    """(tier, gaps, changed lines reached, executable changed lines)."""
    counts, _caught, reached, executable, mode_gaps = ledger._aggregate_modes(hdir)
    deferred, _skip = ledger._skipped_info(hdir)
    verdicts = read_dict(hdir / "review_verdicts.json").get("verdicts")
    tier, gaps = ledger._tier_and_gaps(hdir, counts, reached, executable, deferred, len(ledger._batch_dirs(hdir)),
                                       int(state.get("batches") or 1), mode_gaps,
                                       verdicts if isinstance(verdicts, dict) else {},
                                       require_verdict_json=True)
    sub_gaps = ledger.base_substitution_gap(hdir)
    if keep:
        return (ledger.keep_tier(hdir, keep),
                list(dict.fromkeys([*driver_gaps, *sub_gaps, *ledger.keep_gaps(hdir, keep)])),
                reached, executable)
    if tier in _HIGH_SIGNAL_TIERS:  # a vetted row the lesson filter held
        tier, gaps = "Partial or Unverified Coverage", ["findings held by a false-positive lesson", *sub_gaps]
    if held:  # an unresolved candidate is neither a finding nor evidence of a clean PR
        tier, gaps = "Partial or Unverified Coverage", [*gaps, f"{held} candidate(s) HELD: unresolved, not reported"]
    if driver_gaps or sub_gaps:
        tier = "Partial or Unverified Coverage"
    return tier, list(dict.fromkeys([*gaps, *driver_gaps, *sub_gaps])), reached, executable


def _telemetry_table(hdir: Path) -> tuple[list[str], float, str, float]:
    summary = telemetry.summarize(hdir)
    rows = [
        "| stage | runs | secs | tokens in | cache write | cache read | tokens out | cost USD | failures |",
        "|---|---:|---:|---:|---:|---:|---:|---:|---:|",
    ]
    for name, b in sorted(summary["by_stage"].items()):
        rows.append(f"| {name} | {b['count']} | {b['secs']:.1f} | {b['tokens_in']} | {b['cache_write']} | "
                    f"{b['cache_read']} | {b['tokens_out']} | {b['cost_usd']:.4f} | {b['failures']} |")
    wall = sum(b["secs"] for name, b in summary["by_stage"].items() if name.startswith("step:"))
    s = summary
    tokens = f"{s['tokens_in']} ({s['cache_write']} / {s['cache_read']}) / {s['tokens_out']}"
    return rows, wall, tokens, s["total_cost_usd"]


def write(hdir: Path, target: str) -> dict[str, Any]:
    state = read_state(hdir)
    prep = read_dict(hdir / "prepare.json")
    keep, not_kept = ledger.resolved_verdicts(hdir, require_verdict_json=True)
    # The skeptic's DROP is a decision (the evidence shows no bug); only the rest are unresolved.
    dropped: list[dict[str, Any]] = []
    held: list[dict[str, Any]] = []
    for h in not_kept:
        is_drop = str(h.get("row", {}).get("decision", "")).upper() == Verdict.DROP.value
        (dropped if is_drop else held).append(h)
    driver_gaps = sorted(f"{k}: {v}" for k, v in read_dict(hdir / "driver.json").get("gaps", {}).items())
    findings = grouped_findings(keep)
    for f in findings:
        if set(FINDING_KEYS) - set(f):
            raise ValueError("finding is missing keys")
    write_json(hdir / "findings.json", findings)
    tier, gaps, reached, executable = _tier(hdir, state, keep, driver_gaps, held=len(held))
    disp_counts = disposition_counts(keep, not_kept, read_dict(hdir / "driver.json").get("gaps"))
    rows, wall, tokens, cost = _telemetry_table(hdir)
    lines = [
        f"# Hunt audit: {target}", "",
        f"- Head: `{prep.get('head', state.get('head', ''))}`",
        f"- Base: `{prep.get('merge_base', state.get('merge_base', ''))}` ({prep.get('base_mode', 'merge-base')})",
        f"- Schema: {prep.get('schema_version', 'unversioned')}",
        f"- Confidence tier: **{tier}**", "",
        "## Summary",
        f"- Findings kept: {len(findings)} root cause(s) from {len(keep)} test(s)",
        f"- Held: {len(held)}, Dropped: {len(dropped)}, Gaps: {len(gaps)}",
        f"- Dispositions: defect={disp_counts['defect']}, environment={disp_counts['environment']}, test={disp_counts['test']}",
        "",
        f"## Gaps ({len(gaps)})", *([f"- {g}" for g in gaps] or ["- none"]), "",
        f"## Findings kept: {len(findings)} root cause(s) from {len(keep)} test(s) (see findings.json)",
        *[f"- `{f['root_cause']}` ({f['severity']}, disposition={f['disposition']}): {len(f.get('related', [])) + 1} test(s)"
          for f in findings], "",
        f"## HELD ({len(held)})",
    ]
    for h in held:
        row = h.get("row", {})
        reasons = [str(x) for x in h.get("reasons", [])]
        disp = disposition_for(row, reasons)
        lines.append(f"- `{row.get('id')}` ({row.get('source')}, disposition={disp}): {'; '.join(reasons)}")
    if not held:
        lines.append("- none")
    lines += ["", f"## Dropped by the skeptic ({len(dropped)})"]
    for h in dropped:
        row = h.get("row", {})
        reasons = [str(x) for x in h.get("reasons", [])]
        disp = disposition_for(row, reasons)
        lines.append(f"- `{row.get('id')}` ({row.get('source')}, disposition={disp}): {row.get('reason', '')}")
    if not dropped:
        lines.append("- none")
    lines += ["", "## Coverage", f"- changed lines reached: {reached}/{executable} (Mode A)", "",
              "## Telemetry", f"- Wall seconds (steps): {wall:.1f}", f"- Tokens in (cache write / cache read) / out: {tokens}",
              f"- Cost USD: {cost:.4f}", "", *rows, ""]
    (hdir / "audit.md").write_text("\n".join(lines) + "\n")
    print(f"[report] {len(findings)} finding(s) ({len(keep)} kept tests), {len(held)} held, {len(dropped)} dropped, "
          f"tier: {tier}")
    print(f"[report] {hdir / 'findings.json'}")
    print(f"[report] {hdir / 'audit.md'}")
    return {"tier": tier, "findings": len(findings), "kept_tests": len(keep), "held": len(held),
            "dropped": len(dropped)}


def _comment_tier(hdir: Path, findings: list[dict[str, Any]]) -> str:
    audit_path = hdir / "audit.md"
    if audit_path.is_file():
        m = _TIER_LINE_RE.search(audit_path.read_text(encoding="utf-8", errors="replace"))
        if m:
            return m.group(1).strip()
    keep, _ = ledger.resolved_verdicts(hdir, require_verdict_json=True)
    if keep:
        return ledger.keep_tier(hdir, keep)
    if any(any(str(c).startswith("fix check: STRONG") for c in (f.get("checked") or [])) for f in findings):
        return "Bug Proven"
    if any(f.get("base_result") == Verdict.NEW_PR_BUG.value for f in findings):
        return "Regression, needs review"
    return "Behaviour change, needs review"


# The comment is posted under a bot identity on someone else's PR, and every field below is model text that may echo the
# untrusted PR. Each one goes into a code span or a fenced block whose backtick run is longer than any inside it, so
# nothing it says renders: no @mention, link, image, HTML, heading or early end of the comment.
_COMMENT_LIMIT = 60_000  # GitHub refuses bodies over 65,536 characters
_FIELD_LIMIT = 1_500


def _clip(text: object, limit: int) -> str:
    s = str(text)
    return s if len(s) <= limit else s[:limit] + " [truncated]"


def _fence_for(s: str, minimum: int) -> str:
    return "`" * max(minimum, max((len(r) for r in re.findall(r"`+", s)), default=0) + 1)


def _code_span(text: object, limit: int = 200) -> str:
    s = " ".join(_clip(text, limit).split()) or "unknown"
    tick, pad = _fence_for(s, 1), " " if s[0] == "`" or s[-1] == "`" else ""
    return f"{tick}{pad}{s}{pad}{tick}"


def _code_block(text: object, limit: int = _FIELD_LIMIT) -> str:
    s = _clip(text, limit)
    fence = _fence_for(s, 3)
    return f"{fence}text\n{s}\n{fence}"


def _run_footer() -> str:
    server_url = os.environ.get("GITHUB_SERVER_URL", "").strip()
    repo = os.environ.get("GITHUB_REPOSITORY", "").strip()
    run_id = os.environ.get("GITHUB_RUN_ID", "").strip()
    if server_url and repo and run_id:
        run_url = f"{server_url.rstrip('/')}/{repo}/actions/runs/{run_id}"
        return f"_Full audit (`audit.md`, `findings.json`, and run logs) is attached to [this workflow run]({run_url})._"
    return "_Full audit (`audit.md`, `findings.json`, and run logs) is available in the workflow artifacts._"


def format_pr_comment(hdir: Path, target: str) -> str:
    """Format a sticky high-signal PR comment, or empty string when findings are absent or tier is low-signal."""
    raw = read_optional_json(hdir / "findings.json")
    if not isinstance(raw, list) or not raw:
        return ""
    findings = [item for item in raw if isinstance(item, dict)]
    if not findings:
        return ""
    tier = _comment_tier(hdir, findings)
    if tier not in _HIGH_SIGNAL_TIERS:
        return ""

    head = [
        COMMENT_MARKER,
        f"## MatterWolf Bug Hunt ({_code_span(target)}): **{tier}**",
        "",
        f"Found **{len(findings)}** kept finding(s):",
        "",
    ]
    footer = _run_footer()
    budget = _COMMENT_LIMIT - sum(len(x) + 1 for x in head) - len(footer) - 200
    blocks: list[str] = []
    for idx, f in enumerate(findings, 1):
        block = "\n".join([
            (f"### {idx}. {_code_span(f.get('root_cause'))} ({_code_span(f.get('severity'), 20)}, "
             f"disposition: {_code_span(f.get('disposition') or 'defect', 20)})"),
            f"**Entry point:** {_code_span(f.get('entry_point'), 300)}",
            "", "**Impact:**", _code_block(f.get("impact") or ""),
            "", "**Reproduce:**", _code_block(f.get("repro_cmd") or ""), "", ""])
        if len(block) > budget:
            blocks.append(f"_...and {len(findings) - idx + 1} more finding(s) in the workflow artifacts._\n\n")
            break
        budget -= len(block)
        blocks.append(block)
    return "\n".join(head) + "\n" + "".join(blocks) + footer + "\n"


def format_clear_comment(hdir: Path, target: str) -> str:
    """What replaces an earlier sticky comment when this hunt has nothing high-signal to say. It names the head that was
    hunted (prepare.json), not the PR's current head, and does not call the PR clean: low-signal gaps may remain."""
    sha = str(read_dict(hdir / "prepare.json").get("head") or read_dict(hdir / "state.json").get("head") or "unknown")
    return "\n".join([
        COMMENT_MARKER,
        f"## MatterWolf Bug Hunt ({_code_span(target)})",
        "",
        f"No high-signal findings as of {_code_span(sha[:10], 40)}; the earlier report on this PR no longer applies.",
        "",
        _run_footer(),
    ]) + "\n"


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if args in (["-h"], ["--help"]):
        print(__doc__)
        return 0
    if len(args) == 2 and args[0] == "comment":
        sys.stdout.write(format_pr_comment(hunt_dir(args[1]), args[1]))
        return 0
    if len(args) == 2 and args[0] == "comment-clear":
        sys.stdout.write(format_clear_comment(hunt_dir(args[1]), args[1]))
        return 0
    if len(args) != 1 or args[0].startswith("-"):
        print(__doc__, file=sys.stderr)
        return 1
    write(hunt_dir(args[0]), args[0])
    return 0


if __name__ == "__main__":
    sys.exit(main())
