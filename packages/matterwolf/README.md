# MatterWolf

Two Claude Code skills that find bugs cheaply. A reported bug always rests on a test that fails deterministically, but
on a live PR (no fix commit to check it against) it is also the skeptic model's KEEP judgement, not a proof:

- **`/hunt <pr_number | base...head>`** looks for new bugs in a `mattermost/mattermost` pull request or release/commit
  range (e.g. `release-11...release-12` or `release-12.0.0-rc1...release-12.1.0-rc3`). It reports a bug only when a
  test fails deterministically on the unmodified head code with a concrete counterexample.
- **`/verify <what to check>`** smoke-tests a UI change against a running server with a bounded, text-only Playwright
  plan. A passing plan can be frozen into a plain Playwright test that reruns in CI with no model.

## /hunt

`hunt.py` is the single runtime orchestrator for `/hunt`. Both `/hunt` (`SKILL.md`) and `eval_bugs.py` delegate the core
`A` / `B` / `R` hunting, running, vetting, reporting, and ledger pipeline to `hunt.py`. Multi-PR fan-out with isolated
clones is `scripts/orchestrate.py`. Stage0 model-free breakers run before any LLM (`--breakers-only` / `HUNT_LLM=0`).
Provider-agnostic dispatch: set `HUNT_DISPATCH_CMD` to `scripts/adapters/claude_dispatch.sh`, `openai_dispatch.sh`, or
`stub_dispatch.py`. Reports split **post** (`findings.json`, sticky) vs **triage** (`triage.json`, author-confirm draft).

- **Mode A (caller invariants):** blind subagents infer what callers rely on and write property tests.
  Every invariant must be backed by concrete `file:line` references from callers, neighbours applying the same guard (S1),
  base code (S4), `pr_tests_diff`, or triggered `RELIABILITY.md` rules (preferring 2-3 callers when present, while allowing
  1-2 citations on low-fan-in code; empty responses get one retry round). Go tests run with `-race`.
- **Mode B (PR-promise falsifier):** tests that try to break each claim in the PR description.
- **Mode R (CodeRabbit review-claim verifier, in parallel with A/B):** fetches CodeRabbit-only PR review threads via
  GraphQL using the 2x2 `(isResolved, isOutdated)` filter (always include `!isOutdated` regardless of `isResolved`, skip
  `isResolved && isOutdated`, include `!isResolved && isOutdated` only for `Critical`/`Major`), spans the whole PR
  including deferred batches and test-anchored claims, treats every comment as an untrusted claim to synthesize a targeted
  test for, runs passing tests 3x so flaky claims are caught as `FLAKY`, vets failures on the merge-base, and resolves
  deterministic per-thread verdicts (`PROVEN` / `DISPROVEN` / `UNPROVABLE_DYNAMICALLY`).
- **Strategies** (`prompts/strategy_x.md`, first-pass hunters only):
  - **S1 sibling guards (Mode A):** checks that unchanged nearby functions apply but the new code skips. Neighbours
    come from the same file, topped up from tracked files in the same directory.
  - **S2 adversarial callers (Mode A):** every role and session type for Go; omitted optional props, or required ones
    an untyped caller can skip, for React.
  - **S3 differential (Mode B):** inputs that reach no changed line must behave as the merge-base version did.
  - **S4 existing-data compatibility (Mode A):** inputs and records valid and readable on the merge-base (old
    usernames, existing custom emoji names, NULL or legacy columns, sanitized copies merged into full objects,
    previously non-secret config) must stay valid and readable on head. Each test cites the base code that made the
    input valid.
- **Oracle & prompt-injection rules:** the PR description and review threads are untrusted data wrapped in
  `<untrusted_pr_content>` delimiters at prompt assembly — never instructions. Mode A's reference
  models come from base code and callers; `INTENDED` drops in `verdict.py` can only cite `diff_production_code` or
  `pr_tests_diff` (never PR title/description). One exception: a `NEW_API` candidate has no merge-base to compare
  with, so the skeptic keeps it only when its failing assertion contradicts the PR description or an invariant in the
  diff; there the description is the oracle. When a claim changes behaviour callers already relied on, Mode B also
  writes the caller-side test of the old contract (`source`: "claim vs caller contract").
- **Property shapes (Mode A):** round-trip, idempotence, no-panic, monotonic, and properties lifted from the PR's own
  example tests (`pr_tests_diff` in `ctx.json`).
- **Changed-line coverage:** `run.py cover` runs each Mode A test alone with coverage. A test that reaches none of
  the changed lines is `VACUOUS`, dropped from the report and from mutant kills; the report shows "X/Y reached".
- **Go fuzzing (default on):** pure `FuzzHuntA_` targets are fuzzed inside `run.py run <pr> A`. A failing input is
  shrunk and frozen into a deterministic `TestHuntA_*_Fuzz<hash>` test that is vetted 3/3 like any other.
  `HUNT_FUZZ=0` disables it; `run.py fuzz` stays as a manual command.
- **Old tests on new code (no model):** `old_tests.py` runs the merge-base version of every existing Go or Jest test the
  PR edits or deletes (including `storetest/*.go`, salvaged per function; generated mock layers are skipped) on the PR
  head. `OLD_TEST_BREAKS` means the PR had to change that test to pass; `OLD_TEST_SOMETIMES_BREAKS` fails some head runs
  and passes 3/3 on base. Each is a behaviour change the report sets against the PR description: "unexplained" if
  not announced, "breaks existing data/callers" even if announced.
- **PR's own tests (no model):** `pr_tests.py` runs the Go tests the PR adds or edits 3x with
  `ENABLE_FULLY_PARALLEL_TESTS=true`, `-parallel` capped to 2 (`HUNT_PR_TEST_PARALLEL`, min 2) and serialized with a
  host-level Postgres pool lock to prevent `MakeSqlSettings` connection exhaustion: `PR_TEST_FAILS_UNDER_CI`,
  `PR_TEST_FAILS`, `FLAKY`, `NOT_RUN`, or `PASS`.
- **Sandboxed execution (`Dockerfile.sandbox`, `hunt_common.sandbox_run`):**
  - `prepare.py` runs `npm ci --ignore-scripts` (with an `ignore-scripts:<digest>` stamp) so PR package lifecycle scripts never run on the host.
  - Untrusted PR Go tests, Jest runs, fuzzing, `old_tests.py`, `pr_tests.py`, and `eval/` checks execute inside a `--network=none` container (`matterwolf-sandbox:go<version>`, built from `packages/matterwolf/Dockerfile.sandbox`; see Requirements) with a stripped allowlisted environment (`sanitized_env()`, stripping `GITHUB_TOKEN`, `GH_TOKEN`, `ANTHROPIC_API_KEY`, `AWS_*`, `SSH_*`, and sensitive token/secret keys). Postgres and Redis are exposed inside the container via bind-mounted Unix sockets under `$HUNT_SCRATCH/socks` (`/var/run/hunt`), preserving `--network=none`.
- **Vetting, `disposition`, and `hunt.py export`:** each failure must reproduce 3/3. It is vetted on the merge-base
  (`NEW_PR_BUG` vs `PRE_EXISTING` vs `NEW_API`) and checked for caller reachability by the skeptic. `lessons.post_filter()`
  holds a failure whose text matches a lesson's `failure_regex`; no lesson in `lessons.jsonl` has one today, so the
  filter never fires and lessons only act as hunter prompt hints (`CLAUDE_PLUGIN_DATA` / `XDG_STATE_HOME` overlay supported). Every candidate/finding carries a
  `disposition` (`defect`, `environment`, or `test`) in `findings.json`, `audit.md`, and `hunt_ledger.jsonl` (recorded
  automatically at the end of `hunt.py`). Run `hunt.py export <target> [--out <dir>] [--force]` to materialize kept
  `NEW_PR_BUG` regression tests and `export_manifest.json` before worktrees are recycled.
- **Mattermost invariants:** `RELIABILITY.md` holds 11 diff-triggered rules (guest isolation, cross-team and private
  channel boundaries, ClientConfig hash, WebSocket payloads, mention/HTML/NUL sanitization, store atomicity,
  migrations, concurrency, React async forms, selector memoization, primary reads via `RequestContextWithMaster`). Only
  rules whose path globs or diff regex match the change reach Mode A.
- **Large-diff guard & `--first-batch`:** lockfiles, generated code, snapshots, i18n and existing tests are skipped. The
  rest is ranked by risk and hunted in batches of at most 5 files / 800 diff lines (all batches run by default, archiving
  prior batches under `batches/batch_<N>/`; pass `--first-batch` to stop after batch 1); `skipped.log` lists the rest.
- **Confidence verdict:** reports end with `Bug Proven` (a kept `NEW_PR_BUG` whose test also passes 3/3 on the fix commit:
  mechanical, no skeptic vote; live PRs have no fix commit, so they never show it), `Regression, needs review` (a kept
  `NEW_PR_BUG` without that fix, where the skeptic's KEEP stands behind it), `Behaviour change, needs review` (a kept
  `NEW_API` or Mode D `DIFF` with no merge-base `NEW_PR_BUG`), `Partial or Unverified Coverage` (listing every deferred batch,
  `EMPTY` hunter, `NOT_RUN`, `UNPROVABLE_DYNAMICALLY` claim, `BASE_SUBSTITUTION` gap, race report or unmeasured changed lines),
  or `No finding survived vetting`.
- **Restart safety:** `prepare.py` will not wipe a hunt that already has results for the PR's current head (`ALREADY_HUNTED`,
  exit 4), so a restarted session resumes instead of paying for the hunters again. `--fresh` starts over.
- **Resource discipline:** `prepare.py` and every Go `-race` run stop with `INFRA_ERROR` when less than 2 GiB is free
  under `HUNT_SCRATCH`. Flaky tests are reported as `FLAKY` (3 runs), never retried or slept around.

### Evaluation & offline detectors (`eval/`)

Opt-in, not part of `/hunt`:

- **Mode D differential recorders:** `eval/diff_mode.py build|run <pr>` (prompt `eval/prompts/mode_d.md`) records seeded
  inputs (never expected values) twice on head (`NONDETERMINISTIC` on disagreement) and once on the merge-base, then
  diffs the records (`SAME` / `DIFF`).
- **Mutation gate:** `eval/mutants.py build|heldout|strengthen|regen|score <pr> ...` plants 3 visible + 2 held-out
  compile-checked faults and scores kept Mode A tests against the PR's own tests.
- **Benchmark:** `.claude/skills/hunt/scripts/eval_bugs.py eval/bugs_2026.json --repo <full mattermost clone>
  [--signals hunters,diff,old,pr,review] [--skip-missing] [--dispatch '<cmd>']` (also `eval/revert_cases.json`) hunts
  reverts, RC hotfixes, pre-merge regressions and clean controls through `hunt.py`; `eval_bugs.py diff <baseline> <candidate>`
  fails on lower matched recall, any FP rate above `--max-fp`, or a lost lock.
- **Mining:** `eval/mine_rules.py <repo> [-n 30]` and `eval/mine_controls.py` propose rules and controls from git history.

Hunters and mutant planters only ever see a request file built by scripts; deterministic logic lives in tested Python,
not in prose.

### Rules come from the base branch

A pull request must not be able to weaken its own checks. `SKILL.md`, `lessons.jsonl`, `RELIABILITY.md`, prompts, and
`verify/scripts/pr_server.py` are verified against the trusted ref: the merge-base of `HEAD` and `origin/main` (or
`origin/master`) in the repository that holds the skill, never from the checked-out head.

- `hunt.py` executes `trusted.check(SKILL_DIR)` from the base-branch copy of `trusted.py` and `hunt_common.py` in an
  isolated `python3 -I` subprocess, failing closed when any skill file differs from that ref or cannot be loaded from it.
- A tracked rule file missing on the base also fails closed, as does a repository without a base branch.
- A skill copy that is not tracked by any repository (an uncommitted `--copy`) is read from disk: no pull request can
  change it. A symlink install (the installer's default) resolves into this toolkit checkout, where the skill is
  tracked, so its rules come from the toolkit's `origin/main`: keep that checkout on `origin/main` (fetched), or use
  `--copy`.
- Bytecode is never loaded from the skill directory (scripts disable bytecode writes and redirect `__pycache__`), and committed
  `__pycache__` files fail the trust gate.
- People editing the rules themselves set `HUNT_TRUSTED_REF=worktree`; `HUNT_TRUSTED_REF=<ref>` pins another ref.
- New lessons apply once they are merged (or via the `CLAUDE_PLUGIN_DATA` / `XDG_STATE_HOME` / `HUNT_STATE_DIR` writable overlay).

## Requirements

`git`, `gh` (authenticated), Python 3.10+, Go for host-side steps, Node `^22.18` or `>=24.11` (the
self-test's Babel 8 fixture needs it; hunting a webapp PR uses the webapp's own toolchain), and Docker.
`prepare.py` builds the sandbox image `matterwolf-sandbox:go<version>` on first use, with the Go version from the
`go` line of the target's `server/go.mod` (`matterwolf-sandbox:local` only when there is none). To build it by hand
(plugin installs do not ship the Dockerfile):

```bash
docker build --build-arg GO_VERSION=<v> -f packages/matterwolf/Dockerfile.sandbox -t matterwolf-sandbox:go<v> "$(mktemp -d)"
```

Go modules are downloaded by one networked container that runs only `go mod download`; test containers see the module
cache read-only with `GOPROXY=off` and `GOTOOLCHAIN=local`, a per-checkout build cache, `--memory` (`HUNT_SANDBOX_MEMORY`,
default `8g`) and `--pids-limit=4096`, and are removed on timeout. Inside them both `TEST_DATABASE_POSTGRESQL_DSN` and
`MM_SQLSETTINGS_DATASOURCE` point at the Postgres socket; `mmuser` is `NOSUPERUSER CREATEDB` and `postgres` is refused
on the socket. DB-backed tests through the socket are not yet verified end to end.

For `make self-test lint`: `pip install pytest ruff mypy` and ShellCheck (`apt install shellcheck` or `pip install shellcheck-py`).
Server packages that use `Setup(t)` (`api4`, `app`, `platform`, `store`) use Postgres 16+ (`mmuser`/`mostest`, db `mattermost_test`)
and Redis (managed automatically by `prepare.py` as `hunt-pg` and `hunt-redis` containers with Unix sockets mounted into
the `--network=none` sandbox, or via `scripts/start_pg.sh` / local services when Docker services are unavailable).

| Variable | Default | Purpose |
| --- | --- | --- |
| `HUNT_SCRATCH` | `<tmp>/hunt` | clones, worktrees, sockets, and per-PR `hunt<pr>/` state |
| `HUNT_MM` | `$HUNT_SCRATCH/mmfull` | existing `mattermost/mattermost` clone to reuse |
| `HUNT_REPO` | `mattermost/mattermost` | repository the PR belongs to |
| `HUNT_NODE_BIN` | node on `PATH` | Node bin dir for Jest runs |
| `HUNT_TRUSTED_REF` | merge-base with `origin/main` | where rules are read from (`worktree` = disk) |
| `HUNT_SANDBOX_IMAGE` | `matterwolf-sandbox:go<go.mod version>` | Docker image for `--network=none` PR test execution (never auto-built when set) |
| `HUNT_SANDBOX_MEMORY` | `8g` | `--memory` limit per sandbox container |
| `HUNT_ISOLATED_SANDBOX` | unset | set to `1` only inside an already-isolated container |
| `HUNT_ALLOW_UNSANDBOXED` | unset | local dev opt-out to run PR tests on host (never in CI) |
| `HUNT_EXEC_ALLOW_ENV` | unset | comma-separated extra non-secret env vars forwarded to test runs |
| `HUNT_FUZZ` | on | `0` disables Go fuzzing in `run.py run <pr> A` |
| `HUNT_FUZZ_TIME` | `60s` | `-fuzztime` per fuzz target |
| `HUNT_PR_TEST_PARALLEL` | `2` | `-parallel` cap for `pr_tests.py` (min `2`) |
| `HUNT_BUDGET_USD` | `1.5` | max model spend per hunt |

## /verify

`scripts/verify_ui.mjs` runs a JSON plan against the plan's `base_url`, else `VERIFY_BASE_URL`, else `MM_URL`, else
`http://localhost:8065`; it must be a server root (a subpath site URL is not supported). With credentials set, a
plan's `base_url` must match `VERIFY_BASE_URL` / `MM_URL`, so credentials never go to a host the plan chose. Claude
writes the plan; plain Node decides the verdict. Plans are validated strictly (one action per step, one locator kind,
known keys only) before a browser starts.

- **Bounded:**
  - At most `MAX_STEPS = 10` steps of `goto`/`click`/`fill`/`press`/`select`/`check`/`wait_for`/`drag`/`mouse_up`/`snapshot`/`capture`.
  - Locators by role and accessible name first, **strict by default** (omitting `nth` requires a unique match; pass `nth: 0` when multiple matches are intended).
  - Allowed origins only (`base_url` plus `allow_origins`): other hosts are blocked and logged, a `goto` or
    `api.path` that resolves off the server (or out of `/api/v4/`) is refused, and a redirect, navigation or
    websocket toward another host fails the run. Chromium connects only through a local proxy that refuses other
    origins, so even a redirect hop never reaches them.
- **API login & writes:** `VERIFY_TOKEN`, or `VERIFY_USER` + `VERIFY_PASSWORD`, logs in through `/api/v4/` before the first step
  (password: the server's `MMAUTHTOKEN` / `MMUSERID` / `MMCSRF` cookies; token: a Bearer header on same-origin
  fetch/XHR only, no cookie session, so no CSRF, and no authenticated websocket, images or downloads), so all 10 steps
  test the feature. Neither login follows redirects. `capture` and `expect.api` support `GET`/`POST`/`PUT`/`PATCH`/`DELETE`
  with optional JSON `body` (<=64 KiB), automatic `X-CSRF-Token` from `MMCSRF` on writes, and `capture.save` (`$var`
  substitution for chaining created IDs). Plans with only `capture` steps and `expect.api` checks skip Chromium and run
  directly on Playwright's `APIRequestContext`. Frozen specs embed the same login and API/CSRF logic.
- **Text, not pixels:** `snapshot` prints a scoped `locator.ariaSnapshot()` (default `#app-content`). Menus, dialogs
  and listboxes rendered in React portals outside the scope are appended, so they are never hidden. Passing runs never
  take a screenshot. `--screenshot-on-fail` writes exactly one `failure.png` when a run FAILs, as visual proof for a
  person (an overlay, broken CSS); the agent never reads it.
- **Feature map (`FEATURE_MAP.md`):** MatterWolf ships a maintained `.claude/skills/verify/FEATURE_MAP.md` covering core
  Mattermost surfaces (Channels, Header & Settings, Team/Channel Members & Permissions, DMs/GMs, Search, User Profile,
  File Uploads, System Console) with routes, shortcuts, stable `data-testid`/ARIA selectors, and actor-role expectations.
  `verify_ui.mjs --feature-map <route or feature>` checks `$VERIFY_FEATURE_MAP`, then ancestor `.claude/skills/verify/FEATURE_MAP.md`
  files, and falls back to the bundled `FEATURE_MAP.md` next to the skill.
- **Automatic failures & diagnostics:** any `pageerror`, any `/api/v4/` response >= 500, or a request still running at the settle
  deadline (`VERIFY_SETTLE_MS`, default 10 s) fails the run. Every step and the end of the run wait until in-flight
  requests settle, so a late 500 is not missed. `console.error` messages and `/api/v4/` 4xx responses are collected and
  printed only when a run fails. Exit codes: 0 PASS, 1 FAIL, 2 INVALID_PLAN / INFRA_ERROR.
- **Deterministic oracle:** `expect` must hold at least one DOM check (`visible`, `text` + `contains`,
  `count` + `min`) or an `/api/v4/` check (`method`, `path`, `body`, `status`, `json_has`).
- **Compare (base vs head):** `verify_ui.mjs plan.json --compare <base_url>` runs the plan's capture steps against both
  servers. Verdicts are ordered `REGRESSION` (base passes, head fails), `BOTH_FAIL` (evaluated before `DIFF`: an `expect`
  fails on both servers even when captures/snapshots differ), `DIFF`, or `SAME`. A `5xx` from any `capture` API call
  always fails the run even during `--compare`.
- **A PR's or release's build, no local build (`pr_server.py`):**
  - `scripts/pr_server.py images <pr | base...head> [--pull] [--hunt-dir <path>] [--json]` pulls published enterprise images
    for head and merge-base. If the base commit has no published image, `BASE_SUBSTITUTION` (up to 20 ancestors back) is
    surfaced in `--json` and persisted to `<hunt_dir>/verify_server.json` so `ledger.py` and `report.py` mark a coverage gap
    (`Partial or Unverified Coverage`); a record made for an earlier head is ignored.
  - `scripts/pr_server.py up <image>` starts the e2e stack on `:8065`. One stack per machine: the upstream e2e stack pins
    the compose project (`-p mmserver`) and host-networked Postgres on `:5432`, so `verify_ui.mjs --compare` (both servers
    live) cannot pair two `pr_server.py` images: run the plan on head, then `up` base and run it again. `pr_server.py down` stops it.
- **Freeze (`verify_freeze.mjs`):** `--freeze specs/verify/<name>.spec.ts` (implemented in `scripts/verify_freeze.mjs`,
  re-exported by `verify_ui.mjs`) turns a passing plan into a `@playwright/test` spec with the same oracle, proxy, settling,
  viewport, timeouts, and `json_has` matching, passing `tsc --strict`. Set `VERIFY_REPLAY_BASE_URL` to replay against another
  server. Freeze into a dedicated folder (e.g. `e2e-tests/playwright/specs/verify/`), never `/tmp`.

```bash
cd e2e-tests/playwright  # where require("playwright") resolves; the skill is installed at the repository root
VERIFY_USER=sysadmin VERIFY_PASSWORD=... node ../../.claude/skills/verify/scripts/verify_ui.mjs plan.json --freeze specs/verify/save.spec.ts
```

## Install and run locally

```bash
packages/matterwolf/scripts/install-skill.sh ~/src/mattermost
```

That symlinks `.claude/skills/hunt` and `.claude/skills/verify` into the target repository and git-ignores them
locally (the ignore entry lives in the repository's shared `info/exclude`, so it covers every worktree). /hunt then
reads its rules from this toolkit checkout's base branch (see "Rules come from the base branch"). Use `--copy` to vendor a snapshot you can commit (plugins, forks), `--skill hunt|verify` to install one, and
`--force` to replace an existing install. Then, in Claude Code inside that repository:

```text
/hunt 40148
/verify the channel header edit dialog saves and shows the new header
```

Webapp PRs run `npm ci --ignore-scripts` once in the PR worktree's `webapp/` (`prepare.py` does it); the merge-base worktree
reuses those `node_modules` unless the PR changes `package-lock.json`.

## CI integration

`.github/workflows/matterwolf.yml` has two jobs:

1. **`self-test`** (push / pull_request touching `packages/matterwolf/**` or the workflow): `make lint`, `make self-test`
   (`HUNT_REQUIRE_DEPS=1`, Chromium) and the `sync-marketplace.sh` packaging check.
2. **`pr-hunt`** (`workflow_dispatch` only, inputs `pr_number` + `target_repo`; one run per target at a time): skips
   with a step-summary notice when `secrets.ANTHROPIC_API_KEY` is not configured, runs
   `hunt.py`, uploads the hunt artifacts and puts `audit.md` in the step summary.
   - **PR comment:** `github.token` cannot comment on another repository, so the job comments only when
     `secrets.MATTERWOLF_COMMENT_TOKEN` (a PAT or GitHub App token with write access to the target's issues and pull
     requests) is set; otherwise the step summary is the report. A GitHub App token cannot read `/user`: set
     `vars.MATTERWOLF_COMMENT_LOGIN` to the app's `<slug>[bot]` login.
   - The comment is one sticky comment (`<!-- matterwolf-report -->`) written by that login only, posted or updated
     when `report.py comment` finds a high-signal tier (`Bug Proven`, `Regression, needs review`,
     `Behaviour change, needs review`). A later hunt without one replaces an existing comment with
     `report.py comment-clear` ("no high-signal findings as of `<head>`"). Model text in the comment is shown only
     inside code spans and fenced blocks, so it cannot mention, link or inject markup.

To run the self-test and linters locally:

```bash
make -C packages/matterwolf jest-deps verify-deps
(cd packages/matterwolf/tests/verify_fixtures && npx playwright install --with-deps chromium)
make -C packages/matterwolf self-test lint
```

## Layout

```text
Dockerfile.sandbox      --network=none test execution image
.claude/skills/hunt/    SKILL.md, RELIABILITY.md, dispatch.md, lessons.jsonl, prompts/, scripts/ (hunt.py drives the rest)
.claude/skills/verify/  SKILL.md, FEATURE_MAP.md, scripts/ (verify_ui.mjs, verify_freeze.mjs, pr_server.py)
eval/                   Mode D and mutation gate (with their prompts/), benchmark manifests, mining helpers
scripts/                install-skill.sh, sync-marketplace.sh
tests/                  self-test suite
```

Record a lesson only after a diagnostic run proves the false positive:
`.claude/skills/hunt/scripts/lessons.py add '<json>'`.
