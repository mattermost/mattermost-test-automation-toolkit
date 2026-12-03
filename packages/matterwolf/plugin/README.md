# MatterWolf

PR diff bug hunter and cheap UI smoke verifier for `mattermost/mattermost` pull requests and release ranges. Every hunt finding rests on a Go/Jest test that fails deterministically (UI checks on Playwright accessibility assertions); on a live PR, with no fix commit to check against, it is also kept by a skeptic model, so it is a reproducible failure plus a model judgement rather than a proof.

## Commands

Both skills set `disable-model-invocation: true`, so invoke them explicitly:

- **`/matterwolf:hunt <pr_number | base...head> [--first-batch] [--fresh] [--force] [--modes A,B,R] [--no-prompt-cache]`**
  Runs `hunt.py` over multi-mode bug hunting (`A` caller invariants, `B` PR-promise falsifier, and `R` CodeRabbit claim verifier) plus `old_tests.py`, vetting all failures on the merge-base and recording telemetry + `defect | environment | test` dispositions via `ledger.record()`. Separately, `pr_tests.py` runs PR-added or modified Go tests in parallel mode and retests consistent failures in plain mode on the PR head only. Kept `NEW_PR_BUG` tests can be saved via `hunt.py export <target>`. (Opt-in Mode D differential recorders and `--mutants` live in the toolkit repo under `eval/`.)
- **`/matterwolf:verify <what to verify> [base_url]`**
  Drives Chromium against a running Mattermost server (or the PR's published base/head e2e images via `pr_server.py`, one at a time) using text-only ARIA snapshots, the bundled `FEATURE_MAP.md`, and `--freeze` (`verify_freeze.mjs`) to emit plain Playwright specs.

## Prerequisites

- **Python 3.10+** (macOS system Python 3.9 is too old)
- **`git`** and authenticated **`gh` CLI** (`gh auth status`)
- **Go toolchain** for host-side steps (for Go PRs)
- **Node.js & `npm`** (for webapp Jest PRs and `/matterwolf:verify` UI plans)
- **Docker** (with `matterwolf-sandbox:go<v>` for the target's `server/go.mod` Go version, built by hand from the toolkit's `packages/matterwolf/Dockerfile.sandbox` with `--build-arg GO_VERSION=<v>`, for `--network=none` PR test execution, plus Postgres/Redis containers or local services for `Setup(t)` tests and `pr_server.py`)
- **Playwright** (optional, for `/matterwolf:verify` UI plans via `mattermost/e2e-tests/playwright` or `NODE_PATH`)
- Local `mattermost/mattermost` checkout or `HUNT_REPO` (defaults to `mattermost/mattermost`, cached/cloned under `HUNT_SCRATCH`)

## Cost Controls & Environment Variables

By default, unattended hunters run on **Sonnet**, the skeptic runs on **Opus** (capped at 1 mechanical escalation per hunt), and every hunt enforces an **$8 USD cap** (`HUNT_BUDGET_USD`).

| Variable | Purpose | Default |
|---|---|---|
| `HUNT_SCRATCH` | Clones, worktrees, sockets, state, `telemetry.jsonl`, `hunt_ledger.jsonl` | `<tmp>/hunt` |
| `HUNT_STATE_DIR` | Writable overlay for `lessons.jsonl` additions | `CLAUDE_PLUGIN_DATA` or `~/.local/state/matterwolf` (when read-only) |
| `HUNT_SANDBOX_IMAGE` | Docker image for `--network=none` PR test execution | `matterwolf-sandbox:go<go.mod version>` |
| `HUNT_BUDGET_USD` | Max model spend per hunt | `8` |
| `HUNT_FUZZ_TIME` | Per-target `go test -fuzztime` budget (`HUNT_FUZZ=0` disables) | `60s` |
| `ENABLE_FULLY_PARALLEL_TESTS` | Bypass host Postgres pool lock when set to `true` | unset |
| `DISABLE_PROMPT_CACHING` | Opt out of prompt caching when set to `1` | unset |

## Security Notice

`/matterwolf:hunt` runs `npm ci --ignore-scripts`, scrubs host tokens and credentials (`GITHUB_TOKEN`, `GH_TOKEN`, `ANTHROPIC_API_KEY`, `AWS_*`, `SSH_*`) from test environments (`sanitized_env()`), and executes untrusted PR Go, Jest, and fuzz tests inside a `--network=none` Docker container (`matterwolf-sandbox:local`, with Postgres/Redis exposed only via mounted Unix sockets). Even with container isolation, prefer hunting PRs inside a dedicated runner or VM (`HUNT_ALLOW_UNSANDBOXED=1` opts out only for trusted local development).
