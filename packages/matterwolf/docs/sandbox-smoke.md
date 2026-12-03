# Sandbox smoke (weekly / first Cursor spike)

Unmocked evidence that `sandbox_run` can execute Mattermost Go tests. The default pytest suite uses
`HUNT_ALLOW_UNSANDBOXED=1` and never proves Docker.

## Commands (from `packages/matterwolf`, Docker required)

```bash
# 1) Non-DB: pure model package (proven previously as TestPostIsValid)
# 2) DB: one store/api4 test via Postgres Unix socket from prepare.py hunt-pg
export HUNT_ISOLATED_SANDBOX=1
# prepare hunt-pg + warm matterwolf-sandbox:go$(go.mod) then:
# docker run --network=none … go test ./server/public/model -run TestPostIsValid -count=1
```

Status: **UNVERIFIED in this execution session** — requires Docker Desktop + a mattermost clone + warmed module cache.
Track as a weekly GHA / Cursor automation job before claiming sandbox readiness.
