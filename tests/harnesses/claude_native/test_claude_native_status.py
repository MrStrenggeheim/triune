# Modified for Triune.
"""Tests for the Claude Code statusLine wrapper."""

from __future__ import annotations

import io
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from triune.harnesses.claude_native import status as claude_native_status


def _run(
    *,
    stdin_payload: str,
    bridge_dir: Path,
    chain: str | None = None,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str] | None = None,
) -> int:
    """
    Invoke the wrapper's ``main()`` with a stubbed stdin.

    :param stdin_payload: Raw stdin text the wrapper will read.
    :param bridge_dir: Bridge directory the wrapper writes into.
    :param chain: Optional chained command, e.g. ``"echo claude-hud"``.
    :param monkeypatch: Pytest fixture for patching ``sys.stdin``.
    :param capsys: Pytest stdout/stderr capture fixture, unused here.
    :returns: Process exit code from ``main()``.
    """
    del capsys
    monkeypatch.setattr(sys, "stdin", io.StringIO(stdin_payload))
    argv = ["--bridge-dir", str(bridge_dir)]
    if chain is not None:
        argv.extend(["--chain", chain])
    return claude_native_status.main(argv)


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-efa078169ea997"
)
def test_status_wrapper_writes_context_json(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """
    The wrapper persists ``context_window_size`` and ``current_usage``.

    These are the two fields the forwarder consumes; missing either
    silently breaks the ring on a real claude-native session, so this
    test pins the exact wire shape Claude Code provides on statusLine
    stdin (modeled on claude-hud's reverse-engineered schema).
    """
    stdin = json.dumps(
        {
            "session_id": "abc",
            "model": {"display_name": "Opus 4.7"},
            "context_window": {
                "context_window_size": 1_000_000,
                "current_usage": {
                    "input_tokens": 6,
                    "cache_creation_input_tokens": 100,
                    "cache_read_input_tokens": 200,
                    "output_tokens": 50,
                },
                "used_percentage": 31,
            },
        }
    )

    rc = _run(stdin_payload=stdin, bridge_dir=tmp_path, monkeypatch=monkeypatch)
    assert rc == 0

    persisted = json.loads((tmp_path / "context.json").read_text(encoding="utf-8"))
    assert persisted["context_window_size"] == 1_000_000
    assert persisted["current_usage"]["input_tokens"] == 6
    assert persisted["current_usage"]["cache_creation_input_tokens"] == 100
    assert persisted["used_percentage"] == 31


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-042ab358f6e8ef"
)
def test_status_wrapper_captures_cost(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """
    The wrapper persists Claude Code's cumulative ``cost.total_cost_usd``.

    Claude Code's statusLine stdin carries a top-level ``cost`` block with its
    own session billing. claude-native never produces a ``response.completed``
    event, so the Triune relay's cost accumulation never runs for it — capturing
    this is the only way native session cost reaches ``session_usage``. A
    failure here means native Cost-Ask policies always see $0.
    """
    stdin = json.dumps(
        {
            "session_id": "abc",
            "context_window": {"context_window_size": 1_000_000},
            "cost": {"total_cost_usd": 0.42, "total_duration_ms": 1234},
        }
    )

    rc = _run(stdin_payload=stdin, bridge_dir=tmp_path, monkeypatch=monkeypatch)
    assert rc == 0

    persisted = json.loads((tmp_path / "context.json").read_text(encoding="utf-8"))
    assert persisted["total_cost_usd"] == 0.42


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-cfea92702f1c8a"
)
def test_status_wrapper_drops_payload_without_context_window(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """
    Payloads with no ``context_window`` block leave no file behind.

    Older Claude Code versions (pre v2.x) didn't include ``context_window``
    on statusLine stdin. The wrapper must degrade gracefully so the
    ring keeps the spec default rather than rendering a half-init state.
    """
    stdin = json.dumps({"session_id": "abc", "model": {"display_name": "Opus 4.7"}})

    rc = _run(stdin_payload=stdin, bridge_dir=tmp_path, monkeypatch=monkeypatch)
    assert rc == 0
    assert not (tmp_path / "context.json").exists()


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-ee7d0544964c7e"
)
def test_status_wrapper_chains_to_user_command(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """
    The chained command receives the original stdin and renders its stdout.

    Claude Code only invokes a single statusLine command. Without
    chaining, overriding for context capture would silently hide
    claude-hud / any user-installed status bar.
    """
    captured_calls: list[dict[str, object]] = []

    class _FakeProc:
        returncode = 0
        stdout = "claude-hud line\n"
        stderr = ""

    def fake_run(*args: object, **kwargs: object) -> _FakeProc:
        captured_calls.append({"args": args, "kwargs": kwargs})
        return _FakeProc()

    monkeypatch.setattr(subprocess, "run", fake_run)

    stdin = json.dumps({"context_window": {"context_window_size": 200_000}})
    rc = _run(
        stdin_payload=stdin,
        bridge_dir=tmp_path,
        chain="echo claude-hud",
        monkeypatch=monkeypatch,
    )
    assert rc == 0
    assert len(captured_calls) == 1
    assert captured_calls[0]["args"] == ("echo claude-hud",)
    assert captured_calls[0]["kwargs"]["input"] == stdin
    assert captured_calls[0]["kwargs"]["shell"] is True
    out, _err = capsys.readouterr()
    assert "claude-hud line" in out


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b275916e96c4d9"
)
def test_status_wrapper_chain_swallows_subprocess_errors(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """
    Chained-command failures don't propagate — context capture stays best-effort.

    The statusLine command runs on every Claude Code render tick. A
    crash there would yank the user's terminal status bar away on
    every tick; the wrapper logs to stderr and returns 0 instead.
    """

    def fake_run(*args: object, **kwargs: object) -> None:
        raise OSError("chain broken")

    monkeypatch.setattr(subprocess, "run", fake_run)
    stdin = json.dumps({"context_window": {"context_window_size": 200_000}})
    rc = _run(
        stdin_payload=stdin,
        bridge_dir=tmp_path,
        chain="bogus",
        monkeypatch=monkeypatch,
    )
    assert rc == 0
    _out, err = capsys.readouterr()
    assert "chain failed" in err


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-09c3a33de58cc2"
)
def test_normalize_status_payload_extracts_record() -> None:
    """The normalizer extracts window/usage/cost/model; None without a window."""
    from triune.harnesses.claude_native.status import normalize_status_payload

    record = normalize_status_payload(
        {
            "context_window": {
                "context_window_size": 200_000,
                "current_usage": {"input_tokens": 5},
                "used_percentage": 2.5,
            },
            "cost": {"total_cost_usd": 0.42},
            "model": {"id": "claude-opus-4-8", "display_name": "Opus"},
        }
    )
    assert record == {
        "context_window_size": 200_000,
        "current_usage": {"input_tokens": 5},
        "used_percentage": 2.5,
        "total_cost_usd": 0.42,
        "model": "claude-opus-4-8",
    }
    assert normalize_status_payload({"model": "claude-opus-4-8"}) is None


@pytest.mark.parametrize(
    ("version", "kept"),
    [("2.1.299", True), ("", False), (2.1, False), ("9" * 33, False)],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-dd9f2e1d74bb1a"
)
def test_normalize_status_payload_keeps_a_short_claude_code_version(
    version: object, kept: bool
) -> None:
    """The statusLine's Claude Code version is kept for delivery diagnostics."""
    from triune.harnesses.claude_native.status import normalize_status_payload

    record = normalize_status_payload(
        {"context_window": {"context_window_size": 200_000}, "version": version}
    )
    assert record is not None
    assert record.get("claude_code_version") == (version if kept else None)


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-609fbb3a010bc3"
)
def test_sync_raw_status_context_normalizes_and_retries(tmp_path: Path) -> None:
    """The forwarder-side sync normalizes raw captures and tolerates junk.

    Unchanged signatures are no-ops, a malformed raw file leaves the
    signature untouched so the next poll retries, and a rewritten raw
    file re-normalizes.
    """
    import json as _json

    from triune.harnesses.claude_native.status import (
        CONTEXT_RAW_FILE,
        sync_raw_status_context,
    )

    raw_path = tmp_path / CONTEXT_RAW_FILE
    payload = {
        "context_window": {"context_window_size": 1000},
        "model": {"id": "claude-opus-4-8"},
    }
    raw_path.write_text(_json.dumps(payload, indent=2), encoding="utf-8")

    sig = sync_raw_status_context(tmp_path, None)
    assert sig is not None
    written = _json.loads((tmp_path / "context.json").read_text("utf-8"))
    assert written == {"context_window_size": 1000, "model": "claude-opus-4-8"}

    # Unchanged raw file: same signature back, nothing rewritten.
    assert sync_raw_status_context(tmp_path, sig) == sig

    # Malformed raw file: signature unchanged so the next poll retries.
    raw_path.write_text("{not json", encoding="utf-8")
    assert sync_raw_status_context(tmp_path, sig) == sig

    # Rewritten raw file: re-normalized under a fresh signature.
    payload["model"] = {"id": "claude-sonnet-4-6"}
    raw_path.write_text(_json.dumps(payload), encoding="utf-8")
    new_sig = sync_raw_status_context(tmp_path, sig)
    assert new_sig != sig
    written = _json.loads((tmp_path / "context.json").read_text("utf-8"))
    assert written["model"] == "claude-sonnet-4-6"


_FIVE_HOUR = {"used_percentage": 6, "resets_at": 1_798_134_000}
_SEVEN_DAY = {"used_percentage": 2, "resets_at": 1_798_545_600}


def _capture_limits(
    bridge_dir: Path,
    rate_limits: object,
    *,
    at: float,
    api_ms: int = 1_000,
    session_id: str = "claude-session",
) -> dict[str, object] | None:
    """Write one raw statusLine capture at time *at* and return the synced limits."""
    raw_path = bridge_dir / claude_native_status.CONTEXT_RAW_FILE
    payload = {
        "session_id": session_id,
        "context_window": {"context_window_size": 200_000},
        "cost": {"total_cost_usd": 0.42, "total_api_duration_ms": api_ms},
        **({"rate_limits": rate_limits} if rate_limits is not None else {}),
    }
    raw_path.write_text(json.dumps(payload), encoding="utf-8")
    os.utime(raw_path, (at, at))
    claude_native_status.sync_raw_status_context(bridge_dir, None)
    return claude_native_status.read_rate_limits(bridge_dir)


def test_plan_limits_are_absent_until_claude_reports_them(tmp_path: Path) -> None:
    """Before the first reply there is no record, rather than a zero percentage."""
    assert _capture_limits(tmp_path, None, at=100) is None

    record = _capture_limits(tmp_path, {"five_hour": _FIVE_HOUR, "seven_day": _SEVEN_DAY}, at=200)

    assert record is not None
    assert record["windows"] == {
        "five_hour": {**_FIVE_HOUR, "observed_at": 200},
        "seven_day": {**_SEVEN_DAY, "observed_at": 200},
    }
    context = json.loads((tmp_path / "context.json").read_text("utf-8"))
    assert context["total_cost_usd"] == 0.42


def test_redraw_does_not_make_old_plan_limits_look_recent(tmp_path: Path) -> None:
    """Only a new API response or a changed value refreshes the observation time."""
    limits = {"five_hour": _FIVE_HOUR, "seven_day": _SEVEN_DAY}

    def observed(record: dict[str, object] | None) -> list[float]:
        assert record is not None
        windows = record["windows"]
        assert isinstance(windows, dict)
        return [window["observed_at"] for window in windows.values()]

    assert observed(_capture_limits(tmp_path, limits, at=100)) == [100, 100]
    assert observed(_capture_limits(tmp_path, limits, at=5_000)) == [100, 100]
    # A cleared chat starts its API time again without a new response.
    assert observed(
        _capture_limits(tmp_path, limits, at=6_000, api_ms=9_000, session_id="cleared")
    ) == [100, 100]
    assert observed(
        _capture_limits(tmp_path, limits, at=7_000, api_ms=9_500, session_id="cleared")
    ) == [7_000, 7_000]
    # A busy turn does not re-date the same percentages with every response.
    assert observed(
        _capture_limits(tmp_path, limits, at=7_030, api_ms=9_600, session_id="cleared")
    ) == [7_000, 7_000]
    changed = {**limits, "five_hour": {**_FIVE_HOUR, "used_percentage": 7}}
    assert observed(
        _capture_limits(tmp_path, changed, at=7_040, api_ms=9_600, session_id="cleared")
    ) == [7_040, 7_000]


def test_omitted_plan_limits_expire_at_reset_and_are_withdrawn_otherwise(
    tmp_path: Path,
) -> None:
    """An omission after the reset is expiry; an earlier one means the plan is gone."""
    both = {"five_hour": _FIVE_HOUR, "seven_day": _SEVEN_DAY}
    saved = {name: {**window, "observed_at": 100} for name, window in both.items()}
    _capture_limits(tmp_path, both, at=100)

    after_reset = _FIVE_HOUR["resets_at"] + 1
    record = _capture_limits(tmp_path, {"seven_day": _SEVEN_DAY}, at=after_reset)
    assert record is not None and record["windows"] == saved

    record = _capture_limits(tmp_path, None, at=after_reset + 1)
    assert record is not None and record["windows"] == {}

    _capture_limits(tmp_path, both, at=100)
    record = _capture_limits(tmp_path, {"seven_day": _SEVEN_DAY}, at=200)
    assert record is not None
    assert record["windows"] == {"seven_day": saved["seven_day"]}


@pytest.mark.parametrize("used", [True, "6", -1, 101, float("nan"), None])
def test_unusable_plan_percentage_is_not_invented(tmp_path: Path, used: object) -> None:
    """A malformed percentage is dropped while its reset time is kept."""
    record = _capture_limits(
        tmp_path, {"five_hour": {**_FIVE_HOUR, "used_percentage": used}, "seven_day": 3}, at=100
    )
    assert record is not None
    assert record["windows"] == {
        "five_hour": {"resets_at": _FIVE_HOUR["resets_at"], "observed_at": 100}
    }


def test_new_launch_drops_the_previous_accounts_plan_limits(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A chat keeps its bridge directory when it relaunches on another login."""
    from triune.harnesses.claude_native import bridge

    monkeypatch.setattr(bridge, "_TRUSTED_PARENT", tmp_path)
    monkeypatch.setattr(bridge, "_BRIDGE_ROOT", tmp_path)
    bridge_dir = bridge.prepare_bridge_dir("conv_account", workspace=tmp_path)
    _capture_limits(bridge_dir, {"five_hour": _FIVE_HOUR}, at=100)

    assert bridge.prepare_bridge_dir("conv_account", workspace=tmp_path) == bridge_dir

    claude_native_status.sync_raw_status_context(bridge_dir, None)
    assert claude_native_status.read_rate_limits(bridge_dir) is None
    assert json.loads((bridge_dir / "context.json").read_text("utf-8"))["total_cost_usd"] == 0.42
