---
name: verify
description: Cheap, text-only UI smoke check of a change against a running Mattermost server (default http://localhost:8065), using scoped accessibility snapshots instead of screenshots. Use when asked to verify, smoke-test or confirm a UI change works in the browser.
argument-hint: <what to verify> [base_url]
disable-model-invocation: true
---

Verify: $ARGUMENTS. The runner is `scripts/verify_ui.mjs` next to this file (with `--freeze` emission in `scripts/verify_freeze.mjs`). It reads a JSON plan and drives Chromium.
Its output is text: step results, scoped `ariaSnapshot()` YAML, and a final `VERDICT:` line. Never take, request or
read screenshots. The one exception: when the user asks for visual proof, add `--screenshot-on-fail`, which writes a
single `failure.png` only if the run FAILs. Hand its path to the user and never read it yourself.

1. **Server and auth:** check that the target answers `GET /api/v4/system/ping`: the `base_url` the user gave, else
   `VERIFY_BASE_URL`, else `MM_URL`, else `http://localhost:8065`. If it doesn't, stop and report `INFRA_ERROR`; do not start or reconfigure servers unasked. If `VERIFY_TOKEN` or `VERIFY_USER`/`VERIFY_PASSWORD` are set against a non-default URL, set `VERIFY_BASE_URL` to that origin too (`base_url` in a plan cannot override the trusted origin once credentials are set).
   - **A PR's or release's own builds** (when checking a PR or release range): never build locally. `scripts/pr_server.py images <pr | base...head> [--pull] [--hunt-dir <path>] [--json]`
     fetches the head and merge-base images (cold pulls take 10-15 min; missing images mean CI has not built that commit yet).
     `scripts/pr_server.py pair up <pr | sha | base...head> [--slot mwv] [--head-port 8068] [--base-port 8067]` (set `VERIFY_USER` and `VERIFY_PASSWORD` first) starts both at once, each with its own Postgres on docker network `<slot>`: **head on `http://127.0.0.1:8068`, base on `http://127.0.0.1:8067`**. It seeds both alike (`VERIFY_USER` admin, `verify_member` non-admin, team `verify`, onboarding off) and prints one JSON line with `VERIFY_BASE_URL` (head), `VERIFY_COMPARE_URL` (base), `VERIFY_MEMBER_USER`, and `VERIFY_MEMBER_PASSWORD`: export `VERIFY_BASE_URL` and pass `VERIFY_COMPARE_URL` to `--compare`. `pair down [--slot mwv]` removes the containers and network. Nothing on `:8065` is touched. `--base-image merge-base|master|<image>` picks the base side. `MM_LICENSE_FILE`/`MM_LICENSE` uploads a license to both silently (`--require-license` fails if missing); `--flags` / `--flags-from-diff <base>..<head>` sets `MM_FEATUREFLAGS_<NAME>=true` on both and the output carries `flags` and `license` (report them). `base..head` uses `base`; an unpublished base image falls back to the nearest published first-parent ancestor (`BASE_SUBSTITUTION`, max 20 back, persisted to `<hdir>/verify_server.json` when `--hunt-dir` or `HUNT_DIR` is set; report it as a coverage gap). Use `VERIFY_USER=verify_member` (with `VERIFY_MEMBER_PASSWORD`) for RBAC checks. An unpublished head image is `INFRA_ERROR`.
   - Logged-in pages: the runner authenticates through the API before the first step, so no step goes to the login
     form. Put `"login": true` in the plan so missing credentials fail as `INFRA_ERROR`.
   - `VERIFY_USER` + `VERIFY_PASSWORD`: `POST /api/v4/users/login`. The server sets `MMAUTHTOKEN`, `MMUSERID` and
     `MMCSRF`, and the runner checks that all three are present.
   - `VERIFY_TOKEN` (session or personal access token): a Bearer header on the webapp's same-origin fetch/XHR calls
     only, plus an `MMUSERID` cookie, with no `MMAUTHTOKEN` cookie. Mattermost reads the cookie before the header, and
     cookie sessions need CSRF on every write. The websocket, images (avatars, file previews) and downloads are not
     authenticated in this mode, so use `VERIFY_USER` / `VERIFY_PASSWORD` for anything that depends on them.
   - Never write credentials into the plan.
2. **Plan:** write a plan of at most 10 steps (`MAX_STEPS`). The format is in the header of `verify_ui.mjs`. `goto`
   takes a path (`/team/channels/town-square`), never a URL.
   - First run `node <this dir>/scripts/verify_ui.mjs --feature-map <route or feature>` from the repository. It checks `$VERIFY_FEATURE_MAP`, then walks upward for `.claude/skills/verify/FEATURE_MAP.md`, and falls back to the bundled `FEATURE_MAP.md` next to this skill; use its matching routes, selectors and keyboard shortcuts instead of guessing. Without a matching section, plan from snapshots.
   - **Feature map:** pinned to the Mattermost master commit it was checked at (`mattermost/mattermost@<sha>`). `node <this dir>/scripts/check_feature_map.mjs <mattermost checkout>` fails on any `testid` / `css #id` missing from the webapp source at the pin; `FEATURE_MAP_REF=origin/master` checks today's master instead (fetch first). When it fails, fix the map, rerun its plans on that commit's image, then move the pin. A feature not yet on master gets a temporary map for that run only, via `VERIFY_FEATURE_MAP=<file>`.
   - **Every surface a shared component appears on:** when the change is in a component mounted in many places (the post
     composer and its autocomplete, the editor, a modal, a selector), grep its importers in the webapp source and plan one
     check per surface, as a manual QA would. For the composer that means center channel, RHS thread reply, inline edit
     (center and in the RHS), global Threads, Drafts and Scheduled posts. A check on one surface says nothing about the
     others: report each one not checked as a coverage gap.
   - Locate by role and accessible name first; use `testid`/`css` only when there is no accessible name. Locators are
     **strict by default** (an ambiguous locator fails instead of silently picking `.first()`; pass `"nth": 0` only when
     multiple matches are intended).
   - Pointer drag & mid-drag unmount: use `{"drag": {"from": LOC, "to": LOC | "dx": N, "dy": N, "release": false}}`
     followed by navigation/click/Escape and `{"mouse_up": true}`.
   - API calls (`capture.api` and `expect.api`): support `GET`, `POST`, `PUT`, `PATCH`, `DELETE` plus JSON `body`
     (<= 64 KB); `X-CSRF-Token` is attached automatically from `MMCSRF` under password login. Use `capture.save`
     (`{"capture": {"api": "/api/v4/teams", "save": {"team_id": "[0].id"}}}`) and `$team_id` in later paths or bodies.
     Plans that contain only `capture` steps and `expect.api` checks skip Chromium automatically (<200 ms).
   - Add a `snapshot` step scoped to the region you need (e.g. `{"role": "dialog"}`), not the whole page. The default
     scope is `#app-content`. Open menus, dialogs and listboxes render in React portals outside it and are always
     appended as `portal [role=…]:` blocks, so click their items by role and name as usual.
   - Stay on the server under test. Other origins are blocked, and a redirect, navigation or websocket to one fails
     the run; add `allow_origins` only for assets the app really loads.
   - Admin console: a button that tests a setting (Test Live URL, Test Connection) tests the **saved** value: save first,
     or the page answers "Please save unsaved changes first". Match the server's own error text in `expect`, never
     a prefix that the page's other messages share.
   - `expect` must hold at least one deterministic check: a DOM assertion (`visible`, `text` + `contains`,
     `count` + `min`/`max`) or an `/api/v4/` check (`api.path`, `method?`, `body?`, `status?`, `json_has?`,
     `json_lacks?`). `json_has`/`json_lacks` take a partial pattern, an object or an array, with `$var` from captures
     allowed. A top-level array pattern (or `{"$contains": [...]}` nested inside a pattern) matches when each of its
     elements matches a distinct element of the response array, in any order, extras allowed (`json_has:
     [{"username": "u1"}]` = the list contains u1); other nested arrays still match exactly, element by element. `json_lacks` is
     the absence check: it fails if any pattern element matches the response (or any element of an array response).
     An empty `{}`/`[]` is rejected for both. For absence in the DOM use `{"count": LOC, "max": 0}` (evaluated after the page settles;
     `min` is optional with `max`). Choose checks that would fail if the change were broken. On `FAIL`, buffered `console.error` and `/api/v4/` 4xx responses are
     printed automatically to speed up debugging.
3. **Run:** `node <this dir>/scripts/verify_ui.mjs plan.json` from a directory where `require("playwright")` resolves
   (e.g. `mattermost/e2e-tests/playwright`), or with `NODE_PATH` pointing at a `node_modules` that has it.
   - Exit 0 `PASS`.
   - Exit 1 `FAIL`: an assertion failed, the page threw (`pageerror`), an `/api/v4/` call returned >= 500, a request
     was still running at the settle deadline, or the page left the allowed origins. Each one fails automatically.
   - Exit 2: `INVALID_PLAN` (fix the plan) or `INFRA_ERROR` (fix the environment; never report it as a finding).
   - Add `--freeze <dir>/<name>.spec.ts` once the plan passes. It writes a plain `@playwright/test` spec with the
     same oracle, which reruns in CI with no model and no tokens. Offer it to the user; do not commit it unasked.
     Optional `"covers": ["path/..."]` and `"verified_at": "<sha>"` keys emit `// covers:` and `// verified-at:` headers for drift tracking.
   - Freeze into a dedicated folder (e.g. `e2e-tests/playwright/specs/verify/`), never `/tmp`, and rerun it from
     there: with no config, Playwright collects tests from every file under the current folder. The spec checks the
     server this run checked; `VERIFY_REPLAY_BASE_URL` points it at another one.
   - If a click times out, the reason from Playwright's call log is appended (e.g. an onboarding overlay that
     "intercepts pointer events"). If an open menu or modal hides the app, the snapshot says so: press Escape before
     checking app content.
4. **Iterate:** on `FAIL`, read the failure snapshot and fix the plan only when the plan was wrong (wrong name, wrong
   region). Never relax an `expect` to make it pass. Stop after 3 runs.
5. **Compare (differential oracle):** with the pair up (or any two live servers), add `{"capture": {"api": "/api/v4/config"}}` steps and snapshots (keeping at least one `expect`) and run `node <this dir>/scripts/verify_ui.mjs plan.json --compare <VERIFY_COMPARE_URL>` (`VERIFY_BASE_URL`/`base_url` is head). Ids, timestamps, version/build fields, and origins are normalised away; `"ignore": ["json.path"]` skips other known noise.
- Output: `DIFF <step#> <json-path>: base=<v> head=<v>` lines, then `VERDICT: SAME` (exit 0), `REGRESSION` (expect passes on base, fails on head; exit 1), `BOTH_FAIL` (evaluated before `DIFF`: an `expect` fails on both servers, even when captures/snapshots differ; exit 1; not evidence either way, so fix the plan's expectation before reading it as a result), `DIFF` (captures, snapshots, run problems, or base-fail/head-pass expects differ; exit 1), or `FAIL` (step failed or a `capture` returned `>= 500`; passive page errors and passive 5xx responses are diffed), or exit 2 `INVALID_PLAN`/`INFRA_ERROR`. (`--freeze` is incompatible with `--compare`: on `REGRESSION`, freeze the plan against the side where it passes, `VERIFY_BASE_URL=<base> node ... plan.json --freeze specs/verify/<name>.spec.ts`; for a feature check, freeze against head.)
- **Rule:** every `DIFF` must be explained by the PR or it is a finding (report path, base, head; never `ignore` a real difference). If output says `more differences not shown`, rerun with `--all-diffs` so every difference is reviewed. If `BASE_SUBSTITUTION` used an older ancestor image (check `verify_server.json` / `BASE_SUBSTITUTION` notice), treat it as a coverage gap and confirm any difference against the requested base commit or its source before reporting it as a PR finding. Judge version noise across releases line by line. Runner pre-sets `__landingPageSeen__` in localStorage so logged-in plans skip `/landing`.
6. **Report in chat:** the plan, the verdict line, the snapshot lines that prove it, and the frozen spec path if any. A `FAIL` caused by the app is a
   finding: give the steps to reproduce it, and pair it with a passing nearby control case (e.g. valid control input or passing base build) to prove the harness and auth work.
