#!/usr/bin/env python3
# Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
# See LICENSE.txt for license information.
"""Step 1: worktrees + infrastructure gate.

usage: prepare.py <pr | base..head | base...head> [--fresh]
Creates <scratch>/wt<key> at the PR head (or range head) and <scratch>/wt<key>.base at the base, sets up
go.work and webapp node_modules, and checks Postgres + Redis when the diff touches stateful server code. Prints
INFRA_ERROR and exits 2 on any environment failure.
Range base: `base..head` (two dots) takes the base ref itself as the base worktree; `base...head` (three dots) takes
merge-base(base, head), as a PR does.
prepare.json carries schema_version (SCHEMA_VERSION). A hunt dir prepared by another schema prints SCHEMA_MISMATCH and
exits 5 instead of resuming, unless --fresh is given.
Preparing again wipes hunt<key>/. When it already holds hunter responses or verdicts for the current head, that would
throw away paid-for work (a restarted session does exactly this), so it prints ALREADY_HUNTED and exits 4 instead.
--fresh starts over anyway; a PR or branch whose head moved starts over without it.
Postgres and Redis: with a usable docker, containers `hunt-pg` (127.0.0.1:5432) and `hunt-redis` (127.0.0.1:6379) are
started; without docker, or when their ports are taken, the host's Postgres and Redis are used.
"""
from __future__ import annotations

import sys

# Never load bytecode from the skill directory: a committed __pycache__/*.pyc (an unchecked-hash .pyc, say) would run
# code the trust gate never compares with the reviewed source. Disabling writes + non-existent prefix blocks loading too.
sys.dont_write_bytecode = True
if not sys.pycache_prefix:
    sys.pycache_prefix = "/dev/null/hunt-pyc"

import fcntl
import hashlib
import json
import os
import re
import shlex
import shutil
import socket
import subprocess
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager, suppress
from pathlib import Path

import build_requests
import prefilter
from ctx import reset_hunt_dir
from hunt_common import (
    PG_CONTAINER,
    REDIS_CONTAINER,
    REPO,
    SANDBOX_ALIASES,
    SCHEMA_VERSION,
    SKILL_DIR,
    InfraError,
    docker_usable,
    git,
    git_cmd,
    go_env,
    hunt_dir,
    hunt_lock,
    mm_clone,
    node_env,
    parse_range,
    prune_scratch_caches,
    read_optional_dict,
    require_disk,
    sandbox_network,
    sandbox_run,
    sandboxed,
    scratch,
    sh,
    worktree_paths,
    write_json,
)

PG_MAX_CONNECTIONS = 400  # 4 parallel hunts x parallel Go test packages, each with its own pool
PG_IMAGE = "postgres:18.3"  # the pinned Postgres (CLAUDE.md); mmuser/mostest as start_pg.sh
PG_HBA_LABEL = "v2-host-reject"
REDIS_IMAGE = "redis:7"


class SchemaMismatch(RuntimeError):
    """hunt<key>/ was prepared by another schema_version: resuming it could mix layouts. Printed as SCHEMA_MISMATCH."""


@contextmanager
def clone_fetch_lock(mm: Path) -> Iterator[None]:
    """Serialize fetches into the shared clone (blocking: a wait, not a retry)."""
    with (mm.parent / f".{mm.name}.fetch.lock").open("w") as fh:
        fcntl.flock(fh, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(fh, fcntl.LOCK_UN)


RUN_STALE = ("telemetry.jsonl", "driver.json")  # one run's cost and gaps; a new hunt starts from zero


def check_schema(hdir: Path, head: str, fresh: bool) -> None:
    """Refuse to resume a preparation of this same head made by another schema. A moved head starts over anyway."""
    if fresh or not (hdir / "prepare.json").exists():
        return
    try:
        prev = json.loads((hdir / "prepare.json").read_text())
    except ValueError as e:
        raise SchemaMismatch(f"{hdir.name}/prepare.json is not JSON; pass --fresh to start over") from e
    if not isinstance(prev, dict) or prev.get("head") != head:
        return
    found = prev.get("schema_version")
    if found != SCHEMA_VERSION:
        raise SchemaMismatch(f"{hdir.name}/ was prepared by schema_version {found!r}, this is {SCHEMA_VERSION}: "
                             "old hunt results are not resumed. Pass --fresh to start over.")


def is_two_dot(target: str) -> bool:
    """`base..head` (two dots, base taken as is) rather than `base...head` (merge-base) or a PR number."""
    s = str(target).strip()
    return ".." in s and "..." not in s


STATEFUL = ("server/channels/api4/", "server/channels/app/", "server/channels/store/", "server/channels/web/",
            "server/channels/wsapi/")


def _clone_valid(mm: Path) -> bool:
    if not (mm / ".git").exists():
        return False
    if sh(git_cmd("rev-parse", "--git-dir"), mm, check=False).returncode != 0:
        return False
    return any(
        sh(git_cmd("rev-parse", "-q", "--verify", ref), mm, check=False).returncode == 0
        for ref in ("HEAD^{commit}", "refs/remotes/origin/master^{commit}", "refs/remotes/origin/main^{commit}")
    )


def ensure_clone(mm: Path) -> None:
    if os.environ.get("HUNT_MM", "").strip():
        if not _clone_valid(mm):
            raise InfraError(f"HUNT_MM checkout at {mm} is missing or invalid git clone (leaving untouched)")
        return
    mm.parent.mkdir(parents=True, exist_ok=True)
    with (mm.parent / f".{mm.name}.clone.lock").open("w") as fh:
        fcntl.flock(fh, fcntl.LOCK_EX)
        try:
            if _clone_valid(mm):
                return
            if mm.exists():
                shutil.rmtree(mm, ignore_errors=True)
            sh(["git", "clone", "--filter=blob:none", "--no-checkout", f"https://github.com/{REPO}", str(mm)],
               mm.parent)
        finally:
            fcntl.flock(fh, fcntl.LOCK_UN)


def _registered_worktrees(repo: Path) -> set[Path]:
    out = git(repo, "worktree", "list", "--porcelain")
    return {Path(line[9:]).resolve() for line in out.splitlines() if line.startswith("worktree ")}


def worktrees(repo: Path, head_ref: str, base_ref: str, wt: Path, wt_base: Path, *, two_dot: bool = False,
              fresh: bool = False) -> str:
    """Head worktree at head_ref, base worktree at merge-base(head_ref, base_ref), or at base_ref itself when
    two_dot (base_ref is then a commit sha). Returns the base commit sha.
    Re-running resets both to the same commits (no stale hunt files survive)."""
    mb = base_ref if two_dot else git(repo, "merge-base", head_ref, base_ref)
    for path, ref in ((wt, head_ref), (wt_base, mb)):
        if fresh:
            worktree(repo, path, ref, fresh=True)
        else:
            worktree(repo, path, ref)
    return mb


def worktree(repo: Path, path: Path, ref: str, *, fresh: bool = False) -> None:
    """One detached worktree at ref, created, self-healed if broken/fresh, or reset (no stale hunt files survive)."""
    git(repo, "worktree", "prune")
    if path.exists():
        reg = _registered_worktrees(repo)
        valid = (path / ".git").is_file() and path.resolve() in reg
        if valid and not fresh:
            # Discard leftovers (an interrupted mutant, hunt files) before switching, or checkout refuses.
            git(path, "reset", "-q", "--hard")
            git(path, "clean", "-qfd", "-e", "node_modules", "-e", "go.work*")
            git(path, "checkout", "-q", "-f", "--detach", ref)
            return
        if not fresh and any(path.iterdir()) and not (path / ".git").exists() and path.resolve() not in reg:
            raise InfraError(f"{path} exists and is not a git worktree")
        sh(git_cmd("worktree", "remove", "--force", str(path)), repo, check=False)
        shutil.rmtree(path, ignore_errors=True)
        shutil.rmtree(scratch() / "sandbox-gocache" / path.name, ignore_errors=True)
        git(repo, "worktree", "prune")
    git(repo, "worktree", "add", "-q", "--detach", str(path), ref)


def _exec(args: list[str], cwd: Path, *, timeout: int, env: dict[str, str], network: bool = False,
          mount_gomodcache: bool = True) -> None:
    """A dependency install: in the sandbox (network=True: the only runs that may fetch), or on the host."""
    if sandboxed():
        sandbox_run(args, cwd, timeout=timeout, env=env, network=network, mount_gomodcache=mount_gomodcache)
    else:
        sh(args, cwd, timeout=timeout, env=env)


def go_work(wt: Path) -> None:
    """go.work for server/ (+ server/public), then every module they need into the module cache: sandboxed test runs
    have no network (GOPROXY=off). `go mod download` fetches and checksums modules but executes no PR code."""
    if not (wt / "server" / "go.mod").exists():
        return
    env = go_env()
    if not (wt / "go.work").exists():
        mods = ["./server"] + (["./server/public"] if (wt / "server/public/go.mod").exists() else [])
        _exec(["go", "work", "init", *mods], wt, timeout=600, env=env)
    _exec(["go", "mod", "download"], wt, timeout=3600, env=env, network=True)


def _container_running(name: str) -> bool | None:
    """True/False for an existing container's state, None when it does not exist."""
    p = sh(["docker", "inspect", "-f", "{{.State.Running}}", name], Path("."), check=False)
    return None if p.returncode != 0 else p.stdout.strip() == "true"


def _port_free(port: int) -> bool:
    with socket.socket() as s:
        try:
            s.bind(("127.0.0.1", port))
        except OSError:
            return False
    return True


def _publish(port: int) -> list[str]:
    """-p for host-run tests unless a host server holds the port; the sandbox reaches the container by name."""
    return ["-p", f"127.0.0.1:{port}:{port}"] if _port_free(port) else []


def _ensure_container(name: str, run_args: list[str]) -> None:
    state = _container_running(name)
    if state is None:
        sh(["docker", "run", "-d", "--name", name, *run_args], Path("."))
    elif not state:
        sh(["docker", "start", name], Path("."))


def _wait_until(probe: Callable[[], bool], timeout: float, interval: float = 0.5) -> bool:
    deadline = time.monotonic() + timeout
    while True:
        if probe():
            return True
        rem = deadline - time.monotonic()
        if rem <= 0:
            return False
        threading.Event().wait(min(interval, rem))


def _pg_container_matches_policy() -> bool:
    lbl = sh(["docker", "inspect", "-f", '{{index .Config.Labels "matterwolf.pg_hba"}}', PG_CONTAINER],
             Path("."), check=False)
    if lbl.returncode != 0 or lbl.stdout.strip() != PG_HBA_LABEL:
        return False
    return sh(["docker", "exec", PG_CONTAINER, "psql", "-U", "postgres", "-tAc", "SELECT 1"],
              Path("."), check=False).returncode == 0


def _docker_services() -> None:
    """Postgres and Redis containers on the sandbox network, published on 127.0.0.1:5432 and :6379 when free."""
    if not sandboxed():
        for name, port in ((PG_CONTAINER, 5432), (REDIS_CONTAINER, 6379)):
            if _container_running(name) is None and not _port_free(port):
                raise InfraError(f"127.0.0.1:{port} is held by another process")
    lock_file = scratch() / f"{PG_CONTAINER}.lock"
    lock_file.parent.mkdir(parents=True, exist_ok=True)
    with lock_file.open("w") as fh:
        fcntl.flock(fh, fcntl.LOCK_EX)
        try:
            def pg_ready() -> bool:
                return sh(
                    ["docker", "exec", PG_CONTAINER, "pg_isready", "-h", "localhost", "-U", "postgres", "-q"],
                    Path("."),
                    check=False,
                ).returncode == 0
            state = _container_running(PG_CONTAINER)
            if state is not None:
                if not state:
                    sh(["docker", "start", PG_CONTAINER], Path("."), check=False)
                    _wait_until(pg_ready, timeout=60.0)
                if not _pg_container_matches_policy():
                    sh(["docker", "rm", "-f", "-v", PG_CONTAINER], Path("."), check=False)
                    state = None
            if state is None:
                sh(["docker", "run", "-d", "--name", PG_CONTAINER, "--label", f"matterwolf.pg_hba={PG_HBA_LABEL}",
                    "-e", "POSTGRES_HOST_AUTH_METHOD=trust", *_publish(5432), PG_IMAGE,
                    "-c", f"max_connections={PG_MAX_CONNECTIONS}"], Path("."))
            if not _wait_until(pg_ready, timeout=60.0):
                raise InfraError(f"Postgres container {PG_CONTAINER} not ready after 60s")
            psql = ["docker", "exec", PG_CONTAINER, "psql", "-U", "postgres"]
            sh([*psql, "-qc",
                ("DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='mmuser') THEN "
                 "CREATE ROLE mmuser LOGIN NOSUPERUSER CREATEDB PASSWORD 'mostest'; END IF; END $$;")], Path("."))
            sh([*psql, "-qc", "ALTER ROLE mmuser NOSUPERUSER CREATEDB"], Path("."))
            hba = shlex.quote(sh([*psql, "-tAc", "SHOW hba_file"], Path(".")).stdout.strip())
            sh(["docker", "exec", PG_CONTAINER, "sh", "-c",
                f"grep -qx 'host all postgres all reject' {hba} || sed -i '1i host all postgres all reject' {hba}"],
               Path("."))
            sh([*psql, "-qc", "SELECT pg_reload_conf()"], Path("."))
            if sh([*psql, "-tAc", "SELECT 1 FROM pg_database WHERE datname='mattermost_test'"], Path("."),
                  check=False).stdout.strip() != "1":
                sh([*psql, "-qc", "CREATE DATABASE mattermost_test OWNER mmuser"], Path("."))
        finally:
            fcntl.flock(fh, fcntl.LOCK_UN)

    redis_lock = scratch() / f"{REDIS_CONTAINER}.lock"
    with redis_lock.open("w") as fh:
        fcntl.flock(fh, fcntl.LOCK_EX)
        try:
            _ensure_container(REDIS_CONTAINER, [*_publish(6379), REDIS_IMAGE])
        finally:
            fcntl.flock(fh, fcntl.LOCK_UN)
    if not _wait_until(lambda: sh(["docker", "exec", REDIS_CONTAINER, "redis-cli", "ping"], Path("."),
                                  check=False).stdout.strip() == "PONG", timeout=30.0):
        raise InfraError(f"Redis container {REDIS_CONTAINER} did not answer PING")

    if sandboxed():
        net = sandbox_network()

        def aliases(name: str) -> list[str] | None:
            out = sh(["docker", "inspect", "-f", "{{json .NetworkSettings.Networks}}", name], Path("."), check=False)
            nets = json.loads(out.stdout or "{}") if out.returncode == 0 else {}
            return (nets[net].get("Aliases") or []) if net in nets else None

        for name, alias in SANDBOX_ALIASES.items():
            have = aliases(name)
            if have is not None and alias not in have:
                sh(["docker", "network", "disconnect", net, name], Path("."), check=False)
            if have is None or alias not in have:
                sh(["docker", "network", "connect", "--alias", alias, net, name], Path("."), check=False)
            if alias not in (aliases(name) or []):
                raise InfraError(f"container {name} is not on docker network {net} as {alias!r}")


def _pg_answers() -> bool:
    with suppress(OSError), socket.create_connection(("127.0.0.1", 5432), timeout=3):
        return True
    return False


def _redis_pong() -> bool:
    with suppress(OSError), socket.create_connection(("127.0.0.1", 6379), timeout=3) as c:
        c.sendall(b"PING\r\n")
        return c.recv(16).startswith(b"+PONG")
    return False


def services_up() -> None:
    """Sandboxed: the docker services (docker required). Otherwise Postgres on :5432 and Redis on :6379."""
    if sandboxed():
        if not docker_usable():
            raise InfraError("Docker is required: PR tests run in a sandbox container with Postgres and Redis containers "
                             "(HUNT_ALLOW_UNSANDBOXED=1 runs them on this host instead, for trusted PRs only)")
        _docker_services()
        return
    if docker_usable():
        try:
            _docker_services()
            return
        except InfraError as e:
            print(f"note: docker services unavailable ({str(e).splitlines()[0][:200]}); using host Postgres and Redis")
    if not _wait_until(_pg_answers, 10.0):
        sh(["bash", str(SKILL_DIR / "scripts" / "start_pg.sh")], SKILL_DIR, timeout=300)
    if not _wait_until(_redis_pong, 10.0):
        sh(["redis-server", "--daemonize", "yes", "--port", "6379", "--save", "", "--appendonly", "no",
            "--dir", str(scratch())], Path("."))
    for port, up in ((5432, _pg_answers), (6379, _redis_pong)):
        if not _wait_until(up, 15.0):
            raise InfraError(f"nothing answers on 127.0.0.1:{port} (Postgres 5432, Redis 6379): start it or free port")


def _copy_tree_cow(src: Path, dst: Path) -> None:
    """Clone a directory tree via APFS CoW on macOS, falling back to shutil.copytree."""
    tmp = dst.with_name(f".tmp-{dst.name}-{os.getpid()}")
    if tmp.exists() or tmp.is_symlink():
        shutil.rmtree(tmp, ignore_errors=True)
    tmp.parent.mkdir(parents=True, exist_ok=True)
    try:
        cloned = False
        if sys.platform == "darwin":
            p = subprocess.run(
                ["cp", "-cRP", str(src), str(tmp)],
                cwd=tmp.parent,
                check=False,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            cloned = p.returncode == 0
        if not cloned:
            if tmp.exists() or tmp.is_symlink():
                shutil.rmtree(tmp, ignore_errors=True)
            shutil.copytree(src, tmp, symlinks=True)
        if dst.is_symlink():
            dst.unlink()
        elif dst.exists():
            shutil.rmtree(dst)
        tmp.replace(dst)
    except Exception:
        shutil.rmtree(tmp, ignore_errors=True)
        raise


def _build_webapp_workspaces(webapp: Path) -> None:
    """Build @mattermost/platform/* libs offline when missing so @mattermost/* imports compile under Jest."""
    if not (webapp / "package.json").is_file():
        return
    missing: list[str] = []
    for ws, out_dir in (
        ("platform/types", "lib"),
        ("platform/client", "lib"),
        ("platform/shared", "dist"),
        ("platform/components", "dist"),
    ):
        ws_pkg = webapp / ws / "package.json"
        if not ws_pkg.is_file() or (webapp / ws / out_dir).is_dir():
            continue
        try:
            scripts = json.loads(ws_pkg.read_text()).get("scripts") or {}
        except (OSError, json.JSONDecodeError):
            continue
        if isinstance(scripts, dict) and "build" in scripts:
            missing.append(ws)
    if not missing:
        return
    args = ["npm", "run", "build", *(arg for ws in missing for arg in ("--workspace", ws))]
    _exec(args, webapp, timeout=900, env=node_env(), network=False, mount_gomodcache=False)


def _patches_digest(webapp: Path) -> str:
    patches = webapp / "patches"
    if not patches.is_dir():
        return "no-patches"
    h = hashlib.sha256()
    for p in sorted(patches.rglob("*")):
        if p.is_file():
            h.update(p.relative_to(patches).as_posix().encode("utf-8"))
            h.update(b"\0")
            h.update(p.read_bytes())
    return h.hexdigest()[:16]


def npm_ci_for_lock(webapp: Path) -> None:
    """`npm ci --ignore-scripts` (or pristine CoW clone from sandbox-npmtrees) + patch-package + workspace builds."""
    lock = webapp / "package-lock.json"
    digest = hashlib.sha256(lock.read_bytes()).hexdigest() if lock.exists() else "no-lock"
    mode = "sandbox" if sandboxed() else "host"
    expected = f"npm-ci:{mode}:{digest}:{_patches_digest(webapp)}"
    stamp = webapp / "node_modules" / ".hunt-lock-sha256"
    if stamp.exists() and stamp.read_text().strip() == expected:
        _build_webapp_workspaces(webapp)
        return
    tree_cache = scratch() / "sandbox-npmtrees" / f"{mode}-{digest}"
    if (tree_cache / ".complete").is_file() and (tree_cache / "webapp_nm").is_dir():
        with suppress(OSError):
            os.utime(tree_cache, None)
        _copy_tree_cow(tree_cache / "webapp_nm", webapp / "node_modules")
        if (tree_cache / "channels_nm").is_dir() and (webapp / "channels").is_dir():
            _copy_tree_cow(tree_cache / "channels_nm", webapp / "channels" / "node_modules")
    else:
        _exec(["npm", "ci", "--ignore-scripts", "--prefer-offline", "--no-audit", "--no-fund"],
              webapp, timeout=3600, env=node_env(), network=True, mount_gomodcache=False)
        # Cache pristine npm-ci tree BEFORE PR-controlled patch-package or workspace build scripts run.
        if (webapp / "node_modules").is_dir() and not (tree_cache / ".complete").is_file():
            tmp_cache = tree_cache.with_name(f".tmp-{tree_cache.name}-{os.getpid()}")
            try:
                shutil.rmtree(tmp_cache, ignore_errors=True)
                _copy_tree_cow(webapp / "node_modules", tmp_cache / "webapp_nm")
                if (webapp / "channels" / "node_modules").is_dir():
                    _copy_tree_cow(webapp / "channels" / "node_modules", tmp_cache / "channels_nm")
                (tmp_cache / ".complete").write_text(f"npm-ci:{mode}:{digest}")
                if not (tree_cache / ".complete").is_file():
                    if tree_cache.exists():
                        shutil.rmtree(tree_cache, ignore_errors=True)
                    tmp_cache.replace(tree_cache)
                else:
                    shutil.rmtree(tmp_cache, ignore_errors=True)
            except OSError:
                shutil.rmtree(tmp_cache, ignore_errors=True)
    if (webapp / "patches").is_dir() and (webapp / "node_modules" / ".bin" / "patch-package").exists():
        _exec(["node_modules/.bin/patch-package"], webapp, timeout=600, env=node_env(), network=False)
    _build_webapp_workspaces(webapp)
    stamp.parent.mkdir(exist_ok=True)
    stamp.write_text(expected)


def webapp_deps(wt: Path, wt_base: Path, mb: str, head: str) -> None:
    """`npm ci` in the head worktree's webapp/ (the shared clone has no checkout). The merge-base worktree reuses those
    node_modules when package-lock.json is unchanged, and installs its own otherwise."""
    if not sandboxed() and not shutil.which("node", path=node_env().get("PATH")):
        raise InfraError("node not on PATH (set HUNT_NODE_BIN)")
    npm_ci_for_lock(wt / "webapp")
    lock_changed = sh(git_cmd("diff", "--quiet", mb, head, "--", "webapp/package-lock.json"), wt, check=False).returncode != 0
    shared = ("webapp/node_modules", "webapp/channels/node_modules")
    if lock_changed:
        for sub in shared:
            if (wt_base / sub).is_symlink():
                (wt_base / sub).unlink()
        npm_ci_for_lock(wt_base / "webapp")
        return
    if (wt_base / "webapp" / "node_modules").is_dir() and not (wt_base / "webapp" / "node_modules").is_symlink():
        npm_ci_for_lock(wt_base / "webapp")
        return
    for sub in shared:
        src, dst = wt / sub, wt_base / sub
        if src.is_dir() and not (dst.exists() or dst.is_symlink()):
            dst.symlink_to(src)


def huntable_changed(repo: Path, mb: str, head_ref: str) -> list[str]:
    changed = git(repo, "diff", "--name-only", "--no-renames", "--diff-filter=AM", mb, head_ref).splitlines()
    return [f for f in changed if not prefilter.excluded(f)]


def deps(repo: Path, wt: Path, wt_base: Path, mb: str, head_ref: str) -> tuple[bool, bool]:
    """What the changed files need: go.work for Go, Postgres and Redis for stateful server code, npm ci for the webapp.
    Returns (go_changed, web_changed). Shared with eval_bugs.py, which hunts historical commits instead of PRs."""
    changed = huntable_changed(repo, mb, head_ref)
    all_changed = (git(repo, "diff", "--name-only", "--no-renames", "--diff-filter=AM", mb, head_ref).splitlines()
                   if changed else [])
    go_tests = [
        f for f in all_changed
        if f.startswith("server/") and f.endswith("_test.go") and not Path(f).name.startswith("hunt_")
    ]
    go_changed = any(f.startswith("server/") and f.endswith(".go") for f in changed) or bool(go_tests)
    web_changed = any(f.startswith("webapp/") for f in changed) or any(
        f.startswith("webapp/") and re.search(r"\.test\.[jt]sx?$", f) and not Path(f).name.startswith("hunt_")
        for f in all_changed
    )
    if go_changed:
        for w in (wt, wt_base):
            go_work(w)
    if any(f.startswith(STATEFUL) or "/app/platform/" in f for f in [*changed, *go_tests]):
        services_up()
    if web_changed:
        webapp_deps(wt, wt_base, mb, git(repo, "rev-parse", head_ref))
    return go_changed, web_changed


# Outputs that cost a model call or a long test run. Any of them for the current head means the hunt is under way.
RESULTS = ("A/response.json", "B/response.json", "D/response.json", "R/response.json", "A2/response.json",
           "run_*.json", "diff_*.json", "old_tests.json", "pr_tests.json", "review_verdicts.json",
           "batches/batch_*/*/response.json", "batches/batch_*/run_*.json", "batches/batch_*/diff_*.json")


class AlreadyHunted(RuntimeError):
    pass


def pr_meta(pr: str) -> dict:
    return json.loads(sh(["gh", "api", f"repos/{REPO}/pulls/{pr}"], Path(".")).stdout)


def existing_results(hdir: Path, head: str) -> list[str]:
    """Result files in hdir that were made for `head` (as prepare.json recorded it); [] if none or another head."""
    if read_optional_dict(hdir / "prepare.json").get("head") != head:
        return []
    return sorted(str(p.relative_to(hdir)) for pattern in RESULTS for p in hdir.glob(pattern))


def _meta_matches(hdir: Path, key: str, value: str) -> bool:
    prev = read_optional_dict(hdir / "prepare.json")
    return key not in prev or prev.get(key) == value


def prompt_matches(hdir: Path, pv: str) -> bool:
    return _meta_matches(hdir, "prompt_version", pv)


def base_mode_matches(hdir: Path, base_mode: str) -> bool:
    return _meta_matches(hdir, "base_mode", base_mode)


def main(pr: str, fresh: bool = False) -> None:
    # Held from the fetch to prepare.json: a run.py still using these worktrees must finish first.
    with hunt_lock(hunt_dir(pr), pr):
        prepare(pr, fresh)


def resolve_ref(mm: Path, ref: str) -> str:
    """Resolve a branch, tag, or commit sha in `mm`, fetching it from origin when available.

    A commit sha already in the clone is used as is. Anything else is fetched into its own ref
    (refs/hunt-fetch/<hash of ref>) and read back from there, never from FETCH_HEAD: fetching an object the clone
    already has can leave FETCH_HEAD without it, and hunts running in parallel share the clone's FETCH_HEAD."""
    if all(c in "0123456789abcdef" for c in ref.lower()) and len(ref) >= 7:
        q = sh(git_cmd("rev-parse", "-q", "--verify", f"{ref}^{{commit}}"), mm, check=False)
        if q.returncode == 0:
            return q.stdout.strip()
    local = f"refs/hunt-fetch/{hashlib.sha256(ref.encode()).hexdigest()[:16]}"
    with clone_fetch_lock(mm):
        p = sh(git_cmd("fetch", "-q", "origin", f"+{ref}:{local}"), mm, check=False)
    if p.returncode == 0:
        return git(mm, "rev-parse", f"{local}^{{commit}}")
    for cand in (ref, f"origin/{ref}", f"refs/tags/{ref}", f"refs/remotes/origin/{ref}"):
        q = sh(git_cmd("rev-parse", "-q", "--verify", f"{cand}^{{commit}}"), mm, check=False)
        if q.returncode == 0:
            return q.stdout.strip()
    raise InfraError(f"cannot resolve ref {ref!r} in {mm}: {(p.stdout + p.stderr).strip()[-400:]}")


def _prepare_reset(hdir: Path, label: str, head_sha: str, fresh: bool, pv: str, base_mode: str | None = None,
                   merge_base: str | None = None) -> None:
    check_schema(hdir, head_sha, fresh)
    stale_meta = (
        fresh or not prompt_matches(hdir, pv)
        or (base_mode is not None and not base_mode_matches(hdir, base_mode))
        or (merge_base is not None and not _meta_matches(hdir, "merge_base", merge_base))
    )
    done = [] if stale_meta else existing_results(hdir, head_sha)
    if done:
        raise AlreadyHunted(f"{label} already has results for head {head_sha[:10]}: {', '.join(done)}. "
                            "Do not start over: continue from the first step whose output is missing, or report. "
                            "Pass --fresh only if the user asked for a new hunt.")
    # The worktrees are about to move: context, responses and verdicts from the previous preparation no longer apply.
    reset_hunt_dir(hdir, include_whole_pr=True)
    for name in ("prepare.json", *RUN_STALE):
        (hdir / name).unlink(missing_ok=True)


def prepare(pr: str, fresh: bool = False) -> None:
    require_disk(scratch())  # worktrees, node_modules and Go builds: refuse early rather than half-prepare
    hdir = hunt_dir(pr)
    pv = build_requests.prompt_version(SKILL_DIR, SCHEMA_VERSION)
    rng = parse_range(pr)
    wt, wt_base = worktree_paths(pr)
    if rng is not None:
        base_spec, head_spec = rng
        two_dot = is_two_dot(pr)
        base_mode = "two-dot" if two_dot else "merge-base"
        mm = mm_clone()
        ensure_clone(mm)
        base_sha, head_sha = resolve_ref(mm, base_spec), resolve_ref(mm, head_spec)
        eff_mb = base_sha if two_dot else git(mm, "merge-base", base_sha, head_sha)
        _prepare_reset(hdir, f"{hdir.name}/", head_sha, fresh, pv, base_mode=base_mode, merge_base=eff_mb)
        head_ref, base_ref, extra = head_sha, base_sha, {"range": [base_spec, head_spec], "base_mode": base_mode}
        base_label, extra_note = base_spec, f", {base_mode}"
        head_note = f" ({head_spec} @ {head_sha[:10]})"
    else:
        meta = pr_meta(pr)
        _prepare_reset(hdir, f"hunt{pr}/", meta["head"]["sha"], fresh, pv)
        mm = mm_clone()
        ensure_clone(mm)
        base = meta["base"]["ref"]
        with clone_fetch_lock(mm):  # parallel hunts share the clone; two fetches of one ref fail with "cannot lock ref"
            git(mm, "fetch", "-q", "origin", f"+pull/{pr}/head:pr-{pr}", f"+{base}:refs/remotes/origin/{base}")
        head_ref, base_ref, extra = f"pr-{pr}", f"origin/{base}", {}
        base_label, extra_note, head_note = base, "", ""
        two_dot = False
    mb = worktrees(mm, head_ref, base_ref, wt, wt_base, two_dot=two_dot, fresh=fresh)
    prune_scratch_caches(keep_names={wt.name, wt_base.name}, repo=mm)
    huntable = huntable_changed(mm, mb, head_ref)
    if huntable:
        go_changed, web_changed = deps(mm, wt, wt_base, mb, head_ref)
    else:
        go_changed, web_changed = False, False
    head_resolved = head_ref if rng is not None else git(mm, "rev-parse", head_ref)
    write_json(hdir / "prepare.json", {"schema_version": SCHEMA_VERSION, "pr": pr, **extra, "repo": str(mm),
                                       "wt": str(wt), "wt_base": str(wt_base), "head": head_resolved,
                                       "merge_base": mb, "base_ref": base_label, "prompt_version": pv,
                                       "huntable_files": len(huntable)})
    print(f"ready: head {wt}{head_note}  base {wt_base} ({base_label} @ {mb[:10]}{extra_note})  "
          f"go={go_changed} webapp={web_changed}")


if __name__ == "__main__":
    try:
        if len(sys.argv) not in (2, 3) or sys.argv[2:] not in ([], ["--fresh"]):
            sys.exit("usage: prepare.py <pr | base..head | base...head> [--fresh]")
        main(sys.argv[1], fresh=sys.argv[2:] == ["--fresh"])
    except AlreadyHunted as e:
        print(f"ALREADY_HUNTED {e}")
        sys.exit(4)
    except SchemaMismatch as e:
        print(f"SCHEMA_MISMATCH {e}")
        sys.exit(5)
    except InfraError as e:
        print(f"INFRA_ERROR {e}")
        sys.exit(2)
