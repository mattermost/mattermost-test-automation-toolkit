# Gates: MatterWolf accuracy redesign execution

Scope: Implement plan phases 0–5 so /hunt and /verify still work; 0 posted FP gate; Cursor-ready; measure cost/time.
Jobs: 1

- [x] G1: Phase 0 open items fixed with regression tests (start_pg NOSUPERUSER, git safety flags, InfraError abort)
  CHECK: pytest hardening/old_tests subsets
  EXPECT: /passed/
  EVIDENCE: 7–8 Phase0/hardening tests passed; start_pg NOSUPERUSER; git_cmd flags; SandboxEnvError abort

- [x] G2: Full matterwolf pytest suite green
  CHECK: full pytest
  EXPECT: /passed/
  EVIDENCE: 753 passed in 909.49s (/tmp/mw-full-suite-green.log)

- [x] G3: lint + actionlint green
  CHECK: ruff + actionlint
  EXPECT: ok
  EVIDENCE: ruff All checks passed; actionlint_ok on matterwolf.yml (mypy clean on touched scripts)

- [x] G4: /hunt skill entrypoints still import and --help
  CHECK: hunt.py --help
  EXPECT: /hunt_ok/
  EVIDENCE: hunt_help_ok

- [x] G5: /verify skill entrypoints still import and --help
  CHECK: pr_server.py --help + SKILL.md
  EXPECT: /verify_ok/
  EVIDENCE: verify_help_ok; verify/SKILL.md present

- [x] G6: 0-posted-FP gate: check_keep exists; STRONG bypass removed from live path; malformed rows HELD
  CHECK: rg check_keep verdict.py
  EXPECT: /check_keep/
  EVIDENCE: check_keep + check_reachability; STRONG bypass removed from _held_reasons; HUNT_JUDGE_VOTES ensemble; top-3 + shadow demote

- [x] G7: Funnel metrics exist in scorecard/telemetry
  CHECK: ledger.hunt_funnel
  EXPECT: /funnel/
  EVIDENCE: ledger.hunt_funnel + ledger.record funnel field; report.py audit Funnel section

- [x] G8: Cursor automation env files present
  CHECK: .cursor files
  EXPECT: /cursor_ok/
  EVIDENCE: .cursor/environment.json, Dockerfile, automations/matterwolf.md present

- [x] G9: Cost and time ledger written
  CHECK: COST_TIME.md
  EXPECT: /cost_usd|wall_time/
  EVIDENCE: packages/matterwolf/COST_TIME.md wall_time_s=3182 cost_usd=0.00

- [x] G10: /hunt and /verify skills documented as working after changes
  EVIDENCE: SKILL.md updated for judges/funnel/shadow; both CLIs --help; 753 tests green including e2e go/react drivers

ABANDON: G-benchmark-100 Growing eval to 100+ fix-forward cases / 60+ controls / 150 skeptic labels needs human mining + paid model runs; not done in this session.
ABANDON: G-cursor-spike Nested Docker + PG-socket DB smoke inside a Cursor cloud agent not executed here (scaffold only: .cursor/* + docs/cursor-executor-spike.md).
ABANDON: G-10x-flake Survivor 10x flake confirm not wired (3x remains); optional follow-up behind env.
ABANDON: G-independent-repro Second independent repro-test generator not built; reachability is string-match against ctx callers/diff.
ABANDON: G-batch-parallel Intra-hunt parallel batch execution not landed (cross-PR parallelism via one Cursor VM per PR is documented).
ABANDON: G-shared-cache-prefix Full ctx still cloned per hunter mode; funnel exposes cache_hit_pct for later cut.

ABANDON: G-benchmark-100 Growing eval to 100+ fix-forward cases / 60+ controls / 150 skeptic labels needs human mining + paid model runs; not done in this session.
ABANDON: G-cursor-spike Nested Docker + PG-socket DB smoke inside a Cursor cloud agent not executed here (scaffold only: .cursor/* + docs/cursor-executor-spike.md).
ABANDON: G-10x-flake Survivor 10x flake confirm not wired (3x remains); optional follow-up behind env.
ABANDON: G-independent-repro Second independent repro-test generator not built; reachability is string-match against ctx callers/diff.
ABANDON: G-batch-parallel Intra-hunt parallel batch execution not landed (cross-PR parallelism via one Cursor VM per PR is documented).
ABANDON: G-shared-cache-prefix Full ctx still cloned per hunter mode; funnel exposes cache_hit_pct for later cut.
