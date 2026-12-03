# MatterWolf execution cost & time ledger

| Field | Value |
|-------|-------|
| START_UTC | 2026-12-03T09:14:09Z |
| START_EPOCH | 1796289249 |
| END_UTC | 2026-12-03T10:07:11Z |
| END_EPOCH | ~1796292331 |
| wall_time_s | **3182** (~53 minutes) |
| cost_usd_model_api | **0.00** |
| cost_usd_cursor_cloud | **0.00** |
| pytest_final | **753 passed** in 909.49s (0:15:09) |
| ruff | All checks passed |
| actionlint | ok on `.github/workflows/matterwolf.yml` |
| hunt CLI | `hunt.py --help` ok |
| verify CLI | `pr_server.py --help` ok |

## Why $0 model spend

All pytest paths use `FAKE_DISPATCH` / mocked dispatch. No live Anthropic call, no live MatterWolf PR hunt, no Cursor cloud agent spike was run in this session. Those are the only steps that would burn API or Cursor billable minutes.

## Wall clock breakdown (approx)

| Activity | Time |
|----------|------|
| Phase 0 subset + worker edits | ~10–20m |
| Full suite runs (3× ~15m) | ~45m |
| Failure fixes / lint | ~5–10m |
| **Total** | **~53m** |
