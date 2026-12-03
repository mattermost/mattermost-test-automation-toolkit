---
name: hunt
description: Mode A (caller invariants), Mode B (PR/release-promise falsifier), and Mode R (CodeRabbit review-claim verifier) bug hunt on one mattermost/mattermost PR or release/commit range, orchestrated by hunt.py with merge-base vetting and sandboxed execution. Use when asked to hunt, bug-hunt or falsify a Mattermost PR or release diff.
argument-hint: <pr_number | base...head> [--first-batch] [--breakers-only] [--fresh] [--force] [--modes A,B,R] [--no-prompt-cache]
disable-model-invocation: true
---

Hunt `$ARGUMENTS`. Target `<target>` is either a PR number (`40260`) or a git branch/tag/commit range (`release-11...release-12`, `base..head`; strip spaces around `..`/`...` so it is one shell argument). All runtime orchestration lives in `<this dir>/scripts/hunt.py`, which writes state under `HUNT_SCRATCH` (default `<tmp>/hunt`) and appends telemetry to `hunt_ledger.jsonl`.

Rules:
- Never edit model responses, generated hunter tests, or `hunt<key>/` state manually. Nothing is posted to GitHub and nothing is committed unless the user asks.
- Run one `hunt.py` invocation at a time per target (a driver lock prevents concurrent runs with `INFRA_ERROR`). For multiple PRs in parallel, use `scripts/orchestrate.py` (isolated `HUNT_MM` + scratch per worker).
- For slow hunts, run `hunt.py` in the background and wait for its completion notification; never poll with `ScheduleWakeup`, `CronCreate`, or `/loop`.

## 1. Run the hunt

```bash
python3 <this dir>/scripts/hunt.py <target> [--first-batch] [--breakers-only] [--fresh] [--force] [--modes A,B,R] [--no-prompt-cache]
# multi-PR fan-out (isolated clones):
python3 <this dir>/scripts/orchestrate.py <pr> [<pr> ...] [--workers N] [--breakers-only] [--first-batch]
```

What `hunt.py` executes deterministically:
1. **Trust gate and isolation:** verifies skill scripts, `RELIABILITY.md`, `lessons.jsonl`, prompts, and `../../verify/scripts/pr_server.py` against the base-branch copy (`trusted.py check`), and requires Docker `--network=none` container execution (`HUNT_SANDBOX_IMAGE`, default `matterwolf-sandbox:local`, or `HUNT_ALLOW_UNSANDBOXED=1` for trusted local dev) with stripped env vars and `npm ci --ignore-scripts`.
2. **Prepare and context (`prepare.py`, `ctx.py`):** creates head and merge-base worktrees (`base..head` uses `base` directly; `base...head` uses merge-base), checks at least 2 GiB free under `HUNT_SCRATCH`, and splits huntable source files into ranked batches (all batches run by default unless `--first-batch` is passed).
   - Completed hunts for the same `(target, head, merge_base, prompt_version)` skip cleanly (`exit 0`) unless `--force` or `--fresh` is passed; docs-only and test-only diffs skip with `exit 0` and zero model calls.
   - If the PR touches `webapp/` or a server API a UI page calls and `../../verify/scripts/pr_server.py` is installed, you may also start `python3 <this dir>/../verify/scripts/pr_server.py images <target> --pull --hunt-dir <hunt_dir>` in parallel for a follow-up `/verify` check.
3. **Stage0 model-free breakers (before any LLM):** `breakers/stage0.py` emits reliability templates (R03/R08/R09/R10/R11), sibling/differential stubs, and PR promise bullets → `breakers/stage0.json`. Then `old_tests.py` and `pr_tests.py` run. `--breakers-only` or `HUNT_LLM=0` stops after Stage0 + report (no hunter dispatch).
4. **Stage1 parallel hunters (optional LLM):**
   - **Mode A** (caller invariants + `RELIABILITY.md` rules + Go fuzzing + changed-line coverage + one empty retry).
   - **Mode B** (PR/release-promise falsifier + caller contract checks).
   - **Mode R** (CodeRabbit review-claim verifier; skipped automatically for range targets or 0 qualifying threads; runs passing tests 3x so flaky claims stay `UNPROVABLE_DYNAMICALLY`).
   - Dispatches run through `dispatch.py` (`HUNT_DISPATCH_CMD` override — see `scripts/adapters/` for Claude/OpenAI/stub — or `claude -p --tools ''`, `DISABLE_PROMPT_CACHING=1` / `--no-prompt-cache`, `$HUNT_BUDGET_USD` default 1.5 cap), with one `COMPILE_ERROR` repair round per tag.
5. **Merge-base vetting, skeptic, and dual-lane report:** vets `FAIL_3_OF_3` head failures on the merge-base (`NEW_PR_BUG`, `PRE_EXISTING`, `NEW_API`, …), runs the skeptic (`KEEP` / `DROP` / `HELD`; `$HUNT_JUDGE_VOTES`), writes **post-lane** `findings.json` (`NEW_PR_BUG` only for sticky comments) and **triage-lane** `triage.json` (promises, `OLD_TEST_*`, `NEW_API`, HELD, Stage0 gaps). Preview triage with `report.py comment --triage <target>` (never sticky by default). Sticky posts at most 3 post-lane findings; skipped when `HUNT_SHADOW_ONLY=1` or `$HUNT_SCRATCH/POSTING_DISABLED` exists.

Exit codes: `0` done/skipped, `1` usage, `2` `INFRA_ERROR` (fix environment and rerun; never report as clean), `5` `SCHEMA_MISMATCH` (pass `--fresh`).

## 2. Present the report in chat

Read `<hunt_dir>/audit.md`, `<hunt_dir>/findings.json`, and (when present) `<hunt_dir>/review_verdicts.json` and `<hunt_dir>/old_tests.messages.json`:

- **Confidence tier** (never report a bare "Clean"):
  - `Bug Proven` (kept `NEW_PR_BUG` with `STRONG` fix-commit check), `Regression, needs review` (kept `NEW_PR_BUG`), `Behaviour change, needs review` (kept `NEW_API`), `Partial or Unverified Coverage` (list every gap explicitly: deferred batches, `EMPTY`, `NOT_RUN`, `FLAKY`, `UNPROVABLE_DYNAMICALLY`, unmeasured coverage, or `BASE_SUBSTITUTION`), or `No finding survived vetting`.
- **Findings (`findings.json`):** for each kept finding, report `severity`, `disposition`, `impact`, `file_line` (`root_cause`), `caller` / `entry_point`, and exact `repro_cmd`. Note any `PRE_EXISTING` Mode R `PROVEN` bugs separately.
- **Mode R verdicts, `old_tests`, `pr_tests`, `/verify` compare (`SAME` / `DIFF` / `REGRESSION` / `BOTH_FAIL`), and `HELD` / `DROP` summary** from `audit.md`.
- If kept `NEW_PR_BUG` findings exist, offer to draft a review comment (never post it) and mention exporting regression tests.

## 3. Optional follow-ups

- **Export kept `NEW_PR_BUG` tests** before worktrees are recycled:
  ```bash
  python3 <this dir>/scripts/hunt.py export <target> [--out <dir>] [--force]
  ```
  Writes kept `NEW_PR_BUG` test files and `export_manifest.json` under `<out>` (default `<hunt_dir>/exported`).
- **PR comment preview** (offline formatter; prints `<!-- matterwolf-report -->` markdown only for high-signal findings):
  ```bash
  python3 <this dir>/scripts/report.py comment <target>
  ```
- **Record a vetted false positive** (only after root-causing with a fixture): `python3 <this dir>/scripts/lessons.py add '<json>'`.
