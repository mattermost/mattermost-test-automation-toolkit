#!/usr/bin/env python3
# Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
# See LICENSE.txt for license information.
"""Append-only log of vetted false-positive patterns, matched into future hunter prompts.

usage: lessons.py add '<json>'          append one lesson (validated; existing lines are never rewritten)
       lessons.py filter <hunt_dir>     list failing tests a lesson's failure_regex explains (they move to HELD)
       lessons.py probes <diff.patch>   print the "miss" lessons that apply to this diff (probes for hunters)
       lessons.py match <ctx.json>      print the top 5 lessons for this context
Only add a lesson after a failure was root-caused to the pattern with a diagnostic run. Retirements are append-only
lines too ({"retire": "L002", "reason": ...}); like any lesson change they apply once they land on the base branch.
"""
from __future__ import annotations

import sys

sys.dont_write_bytecode = True
if not sys.pycache_prefix:
    sys.pycache_prefix = "/dev/null/hunt-pyc"

import fcntl
import fnmatch
import json
import os
import re
import uuid
from pathlib import Path
from typing import Any

import trusted
from hunt_common import LESSONS_FILE

REQUIRED = ("pattern", "applies_to", "keywords", "symptom", "check", "source_pr")
TOP = 5
KINDS = ("fp", "miss")


def kind_of(lesson: dict[str, Any]) -> str:
    """Rows written before kinds existed are false-positive lessons."""
    return lesson.get("kind", "fp")


def _append_line(path: Path, record: dict[str, Any], unique_pattern: bool = False) -> None:
    """Append one JSON line under an exclusive flock so parallel sessions never interleave or race a duplicate check."""
    with path.open("a+") as fh:
        fcntl.flock(fh, fcntl.LOCK_EX)
        try:
            if unique_pattern:
                fh.seek(0)
                for line in fh.read().splitlines():
                    if line.strip() and json.loads(line).get("pattern") == record["pattern"]:
                        raise ValueError(f"duplicate pattern: {record['pattern']}")
            fh.seek(0, os.SEEK_END)
            fh.write(json.dumps(record) + "\n")
            fh.flush()
        finally:
            fcntl.flock(fh, fcntl.LOCK_UN)


def _is_writable_target(path: Path) -> bool:
    if path.exists():
        return os.access(path, os.W_OK) and os.access(path.parent, os.W_OK)
    return path.parent.is_dir() and os.access(path.parent, os.W_OK)


def overlay_file() -> Path | None:
    """Writable overlay path for user-local lesson additions/retirements when cached read-only or overridden."""
    state_dir = os.environ.get("HUNT_STATE_DIR", "").strip()
    if state_dir:
        return Path(state_dir).expanduser().resolve() / LESSONS_FILE.name
    plugin_data = os.environ.get("CLAUDE_PLUGIN_DATA", "").strip()
    if plugin_data:
        return Path(plugin_data).expanduser().resolve() / LESSONS_FILE.name
    if not _is_writable_target(LESSONS_FILE):
        xdg = os.environ.get("XDG_STATE_HOME", "").strip()
        base = Path(xdg).expanduser() if xdg else Path.home() / ".local" / "state"
        return base.resolve() / "matterwolf" / LESSONS_FILE.name
    return None


def _write_path(path: Path | None) -> Path:
    resolved = LESSONS_FILE if path is None else path
    if path is not None and path.resolve() != LESSONS_FILE.resolve():
        return path
    ov = overlay_file()
    if ov is not None:
        ov.parent.mkdir(parents=True, exist_ok=True)
        return ov
    return resolved


def _parse_jsonl(text: str) -> list[dict[str, Any]]:
    return [json.loads(line) for line in text.splitlines() if line.strip()]


def _records(path: Path | None) -> list[dict[str, Any]]:
    if path is not None:
        return _parse_jsonl(path.read_text()) if path.exists() else []
    rows = _parse_jsonl(trusted.read(LESSONS_FILE.name, skill_dir=LESSONS_FILE.parent))
    ov = overlay_file()
    if ov is not None and ov.exists():
        rows.extend(_parse_jsonl(ov.read_text()))
    return rows


def load(path: Path | None = None, include_retired: bool = False) -> list[dict[str, Any]]:
    """Lessons from the trusted base ref by default; from `path` when given (adding a lesson, tests). Retired lessons
    are left out unless include_retired."""
    records = _records(path)
    retired = {r["retire"] for r in records if "retire" in r}
    return [r for r in records if "retire" not in r and (include_retired or r.get("id") not in retired)]


def validate_candidate(lesson: dict[str, Any], base: Path | None = None) -> None:
    """A false-positive lesson must point at a fixture (path under `base`, default the lessons directory) that
    reproduces the false positive: the file exists and, when the lesson has a failure_regex, the regex matches it.
    Raises ValueError otherwise. Miss lessons need no fixture."""
    kind = kind_of(lesson)
    if kind not in KINDS:
        raise ValueError(f"kind must be one of {KINDS}")
    regex = lesson.get("failure_regex")
    if regex:
        try:
            re.compile(regex)
        except re.error as e:
            raise ValueError(f"failure_regex does not compile: {e}") from e
    if kind != "fp":
        return
    ref = lesson.get("fixture")
    if not ref or not isinstance(ref, str):
        raise ValueError("fp lesson needs a 'fixture' path that reproduces its false positive")
    root = (base or LESSONS_FILE.parent).resolve()
    target = (root / ref).resolve()
    if not target.is_relative_to(root):
        raise ValueError(f"fixture escapes {root}: {ref}")
    if not target.is_file():
        raise ValueError(f"fixture not found: {ref}")
    if regex and not re.search(regex, target.read_text(errors="replace"), re.MULTILINE):
        raise ValueError(f"failure_regex does not match fixture {ref}: it does not reproduce the false positive")


def add(lesson: dict[str, Any], path: Path | None = None, fixture_base: Path | None = None,
        require_fixture: bool = False) -> dict[str, Any]:
    missing = [k for k in REQUIRED if not lesson.get(k)]
    if missing:
        raise ValueError(f"lesson missing {missing}")
    if not isinstance(lesson["applies_to"].get("path_globs"), list):
        raise TypeError("applies_to.path_globs must be a list")
    if require_fixture or "kind" in lesson or "failure_regex" in lesson:
        validate_candidate(lesson, fixture_base)
    # random ids: concurrent appenders cannot collide, and ids are never reused
    lesson = {"id": f"L-{uuid.uuid4().hex[:12]}", **{k: v for k, v in lesson.items() if k != "id"}}
    target = _write_path(path)
    if (path is None or path.resolve() == LESSONS_FILE.resolve()) and any(
        r.get("pattern") == lesson["pattern"] for r in _records(None)
    ):
        raise ValueError(f"duplicate pattern: {lesson['pattern']}")
    _append_line(target, lesson, unique_pattern=True)
    return lesson


def score(lesson: dict[str, Any], files: list[str], text: str) -> int:
    globs = lesson["applies_to"].get("path_globs", [])
    langs = set(lesson["applies_to"].get("lang", []))
    file_langs = {"go" if f.endswith(".go") else "jest" for f in files}
    if langs and not langs & file_langs:
        return 0
    path_hits = sum(1 for f in files if any(fnmatch.fnmatch(f, g) for g in globs))
    kw_hits = sum(1 for k in lesson["keywords"] if k.lower() in text)
    if globs and lesson.get("keywords"):
        return 3 * path_hits + kw_hits if (path_hits > 0 and kw_hits > 0) else 0
    return 3 * path_hits + kw_hits if (path_hits or kw_hits) else 0


def _top_matches(items: list[dict[str, Any]], files: list[str], text: str) -> list[dict[str, Any]]:
    ranked = sorted(((score(lsn, files, text), i, lsn) for i, lsn in enumerate(items)), key=lambda t: (-t[0], t[1]))
    return [lsn for s, _, lsn in ranked if s > 0][:TOP]


def match(ctx: dict[str, Any], lessons: list[dict[str, Any]] | None = None) -> list[dict[str, Any]]:
    """Lessons still shown to hunters as prompt text: fp lessons without a failure_regex. Those with one are applied
    after the run by post_filter; miss lessons go through probes_for."""
    items = [lsn for lsn in (load() if lessons is None else lessons) if kind_of(lsn) == "fp" and not lsn.get("failure_regex")]
    return _top_matches(items, [c["file"] for c in ctx.get("changed_files_head_source", [])],
                        ctx.get("diff_production_code", "").lower())


def _diff_files(diff: str) -> list[str]:
    return sorted({m.group(1) for m in re.finditer(r"^\+\+\+ b/(\S+)", diff, re.MULTILINE)})


def probes_for(diff: str, lessons: list[dict[str, Any]] | None = None) -> list[dict[str, Any]]:
    """Miss lessons (bugs earlier hunts failed to find) that apply to this diff, best first; fed to hunters as probes."""
    items = [lsn for lsn in (load() if lessons is None else lessons) if kind_of(lsn) == "miss"]
    return _top_matches(items, _diff_files(diff), diff.lower())


def render_probes(probes: list[dict[str, Any]]) -> str:
    if not probes:
        return ""
    rows = "\n".join(f"- {p['pattern']}: {p['symptom']} Probe: {p['check']}" for p in probes)
    return "\nBugs earlier hunts missed in similar code. Probe for them:\n" + rows + "\n"


def post_filter(hdir: Path, lessons: list[dict[str, Any]] | None = None) -> list[dict[str, str]]:
    """Failing tests whose head failure text matches an fp lesson's failure_regex, from <hdir>/run_*.messages.json.
    Returns [{test_id, lesson_id}] (first matching lesson per test) for the caller to move to HELD and log."""
    msg_files = sorted(Path(hdir).glob("run_*.messages.json"))
    if not msg_files:
        return []
    lessons = load() if lessons is None else lessons
    rules = [(lsn["id"], re.compile(lsn["failure_regex"], re.MULTILINE)) for lsn in lessons
             if kind_of(lsn) == "fp" and lsn.get("failure_regex")]
    out: list[dict[str, str]] = []
    seen: set[str] = set()
    for f in msg_files:
        for test_id, msg in json.loads(f.read_text()).items():
            if test_id in seen:
                continue
            for lid, rx in rules:
                if rx.search(str(msg)):
                    seen.add(test_id)
                    out.append({"test_id": test_id, "lesson_id": lid})
                    break
    return out


def counts_line(applied: int, matched: int) -> str:
    return f"lessons applied {applied}, matched {matched}"


def render(matched: list[dict[str, Any]]) -> str:
    if not matched:
        return ""
    rows = "\n".join(f"- {m['pattern']}: {m['symptom']} Avoid it: {m['check']}" for m in matched)
    return ("\nKnown false-positive patterns from earlier hunts. Do not write tests that fail only because of these:\n"
            + rows + "\n")


def main(argv: list[str]) -> None:
    if argv[1:2] == ["add"]:
        print(json.dumps(add(json.loads(argv[2]), require_fixture=True)))
    elif argv[1:2] == ["filter"]:
        held = post_filter(Path(argv[2]))
        for h in held:
            print(json.dumps(h))
        print(counts_line(len(held), len({h["lesson_id"] for h in held})))
    elif argv[1:2] == ["probes"]:
        for p in probes_for(Path(argv[2]).read_text()):
            print(json.dumps(p))
    elif argv[1:2] == ["match"]:
        for m in match(json.loads(Path(argv[2]).read_text())):
            print(json.dumps(m))
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main(sys.argv)
