# mattermost-test-automation-toolkit

Test Automation Toolkit, a collection of tools and libraries to help with test automation for Mattermost.

## Repository Structure

```text
mattermost-test-automation-toolkit/
├── .github/
│   └── workflows/
│       └── <reusable-workflow>/
├── actions/
│   └── <reusable-composite-action>/
└── packages/
    ├── diff-bug-hunter/
    └── mattermost-testcontainers/
```

- **`.github/workflows/`** — Reusable GitHub Actions workflows shared across repositories.
- **`actions/`** — Reusable composite actions for GitHub Actions.
- **`packages/`** — Publishable libraries and tools (e.g., `mattermost-testcontainers`).

## Available for use

1. Reusable workflow [`pr-test-analysis.yml`](.github/workflows/pr-test-analysis.yml). Documentation: [PR Test Analysis](.github/workflows/pr-test-analysis.md).
2. Reusable workflow [`pr-test-analysis-override.yml`](.github/workflows/pr-test-analysis-override.yml). Documentation: [PR Test Analysis Override](.github/workflows/pr-test-analysis-override.md).
3. Composite action [`actions/e2e-test-triage`](actions/e2e-test-triage): is a red E2E run the PR's fault? History rules plus a model for what history can't settle; writes the required status in enforce mode and explains each test in the job summary. Documentation: [E2E triage](actions/e2e-test-triage/README.md).
4. Composite action [`actions/e2e-test-watch`](actions/e2e-test-watch): after a trunk E2E run, outputs a fix request for each repeating failure; the caller sends them to its agent (for example a Cursor automation) and records them with `e2e-test-watch/record`. Documentation: [E2E test watch](actions/e2e-test-watch/README.md).
5. Package [`packages/diff-bug-hunter`](packages/diff-bug-hunter): the `/hunt <pr_number>` and `/verify` Claude Code skills. Blind subagents write caller-invariant and PR-promise tests; a failure counts only if it reproduces 3/3 on the PR code, and the merge-base run separates new bugs from pre-existing ones. An opt-in (`--mutants`) compile-checked mutation gate measures the tests. `/verify` runs a bounded, screenshot-free Playwright plan against a running server and can freeze a passing plan into a model-free test. `/hunt` reads its rules from the base branch, so a PR cannot weaken its own checks. Install both into any repository with `packages/diff-bug-hunter/scripts/install-skill.sh`. Documentation: [diff-bug-hunter](packages/diff-bug-hunter/README.md).
6. Composite actions [`actions/e2e-test-stack`](actions/e2e-test-stack): remote Mattermost test servers for a repository's CI from the e2e-test-stack control plane; currently `create`, which creates a batch of servers and uploads its sealed create response, `open`, which opens one server's credentials in a job that tests against it, `destroy`, which destroys every attempt's batch of a run, and `logs`, which uploads the logs of the servers still up. Documentation: [E2E test stack](actions/e2e-test-stack/README.md).

6. Package [`packages/test-surface`](packages/test-surface): the test-surface scanner, generator, test id grammar and lint rules, released as `@mattermost/test-surface`. Documentation: [test-surface](packages/test-surface/README.md). Releases are made by pushing a `test-surface-vX.Y.Z` tag.

## Development

`npm install` installs every action's dependencies and a pre-commit hook that runs, for each action that defines
them, `fmt:check` (Prettier), `lint` (ESLint) and `tsc`. CI runs the same checks, then each action's tests and build.

`npm run lint:yaml` lints the workflows and every `action.yml` with `yamllint`, as CI does. The hook runs it where
`yamllint` is installed.
