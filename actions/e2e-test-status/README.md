# Owned E2E status publication

Use this action for **every writer of a lane's required status**: claim pending
before preparation, finish with the raw test result, and claim success for a
skipped suite. `e2e-test-triage` uses the same guard for its verdict. Disable the TSIO
begin/summary actions' status writes when adopting this writer.

The latest owning run ID wins, then its attempt. Workflow source `github.sha`
and `github.ref` are deliberately irrelevant: manual dispatch from master and
automatic dispatch from a PR branch can test exactly the same commit. An old
run rerun after a newer run cannot reclaim that newer run's status. Terminal
writes require an existing claim by the same run; unknown current status URLs
are left alone. API errors or truncated history fail closed.

## Required caller serialization

GitHub statuses have no atomic compare-and-swap, so the ownership guard alone
is not a lock. All producers of a given SHA's statuses must hold this same
repository-wide mutex across reads and writes.

The one exception is parallel per-lane triage. An `e2e-test-triage` step may
write its own lane's required status without the SHA mutex only when it runs
with `triage-status-context: "off"` (keep `triage-lanes` set so per-PR budget
splitting still applies) and a single downstream consolidation job
(`actions/e2e-test-triage/consolidate`) holds the SHA mutex to project the
aggregate check and summaries. No other writer may skip the mutex.

That lock-free write cannot detect a claim that lands after its read. Triage
reads the lane, checks ownership, and then posts. If another run that tests the
same commit claims the lane `pending` inside that window, the older triage
verdict and target URL replace the newer claim. The newer run's later finish
and triage writes then fail the same-run ownership check and are skipped, so
the required lane status keeps the older run's verdict until a later run or
attempt claims that lane again. Consolidation does not repair this: it rewrites
only the aggregate check, never a lane context. The exception therefore also
requires that no other run can claim that lane between triage's read and its
post. Run each triage step inside its whole-lane concurrency group (below) so a
newer run of the same lane cannot claim before triage finishes. That group does
not cover a run outside it, such as a second PR whose head is the same commit
or a manual dispatch of that commit. A caller that can start such an
overlapping run must keep triage under the SHA mutex.

Unlocked per-lane triage can also overwrite a manual `E2E/Override` status on
the same lane (manual overrides keep the owning run's `target_url`, so
`mayPublish` does not block a later triage write); serialize manual overrides
with triage if that race matters.

```yaml
concurrency:
  group: e2e-status-publish-${{ inputs.commit_sha }}
  cancel-in-progress: false
  queue: max
```

Use the full tested SHA, not the workflow-source SHA and not the PR number
(two PRs can point at one commit). `queue: max` preserves queued publication
jobs; the default single pending slot can discard another lane's final report.
GitHub supports up to 100 queued jobs. See [GitHub concurrency documentation](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency).

Separately serialize each whole lane by resolved PR (or tested SHA for trunk),
suite, edition, and report type with `cancel-in-progress: false`. Different
suites/editions still execute independently. Do not nest the same concurrency
group at the lane and publication levels.

Guard actual publication and triage steps with `!cancelled()` and cancelled
worker/dispatch results. Keep diagnostic summary collection and worker artifact
uploads on `always()`, with TSIO `update-commit-status: "false"`.
A cancellation leaves the current pending status intact.

For dispatched runs, set `verify-reports: "true"`, pass `execution-success`
only when preparation, dispatch and all workers succeeded, and set
`tsio-base-url` to the dispatcher's selected environment (or `use-staging: "true"`
for staging, which fails if `tsio-base-url` names any other URL; `use-staging`
is `"false"` by default and then changes nothing). The orchestration
summary can succeed before shard uploads fail. Verification requires the exact
run/attempt's complete, nonempty reports and keeps missing/unreadable reports,
failed upstream jobs, and reported test failures red. It never promotes a
failed summary. `state` exposes that validated raw result; `reports-complete`
is affirmative only after verification.

Verification waits up to `report-wait-seconds` (120) for late uploads, while the
caller usually holds the `e2e-status-publish-<sha>` lock, so every other lane's
publication waits too. A caller that runs after all its worker jobs finished can
keep it short (their uploads are done); none is spent when `execution-success`
isn't `"true"`, since that lane is red anyway.

Run triage for a raw failure, but permit enforcement only with successful
upstream execution and `reports-complete == 'true'`. Otherwise use report-only
to retain diagnostics. Apply those same gates to the report job's final
assertion, and accept a triage SUCCESS only after the triage step succeeds,
its `published` output confirms a required-status write, and `effective-mode`
equals `enforce` (after its PR label check). If reports arrive after the
initial incomplete check, the current attempt stays red until a rerun.

Manual/label verification workflows also hold the same SHA lock across their
existing read/failure-only override/write. They preserve the original target
URL and owner, then use `operation: summarize` to refresh the factual aggregate
without claiming any required lane. Their existing authorization checks remain
in place. Never use the snapshot operation to write a required lane context.

## Attempts and the lane summary

Report-only job reruns may reuse attempt 1's report identity. Publication uses
`GITHUB_RUN_ID` and `GITHUB_RUN_ATTEMPT`; `status_run_id` and
`status_run_attempt` in the status target URL carry that owner without changing
the report URL's `gh_run_attempt`. Thus attempt 2 can finish its own run while
still linking the original diagnostics. Older attempts cannot overwrite it.

A green `finish` skips triage, so it also turns the lane's `<status-context>/triage`
check green when an older run or attempt left it red or pending. It never creates
that check and never overwrites a newer or unknown owner's.

When configured, `triage-status-context` is also refreshed after pending, skip,
raw result and triage writes, inside the same lock. This is a factual summary
of the required statuses, including when AI triage is report-only or disabled
by a PR label: it never clears a failure. The triage action itself still writes
nothing in report-only mode or with `E2E/Triage-report-only`. Only listed lanes
may refresh the shared summary; other suites/editions cannot change it. Terminal
failures remain red even if triage is unavailable. No delayed 15-second snapshot
is needed. On release-branch runs, `release: "true"` (or automatic inference from
`composite-identity` and existing release statuses when `release` is omitted)
preserves `out of date` and `fixed on main` in the cross-lane summary instead of
converting them to `pull main changes`.

## Rollout

A branch fix cannot change a running workflow's YAML or an action pinned by
older YAML. Update both automated dispatch and manual/master entry paths to
the same toolkit commit and workflow changes, then let older unguarded runs
finish before relying on exclusive ownership. Do not mix old and new writers
and claim the race is fixed. This action does not change deployed TSIO services.
