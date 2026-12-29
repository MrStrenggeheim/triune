# Modified for Triune.
"""Claude Code statusLine wrapper that captures context-window data.

Claude Code only exposes ``context_window`` (the model's real window
size and live usage) to the ``statusLine`` command via stdin. This
wrapper reads that stdin, writes the relevant fields atomically to
``bridge_dir/context.json`` for the forwarder to consume, then exec's
the user's pre-existing statusLine command (if any) with the same
stdin so its terminal output still renders.
"""

from __future__ import annotations

import argparse
import contextlib
import json
import math
import os
import subprocess
import sys
import tempfile
from pathlib import Path

_CONTEXT_FILE = "context.json"
# Raw statusLine stdin captured by the shell shim the settings now install
# (no Python spawn on Claude's blocking statusLine path). The forwarder
# normalizes it into ``context.json`` via :func:`sync_raw_status_context`.
CONTEXT_RAW_FILE = "context_raw.json"
# Plan allowance windows from the same payload, each with its observation time.
RATE_LIMITS_FILE = "rate_limits.json"
_RATE_LIMIT_WINDOWS = ("five_hour", "seven_day")
# A busy turn answers every few seconds; re-dating equal values that often only adds writes.
_UNCHANGED_LIMITS_REFRESH_S = 60.0
_MAX_VERSION_CHARS = 32


def normalize_status_payload(payload: dict[str, object]) -> dict[str, object] | None:
    """
    Extract the ``context.json`` record from a raw statusLine payload.

    :param payload: Decoded statusLine stdin JSON from Claude Code.
    :returns: The record to persist, or ``None`` when the payload carries
        no usable ``context_window`` (nothing worth recording).
    """
    context = payload.get("context_window")
    if not isinstance(context, dict):
        return None
    size = context.get("context_window_size")
    usage = context.get("current_usage")
    if not isinstance(size, int) or size <= 0:
        return None
    record: dict[str, object] = {"context_window_size": size}
    if isinstance(usage, dict):
        record["current_usage"] = usage
    used_pct = context.get("used_percentage")
    if isinstance(used_pct, (int, float)):
        record["used_percentage"] = used_pct
    # Claude Code's statusLine stdin carries a top-level ``cost`` block with
    # its own cumulative session billing; the forwarder reports it because
    # claude-native produces no ``response.completed`` cost events.
    cost = payload.get("cost")
    if isinstance(cost, dict):
        total_cost = cost.get("total_cost_usd")
        if (
            isinstance(total_cost, (int, float))
            and not isinstance(total_cost, bool)
            and total_cost >= 0
        ):
            record["total_cost_usd"] = float(total_cost)
    # The active model, rewritten on every render — including right after an
    # in-pane ``/model`` switch — so gates see the switch before the next turn.
    model = payload.get("model")
    model_id: str | None = None
    if isinstance(model, dict):
        raw_model = model.get("id") or model.get("display_name")
        if isinstance(raw_model, str) and raw_model.strip():
            model_id = raw_model.strip()
    elif isinstance(model, str) and model.strip():
        model_id = model.strip()
    if model_id is not None:
        record["model"] = model_id
    # The Claude Code build behind the pane, so delivery diagnostics can tell versions apart.
    version = payload.get("version")
    if isinstance(version, str) and 0 < len(version) <= _MAX_VERSION_CHARS:
        record["claude_code_version"] = version
    return record


def _nonnegative_number(value: object) -> float | None:
    if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value):
        return float(value) if value >= 0 else None
    return None


def normalize_rate_limits(
    payload: dict[str, object],
    previous: dict[str, object] | None,
    captured_at: float,
) -> dict[str, object] | None:
    """
    Extract the plan allowance windows Claude Code reports to its statusLine.

    Claude re-sends the last known windows whenever the pane redraws. An
    unchanged window is only as recent as the last API response, so it keeps
    its earlier observation time until the session's API time advances, and
    is then re-dated at most once per minute.

    Claude also omits a window once its reset passes. That window stays in the
    record, so readers can say it expired; any other omission withdraws it.

    :param payload: Decoded statusLine stdin JSON from Claude Code.
    :param previous: Record from the previous capture, if any.
    :param captured_at: Unix time at which the payload was written.
    :returns: ``{"session_id", "api_duration_ms", "windows"}``. ``windows`` is
        empty when Claude withdraws limits it reported before, and the record
        is ``None`` while none were ever reported.
    """
    session_id = payload.get("session_id")
    if not isinstance(session_id, str) or not session_id:
        return None
    previous = previous or {}
    raw_previous = previous.get("windows")
    known = raw_previous if isinstance(raw_previous, dict) else {}
    cost = payload.get("cost")
    api_ms = _nonnegative_number(
        cost.get("total_api_duration_ms") if isinstance(cost, dict) else None
    )
    previous_ms = _nonnegative_number(previous.get("api_duration_ms"))
    responded = (
        previous.get("session_id") == session_id
        and api_ms is not None
        and previous_ms is not None
        and api_ms > previous_ms
    )
    limits = payload.get("rate_limits")
    windows: dict[str, dict[str, float]] = {}
    for name in _RATE_LIMIT_WINDOWS:
        raw = limits.get(name) if isinstance(limits, dict) else None
        if not isinstance(raw, dict):
            continue
        used = _nonnegative_number(raw.get("used_percentage"))
        reset = _nonnegative_number(raw.get("resets_at"))
        values: dict[str, float] = {}
        if used is not None and used <= 100:
            values["used_percentage"] = used
        if reset is not None:
            values["resets_at"] = reset
        if not values:
            continue
        old = known.get(name)
        old = old if isinstance(old, dict) else {}
        observed_at = _nonnegative_number(old.get("observed_at"))
        unchanged = {key: value for key, value in old.items() if key != "observed_at"} == values
        refresh = responded and captured_at - (observed_at or 0) >= _UNCHANGED_LIMITS_REFRESH_S
        if observed_at is None or refresh or not unchanged:
            observed_at = captured_at
        windows[name] = {**values, "observed_at": observed_at}
    omitted = {name: old for name, old in known.items() if name not in windows}
    resets = [
        _nonnegative_number(old.get("resets_at")) if isinstance(old, dict) else None
        for old in omitted.values()
    ]
    if all(reset is not None and reset <= captured_at for reset in resets):
        windows.update(omitted)
    if not windows and not previous:
        return None
    return {"session_id": session_id, "api_duration_ms": api_ms, "windows": windows}


def read_rate_limits(bridge_dir: Path) -> dict[str, object] | None:
    """Read the allowance record saved for this Claude launch, if any."""
    try:
        record = json.loads((bridge_dir / RATE_LIMITS_FILE).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    return record if isinstance(record, dict) else None


def sync_raw_status_context(
    bridge_dir: Path,
    last_sig: tuple[int, int] | None,
) -> tuple[int, int] | None:
    """
    Normalize the shim's raw statusLine capture for the forwarder.

    Writes ``context.json`` and, once Claude reports plan limits,
    ``rate_limits.json``. Called from the forwarder's poll loop. Cheap when
    nothing changed — one ``stat`` against the remembered
    ``(mtime_ns, size)`` signature.

    :param bridge_dir: Bridge directory shared with the statusLine shim.
    :param last_sig: Signature returned by the previous call, or ``None``.
    :returns: The new signature to carry forward (unchanged on a miss or
        an unparseable file, so the next poll retries).
    """
    raw_path = bridge_dir / CONTEXT_RAW_FILE
    try:
        stat = raw_path.stat()
    except OSError:
        return last_sig
    sig = (stat.st_mtime_ns, stat.st_size)
    if sig == last_sig:
        return last_sig
    try:
        payload = json.loads(raw_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return last_sig
    if not isinstance(payload, dict):
        return sig
    record = normalize_status_payload(payload)
    if record is not None:
        _write_record_atomic(bridge_dir, record)
    previous_limits = read_rate_limits(bridge_dir)
    limits = normalize_rate_limits(payload, previous_limits, stat.st_mtime)
    if limits is not None and limits != previous_limits:
        _write_record_atomic(bridge_dir, limits, filename=RATE_LIMITS_FILE)
    return sig


def main(argv: list[str] | None = None) -> int:
    """
    Capture Claude Code's statusLine stdin and chain to the user's command.

    :param argv: Optional argv override (excluding program name).
    :returns: ``0`` on success, ``0`` after a soft failure (the
        statusLine must never crash Claude Code's TUI loop).
    """
    args = _parse_args(sys.argv[1:] if argv is None else argv)
    raw = sys.stdin.read()
    payload: dict[str, object] | None = None
    try:
        parsed = json.loads(raw) if raw.strip() else None
    except json.JSONDecodeError:
        parsed = None
    if isinstance(parsed, dict):
        payload = parsed
    if payload is not None:
        _write_context_atomic(Path(args.bridge_dir), payload)
    if args.chain:
        _chain(args.chain, raw)
    return 0


def _parse_args(argv: list[str]) -> argparse.Namespace:
    """
    Parse wrapper arguments.

    :param argv: CLI argv excluding program name.
    :returns: Parsed namespace with ``bridge_dir`` and optional ``chain``.
    """
    parser = argparse.ArgumentParser(prog="python -m triune.harnesses.claude_native.status")
    parser.add_argument("--bridge-dir", required=True)
    # The user's original statusLine command (as a shell string). When
    # set we exec it with the same stdin so claude-hud / their custom
    # status bar still renders for triune-launched sessions.
    parser.add_argument("--chain", default=None)
    return parser.parse_args(argv)


def _write_context_atomic(bridge_dir: Path, payload: dict[str, object]) -> None:
    """
    Persist the statusLine payload's context fields to ``context.json``.

    Atomic write so the forwarder never observes a half-written file.
    Soft-fails (writes nothing) when the payload carries no usable
    ``context_window``. Retained for older bridge dirs whose settings
    still invoke this module; new settings install a shell shim and the
    forwarder normalizes via :func:`sync_raw_status_context`.

    :param bridge_dir: Bridge directory shared with the forwarder.
    :param payload: Decoded statusLine stdin JSON.
    """
    record = normalize_status_payload(payload)
    if record is None:
        return
    try:
        _write_record_atomic(bridge_dir, record)
    except OSError as exc:
        print(f"triune claude status: write failed: {exc}", file=sys.stderr)


def _write_record_atomic(
    bridge_dir: Path, record: dict[str, object], *, filename: str = _CONTEXT_FILE
) -> None:
    """
    Atomically write one normalized record into the bridge directory.

    :param bridge_dir: Bridge directory shared with the forwarder.
    :param record: Normalized record to persist.
    :param filename: Destination name inside *bridge_dir*.
    :raises OSError: When the temp-file write or replace fails.
    """
    bridge_dir.mkdir(parents=True, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".context-", dir=str(bridge_dir))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(record, handle, separators=(",", ":"))
        os.replace(tmp_path, str(bridge_dir / filename))
    except OSError:
        with contextlib.suppress(OSError):
            os.unlink(tmp_path)
        raise


def _chain(command: str, stdin_payload: str) -> None:
    """
    Exec the user's pre-existing statusLine command, piping our stdin.

    :param command: Shell command string from the user's
        ``~/.claude/settings.json`` ``statusLine.command``.
    :param stdin_payload: The original stdin we received from Claude
        Code. Forwarded verbatim so the chained command sees exactly
        what Claude Code sent.
    """
    try:
        proc = subprocess.run(
            command,
            input=stdin_payload,
            shell=True,
            capture_output=True,
            text=True,
            check=False,
            timeout=5.0,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        print(f"triune claude status: chain failed: {exc}", file=sys.stderr)
        return
    if proc.stdout:
        sys.stdout.write(proc.stdout)
    if proc.stderr:
        sys.stderr.write(proc.stderr)


if __name__ == "__main__":
    raise SystemExit(main())
