#!/usr/bin/env bash
# Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
# See LICENSE.txt for license information.
# Idempotent: local Postgres 16 for Mattermost server tests (mmuser/mostest, db mattermost_test).
set -euo pipefail
PGBIN=/usr/lib/postgresql/16/bin
# Default lives in the postgres user's home: initdb runs as postgres and cannot enter a private $HOME.
DATA="${PGDATA_DIR:-$(getent passwd postgres | cut -d: -f6)/mm-pgdata}"
if [ ! -f "$DATA/PG_VERSION" ]; then
  mkdir -p "$DATA" && chown postgres:postgres "$DATA"
  su postgres -c "$PGBIN/initdb -D '$DATA' -U postgres --auth=trust -E UTF8 --locale=C.UTF-8" >/dev/null
  {
    echo "max_connections = 300"
    echo "fsync = off"                # test-only cluster: speed over durability
    echo "synchronous_commit = off"
  } >> "$DATA/postgresql.conf"
fi
if ! su postgres -c "$PGBIN/pg_ctl -D '$DATA' status" >/dev/null 2>&1; then
  rm -f "$DATA/postmaster.pid"
  su postgres -c "$PGBIN/pg_ctl -D '$DATA' -l '$DATA/server.log' -w -o '-k /tmp -c listen_addresses=localhost' start" >/dev/null
fi
# As prepare.py's hunt-pg: sandboxed PR tests reach this server through its Unix socket. Not SUPERUSER (COPY ... TO
# PROGRAM would run commands on this host, outside the sandbox); CREATEDB is all storetest needs.
psql -h localhost -U postgres -tAc "SELECT 1 FROM pg_roles WHERE rolname='mmuser'" | grep -q 1 \
  || psql -h localhost -U postgres -qc "CREATE ROLE mmuser LOGIN NOSUPERUSER CREATEDB PASSWORD 'mostest'"
psql -h localhost -U postgres -qc "ALTER ROLE mmuser NOSUPERUSER CREATEDB"  # a role an older start_pg.sh made
# Trust auth would let sandbox code log in as postgres over the socket: refuse that user there. The psql calls here go
# over TCP and keep working.
HBA="$DATA/pg_hba.conf"
REJECT='local all postgres reject'
if ! grep -qx "$REJECT" "$HBA"; then
  rest=$(cat "$HBA")
  printf '%s\n%s\n' "$REJECT" "$rest" > "$HBA"  # written in place: the file stays owned by postgres
fi
psql -h localhost -U postgres -qc "SELECT pg_reload_conf()" >/dev/null
psql -h localhost -U postgres -tAc "SELECT 1 FROM pg_database WHERE datname='mattermost_test'" | grep -q 1 \
  || psql -h localhost -U postgres -qc "CREATE DATABASE mattermost_test OWNER mmuser"
echo "postgres ready: $(psql -h localhost -U mmuser -d mattermost_test -tAc 'select version()' | cut -c1-40)"
