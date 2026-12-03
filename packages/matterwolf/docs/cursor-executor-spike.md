# Cursor executor spike checklist

Validation for running MatterWolf hunts inside Cursor Cloud Agents with nested Docker.

| Check | Command / note | Status |
|-------|----------------|--------|
| Nested Docker daemon | `sudo service docker start` then `docker run --rm hello-world` | UNVERIFIED |
| No egress from sandbox | `docker run --rm --network=none alpine wget -qO- https://example.com` (expect failure) | UNVERIFIED |
| Postgres socket DB | `prepare.py` / `hunt-pg` Unix socket reachable from sandboxed `go test` | UNVERIFIED |
| `hunt.py` smoke | `hunt.py` on a small fixture PR with `ANTHROPIC_API_KEY` | UNVERIFIED |

Document results here after the first cloud run.