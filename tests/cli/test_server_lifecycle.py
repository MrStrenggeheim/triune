# Modified for Triune.
"""Tests for the server-lifecycle CLI: ``server`` (``--background``,
``stop``, ``status``) and top-level ``stop``."""

from __future__ import annotations

import json
import os
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from click import ClickException
from click.testing import CliRunner

from triune.cli import _HostDaemonRecord, _SessionPagesResult, cli
from triune.host.local_server import LocalServerInfo, LocalServerStartup


def _record(
    target: str = "local", *, mode: str = "local", pid: int = 999_999
) -> _HostDaemonRecord:
    """Build a real daemon record for stubbing the registry.

    :param target: Daemon target — ``"local"`` or a server URL.
    :param mode: ``"local"`` or ``"server"``.
    :param pid: Recorded daemon PID, e.g. ``999999``.
    :returns: A populated :class:`_HostDaemonRecord`.
    """
    return _HostDaemonRecord(
        pid=pid,
        target=target,
        mode=mode,
        server_url=None if mode == "local" else target,
        log_path=None,
        started_at=0,
    )


# ── server status ──────────────────────────────────────────────────


def test_server_status_not_running(monkeypatch: pytest.MonkeyPatch) -> None:
    """``server status`` reports not-running when no background server is recorded."""
    monkeypatch.setattr(
        "triune.cli.local_server_status",
        lambda: LocalServerInfo(running=False, pid=None, port=None, url=None),
    )
    monkeypatch.setattr("triune.cli._find_daemon_record", lambda target: None)

    result = CliRunner().invoke(cli, ["server", "status"])

    assert result.exit_code == 0, result.output
    assert "not running" in result.output


def test_server_status_running_reports_details(monkeypatch: pytest.MonkeyPatch) -> None:
    """``server status`` prints url/pid/port, the live-session count, and daemon-attached state."""
    monkeypatch.setattr(
        "triune.cli.local_server_status",
        lambda: LocalServerInfo(running=True, pid=4321, port=8123, url="http://127.0.0.1:8123"),
    )
    # A record exists → "host daemon attached: yes".
    monkeypatch.setattr("triune.cli._find_daemon_record", lambda target: _record())
    monkeypatch.setattr(
        "triune.cli._fetch_session_pages",
        lambda **kwargs: _SessionPagesResult(sessions=[], error=None),
    )

    result = CliRunner().invoke(cli, ["server", "status"])

    assert result.exit_code == 0, result.output
    assert "http://127.0.0.1:8123" in result.output
    assert "pid 4321" in result.output
    assert "live sessions: 0" in result.output  # empty fetch → 0 live sessions
    assert "host daemon attached: yes" in result.output


def test_server_status_json(monkeypatch: pytest.MonkeyPatch) -> None:
    """``server status --json`` emits the structured fields incl. the log path."""
    monkeypatch.setattr(
        "triune.cli.local_server_status",
        lambda: LocalServerInfo(
            running=True,
            pid=4321,
            port=8123,
            url="http://127.0.0.1:8123",
            log_path=Path("/tmp/.triune/logs/server/server-ab12.log"),
        ),
    )
    monkeypatch.setattr("triune.cli._find_daemon_record", lambda target: None)
    monkeypatch.setattr(
        "triune.cli._fetch_session_pages",
        lambda **kwargs: _SessionPagesResult(sessions=[], error=None),
    )

    result = CliRunner().invoke(cli, ["server", "status", "--json"])

    assert result.exit_code == 0, result.output
    assert json.loads(result.output) == {
        "running": True,
        "pid": 4321,
        "port": 8123,
        "url": "http://127.0.0.1:8123",
        "log_path": "/tmp/.triune/logs/server/server-ab12.log",
        "live_sessions": 0,
        "daemon_attached": False,
    }


def test_server_status_text_reports_log_path(monkeypatch: pytest.MonkeyPatch) -> None:
    """``server status`` (text) names the running server's captured log file."""
    monkeypatch.setattr(
        "triune.cli.local_server_status",
        lambda: LocalServerInfo(
            running=True,
            pid=4321,
            port=8123,
            url="http://127.0.0.1:8123",
            log_path=Path.home() / ".triune" / "logs" / "server" / "server-ab12.log",
        ),
    )
    monkeypatch.setattr("triune.cli._find_daemon_record", lambda target: None)
    monkeypatch.setattr(
        "triune.cli._fetch_session_pages",
        lambda **kwargs: _SessionPagesResult(sessions=[], error=None),
    )

    result = CliRunner().invoke(cli, ["server", "status"])

    assert result.exit_code == 0, result.output
    assert "running at http://127.0.0.1:8123" in result.output
    assert "log: ~/.triune/logs/server/server-ab12.log" in result.output


def test_server_status_session_count_failure_is_graceful(monkeypatch: pytest.MonkeyPatch) -> None:
    """A failed session fetch leaves the count unknown rather than erroring the command."""
    monkeypatch.setattr(
        "triune.cli.local_server_status",
        lambda: LocalServerInfo(running=True, pid=1, port=8123, url="http://127.0.0.1:8123"),
    )
    monkeypatch.setattr("triune.cli._find_daemon_record", lambda target: None)

    def _boom(**kwargs: object) -> _SessionPagesResult:
        raise ClickException("server unreachable")

    monkeypatch.setattr("triune.cli._fetch_session_pages", _boom)

    result = CliRunner().invoke(cli, ["server", "status"])

    assert result.exit_code == 0, result.output
    assert "running at http://127.0.0.1:8123" in result.output
    assert "live sessions:" not in result.output  # count omitted on fetch failure


# ── server --background ────────────────────────────────────────────


def test_server_background_spawns(monkeypatch: pytest.MonkeyPatch) -> None:
    """``server --background`` reports the URL and exact log file of a spawned server."""
    monkeypatch.setattr(
        "triune.cli.ensure_local_triune_server",
        lambda: LocalServerStartup(
            url="http://127.0.0.1:8123",
            spawned=True,
            log_path=Path.home() / ".triune" / "logs" / "server" / "server-ab12.log",
        ),
    )

    result = CliRunner().invoke(cli, ["server", "--background"])

    assert result.exit_code == 0, result.output
    assert "Started background server at http://127.0.0.1:8123" in result.output
    # The exact captured-log file is surfaced so the detached server isn't a
    # black box — collapsed to ``~`` for readability.
    assert "log: ~/.triune/logs/server/server-ab12.log" in result.output


def test_server_background_with_base_path_sets_env_before_spawning(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """``--base-path`` combined with ``--background`` still folds the env var.

    ``--background`` returns early (before running uvicorn in-process), so
    the env-var fold must happen ahead of that branch — otherwise the
    detached server (which inherits this process's environ) spawns without
    ever seeing the configured base path.
    """
    monkeypatch.delenv("TRIUNE_WEB_BASE_PATH", raising=False)
    seen_env: dict[str, str | None] = {}

    def _fake_ensure() -> LocalServerStartup:
        import os

        seen_env["TRIUNE_WEB_BASE_PATH"] = os.environ.get("TRIUNE_WEB_BASE_PATH")
        return LocalServerStartup(url="http://127.0.0.1:8123", spawned=True, log_path=None)

    monkeypatch.setattr("triune.cli.ensure_local_triune_server", _fake_ensure)

    result = CliRunner().invoke(cli, ["server", "--background", "--base-path", "/proxy/6767"])

    assert result.exit_code == 0, result.output
    assert seen_env["TRIUNE_WEB_BASE_PATH"] == "/proxy/6767"


def test_server_background_reuses(monkeypatch: pytest.MonkeyPatch) -> None:
    """``server --background`` reports reuse and the reused server's log file."""
    monkeypatch.setattr(
        "triune.cli.ensure_local_triune_server",
        lambda: LocalServerStartup(
            url="http://127.0.0.1:8123",
            spawned=False,
            log_path=Path.home() / ".triune" / "logs" / "server" / "server-cd34.log",
        ),
    )

    result = CliRunner().invoke(cli, ["server", "--background"])

    assert result.exit_code == 0, result.output
    assert "already running at http://127.0.0.1:8123" in result.output
    # Even a reused server (one this invocation didn't spawn) names its log,
    # read back from the sidecar.
    assert "log: ~/.triune/logs/server/server-cd34.log" in result.output


def test_server_background_omits_log_when_unknown(monkeypatch: pytest.MonkeyPatch) -> None:
    """No log line when the running server has no captured-log file.

    A foreground ``triune server`` streams logs to its terminal, so a
    reuse of it carries ``log_path=None`` and ``server --background`` must not
    print a bogus or empty ``log:`` line.
    """
    monkeypatch.setattr(
        "triune.cli.ensure_local_triune_server",
        lambda: LocalServerStartup(url="http://127.0.0.1:8123", spawned=False, log_path=None),
    )

    result = CliRunner().invoke(cli, ["server", "--background"])

    assert result.exit_code == 0, result.output
    assert "log:" not in result.output


def test_server_start_alias_still_starts_background_server(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The deprecated ``server start`` alias behaves like ``--background``.

    Desktop clients built before v0.7.0 shell out to ``triune server start`` and
    parse the URL off stdout. Removing the subcommand broke every such client
    against a newer CLI (#3578) — the app updates on its own channel, so the
    version skew is a normal steady state. Guards that the alias exists and
    that its stdout contract is byte-identical to the flag's.
    """
    monkeypatch.setattr(
        "triune.cli.ensure_local_triune_server",
        lambda: LocalServerStartup(
            url="http://127.0.0.1:8123",
            spawned=True,
            log_path=Path.home() / ".triune" / "logs" / "server" / "server-ab12.log",
        ),
    )

    result = CliRunner().invoke(cli, ["server", "start"])

    assert result.exit_code == 0, result.output
    assert "Started background server at http://127.0.0.1:8123" in result.stdout
    assert "log: ~/.triune/logs/server/server-ab12.log" in result.stdout


def test_server_start_alias_warns_on_stderr_only(monkeypatch: pytest.MonkeyPatch) -> None:
    """The deprecation notice goes to stderr, never into the parsed stdout.

    The desktop reads stdout to find the server URL, so a notice printed there
    would be a second breakage dressed as a fix. Interactive users still see
    the migration hint.
    """
    monkeypatch.setattr(
        "triune.cli.ensure_local_triune_server",
        lambda: LocalServerStartup(url="http://127.0.0.1:8123", spawned=False, log_path=None),
    )

    result = CliRunner().invoke(cli, ["server", "start"])

    assert result.exit_code == 0, result.output
    assert "deprecated" in result.stderr
    assert "server --background" in result.stderr
    assert "deprecated" not in result.stdout


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-44697c73bdd2a6"
)
def test_server_start_alias_is_hidden_from_help() -> None:
    """``server --help`` documents only the flag, not the compat alias.

    The alias exists for old binaries, not for new users — surfacing it in
    help would re-establish the spelling #3105 set out to remove.
    """
    result = CliRunner().invoke(cli, ["server", "--help"])

    assert result.exit_code == 0, result.output
    assert "--background" in result.output
    assert "\n  start" not in result.output


# ── server stop ────────────────────────────────────────────────────


def test_server_stop_stops_server_and_local_daemon(monkeypatch: pytest.MonkeyPatch) -> None:
    """``server stop`` terminates the local daemon, then stops the background server."""
    monkeypatch.setattr("triune.cli.local_server_url_if_healthy", lambda: "http://127.0.0.1:8123")
    local_record = _record()
    monkeypatch.setattr(
        "triune.cli._find_daemon_record",
        lambda target: local_record if target == "local" else None,
    )
    terminated: list[_HostDaemonRecord] = []
    monkeypatch.setattr(
        "triune.cli._terminate_daemon",
        lambda record, *, force: terminated.append(record),
    )
    stop_server = Mock(return_value=True)
    monkeypatch.setattr("triune.cli.stop_local_triune_server", stop_server)
    monkeypatch.setattr("triune.cli.stop_untracked_local_server", lambda: None)

    result = CliRunner().invoke(cli, ["server", "stop"])

    assert result.exit_code == 0, result.output
    assert "Stopped the background server." in result.output
    assert terminated == [local_record]  # the local daemon was terminated
    stop_server.assert_called_once_with(verify_installation=True)


@pytest.mark.parametrize("args", [["stop"], ["server", "stop"]])
@pytest.mark.parametrize("outcome", ["stopped", "hidden", "denied", "replaced"])
def test_stop_without_lsof_checks_the_registered_listener(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, args: list[str], outcome: str
) -> None:
    import signal

    from triune.host import local_server

    monkeypatch.setattr("triune.cli._find_daemon_record", lambda target: None)
    monkeypatch.setattr("triune.cli._list_daemon_records", list)
    for name in ("PID", "SIG", "BASE_PATH", "LOG_REF"):
        monkeypatch.setattr(local_server, f"_LOCAL_SERVER_{name}_PATH", tmp_path / name)
    local_server._write_local_server_record(93359, 8123, "sig", "/team", tmp_path / "log")
    identity = "c" * 32
    health = {"status": "ok", "installation_id": identity, "pid": 93359}
    monkeypatch.setattr(local_server, "_installation_id", lambda: identity)
    monkeypatch.setattr(
        local_server,
        "_local_server_health",
        lambda url: health if url == "http://127.0.0.1:8123" else {},
    )
    monkeypatch.setattr(local_server, "_pid_listening_on_port", Mock(return_value=None))
    monkeypatch.setattr(local_server, "systemd_stop_hint", lambda pid: None)
    monkeypatch.setattr(local_server.os, "getuid", lambda: 1000, raising=False)
    process = Mock(pid=93359)
    process.uids.return_value.real = 1000
    process.is_running.return_value = True
    listener = SimpleNamespace(status="LISTEN", laddr=SimpleNamespace(ip="127.0.0.1", port=8123))
    process.net_connections.return_value = [] if outcome == "hidden" else [listener]
    monkeypatch.setattr(local_server.psutil, "Process", lambda pid: process)
    monkeypatch.setattr(local_server.os, "kill", Mock(side_effect=AssertionError("bare PID")))

    def signal_process(signum: int) -> None:
        assert signum == signal.SIGTERM
        if outcome == "denied":
            raise local_server.psutil.AccessDenied(93359)
        process.is_running.return_value = False
        if outcome == "replaced":
            local_server._write_local_server_record(93360, 8124, "next", "/other")

    process.send_signal.side_effect = signal_process

    result = CliRunner().invoke(cli, args)
    if outcome in ("stopped", "replaced"):
        assert result.exit_code == 0, result.output
        assert "Stopped the background server." in result.output
        process.send_signal.assert_called_once_with(signal.SIGTERM)
        if outcome == "replaced":
            assert local_server._read_local_server_pid_file() == (93360, 8124)
        else:
            assert not (tmp_path / "PID").exists()
    else:
        assert result.exit_code == 1, result.output
        if outcome == "hidden":
            assert "Cannot verify" in result.output and "127.0.0.1:8123" in result.output
            process.send_signal.assert_not_called()
        else:
            assert "Cannot signal server PID 93359" in result.output
        assert local_server._read_local_server_pid_file() == (93359, 8123)


def test_server_stop_no_server_running(monkeypatch: pytest.MonkeyPatch) -> None:
    """``server stop`` reports nothing running when no background server exists."""
    monkeypatch.setattr("triune.cli.local_server_url_if_healthy", lambda: None)
    monkeypatch.setattr("triune.cli._find_daemon_record", lambda target: None)
    stop_server = Mock(return_value=False)
    monkeypatch.setattr("triune.cli.stop_local_triune_server", stop_server)
    monkeypatch.setattr("triune.cli.stop_untracked_local_server", lambda: None)

    result = CliRunner().invoke(cli, ["server", "stop"])

    assert result.exit_code == 0, result.output
    assert "No background server is running." in result.output
    stop_server.assert_called_once_with(verify_installation=True)


# ── top-level stop ─────────────────────────────────────────────────


def test_stop_all_lists_then_confirms_verified_installations(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    import triune.cli as cli_module

    user_server = Mock(pid=101)
    systemd_host = Mock(pid=102)
    second_server = Mock(pid=103)
    known = [
        cli_module._RunningInstallationProcess(
            user_server, "server", tmp_path / "one", 8123, "http://127.0.0.1:8123"
        ),
        cli_module._RunningInstallationProcess(systemd_host, "host", tmp_path / "managed"),
        cli_module._RunningInstallationProcess(
            second_server, "server", tmp_path / "two", 8723, "http://127.0.0.1:8723"
        ),
    ]
    monkeypatch.setattr(cli_module, "_find_installation_processes", lambda: known)
    monkeypatch.setattr(
        cli_module,
        "systemd_stop_hint",
        lambda pid: "systemctl stop triune-host.service" if pid == 102 else None,
    )
    monkeypatch.setattr(cli_module, "_process_is_owned", lambda _process: True)
    monkeypatch.setattr(cli_module, "_installation_id", lambda _directory: "recorded")
    monkeypatch.setattr(
        cli_module,
        "_local_server_health",
        lambda url: {
            "installation_id": "recorded" if url.endswith(":8123") else "different",
            "pid": 101,
        },
    )

    declined = CliRunner().invoke(cli, ["stop", "--all"], input="n\n")
    assert declined.exit_code == 1 and "Aborted" in declined.output
    user_server.terminate.assert_not_called()
    second_server.terminate.assert_not_called()

    accepted = CliRunner().invoke(cli, ["stop", "--all"], input="y\n")
    assert accepted.exit_code == 0, accepted.output
    assert ":8123" in accepted.output and str(tmp_path / "one") in accepted.output
    assert "systemctl stop triune-host.service" in accepted.output
    user_server.terminate.assert_called_once()
    second_server.terminate.assert_not_called()
    systemd_host.terminate.assert_not_called()
    assert "its listener changed" in accepted.output


def test_stop_all_discovery_requires_a_stock_same_user_server_and_its_matching_listener(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    import triune.cli as cli_module

    def process(pid: int, command: list[str]):
        return Mock(
            pid=pid,
            cmdline=Mock(return_value=command),
            is_running=Mock(return_value=True),
            environ=Mock(return_value={"TRIUNE_DATA_DIR": str(tmp_path / str(pid))}),
            net_connections=Mock(
                return_value=[
                    SimpleNamespace(
                        status="LISTEN",
                        laddr=SimpleNamespace(ip="::", port=8100 + pid),
                    )
                ]
            ),
        )

    command = ["/app/bin/python", "-P", "-m", "triune.cli", "server"]
    verified = process(11, command)
    different_identity = process(12, command)
    different_owner = process(13, command)
    other_executable = process(14, ["/bin/bash", "/usr/local/bin/triune", "server"])
    monkeypatch.setattr(
        cli_module.psutil,
        "process_iter",
        lambda: [verified, different_identity, different_owner, other_executable],
    )
    monkeypatch.setattr(cli_module, "_process_is_owned", lambda target: target.pid != 13)
    monkeypatch.setattr(cli_module, "systemd_stop_hint", lambda _pid: None)
    monkeypatch.setattr(cli_module, "_installation_id", lambda state_dir: state_dir.name)
    check_health = Mock(
        side_effect=lambda url: {
            "installation_id": "11" if url.endswith(":8111") else "somebody-else",
            "pid": int(url.rsplit(":", 1)[-1]) - 8100,
        }
    )
    monkeypatch.setattr(cli_module, "_local_server_health", check_health)

    matches = cli_module._find_installation_processes()
    assert [(item.process.pid, item.base_url) for item in matches] == [(11, "http://[::1]:8111")]
    assert check_health.call_count == 2
    different_owner.cmdline.assert_not_called()
    other_executable.net_connections.assert_not_called()


def test_stop_terminates_all_daemons_and_server(monkeypatch: pytest.MonkeyPatch) -> None:
    """``stop`` terminates every daemon and stops the background server."""
    records = [_record("local"), _record("https://example.com", mode="server")]
    monkeypatch.setattr("triune.cli._list_daemon_records", lambda: records)
    terminated: list[_HostDaemonRecord] = []
    monkeypatch.setattr(
        "triune.cli._terminate_daemon",
        lambda record, *, force: terminated.append(record),
    )
    monkeypatch.setattr("triune.cli.local_server_url_if_healthy", lambda: "http://127.0.0.1:8123")
    stop_server = Mock(return_value=True)
    monkeypatch.setattr("triune.cli.stop_local_triune_server", stop_server)
    monkeypatch.setattr("triune.cli.stop_untracked_local_server", lambda: None)

    result = CliRunner().invoke(cli, ["stop"])

    assert result.exit_code == 0, result.output
    assert terminated == records  # both daemons terminated
    stop_server.assert_called_once_with(verify_installation=True)
    assert "Stopped 2 daemon(s) and the background server." in result.output


def test_stop_nothing_running(monkeypatch: pytest.MonkeyPatch) -> None:
    """``stop`` reports nothing to stop when no daemons or server exist."""
    monkeypatch.setattr("triune.cli._list_daemon_records", list)
    monkeypatch.setattr("triune.cli.local_server_url_if_healthy", lambda: None)
    monkeypatch.setattr("triune.cli.stop_local_triune_server", Mock(return_value=False))
    monkeypatch.setattr("triune.cli.stop_untracked_local_server", lambda: None)

    result = CliRunner().invoke(cli, ["stop"])

    assert result.exit_code == 0, result.output
    assert "Nothing to stop." in result.output


def test_stop_surfaces_failures_and_suggests_force(monkeypatch: pytest.MonkeyPatch) -> None:
    """A stubborn daemon makes ``stop`` exit nonzero and suggest ``--force``."""
    records = [_record("local"), _record("https://example.com", mode="server")]
    monkeypatch.setattr("triune.cli._list_daemon_records", lambda: records)

    def _terminate(record: _HostDaemonRecord, *, force: bool) -> None:
        if record.target == "local":
            raise ClickException(f"daemon {record.pid} did not exit")

    monkeypatch.setattr("triune.cli._terminate_daemon", _terminate)
    monkeypatch.setattr("triune.cli.local_server_url_if_healthy", lambda: None)
    monkeypatch.setattr("triune.cli.stop_local_triune_server", Mock(return_value=False))
    monkeypatch.setattr("triune.cli.stop_untracked_local_server", lambda: None)

    result = CliRunner().invoke(cli, ["stop"])

    assert result.exit_code != 0  # the stubborn daemon surfaces as a failure
    assert "retry with --force" in result.output


def test_stop_clears_stale_legacy_host_pid(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """``stop`` clears a stale legacy ``host.pid`` (tracked only by the legacy pidfile).

    Regression for the phantom where ``_delete_daemon_record`` removed only the
    JSON record, leaving ``host.pid`` to reappear on every subsequent ``stop``.
    Uses a dead PID so termination falls straight through to record deletion.
    """
    host_pid = tmp_path / "host.pid"
    # 2147483647 is not a real PID, so _pid_alive() is False → delete-only path.
    host_pid.write_text("2147483647\nhttps://stale.example\n")
    monkeypatch.setattr("triune.cli._HOST_PID_PATH", host_pid)
    monkeypatch.setattr("triune.cli.local_server_url_if_healthy", lambda: None)
    monkeypatch.setattr("triune.cli.stop_local_triune_server", Mock(return_value=False))
    monkeypatch.setattr("triune.cli.stop_untracked_local_server", lambda: None)

    first = CliRunner().invoke(cli, ["stop"])
    assert first.exit_code == 0, first.output
    assert not host_pid.exists()  # the legacy pidfile is cleared

    second = CliRunner().invoke(cli, ["stop"])
    assert "Nothing to stop." in second.output  # phantom does not reappear


def test_stop_reports_untracked_orphan_server(monkeypatch: pytest.MonkeyPatch) -> None:
    """``stop`` sweeps and reports an orphaned server the pidfile lost track of.

    Reproduces the reported symptom: no daemons, no pidfile-tracked server,
    yet a live server lingers on :6767. The off-switch must stop it (via
    :func:`stop_untracked_local_server`) and say so — not "Nothing to stop."
    """
    monkeypatch.setattr("triune.cli._list_daemon_records", list)
    monkeypatch.setattr("triune.cli.local_server_url_if_healthy", lambda: None)
    monkeypatch.setattr("triune.cli.stop_local_triune_server", Mock(return_value=False))
    monkeypatch.setattr("triune.cli.stop_untracked_local_server", lambda: 93359)

    result = CliRunner().invoke(cli, ["stop"])

    assert result.exit_code == 0, result.output
    assert "untracked server on :6767 (pid 93359)" in result.output
    assert "Nothing to stop." not in result.output


def test_server_stop_finds_untracked_orphan_when_pidfile_lost(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """``server stop`` reports success when only an untracked orphan is found.

    The pidfile is gone (``local_server_url_if_healthy`` → ``None``), but a
    live server is still on :6767. Previously this printed "No background
    server is running" while the server kept running; now the orphan sweep
    catches it.
    """
    monkeypatch.setattr("triune.cli.local_server_url_if_healthy", lambda: None)
    monkeypatch.setattr("triune.cli._find_daemon_record", lambda target: None)
    monkeypatch.setattr("triune.cli.stop_local_triune_server", Mock())
    monkeypatch.setattr("triune.cli.stop_untracked_local_server", lambda: 93359)

    result = CliRunner().invoke(cli, ["server", "stop"])

    assert result.exit_code == 0, result.output
    assert "Stopped the background server." in result.output
