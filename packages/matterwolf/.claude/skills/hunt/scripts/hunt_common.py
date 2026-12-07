# Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
# See LICENSE.txt for license information.
"""Shared paths, process helpers and state for the /hunt scripts. Stdlib only.

Paths never hard-code a home directory: the scratch area comes from HUNT_SCRATCH (default ~/.cache/matterwolf/hunt) and
everything else the skill needs lives inside the skill directory, so it works symlinked or copied into any repository.
"""
from __future__ import annotations

import fcntl
import functools
import hashlib
import json
import os
import re
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import uuid
from collections.abc import Callable, Iterator
from contextlib import AbstractContextManager, ExitStack, contextmanager, nullcontext, suppress
from pathlib import Path
from typing import Any

SKILL_DIR = Path(__file__).resolve().parents[1]
LESSONS_FILE = SKILL_DIR / "lessons.jsonl"
SCHEMA_VERSION = 1

REPO = os.environ.get("HUNT_REPO", "mattermost/mattermost")


def scratch() -> Path:
    return Path(os.environ.get("HUNT_SCRATCH") or Path.home() / ".cache" / "matterwolf" / "hunt").resolve()


MIN_FREE_BYTES = 2 * 1024**3  # a Go -race build of a Mattermost package plus worktrees needs about this much


def require_disk(path: Path, min_free: int = MIN_FREE_BYTES) -> None:
    """Fail fast with INFRA_ERROR instead of letting a build die halfway with a misleading compile error."""
    p = path
    while not p.exists() and p != p.parent:  # the scratch dir may not exist yet: measure the disk it will live on
        p = p.parent
    free = shutil.disk_usage(p).free
    if free < min_free:
        raise InfraError(f"only {free / 1024**3:.1f} GiB free under {path}; /hunt needs {min_free / 1024**3:.0f} GiB "
                         "for worktrees and Go -race builds: free space or point HUNT_SCRATCH at a larger disk")


def mm_clone() -> Path:
    return Path(os.environ.get("HUNT_MM") or scratch() / "mmfull")


def parse_range(target: str) -> tuple[str, str] | None:
    """Parse '<base>..<head>' or '<base>...<head>' into (base, head), or None for a PR number."""
    s = str(target).strip()
    for sep in ("...", ".."):
        if sep in s:
            base, head = s.split(sep, 1)
            base, head = base.strip(), head.strip()
            if not base or not head:
                raise InfraError(f"invalid range {target!r}: expected <base>..<head> or <base>...<head>")
            return base, head
    return None


def target_key(target: str | int) -> str:
    """Filesystem-safe key for a PR number ('40260') or git range ('release-11..release-12' -> safe slug)."""
    s = str(target).strip()
    rng = parse_range(s)
    if rng is None:
        return s
    canon = f"{rng[0]}...{rng[1]}"
    slug = re.sub(r"[^A-Za-z0-9._-]+", "_", canon).strip("._-")
    digest = hashlib.sha256(canon.encode()).hexdigest()[:8]
    return f"{slug[:48]}-{digest}" if slug else digest


def hunt_dir(pr: str | int) -> Path:
    return scratch() / f"hunt{target_key(pr)}"


def worktree_paths(pr: str | int) -> tuple[Path, Path]:
    key = target_key(pr)
    return scratch() / f"wt{key}", scratch() / f"wt{key}.base"


class InfraError(RuntimeError):
    """The environment, not the code under test, failed. Printed as INFRA_ERROR and exit code 2."""


@contextmanager
def hunt_lock(hdir: Path, pr: str | int, scope: str = "all", *, tag: str = "") -> Iterator[None]:
    """Coordinate concurrent hunt steps per PR.

    - 'all': exclusive lock on .lock (prepare.py, ctx.py, old_tests.py).
    - 'wt' / 'wt_base': shared lock on .lock plus exclusive lock on .lock.<scope> so head and base can run together.
      With `tag`, also an exclusive .lock.tag.<tag>: head and base of one tag share its artifacts, so they serialize.
    """
    if scope not in ("all", "wt", "wt_base"):
        raise ValueError(f"unknown hunt_lock scope: {scope!r}")
    if tag and not re.fullmatch(r"[A-Za-z0-9_]+", tag):
        raise ValueError(f"invalid hunt_lock tag: {tag!r}")
    hdir.mkdir(parents=True, exist_ok=True)
    with ExitStack() as stack:
        fh = stack.enter_context((hdir / ".lock").open("w"))
        try:
            if scope == "all":
                fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
            else:
                fcntl.flock(fh, fcntl.LOCK_SH | fcntl.LOCK_NB)
                sub_fh = stack.enter_context((hdir / f".lock.{scope}").open("w"))
                fcntl.flock(sub_fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
                if tag:
                    tag_fh = stack.enter_context((hdir / f".lock.tag.{tag}").open("w"))
                    fcntl.flock(tag_fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as e:
            raise InfraError(f"another hunt step (prepare.py, ctx.py or run.py) is using PR {pr}; "
                             "run them one at a time") from e
        yield


STATEFUL_GO_PREFIXES = (
    "server/channels/api4",
    "server/channels/app",
    "server/channels/store",
    "server/channels/web",
    "server/channels/wsapi",
)


@contextmanager
def pg_pool_lock() -> Iterator[None]:
    """Serialize parallel Postgres test-pool runs across concurrent hunts on the same host."""
    lock_path = Path(os.environ.get("HUNT_PG_LOCK") or Path(tempfile.gettempdir()) / f"hunt-pg-pool-{os.getuid()}.lock")
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    with lock_path.open("a") as fh:
        fcntl.flock(fh, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(fh, fcntl.LOCK_UN)


def maybe_pg_pool_lock(pkg_dir: str) -> AbstractContextManager[None]:
    """Acquire pg_pool_lock for stateful Mattermost Go packages when ENABLE_FULLY_PARALLEL_TESTS is not 'true'."""
    is_stateful = any(pkg_dir == p or pkg_dir.startswith(p + "/") for p in STATEFUL_GO_PREFIXES)
    if os.environ.get("ENABLE_FULLY_PARALLEL_TESTS") == "true" or not is_stateful:
        return nullcontext()
    return pg_pool_lock()


_HOST_CREDENTIAL_EXACT = frozenset({
    "GITHUB_TOKEN",
    "GH_TOKEN",
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "SSH_AUTH_SOCK",
    "SSH_AGENT_PID",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AWS_PROFILE",
})
_HOST_CREDENTIAL_PREFIXES = ("SSH_", "AWS_")
_SENSITIVE_ENV_TOKENS = ("TOKEN", "SECRET", "KEY", "PASSWORD", "CREDENTIAL", "AUTH", "COOKIE", "LICENSE")
_SAFE_ENV_EXACT = frozenset({
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "TMPDIR",
    "TEMP",
    "TMP",
    "TERM",
    "TZ",
    "LANG",
    "GOPATH",
    "GOMODCACHE",
    "GOCACHE",
    "GOROOT",
    "GOENV",
    "GOFLAGS",
    "GOMAXPROCS",
    "CI",
    "XDG_CACHE_HOME",
    "XDG_DATA_HOME",
})
# MM_: Mattermost test config (MM_SQLSETTINGS_*, MM_SERVER_PATH...); names holding TOKEN/SECRET/KEY are still stripped.
_SAFE_ENV_PREFIXES = ("LC_", "HUNT_", "NODE_", "PLAYWRIGHT_", "UV_", "MM_")
_EXEC_PASSTHROUGH_EXACT = frozenset({
    "ENABLE_FULLY_PARALLEL_TESTS",
    "MM_SQLSETTINGS_DATASOURCE",
    "MM_TEST_DB_NAME",
    "TEST_DATABASE_POSTGRESQL_DSN",
})
_DOCKER_CLIENT_VARS = frozenset({"DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG"})
_CONTAINER_BLOCKED_HOST_ENV = frozenset({
    "PATH",
    "GOROOT",
    "GOENV",
    "GOPATH",
    "HOME",
    "USER",
    "LOGNAME",
    "TMPDIR",
    "TEMP",
    "TMP",
    "XDG_CACHE_HOME",
    "XDG_DATA_HOME",
    "GOCACHE",
    "GOMODCACHE",
})
# Built on first use from this file (bundled inside the hunt skill directory).
SANDBOX_DOCKERFILE = SKILL_DIR / "Dockerfile.sandbox"
_GO_DIRECTIVE = re.compile(r"^go\s+(\d+\.\d+(?:\.\d+)?(?:(?:rc|beta)\d+)?)\s*$", re.M)
_NODE_PIN = re.compile(r"v?(\d+\.\d+\.\d+)")  # a full version only: "lts/*" or "24" keeps the Dockerfile's default
_GO_TEST_DSN = "postgres://mmuser:mostest@localhost:5432/mattermost_test?sslmode=disable&connect_timeout=10"
_UNTRUSTED_TAG_RE = re.compile(r"</?untrusted_pr_content", re.IGNORECASE)


def _is_host_credential(name: str) -> bool:
    ku = name.upper()
    return ku in _HOST_CREDENTIAL_EXACT or ku.startswith(_HOST_CREDENTIAL_PREFIXES)


def _is_sensitive_env_name(name: str) -> bool:
    ku = name.upper()
    return _is_host_credential(ku) or any(tok in ku for tok in _SENSITIVE_ENV_TOKENS)


def sanitized_env(extra: dict[str, str] | None = None, *, include_docker_client: bool = False) -> dict[str, str]:
    """Return a stripped allowlisted environment without host tokens or credentials."""
    env: dict[str, str] = {}
    raw_allow = os.environ.get("HUNT_EXEC_ALLOW_ENV", "")
    exec_allow = {item.strip() for item in raw_allow.split(",") if item.strip()}
    for k, v in os.environ.items():
        if _is_host_credential(k):
            continue
        if include_docker_client and k in _DOCKER_CLIENT_VARS:
            env[k] = v
            continue
        if k in _EXEC_PASSTHROUGH_EXACT or k in exec_allow:
            env[k] = v
            continue
        if _is_sensitive_env_name(k):
            continue
        if k in _SAFE_ENV_EXACT or k.upper().startswith(_SAFE_ENV_PREFIXES):
            env[k] = v
    if extra:
        env.update(extra)
    return env


def node_env() -> dict[str, str]:
    env = sanitized_env()
    node_bin = os.environ.get("HUNT_NODE_BIN")
    if node_bin:
        env["PATH"] = f"{node_bin}{os.pathsep}{env['PATH']}" if env.get("PATH") else node_bin
    return env


def go_env() -> dict[str, str]:
    """sanitized_env plus the TCP Postgres/Redis and CI driver defaults Mattermost Go tests read."""
    env = sanitized_env()
    for k, v in (
        ("TEST_DATABASE_POSTGRESQL_DSN", _GO_TEST_DSN),
        ("MM_SQLSETTINGS_DATASOURCE", _GO_TEST_DSN),
        ("MM_REDISSETTINGS_ADDRESS", "localhost:6379"),
        ("TEST_REDIS_ADDR", "localhost:6379"),
        ("IS_CI", "true"),
        ("MM_SQLSETTINGS_DRIVERNAME", "postgres"),
    ):
        env.setdefault(k, v)
    return env


def docker_usable() -> bool:
    if not shutil.which("docker"):
        return False
    return sh(["docker", "info", "--format", "{{.ServerVersion}}"], Path("."), check=False,
              env=sanitized_env(include_docker_client=True)).returncode == 0


# ---------------------------------------------------------------- sandbox
# PR code (Go and Jest tests, npm install scripts) runs in a container: no host env secrets, only the checkout and the
# paths a caller names are mounted, and its network is SANDBOX_NETWORK, an --internal Docker network whose only other
# members are hunt-pg and hunt-redis (prepare.py), reached by container name over TCP. HUNT_ALLOW_UNSANDBOXED=1 runs it
# on the host instead: trusted local development only.
SANDBOX_NETWORK = "hunt-net"
PG_CONTAINER, REDIS_CONTAINER = "hunt-pg", "hunt-redis"
_SANDBOX_DSN = _GO_TEST_DSN.replace("@localhost:", f"@{PG_CONTAINER}:")
# Some Mattermost tests hardcode their service hosts: localhost, or `postgres` / `redis` when IS_CI=true (api4's Redis,
# server/channels/api4/apitestlib.go). In the sandbox localhost is the container itself, so run as Mattermost's CI does
# (IS_CI=true, one driver) and give the service containers those names on SANDBOX_NETWORK (prepare.py).
SANDBOX_ALIASES = {PG_CONTAINER: "postgres", REDIS_CONTAINER: "redis"}
_SANDBOX_SERVICES = {
    "TEST_DATABASE_POSTGRESQL_DSN": _SANDBOX_DSN,
    "MM_SQLSETTINGS_DATASOURCE": _SANDBOX_DSN,
    "MM_REDISSETTINGS_ADDRESS": f"{REDIS_CONTAINER}:6379",
    "TEST_REDIS_ADDR": f"{REDIS_CONTAINER}:6379",
    "IS_CI": "true",
    "MM_SQLSETTINGS_DRIVERNAME": "postgres",
}
_LINKED_NODE_MODULES = ("webapp/node_modules", "webapp/channels/node_modules")


def sandboxed() -> bool:
    return os.environ.get("HUNT_ALLOW_UNSANDBOXED") != "1"


def _repo_root(p: Path) -> Path | None:
    return next((d for d in (p, *p.parents) if (d / ".git").exists()), None)


def sandbox_image(cwd: Path, env: dict[str, str]) -> str:
    """HUNT_SANDBOX_IMAGE as is, else matterwolf-sandbox:go<v>[-node<v>] for the `go` line of cwd's checkout's
    server/go.mod and its .nvmrc, built from SANDBOX_DOCKERFILE when missing. The sandbox runs GOTOOLCHAIN=local, so
    its Go must satisfy go.mod, and the webapp's engine-strict `npm ci` takes only the .nvmrc Node; head and base get
    their own image when these differ. Both files are PR text: the regexes guard the tag and build args."""
    image = os.environ.get("HUNT_SANDBOX_IMAGE", "").strip()
    build_arg: list[str] = []
    if not image:
        root = _repo_root(cwd)
        gomod = root / "server" / "go.mod" if root else None
        nvmrc = root / ".nvmrc" if root else None
        m = _GO_DIRECTIVE.search(gomod.read_text(errors="replace")) if gomod and gomod.is_file() else None
        n = _NODE_PIN.fullmatch(nvmrc.read_text(errors="replace").strip()) if nvmrc and nvmrc.is_file() else None
        image = "matterwolf-sandbox:" + (f"go{m.group(1)}" if m else "local") + (f"-node{n.group(1)}" if n else "")
        build_arg = [*(["--build-arg", f"GO_VERSION={m.group(1)}"] if m else []),
                     *(["--build-arg", f"NODE_VERSION={n.group(1)}"] if n else [])]
    if sh(["docker", "image", "inspect", image], Path("."), check=False, env=env).returncode == 0:
        return image
    if image != os.environ.get("HUNT_SANDBOX_IMAGE", "").strip() and SANDBOX_DOCKERFILE.is_file():
        with tempfile.TemporaryDirectory() as ctx:  # the Dockerfile COPYs nothing: an empty build context
            sh(["docker", "build", *build_arg, "-f", str(SANDBOX_DOCKERFILE), "-t", image, ctx], Path("."),
               timeout=1800, env=env)
        return image
    raise InfraError(f"sandbox image {image!r} is missing locally; build it with: docker build "
                     f"{' '.join(build_arg)} -f packages/matterwolf/.claude/skills/hunt/Dockerfile.sandbox "
                     f"-t {image} <empty dir>")


@functools.cache
def sandbox_network() -> str:
    """SANDBOX_NETWORK, created --internal (no route out) on first use. One that exists without --internal is refused."""
    env = sanitized_env(include_docker_client=True)
    inspect = ["docker", "network", "inspect", "-f", "{{.Internal}}", SANDBOX_NETWORK]
    if sh(inspect, Path("."), check=False, env=env).returncode != 0:
        # check=False: a parallel hunt may create it between the inspect and here
        sh(["docker", "network", "create", "--internal", SANDBOX_NETWORK], Path("."), check=False, env=env)
    if sh(inspect, Path("."), check=False, env=env).stdout.strip() != "true":
        raise InfraError(f"docker network {SANDBOX_NETWORK} is not --internal, so PR code would reach the internet; "
                         f"remove it (`docker network rm {SANDBOX_NETWORK}`) and prepare again")
    return SANDBOX_NETWORK


def _dir_bytes(path: Path) -> int:
    total = 0
    for root_dir, _dirs, files in os.walk(path, followlinks=False):
        for fname in files:
            with suppress(OSError):
                total += (Path(root_dir) / fname).lstat().st_size
    return total


def _seed_cow_gocache(go_cache: Path) -> None:
    """Copy-on-Write seed an isolated per-checkout GOCACHE atomically from a trusted master baseline cache."""
    if go_cache.exists():
        return
    master_cache = scratch() / "gocache-master"
    if not master_cache.is_dir():
        return
    go_cache.parent.mkdir(parents=True, exist_ok=True)
    lock_file = go_cache.parent / f".{go_cache.name}.seed.lock"
    with lock_file.open("w") as fh:
        fcntl.flock(fh, fcntl.LOCK_EX)
        try:
            if go_cache.exists():
                return
            tmp = go_cache.with_name(f".tmp-{go_cache.name}-{os.getpid()}")
            shutil.rmtree(tmp, ignore_errors=True)
            args = (["cp", "-cR", str(master_cache), str(tmp)] if sys.platform == "darwin"
                    else ["cp", "--reflink=auto", "-R", str(master_cache), str(tmp)])
            p = sh(args, Path("."), check=False)
            if p.returncode == 0 and tmp.is_dir():
                tmp.replace(go_cache)
            else:
                shutil.rmtree(tmp, ignore_errors=True)
        finally:
            fcntl.flock(fh, fcntl.LOCK_UN)


def prune_scratch_caches(
    keep_names: set[str] | frozenset[str] = frozenset(),
    *,
    max_worktrees: int | None = None,
    max_gocache_gb: float | None = None,
    repo: Path | None = None,
    max_npmtrees_gb: float | None = None,
) -> None:
    """LRU-evict old wt*, sandbox-gocache/wt*, and sandbox-npmtrees/* entries so scratch does not fill the disk."""
    s = scratch()
    if max_worktrees is None:
        try:
            max_worktrees = max(1, int(os.environ.get("HUNT_MAX_WORKTREES", "4")))
        except ValueError:
            max_worktrees = 4
    if max_gocache_gb is None:
        try:
            max_gocache_gb = max(1.0, float(os.environ.get("HUNT_MAX_GOCACHE_GB", "8.0")))
        except ValueError:
            max_gocache_gb = 8.0
    if max_npmtrees_gb is None:
        try:
            max_npmtrees_gb = max(1.0, float(os.environ.get("HUNT_MAX_NPMTREES_GB", "12.0")))
        except ValueError:
            max_npmtrees_gb = 12.0

    def _mtime(p: Path) -> float:
        try:
            return p.stat().st_mtime
        except OSError:
            return 0.0

    wt_dirs = [p for p in s.glob("wt*") if p.is_dir()] if s.is_dir() else []
    pairs: dict[str, list[Path]] = {}
    for p in wt_dirs:
        stem = p.name[:-5] if p.name.endswith(".base") else p.name
        pairs.setdefault(stem, []).append(p)
    protected = {n[:-5] if n.endswith(".base") else n for n in keep_names}
    evictable = [(max(_mtime(d) for d in dirs), stem, dirs) for stem, dirs in pairs.items() if stem not in protected]
    evictable.sort()
    while len(evictable) + len(protected & set(pairs)) > max_worktrees and evictable:
        _t, _stem, dirs = evictable.pop(0)
        for d in dirs:
            if repo is not None and (repo / ".git").exists():
                sh(git_cmd("worktree", "remove", "--force", str(d)), repo, check=False)
            shutil.rmtree(d, ignore_errors=True)
            shutil.rmtree(s / "sandbox-gocache" / d.name, ignore_errors=True)
    if repo is not None and (repo / ".git").exists():
        sh(git_cmd("worktree", "prune"), repo, check=False)

    cache_root = s / "sandbox-gocache"
    if cache_root.is_dir():
        live_wts = {p.name for p in s.glob("wt*") if p.is_dir()} | set(keep_names)
        for c in list(cache_root.glob("wt*")):
            if c.is_dir() and c.name not in live_wts:
                shutil.rmtree(c, ignore_errors=True)

        max_bytes = int(max_gocache_gb * (1024**3))
        remaining = sorted(
            ((_mtime(c), c) for c in cache_root.glob("wt*") if c.is_dir() and c.name not in keep_names),
            key=lambda item: item[0],
        )
        total = sum(_dir_bytes(c) for c in cache_root.iterdir() if c.is_dir())
        while total > max_bytes and remaining:
            _t, c = remaining.pop(0)
            sz = _dir_bytes(c)
            shutil.rmtree(c, ignore_errors=True)
            total = max(0, total - sz)

    npm_root = s / "sandbox-npmtrees"
    if npm_root.is_dir():
        max_npm_bytes = int(max_npmtrees_gb * (1024**3))
        trees = sorted(
            ((_mtime(c), c) for c in npm_root.iterdir() if c.is_dir()),
            key=lambda item: item[0],
        )
        npm_total = sum(_dir_bytes(c) for _, c in trees)
        while npm_total > max_npm_bytes and trees:
            _t, c = trees.pop(0)
            sz = _dir_bytes(c)
            shutil.rmtree(c, ignore_errors=True)
            npm_total = max(0, npm_total - sz)


def _translate_path_arg(value: str, replacements: list[tuple[str, str]]) -> str:
    for raw, real in replacements:
        if raw and raw != real:
            value = re.sub(rf"(?<![A-Za-z0-9_]){re.escape(raw)}(?=/|$|[\s\"',:])", real, value)
    return value


def sandbox_run(
    args: list[str],
    cwd: Path,
    *,
    check: bool = True,
    timeout: int = 1800,
    env: dict[str, str] | None = None,
    rw_paths: tuple[Path, ...] | list[Path] = (),
    ro_paths: tuple[Path, ...] | list[Path] = (),
    network: bool = False,
    mount_gomodcache: bool = True,
) -> subprocess.CompletedProcess[str]:
    """Run PR code in the sandbox. Callers check sandboxed() first and run on the host when it is False.

    Mounted at their host paths: cwd's checkout read-write (its .git read-only: host git later runs there),
    rw_paths, ro_paths, and the targets of linked node_modules read-only. network=True is for dependency installs
    only (prepare.py's `go mod download` and `npm ci --ignore-scripts`): that container gets the default network and
    writable caches (npm ci sets mount_gomodcache=False so install scripts cannot touch sandbox-gomodcache), but still
    no secrets and no services. Every other run is on SANDBOX_NETWORK with GOPROXY=off."""
    if os.environ.get("HUNT_ISOLATED_SANDBOX") == "1" or os.environ.get("HUNT_ALLOW_UNSANDBOXED") == "1":
        return sh(args, cwd, check=check, timeout=timeout, env=sanitized_env(env))
    test_cmd = os.environ.get("HUNT_TEST_SANDBOX_CMD", "").strip()
    if test_cmd:
        try:
            prefix = shlex.split(test_cmd)
        except ValueError as e:
            raise InfraError(f"invalid HUNT_TEST_SANDBOX_CMD: {e}") from e
        return sh([*prefix, *args], cwd, check=check, timeout=timeout, env=sanitized_env(env))

    docker_env = sanitized_env(include_docker_client=True)
    if not docker_usable():
        raise InfraError(
            "Docker is required to run untrusted PR tests inside a sandbox container "
            "(set HUNT_ALLOW_UNSANDBOXED=1 only for trusted local development)"
        )
    real_cwd = Path(os.path.realpath(cwd))
    root = _repo_root(real_cwd) or real_cwd
    image = sandbox_image(real_cwd, docker_env)
    replacements: list[tuple[str, str]] = []
    for p in (cwd, *rw_paths, *ro_paths):
        abs_p = os.path.abspath(p)
        real_p = os.path.realpath(p)
        if abs_p != real_p:
            replacements.append((abs_p, real_p))
    replacements.sort(key=lambda pair: len(pair[0]), reverse=True)

    mount_modes: dict[Path, str] = {}
    for p in ro_paths:
        mount_modes.setdefault(Path(os.path.realpath(p)), "ro")
    for p in (root, *rw_paths):
        mount_modes[Path(os.path.realpath(p))] = "rw"
    # Host git later runs in these checkouts (status, clean, grep, reset): a .git the PR code could rewrite (a gitdir
    # with core.fsmonitor or hooks) would run on the host with its secrets. The bind is nested, so it wins.
    for mp in [m for m, mode in mount_modes.items() if mode == "rw"]:
        if (mp / ".git").exists():
            mount_modes[mp / ".git"] = "ro"
        for sub in _LINKED_NODE_MODULES:
            if (mp / sub).is_symlink() and (mp / sub).exists():
                mount_modes.setdefault(Path(os.path.realpath(mp / sub)), "ro")

    mount_flags: list[str] = []
    for mp in sorted(mount_modes, key=lambda p: (len(p.parts), str(p))):
        mount_flags.extend(["-v", f"{mp}:{mp}:{modes_val}" if (modes_val := mount_modes[mp]) else ""])

    # GOCACHE per checkout: a head run must not plant build results that a base run (or another PR) then trusts.
    go_cache = scratch() / "sandbox-gocache" / root.name
    _seed_cow_gocache(go_cache)
    caches: dict[Path, tuple[str, str]] = {go_cache: ("/go/cache", "rw")}
    if mount_gomodcache:
        caches[scratch() / "sandbox-gomodcache"] = ("/go/pkg/mod", "rw" if network else "ro")
    if network:
        caches[scratch() / "sandbox-npmcache"] = ("/npm-cache", "rw")
    for cache_dir, (dst, mode) in caches.items():
        cache_dir.mkdir(parents=True, exist_ok=True)
        with suppress(OSError):
            os.chmod(cache_dir, 0o777)
        mount_flags.extend(["-v", f"{os.path.realpath(cache_dir)}:{dst}:{mode}"])

    container_env: dict[str, str] = {}
    for k, v in sanitized_env(env).items():
        if k in _CONTAINER_BLOCKED_HOST_ENV or k.upper().startswith("DOCKER_"):
            continue
        container_env[k] = _translate_path_arg(v, replacements)
    container_env["GOCACHE"] = "/go/cache"
    container_env["GOMODCACHE"] = "/go/pkg/mod"
    container_env["GOTOOLCHAIN"] = "local"
    container_env["npm_config_cache"] = "/npm-cache"
    container_env["HUNT_ISOLATED_SANDBOX"] = "1"
    if not network:
        container_env["GOPROXY"] = "off"
        container_env.update(_SANDBOX_SERVICES)

    user_flags: list[str] = []
    if sys.platform.startswith("linux") and os.getuid() != 0:
        user_flags = ["--user", f"{os.getuid()}:{os.getgid()}", "-e", "HOME=/tmp"]

    env_flags: list[str] = []
    for k, v in sorted(container_env.items()):
        env_flags.extend(["-e", f"{k}={v}"])

    translated_args = [_translate_path_arg(a, replacements) for a in args]
    name = f"matterwolf-sbx-{uuid.uuid4().hex[:12]}"
    docker_cmd = [
        "docker", "run", "--rm", "--name", name,
        *([] if network else [f"--network={sandbox_network()}"]),
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        f"--memory={os.environ.get('HUNT_SANDBOX_MEMORY', '').strip() or '8g'}",
        "--pids-limit=4096",
        *user_flags,
        *mount_flags,
        "-w", str(real_cwd),
        *env_flags,
        image,
        *translated_args,
    ]
    try:
        return sh(docker_cmd, real_cwd, check=check, timeout=timeout, env=docker_env)
    except BaseException:  # a timeout (or SIGTERM) kills only the docker CLI: the container would keep running
        sh(["docker", "rm", "-f", name], Path("."), check=False, env=docker_env)
        raise


def wrap_untrusted(text: str, source: str = "pr_text") -> str:
    """Neutralize embedded delimiter tags and wrap untrusted PR text in explicit delimiters."""
    cleaned = _UNTRUSTED_TAG_RE.sub("[escaped-untrusted-tag]", text or "")
    safe_source = re.sub(r"[^A-Za-z0-9_.:-]", "_", source or "pr_text")
    body = f"{cleaned}\n" if cleaned else ""
    return f'<untrusted_pr_content source="{safe_source}">\n{body}</untrusted_pr_content>'


# Variables that point git at a different repository than `cwd`. An inherited GIT_DIR / GIT_WORK_TREE (from a hook or
# an outer git process) would otherwise make `reset --hard` or `clean` run against the caller's checkout.
GIT_LOCATION_VARS = ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY",
                     "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX")


def git_env(env: dict[str, str] | None = None) -> dict[str, str]:
    return {k: v for k, v in (os.environ if env is None else env).items() if k not in GIT_LOCATION_VARS}


def sh(args: list[str], cwd: Path, *, check: bool = True, timeout: int = 1800,
       env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    """Run a command and capture text output. check=True raises InfraError with the tail of the output.
    git always runs with repository-location variables removed, so `cwd` alone selects the repository."""
    if args[:1] == ["git"]:
        env = git_env(env)
    try:
        # errors="replace": a test may print arbitrary bytes (a recorder's generated id "\xff\xfe", PR 39657); a
        # strict decode would crash the whole run instead of yielding a result.
        p = subprocess.run(args, cwd=cwd, capture_output=True, text=True, errors="replace", timeout=timeout, env=env,
                           check=False)
    except FileNotFoundError as e:
        raise InfraError(f"command not found: {args[0]}") from e
    except subprocess.TimeoutExpired as e:
        raise InfraError(f"timed out after {timeout}s: {' '.join(args)}") from e
    if check and p.returncode != 0:
        raise InfraError(f"{' '.join(args)} (cwd {cwd}) exited {p.returncode}:\n{(p.stdout + p.stderr)[-2500:]}")
    return p


def git(repo: Path, *args: str, check: bool = True) -> str:
    return sh(git_cmd(*args), repo, check=check).stdout.strip()


def git_cmd(*args: str) -> list[str]:
    """git argv whose output does not depend on the user's config: non-ASCII paths verbatim (core.quotePath would
    octal-escape them), no colour codes, standard a/ b/ diff prefixes. No fsmonitor and no hooks: git runs on the host
    in checkouts whose files sandboxed PR code wrote."""
    return ["git", "-c", "core.quotePath=false", "-c", "color.ui=never", "-c", "diff.noprefix=false",
            "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", *args]


def terminate_handler(signum: int, _frame: Any) -> None:
    """Turn SIGTERM/SIGHUP into SystemExit so finally cleanup runs instead of leaving dirty worktrees."""
    raise SystemExit(128 + signum)


def clean_untracked(wt: Path) -> None:
    """Remove untracked files left by tests without choking on spaces or quoted paths."""
    raw = sh(git_cmd("status", "--porcelain", "-z", "--untracked-files=all"), wt).stdout
    for entry in raw.split("\0"):
        if not entry.startswith("?? "):
            continue
        rel = entry[3:]
        if "node_modules" not in rel and "go.work" not in rel:
            under(wt, rel).unlink(missing_ok=True)


def read_text_lossy(path: Path) -> str:
    """Read UTF-8 text, replacing undecodable bytes instead of raising UnicodeDecodeError."""
    return path.read_text(encoding="utf-8", errors="replace")


def load_json(path: Path) -> Any:
    """Load JSON written by a model. Repairs only invalid backslash escapes, the one defect seen in practice."""
    return loads_lossy(read_text_lossy(path))


def loads_lossy(raw: str) -> Any:
    """json.loads with the same backslash repair as load_json, for model text that is not on disk."""
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        # Keep valid escapes (including an escaped backslash) and double every other lone backslash.
        return json.loads(re.sub(r'\\(["\\/bfnrt]|u[0-9a-fA-F]{4})|\\',
                                 lambda m: m.group(0) if m.group(1) else "\\\\", raw))


def read_dict(path: Path) -> dict[str, Any]:
    """A JSON object file, or {} when it is missing or holds something else."""
    if not path.exists():
        return {}
    data = load_json(path)
    return data if isinstance(data, dict) else {}


def read_optional_json(path: Path) -> Any:
    if not path.is_file():
        return None
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return None


def read_optional_dict(path: Path) -> dict[str, Any]:
    data = read_optional_json(path)
    return data if isinstance(data, dict) else {}


def write_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=1))


def write_atomic(path: Path, data: Any) -> None:
    tmp = path.with_name(path.name + ".tmp")
    write_json(tmp, data)
    os.replace(tmp, path)


def run_locked_cli(pr: str, hdir: Path, fn: Callable[[], int], *, scope: str = "all", tag: str = "") -> int:
    for sig in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, terminate_handler)
    try:
        with hunt_lock(hdir, pr, scope=scope, tag=tag):
            return fn()
    except InfraError as e:
        print(f"INFRA_ERROR {e}")
        return 2


def read_state(hdir: Path) -> dict[str, Any]:
    p = hdir / "state.json"
    if not p.exists():
        raise InfraError(f"{p} missing: run prepare.py and ctx.py first")
    return json.loads(p.read_text())


def under(root: Path, rel: str) -> Path:
    """Resolve rel inside root, refusing absolute paths and '..' escapes (model output chooses these paths)."""
    p = (root / rel).resolve()
    if p != root.resolve() and root.resolve() not in p.parents:
        raise ValueError(f"path escapes {root}: {rel}")
    return p
