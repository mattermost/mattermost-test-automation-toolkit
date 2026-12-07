#!/usr/bin/env python3
# Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
# See LICENSE.txt for license information.
"""LLM adapter: answer one hunter request file and write its response.json.

usage: dispatch.py <request.json> [--tag <tag>]

Two ways to call the model:
- $HUNT_DISPATCH_CMD set: the same `<cmd> <request.json>` contract as eval_bugs.py --dispatch. The command receives
  the request path as its last argument and must write the request's response_path itself.
- Unset (the default): one inline turn with no tools. DEFAULT_CMD gets the request's System section as its system
  prompt (--system-prompt-file) and the User and Schema sections on stdin, and must print one JSON object. The
  model has no file, shell or web tool (`--tools ''`), so text in a diff, PR body or review thread cannot make it read
  or write anything; its answer is data that this script parses and writes. It loads no user settings, hooks,
  plugins, MCP servers or skills, so each call pays only for the request itself.

Behaviour:
- Idempotent: a request already answered (response.json exists and `<request>.dispatched` holds this request's sha256)
  is skipped. Any other state dispatches again, and the stale response.json is removed first, so a command that writes
  nothing fails instead of passing an old answer.
- Concurrency: at most $HUNT_MAX_DISPATCH (default 8) model calls run at once on this machine, across every hunt.
  A call waits for a free slot (a file lock under the scratch dir), polling with jitter, for at most TIMEOUT_S.
- Retries only transient failures (non-zero exit or is_error with 5xx, `upstream_unreachable` or `overloaded` in its
  output): up to MAX_TRIES attempts with exponential backoff (1 s, 2 s, ... capped at 60 s). `sleep` is injectable.
- On success the response is re-read (lossy JSON repair, see hunt_common.load_json), then written atomically
  (temp file + os.replace).
- Token counts and cost come from the CLI's JSON when present: tokens_in is usage.input_tokens plus the cache-creation
  and cache-read input tokens (all of them are billed input), cache_write and cache_read are those two parts on their
  own (they are priced differently), tokens_out is usage.output_tokens, cost is total_cost_usd. They go to
  telemetry.jsonl as one `dispatch` row per call.
- A failed call's error starts with the CLI's `result` text (for example a usage-limit message), then the output tail.
"""
from __future__ import annotations

import sys

sys.dont_write_bytecode = True
if not sys.pycache_prefix:
    sys.pycache_prefix = "/dev/null/hunt-pyc"

import fcntl
import hashlib
import json
import math
import os
import random
import re
import shlex
import subprocess
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import telemetry
from hunt_common import InfraError, load_json, loads_lossy, scratch, write_atomic

DEFAULT_CMD = "claude -p --output-format json --tools '' --strict-mcp-config --disable-slash-commands --setting-sources ''"
DEFAULT_EFFORT = "high"
OUTPUT_RULE = ("Answer with exactly one JSON object that matches the JSON schema in the Schema section. No prose, no "
               "markdown fences. You have no tools: answer only from the request.")
MODEL_MAP = {"sonnet": "sonnet", "opus": "opus"}


def effort_args(_tier: str = "") -> list[str]:
    effort = os.environ.get("HUNT_EFFORT", DEFAULT_EFFORT).strip().lower()
    if not effort or effort == "none":
        return []
    return ["--effort", effort]
DEFAULT_MAX_DISPATCH = 8
MAX_TRIES = 5
BASE_DELAY_S = 1.0
MAX_DELAY_S = 60.0
TIMEOUT_S = 1800
TRANSIENT = re.compile(r"upstream_unreachable|overloaded|\b5\d\d\b", re.IGNORECASE)


class DispatchError(RuntimeError):
    """The model call failed for good: a non-transient failure, retries exhausted, or no response written."""

    def __init__(self, message: str, *, stop_reason: str = "", schema_errors: list[str] | None = None) -> None:
        super().__init__(message)
        self.stop_reason = stop_reason
        self.schema_errors = list(schema_errors or [])


@dataclass
class DispatchResult:
    status: str  # "ok" or "skipped" (already answered for this request)
    retries: int = 0
    tokens_in: int = 0  # every billed input token: uncached + cache_write + cache_read
    cache_write: int = 0
    cache_read: int = 0
    tokens_out: int = 0
    cost_usd: float = 0.0
    secs: float = 0.0
    model: str = ""
    effort_tier: str = ""
    stop_reason: str = ""
    schema_errors: list[str] = field(default_factory=list)

    def add(self, usage: dict[str, int], cost: float) -> None:
        for k, v in usage.items():
            setattr(self, k, getattr(self, k) + v)
        self.cost_usd += cost


def _model_for(tier: str) -> str:
    t = (tier or "sonnet").strip().lower()
    override = os.environ.get(f"HUNT_MODEL_{t.upper()}", "").strip()
    return override or MODEL_MAP.get(t, t or "sonnet")


def _stop_reason(data: dict[str, Any] | None) -> str:
    if not isinstance(data, dict):
        return ""
    sr = data.get("stop_reason")
    if isinstance(sr, str) and sr:
        return sr
    msg = data.get("message")
    if isinstance(msg, dict):
        msr = msg.get("stop_reason")
        if isinstance(msr, str) and msr:
            return msr
    sub = data.get("subtype")
    if isinstance(sub, str) and sub and sub != "success":
        return sub
    return ""


_TYPE_MAP = {"object": dict, "array": list, "string": str, "boolean": bool}


def _matches_type(value: Any, kind: Any) -> bool:
    if kind in _TYPE_MAP:
        return isinstance(value, _TYPE_MAP[kind])
    if kind == "integer":
        return isinstance(value, int) and not isinstance(value, bool)
    if kind == "number":
        return isinstance(value, (int, float)) and not isinstance(value, bool)
    return value is None if kind == "null" else True


def validate_schema(data: Any, schema: Any, path: str = "$") -> list[str]:
    """Validate `data` against a JSON Schema subset (type, required, properties, items, additionalProperties,
    minLength/maxLength, minItems/maxItems, enum, anyOf). Returns a list of error strings."""
    if not isinstance(schema, dict):
        return []
    errors: list[str] = []
    if isinstance(schema.get("anyOf"), list):
        branches = schema["anyOf"]
        if not any(not validate_schema(data, b, path) for b in branches):
            errors.append(f"{path}: failed anyOf")
    if isinstance(schema.get("enum"), list) and data not in schema["enum"]:
        errors.append(f"{path}: value {data!r} not in enum {schema['enum']}")
    if "type" in schema:
        raw_t = schema["type"]
        types = raw_t if isinstance(raw_t, list) else [raw_t]
        if not any(_matches_type(data, t) for t in types):
            errors.append(f"{path}: expected type {raw_t!r}, got {type(data).__name__}")
            return errors
    if isinstance(data, str):
        min_len, max_len = schema.get("minLength"), schema.get("maxLength")
        if isinstance(min_len, int) and len(data) < min_len:
            errors.append(f"{path}: length {len(data)} < minLength {min_len}")
        if isinstance(max_len, int) and len(data) > max_len:
            errors.append(f"{path}: length {len(data)} > maxLength {max_len}")
    elif isinstance(data, list):
        min_items, max_items = schema.get("minItems"), schema.get("maxItems")
        if isinstance(min_items, int) and len(data) < min_items:
            errors.append(f"{path}: len {len(data)} < minItems {min_items}")
        if isinstance(max_items, int) and len(data) > max_items:
            errors.append(f"{path}: len {len(data)} > maxItems {max_items}")
        item_schema = schema.get("items")
        if isinstance(item_schema, dict):
            for i, item in enumerate(data):
                errors.extend(validate_schema(item, item_schema, f"{path}[{i}]"))
    elif isinstance(data, dict):
        req = schema.get("required")
        if isinstance(req, list):
            for key in req:
                if key not in data:
                    errors.append(f"{path}.{key}: missing required field")
        raw_props = schema.get("properties")
        props: dict[str, Any] = raw_props if isinstance(raw_props, dict) else {}
        for key, sub in props.items():
            if key in data:
                errors.extend(validate_schema(data[key], sub, f"{path}.{key}"))
        if schema.get("additionalProperties") is False:
            for key in data:
                if key not in props:
                    errors.append(f"{path}.{key}: additional property not allowed")
    return errors


def request_sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def sidecar(request: Path) -> Path:
    return request.with_name(request.name + ".dispatched")


def stop_reason_file(request: Path) -> Path:
    return request.with_name(request.name + ".stop_reason")


def saved_stop_reason(request: Path) -> str:
    try:
        raw = load_json(stop_reason_file(request))
        if isinstance(raw, dict) and raw.get("request_sha") == request_sha(request):
            sr = raw.get("stop_reason")
            return sr if isinstance(sr, str) else ""
    except (OSError, ValueError):
        pass
    return ""


def response_path(request: Path) -> Path:
    data = load_json(request)
    if not isinstance(data, dict) or not isinstance(data.get("response_path"), str):
        raise InfraError(f"{request} has no response_path")
    return Path(data["response_path"])


def is_answered(request: Path, *, strict_schema: bool = False) -> bool:
    """True when this exact request was dispatched, its response is on disk, and (when strict) passes schema."""
    side = sidecar(request)
    try:
        if side.read_text().strip() != request_sha(request):
            return False
        resp = response_path(request)
        if not resp.exists():
            return False
        if not strict_schema:
            return True
        req_obj = load_json(request)
        schema = req_obj.get("schema") if isinstance(req_obj, dict) else None
        if not isinstance(schema, dict):
            return True
        return not validate_schema(load_json(resp), schema)
    except (OSError, ValueError, InfraError):
        return False


def _usage(stdout: str) -> tuple[dict[str, Any] | None, dict[str, int], float]:
    """The CLI's JSON object (None when stdout is not JSON), its token counts as DispatchResult fields, and its cost.
    Absent counts and cost are zero."""
    try:
        data = json.loads(stdout)
    except ValueError:
        return None, {}, 0.0
    if not isinstance(data, dict):
        return None, {}, 0.0
    usage: dict[str, Any] = data["usage"] if isinstance(data.get("usage"), dict) else {}

    def count(key: str) -> int:
        v = usage.get(key)
        return v if isinstance(v, int) and not isinstance(v, bool) else 0

    uncached, write, read = count("input_tokens"), count("cache_creation_input_tokens"), count("cache_read_input_tokens")
    cost = data.get("total_cost_usd")
    cost_f = float(cost) if isinstance(cost, (int, float)) and not isinstance(cost, bool) else 0.0
    return (data, {"tokens_in": uncached + write + read, "cache_write": write, "cache_read": read,
                   "tokens_out": count("output_tokens")},
            cost_f if math.isfinite(cost_f) else 0.0)


def _inline_input(request: Path, req_obj: dict[str, Any] | None = None) -> tuple[str, str]:
    """(system prompt, stdin) for one inline call, built directly from the request.json snapshot."""
    data = req_obj if req_obj is not None else load_json(request)
    if not isinstance(data, dict):
        raise InfraError(f"{request} is not a JSON object")
    system = f"{data.get('system', '')}\n\n{OUTPUT_RULE}"
    schema = data.get("schema")
    body = (f"# User\n\n{data.get('user', '')}\n\n# Schema\n\n```json\n"
            f"{json.dumps(schema, indent=1) if not isinstance(schema, str) else schema}\n```\n")
    return system, f"{body.rstrip()}\n\n{OUTPUT_RULE}\n"


def parse_answer(data: dict[str, Any] | None) -> Any:
    """The JSON object in an inline answer: the CLI's structured_output when present, else its `result` text, with
    any markdown fence or surrounding prose cut away. Raises TypeError or ValueError when there is no JSON object."""
    if not isinstance(data, dict):
        raise TypeError("the CLI did not print a JSON object")
    if isinstance(data.get("structured_output"), (dict, list)):
        return data["structured_output"]
    text = data.get("result")
    if not isinstance(text, str) or "{" not in text:
        raise ValueError("the answer holds no JSON object")
    return loads_lossy(text[text.index("{"):text.rindex("}") + 1])


@contextmanager
def slot(sleep: Callable[[float], None] = time.sleep) -> Iterator[None]:
    """Hold one of $HUNT_MAX_DISPATCH machine-wide model-call slots. Waits (not a retry) for at most TIMEOUT_S."""
    try:
        n = max(1, int(os.environ.get("HUNT_MAX_DISPATCH", DEFAULT_MAX_DISPATCH)))
    except ValueError:
        n = DEFAULT_MAX_DISPATCH
    d = scratch() / "dispatch-slots"
    d.mkdir(parents=True, exist_ok=True)
    waited = 0.0
    while True:
        for i in range(n):
            fh = (d / f"slot{i}").open("w")
            try:
                fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                fh.close()
                continue
            try:
                yield
            finally:
                fcntl.flock(fh, fcntl.LOCK_UN)
                fh.close()
            return
        if waited >= TIMEOUT_S:
            raise DispatchError(f"no free dispatch slot after {TIMEOUT_S}s (HUNT_MAX_DISPATCH={n})")
        pause = 0.5 + random.random()  # jitter, so waiting calls do not wake together
        sleep(pause)
        waited += pause


def dispatch(request: Path, *, cmd: str | None = None, hdir: Path | None = None, tag: str | None = None,
             sleep: Callable[[float], None] = time.sleep, strict_schema: bool = False,
             no_prompt_cache: bool | None = None,
             budget_check: Callable[[], bool] | None = None) -> DispatchResult:
    """Answer one request file. Raises DispatchError when the model call fails for good."""
    request = request.resolve()
    hdir = hdir or request.parent.parent
    tag = tag or request.parent.name
    raw_bytes = request.read_bytes()
    req_digest = hashlib.sha256(raw_bytes).hexdigest()
    req_obj = loads_lossy(raw_bytes.decode("utf-8", errors="replace"))
    if not isinstance(req_obj, dict):
        raise InfraError(f"{request} is not a JSON object")
    if not isinstance(req_obj.get("response_path"), str):
        raise InfraError(f"{request} has no response_path")
    resp = Path(req_obj["response_path"]).resolve()
    locks_dir = scratch() / "dispatch-locks"
    locks_dir.mkdir(parents=True, exist_ok=True)
    lock_path = locks_dir / f"{hashlib.sha256(str(resp).encode()).hexdigest()[:16]}.lock"
    with lock_path.open("w") as lock_fh:
        fcntl.flock(lock_fh, fcntl.LOCK_EX)
        try:
            return _dispatch_locked(
                request, resp, req_digest=req_digest, req_obj=req_obj, hdir=hdir, tag=tag, cmd=cmd, sleep=sleep,
                strict_schema=strict_schema, no_prompt_cache=no_prompt_cache, budget_check=budget_check,
            )
        finally:
            fcntl.flock(lock_fh, fcntl.LOCK_UN)


def _dispatch_locked(request: Path, resp: Path, *, req_digest: str, req_obj: dict[str, Any],
                     hdir: Path, tag: str, cmd: str | None,
                     sleep: Callable[[float], None], strict_schema: bool, no_prompt_cache: bool | None,
                     budget_check: Callable[[], bool] | None) -> DispatchResult:
    if request_sha(request) != req_digest:
        raise DispatchError(f"request {request} changed before dispatch lock was acquired; leaving new request unanswered")
    schema = req_obj.get("schema")
    side = sidecar(request)
    try:
        side_ok = side.read_text().strip() == req_digest and resp.exists()
    except OSError:
        side_ok = False
    if side_ok:
        if strict_schema and isinstance(schema, dict):
            try:
                cached = load_json(resp)
            except (OSError, ValueError):
                cached_errs = ["cached response is not valid JSON"]
            else:
                cached_errs = validate_schema(cached, schema)
            if cached_errs:
                side.unlink(missing_ok=True)
                stop_reason_file(request).unlink(missing_ok=True)
                resp.unlink(missing_ok=True)
            else:
                return DispatchResult(status="skipped")
        else:
            return DispatchResult(status="skipped")
    effort_tier = str(req_obj.get("tier") or "sonnet").strip().lower()
    model = _model_for(effort_tier)
    disable_cache = (os.environ.get("DISABLE_PROMPT_CACHING") == "1") if no_prompt_cache is None else no_prompt_cache
    if disable_cache:
        run_kw: dict[str, Any] = {"env": {**os.environ, "DISABLE_PROMPT_CACHING": "1"}}
    elif "DISABLE_PROMPT_CACHING" in os.environ:
        run_kw = {"env": {k: v for k, v in os.environ.items() if k != "DISABLE_PROMPT_CACHING"}}
    else:
        run_kw = {}

    cmd = cmd if cmd is not None else os.environ.get("HUNT_DISPATCH_CMD", "").strip() or None
    inline = not cmd
    if cmd:
        argv, stdin = [*shlex.split(cmd), str(request)], None
    else:
        system, stdin = _inline_input(request, req_obj)
        sysfile = request.with_name(request.stem + ".system.txt")
        sysfile.write_text(system)
        argv = [*shlex.split(DEFAULT_CMD), "--system-prompt-file", str(sysfile),
                "--model", model, *effort_args(effort_tier)]
    result = DispatchResult(status="ok", model=model, effort_tier=effort_tier)
    delay = BASE_DELAY_S
    t0 = time.monotonic()
    flushed_in = flushed_cw = flushed_cr = flushed_out = 0
    flushed_cost = 0.0
    try:
        for attempt in range(1, MAX_TRIES + 1):
            try:
                with slot(sleep):
                    if budget_check is not None and budget_check():
                        result.status = "budget_skipped"
                        return result
                    resp.unlink(missing_ok=True)  # an attempt never inherits a response from an earlier failed try
                    p = subprocess.run(argv, input=stdin, cwd=request.parent, capture_output=True, text=True,
                                       errors="replace", timeout=TIMEOUT_S, check=False, **run_kw)
                    data, usage, cost = _usage(p.stdout)
                    result.add(usage, cost)
                    sr = _stop_reason(data)
                    result.stop_reason = sr
                    failed = p.returncode != 0 or bool(data and data.get("is_error"))
                    text = p.stdout + p.stderr
                    will_retry = failed and bool(TRANSIENT.search(text)) and attempt < MAX_TRIES
                    ti, cw = usage.get("tokens_in", 0), usage.get("cache_write", 0)
                    cr, to = usage.get("cache_read", 0), usage.get("tokens_out", 0)
                    if cost or ti or cw or cr or to:
                        attempt_exit = "transient_retry" if will_retry else ("failed" if failed else "ok")
                        telemetry.record(
                            hdir, "dispatch_attempt", tag=tag, exit=attempt_exit, retries=attempt,
                            tokens_in=ti, cache_write=cw, cache_read=cr, tokens_out=to, cost_usd=cost,
                            secs=0.0, model=model, effort_tier=effort_tier, stop_reason=sr, schema_valid=True,
                        )
                        flushed_in += ti
                        flushed_cw += cw
                        flushed_cr += cr
                        flushed_out += to
                        flushed_cost += cost
            except FileNotFoundError as e:
                raise InfraError(f"dispatch command not found: {argv[0]}") from e
            except subprocess.TimeoutExpired as e:
                raise DispatchError(f"dispatch timed out after {TIMEOUT_S}s for {request}") from e
            if failed:
                resp.unlink(missing_ok=True)
                if will_retry:
                    result.retries += 1
                    sleep(delay)
                    delay = min(delay * 2, MAX_DELAY_S)
                    continue
                said = data.get("result") if data else None
                said = f"{said[:300]} | " if isinstance(said, str) and said else ""
                raise DispatchError(f"dispatch failed for {request} (exit {p.returncode}, attempt {attempt}): "
                                    f"{said}{text[-800:]}", stop_reason=result.stop_reason)
            if inline:
                try:
                    answer = parse_answer(data)
                except (TypeError, ValueError) as e:
                    raise DispatchError(f"inline answer for {request} is not JSON: {e}: {p.stdout[-400:]}",
                                        stop_reason=result.stop_reason) from e
                write_atomic(resp, answer)
            if not resp.exists():
                raise DispatchError(f"dispatch exited 0 but wrote no response for {request}",
                                    stop_reason=result.stop_reason)
            break
        try:
            parsed = load_json(resp)
        except ValueError as e:
            raise DispatchError(f"response for {request} is not JSON: {e}",
                                stop_reason=result.stop_reason) from e
        schema_errors = validate_schema(parsed, schema) if isinstance(schema, dict) else []
        result.schema_errors = schema_errors
        if strict_schema and schema_errors:
            resp.unlink(missing_ok=True)
            raise DispatchError(
                f"schema validation failed for {request}: {'; '.join(schema_errors[:5])}",
                stop_reason=result.stop_reason,
                schema_errors=schema_errors,
            )
        if request_sha(request) != req_digest:
            sidecar(request).unlink(missing_ok=True)
            stop_reason_file(request).unlink(missing_ok=True)
            resp.unlink(missing_ok=True)
            raise DispatchError(
                f"request {request} changed while model call ran; leaving new request unanswered",
                stop_reason=result.stop_reason,
            )
        write_atomic(resp, parsed)  # re-written atomically: a reader never sees a half-written response
        if result.stop_reason:
            write_atomic(stop_reason_file(request), {"request_sha": req_digest, "stop_reason": result.stop_reason})
        else:
            stop_reason_file(request).unlink(missing_ok=True)
        sidecar(request).write_text(req_digest)
        result.secs = round(time.monotonic() - t0, 6)
        return result
    except Exception as e:  # recorded under its class name, then re-raised
        result.status = type(e).__name__
        raise
    finally:
        if result.status != "skipped":
            telemetry.record(hdir, "dispatch", tag=tag, exit=result.status, retries=result.retries,
                             tokens_in=max(0, result.tokens_in - flushed_in),
                             cache_write=max(0, result.cache_write - flushed_cw),
                             cache_read=max(0, result.cache_read - flushed_cr),
                             tokens_out=max(0, result.tokens_out - flushed_out),
                             cost_usd=max(0.0, result.cost_usd - flushed_cost),
                             secs=round(time.monotonic() - t0, 6), model=result.model, effort_tier=result.effort_tier,
                             stop_reason=result.stop_reason, schema_valid=not result.schema_errors)


def main(argv: list[str]) -> int:
    args = argv[1:]
    no_cache: bool | None = None
    if "--no-prompt-cache" in args:
        no_cache = True
        args = [a for a in args if a != "--no-prompt-cache"]
    tag: str | None = None
    if "--tag" in args:
        i = args.index("--tag")
        if i + 1 >= len(args):
            print(__doc__)
            return 1
        tag = args[i + 1]
        del args[i:i + 2]
    if len(args) != 1 or args[0].startswith("-"):
        print(__doc__)
        return 1
    try:
        res = dispatch(Path(args[0]), tag=tag, no_prompt_cache=no_cache)
    except DispatchError as e:
        print(f"DISPATCH_FAILED {e}")
        return 2
    except InfraError as e:
        print(f"INFRA_ERROR {e}")
        return 2
    print(f"{res.status}: retries={res.retries} tokens_in={res.tokens_in} cache_write={res.cache_write} "
          f"cache_read={res.cache_read} tokens_out={res.tokens_out} "
          f"cost_usd={res.cost_usd:.6f}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
