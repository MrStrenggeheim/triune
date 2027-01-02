# Modified for Triune.

"""Tests for host CLI commands and auto-launch."""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import time
from dataclasses import dataclass, replace
from pathlib import Path
from unittest.mock import patch

import click
import psutil
import pytest
from click.testing import CliRunner

from triune import cli as cli_module
from triune.cli import _add_daemon_host_status, _ensure_host_daemon, _host_daemon_alive, cli
from triune.host.local_server import LocalServerStartup


@dataclass(frozen=True)
class _SpawnedDaemon:
    """
    Minimal subprocess handle returned by patched daemon spawns.

    :param pid: Fake process id, e.g. ``4242``.
    """

    pid: int


@dataclass(frozen=True)
class _HostRun:
    """
    One captured call to the (patched) foreground daemon loop.

    :param server_url: Triune server URL the daemon was told to connect
        to, e.g. ``"https://from-arg.example.com"``.
    """

    server_url: str


def _persist_fake_daemon_claim(
    target: str,
    spawned: object,
    **_kwargs: object,
) -> object:
    """Simulate the child-side registry claim for patched daemon spawns."""
    assert isinstance(spawned, cli_module._SpawnedDaemonProcess)
    mode = "local" if target == "local" else "server"
    cli_module._write_daemon_record(
        cli_module._HostDaemonRecord(
            pid=spawned.pid,
            target=target,
            mode=mode,
            server_url=None if mode == "local" else target,
            log_path=spawned.log_path,
            started_at=int(time.time()),
            host_id=cli_module._load_existing_host_id(),
            config_sig="test-config-signature",
        )
    )
    cli_module._HOST_PID_PATH.write_text(f"{spawned.pid}\n{target}\n")
    return cli_module._find_daemon_record(target)


def test_host_pid_path_honors_data_dir_at_import(tmp_path: Path) -> None:
    env = {**os.environ, "TRIUNE_DATA_DIR": str(tmp_path / "data")}
    result = subprocess.run(
        [
            sys.executable,
            "-c",
            "from triune.cli import _HOST_PID_PATH; print(_HOST_PID_PATH)",
        ],
        env=env,
        check=True,
        capture_output=True,
        text=True,
    )

    assert result.stdout.strip() == str(tmp_path / "data" / "host.pid")


def test_host_command_registered() -> None:
    """
    Verify that ``host`` is a registered subcommand.

    If the command is missing, the CLI wiring in cli.py is broken
    and users can't run ``triune host``.
    """
    runner = CliRunner()
    result = runner.invoke(cli, ["host", "--help"])
    # --help should succeed (exit code 0) and show usage.
    assert result.exit_code == 0, (
        f"Expected exit code 0 for --help, got {result.exit_code}. Output: {result.output}"
    )
    assert "server" in result.output.lower(), "Help text should mention the --server option"


def test_host_no_server_starts_local_backend(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """
    Verify that ``host`` with no --server starts a local Triune server.

    Under the daemon model, ``triune host`` (no URL, no config) is
    valid: it starts (or reuses) a persistent local Triune server and connects
    the foreground daemon to it — it no longer errors. We mock the local
    server spawn and the (blocking) daemon loop so the command returns.
    """
    monkeypatch.setenv("TRIUNE_CONFIG_HOME", str(tmp_path))
    monkeypatch.setattr("triune.cli._HOST_PID_PATH", tmp_path / "host.pid")
    captured_url: list[str] = []

    def _fake_run(server_url: str, **kwargs: object) -> None:
        captured_url.append(server_url)

    with (
        # spawned=False: this test only checks URL resolution; reused keeps
        # the Ctrl-C stop-server prompt out of the picture (it has its own tests).
        patch(
            "triune.cli.ensure_local_triune_server",
            lambda: LocalServerStartup(url="http://127.0.0.1:8123", spawned=False),
        ),
        patch("triune.host.connect.run_host_process", _fake_run),
    ):
        runner = CliRunner()
        result = runner.invoke(cli, ["host"])

    assert result.exit_code == 0, result.output
    # The foreground daemon connects to the spawned local server's URL.
    assert captured_url == ["http://127.0.0.1:8123"]


def test_host_reads_server_from_global_config(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """
    Verify that ``host`` reads the server URL from global config
    when --server is not passed on the CLI.

    If it doesn't, users must always pass --server even when
    ``~/.triune/config.yaml`` has a ``server:`` key.
    """
    (tmp_path / "config.yaml").write_text("server: https://from-config.example.com\n")
    monkeypatch.setenv("TRIUNE_CONFIG_HOME", str(tmp_path))
    monkeypatch.setattr("triune.cli._HOST_PID_PATH", tmp_path / "host.pid")

    captured_url: list[str] = []

    def _fake_run(server_url: str, **kwargs: object) -> None:
        captured_url.append(server_url)

    with patch("triune.host.connect.run_host_process", _fake_run):
        runner = CliRunner()
        result = runner.invoke(cli, ["host"])

    assert result.exit_code == 0, (
        f"Expected success, got {result.exit_code}. Output: {result.output}"
    )
    assert captured_url == ["https://from-config.example.com"]


def test_host_accepts_server_as_positional(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """
    Verify ``host <url>`` routes the positional URL to the daemon.

    This is the new default: the server may be given positionally
    instead of via ``--server``. If the ``_HostGroup`` argument
    handling regresses, Click treats the URL as an unknown subcommand
    and the command exits non-zero — so this test fails loud.
    """
    monkeypatch.setenv("TRIUNE_CONFIG_HOME", str(tmp_path))
    monkeypatch.setattr("triune.cli._HOST_PID_PATH", tmp_path / "host.pid")
    runs: list[_HostRun] = []

    def _fake_run(server_url: str, **kwargs: object) -> None:
        runs.append(_HostRun(server_url=server_url))

    with patch("triune.host.connect.run_host_process", _fake_run):
        runner = CliRunner()
        result = runner.invoke(cli, ["host", "https://from-arg.example.com"])

    assert result.exit_code == 0, (
        f"Expected success, got {result.exit_code}. Output: {result.output}"
    )
    # The positional URL — not config, not local — drove the daemon loop.
    # A failure here means the positional argument was not redirected into
    # the --server param (e.g. it was dispatched as a subcommand instead).
    assert runs == [_HostRun(server_url="https://from-arg.example.com")]


def test_host_accepts_option_after_positional_server(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """
    Verify ``host <url> --non-interactive`` parses the trailing option.

    The positional-URL shorthand must not swallow options that follow the
    URL: ``triune host https://… --non-interactive`` is the scripted/CI
    form (#1428). A regression here — the URL rewrite misclassifying the
    trailing option as an extra positional — makes the command exit
    non-zero with "Unexpected extra argument(s)".
    """
    monkeypatch.setenv("TRIUNE_CONFIG_HOME", str(tmp_path))
    monkeypatch.setattr("triune.cli._HOST_PID_PATH", tmp_path / "host.pid")
    runs: list[_HostRun] = []

    def _fake_run(server_url: str, **kwargs: object) -> None:
        runs.append(_HostRun(server_url=server_url))

    with patch("triune.host.connect.run_host_process", _fake_run):
        runner = CliRunner()
        result = runner.invoke(cli, ["host", "https://from-arg.example.com", "--non-interactive"])

    assert result.exit_code == 0, (
        f"Expected success, got {result.exit_code}. Output: {result.output}"
    )
    assert runs == [_HostRun(server_url="https://from-arg.example.com")]


def test_host_accepts_empty_positional_as_local_marker(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """
    Verify ``host ""`` keeps selecting local-mode connection.

    The empty string is the only non-URL positional token allowed by the
    shorthand. It must bind as an explicit empty ``server`` value so it
    overrides configured remote defaults and starts the local Triune server.
    """
    (tmp_path / "config.yaml").write_text("server: https://from-config.example.com\n")
    monkeypatch.setenv("TRIUNE_CONFIG_HOME", str(tmp_path))
    monkeypatch.setattr("triune.cli._HOST_PID_PATH", tmp_path / "host.pid")
    runs: list[_HostRun] = []

    def _fake_run(server_url: str, **kwargs: object) -> None:
        runs.append(_HostRun(server_url=server_url))

    with (
        # spawned=False: this test only checks the empty-string local-mode URL
        # resolution; reused keeps the Ctrl-C stop-server prompt out of scope.
        patch(
            "triune.cli.ensure_local_triune_server",
            lambda: LocalServerStartup(url="http://127.0.0.1:8123", spawned=False),
        ),
        patch("triune.host.connect.run_host_process", _fake_run),
    ):
        runner = CliRunner()
        result = runner.invoke(cli, ["host", ""])

    assert result.exit_code == 0, (
        f"Expected success, got {result.exit_code}. Output: {result.output}"
    )
    assert runs == [_HostRun(server_url="http://127.0.0.1:8123")]


def test_host_status_subcommand_still_dispatches(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """
    Verify ``host status`` still runs the status subcommand.

    The positional-URL feature must not swallow management subcommands.
    If ``status`` were treated as a server URL, the daemon loop would be
    invoked with ``server_url="status"``; this test asserts the daemon
    loop is never called and the status path is taken instead.
    """
    monkeypatch.setenv("TRIUNE_CONFIG_HOME", str(tmp_path))
    monkeypatch.setattr("triune.cli._HOST_PID_PATH", tmp_path / "host.pid")
    runs: list[_HostRun] = []
    selected_calls: list[dict[str, object]] = []

    def _fake_run(server_url: str, **kwargs: object) -> None:
        runs.append(_HostRun(server_url=server_url))

    def _fake_selected(**kwargs: object) -> list[object]:
        selected_calls.append(kwargs)
        return []

    with (
        patch("triune.host.connect.run_host_process", _fake_run),
        patch("triune.cli._selected_daemon_records", _fake_selected),
    ):
        runner = CliRunner()
        result = runner.invoke(cli, ["host", "status"])

    assert result.exit_code == 0, (
        f"Expected success, got {result.exit_code}. Output: {result.output}"
    )
    # The status subcommand ran (its record selector was invoked)...
    assert len(selected_calls) == 1, (
        f"status should call _selected_daemon_records once, got {len(selected_calls)}. "
        f"If 0, 'status' was misrouted as a server URL instead of a subcommand."
    )
    # ...and the daemon loop was NOT invoked with 'status' as a URL.
    assert runs == [], (
        f"run_host_process must not run for 'host status', but got {runs}. "
        f"A non-empty list means 'status' was treated as a positional server URL."
    )


def test_host_enable_subcommand_installs_user_service(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Verify ``host enable`` resolves the target and installs its service."""
    from triune.host.service import HostService

    captured: list[tuple[str | None, dict[str, str]]] = []
    service_path = tmp_path / "triune-host.service"

    def _enable(
        server_url: str | None,
        *,
        environment: dict[str, str],
    ) -> HostService:
        captured.append((server_url, environment))
        return HostService(kind="systemd_user", path=service_path, label=service_path.name)

    monkeypatch.setattr("triune.cli._find_daemon_record", lambda target: None)
    monkeypatch.setattr(
        "triune.cli._build_host_daemon_env",
        lambda *, server_url: {"HOME": str(tmp_path)},
    )
    monkeypatch.setattr("triune.host.service.enable_user_host_service", _enable)

    result = CliRunner().invoke(cli, ["host", "enable", "--server", ""])

    assert result.exit_code == 0, result.output
    assert captured == [(None, {"HOME": str(tmp_path)})]
    assert "Enabled the Triune host user service for local" in result.output


def _record_for(target: str) -> cli_module._HostDaemonRecord:
    """Build a live-looking daemon record for ``target``."""
    return cli_module._HostDaemonRecord(
        pid=4242,
        target=target,
        mode="server",
        server_url=target,
        log_path=None,
        started_at=1,
    )


@pytest.mark.parametrize(
    ("args", "listings", "waits"),
    [
        pytest.param([], [2, 1, 0], True, id="waits-for-running-turns"),
        pytest.param(["--force"], [2], False, id="force-replaces-now"),
        pytest.param([], [None], False, id="unreadable-listing-does-not-block"),
    ],
)
def test_host_enable_lets_running_turns_finish_before_replacing_the_host(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    args: list[str],
    listings: list[int | None],
    waits: bool,
) -> None:
    """Re-enabling the service replaces a live daemon only once its turns finish."""
    from triune.host.service import HostService

    target = "https://server.example.com"
    events: list[str] = []
    remaining = list(listings)

    def _sessions(
        record: cli_module._HostDaemonRecord, *, connected_only: bool = False
    ) -> cli_module._DaemonSessionsResult:
        assert record.target == target
        assert connected_only is True
        running = remaining.pop(0) if len(remaining) > 1 else remaining[0]
        events.append(f"list:{running}")
        if running is None:
            return cli_module._DaemonSessionsResult(base_url=target, sessions=[], error="boom")
        sessions = [{"id": f"conv_{index}", "status": "running"} for index in range(running)]
        return cli_module._DaemonSessionsResult(
            base_url=target,
            sessions=[*sessions, {"id": "conv_idle", "status": "idle"}],
            error=None,
        )

    def _terminate(record: cli_module._HostDaemonRecord, *, force: bool) -> str:
        assert force is False
        events.append("terminate")
        return cli_module._STOP_TERMINATED

    def _enable(server_url: str | None, *, environment: dict[str, str]) -> HostService:
        del environment
        events.append("enable")
        service_path = tmp_path / "triune-host.service"
        return HostService(kind="systemd_user", path=service_path, label=service_path.name)

    monkeypatch.setattr("triune.cli._resolve_host_server", lambda server: target)
    monkeypatch.setattr("triune.cli._find_daemon_record", _record_for)
    monkeypatch.setattr("triune.cli._daemon_owner_is_live", lambda record: True)
    monkeypatch.setattr("triune.cli._sessions_for_daemon", _sessions)
    monkeypatch.setattr("triune.cli._terminate_daemon", _terminate)
    monkeypatch.setattr("triune.cli._UPGRADE_DRAIN_POLL_S", 0.0)
    monkeypatch.setattr(
        "triune.cli._build_host_daemon_env",
        lambda *, server_url: {"HOME": str(tmp_path)},
    )
    monkeypatch.setattr("triune.host.service.enable_user_host_service", _enable)

    result = CliRunner().invoke(cli, ["host", "enable", "--server", target, *args])

    assert result.exit_code == 0, result.output
    if waits:
        assert events == ["list:2", "list:1", "list:0", "terminate", "enable"]
        assert "Waiting for 2 running session(s) to finish" in result.output
        assert "--force to replace the host now" in result.output
        assert "1 session(s) still running" in result.output
    elif args == ["--force"]:
        assert events == ["terminate", "enable"]
    else:
        assert events == ["list:None", "terminate", "enable"]
        assert "Waiting for" not in result.output


def test_host_enable_does_not_wait_on_a_dead_daemon(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A dead daemon's stale running rows can't finish, so enable replaces it at once."""
    from triune.host.service import HostService

    target = "https://server.example.com"
    terminated: list[str] = []
    monkeypatch.setattr("triune.cli._resolve_host_server", lambda server: target)
    monkeypatch.setattr("triune.cli._find_daemon_record", _record_for)
    monkeypatch.setattr("triune.cli._daemon_owner_is_live", lambda record: False)
    monkeypatch.setattr(
        "triune.cli._sessions_for_daemon",
        lambda record, *, connected_only=False: pytest.fail("listed a dead daemon's sessions"),
    )
    monkeypatch.setattr(
        "triune.cli._terminate_daemon",
        lambda record, *, force: terminated.append(record.target) or cli_module._STOP_TERMINATED,
    )
    monkeypatch.setattr(
        "triune.cli._build_host_daemon_env",
        lambda *, server_url: {"HOME": str(tmp_path)},
    )
    service_path = tmp_path / "triune-host.service"
    monkeypatch.setattr(
        "triune.host.service.enable_user_host_service",
        lambda server_url, *, environment: HostService(
            kind="systemd_user", path=service_path, label=service_path.name
        ),
    )

    result = CliRunner().invoke(cli, ["host", "enable", "--server", target])

    assert result.exit_code == 0, result.output
    assert terminated == [target]


def test_host_disable_subcommand_removes_user_service(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Verify ``host disable`` dispatches to the service remover."""
    from triune.host.service import HostService

    service_path = tmp_path / "triune-host.service"
    removed: list[bool] = []

    def _disable() -> HostService:
        removed.append(True)
        return HostService(kind="systemd_user", path=service_path, label=service_path.name)

    monkeypatch.setattr("triune.host.service.disable_user_host_service", _disable)
    monkeypatch.setattr("triune.cli._list_daemon_records", list)

    result = CliRunner().invoke(cli, ["host", "disable"])

    assert result.exit_code == 0, result.output
    assert removed == [True]
    assert "Disabled the Triune host user service" in result.output


def test_host_rejects_unknown_plain_token_as_subcommand(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """
    Verify plain unknown tokens are not accepted as positional URLs.

    The positional server shorthand is only for URL-like values. A token
    such as ``"sessions"`` is more likely a removed or misspelled
    subcommand, so Click must report it as an unknown command instead of
    starting the foreground daemon with ``server_url="sessions"``.
    """
    monkeypatch.setenv("TRIUNE_CONFIG_HOME", str(tmp_path))
    monkeypatch.setattr("triune.cli._HOST_PID_PATH", tmp_path / "host.pid")
    runs: list[_HostRun] = []

    def _fake_run(server_url: str, **kwargs: object) -> None:
        runs.append(_HostRun(server_url=server_url))

    with patch("triune.host.connect.run_host_process", _fake_run):
        runner = CliRunner()
        result = runner.invoke(cli, ["host", "sessions"])

    assert result.exit_code != 0, f"Expected an unknown command error. Output: {result.output}"
    assert "No such command 'sessions'" in result.output
    assert runs == [], "run_host_process must not run for an unknown plain token"


def test_host_rejects_positional_and_server_option_together(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """
    Verify passing both a positional URL and ``--server`` is an error.

    Supplying the server two ways is ambiguous; ``_HostGroup`` raises
    a usage error rather than silently picking one. If the guard
    regresses, one value would silently win and this test fails.
    """
    monkeypatch.setenv("TRIUNE_CONFIG_HOME", str(tmp_path))
    monkeypatch.setattr("triune.cli._HOST_PID_PATH", tmp_path / "host.pid")
    runs: list[_HostRun] = []

    def _fake_run(server_url: str, **kwargs: object) -> None:
        runs.append(_HostRun(server_url=server_url))

    with patch("triune.host.connect.run_host_process", _fake_run):
        runner = CliRunner()
        result = runner.invoke(
            cli,
            ["host", "--server", "https://a.example.com", "https://b.example.com"],
        )

    # Usage errors exit non-zero; the daemon loop must never start.
    assert result.exit_code != 0, f"Expected a usage error, got success. Output: {result.output}"
    assert "not both" in result.output, (
        f"Expected the conflict message mentioning 'not both', got: {result.output}"
    )
    assert runs == [], "run_host_process must not run when the args are rejected"


def test_host_daemon_alive_returns_false_when_no_pid_file(
    tmp_path: Path,
) -> None:
    """
    Verify _host_daemon_alive returns False when there's no PID file.

    If it returns True, the auto-launch would skip spawning a
    daemon even on a fresh machine.
    """
    with patch("triune.cli._HOST_PID_PATH", tmp_path / "host.pid"):
        assert _host_daemon_alive() is False


def test_host_daemon_alive_returns_false_for_dead_pid(
    tmp_path: Path,
) -> None:
    """
    Verify _host_daemon_alive returns False when the PID file
    points to a dead process.

    If it returns True for a stale PID, the daemon would never
    restart after a crash.
    """
    pid_path = tmp_path / "host.pid"
    # PID 99999999 almost certainly doesn't exist.
    pid_path.write_text("99999999\nhttp://localhost:8000\n")
    with patch("triune.cli._HOST_PID_PATH", pid_path):
        assert _host_daemon_alive() is False


def test_ensure_host_daemon_writes_pid_file(
    tmp_path: Path,
) -> None:
    """
    Verify _ensure_host_daemon spawns a subprocess and writes its
    PID to the PID file.

    If the PID file is empty after the call, the subprocess spawn
    or PID write is broken.
    """
    pid_path = tmp_path / "host.pid"

    import subprocess

    spawned_pids: list[int] = []
    original_popen = subprocess.Popen

    def _fake_popen(args: list[str], **kwargs: object) -> subprocess.Popen[bytes]:
        """Spawn a no-op process and record its PID.

        :param args: Command args (ignored).
        :param kwargs: Popen kwargs.
        :returns: A real subprocess handle.
        """
        proc = original_popen(
            ["sleep", "10"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        spawned_pids.append(proc.pid)
        return proc

    with (
        patch("triune.cli._HOST_PID_PATH", pid_path),
        patch("triune.cli.subprocess.Popen", side_effect=_fake_popen),
        patch("triune.cli._wait_for_daemon_claim", side_effect=_persist_fake_daemon_claim),
    ):
        _ensure_host_daemon("http://localhost:8000")

    assert pid_path.exists(), "PID file should be created"
    lines = pid_path.read_text().strip().splitlines()
    # Two lines: PID and server URL.
    assert len(lines) == 2, f"PID file should have 2 lines (PID + server URL), got {len(lines)}"
    pid = int(lines[0])
    assert pid in spawned_pids, (
        f"PID file should contain the spawned process PID, "
        f"got {pid}, expected one of {spawned_pids}"
    )
    assert lines[1] == "http://localhost:8000", "PID file should contain the server URL on line 2"

    # Clean up the spawned sleep process.
    import contextlib
    import os
    import signal

    for p in spawned_pids:
        with contextlib.suppress(OSError):
            os.kill(p, signal.SIGTERM)


def test_ensure_host_daemon_keeps_old_for_different_server(
    tmp_path: Path,
) -> None:
    """
    Verify _ensure_host_daemon keeps an existing daemon for another server.

    Multi-target daemon management allows one daemon per server target.
    Starting a new target must not kill or overwrite the existing
    per-target registry record.
    """
    pid_path = tmp_path / "host.pid"
    spawned_pids = [4242, 4243]
    killed: list[int] = []

    def _fake_popen(args: list[str], **kwargs: object) -> _SpawnedDaemon:
        """Return a fake daemon process for the requested target.

        :param args: Command args.
        :param kwargs: Popen kwargs.
        :returns: Fake daemon process handle.
        """
        del args, kwargs
        return _SpawnedDaemon(pid=spawned_pids.pop(0))

    with (
        patch("triune.cli._HOST_PID_PATH", pid_path),
        patch("triune.cli._pid_is_recorded_daemon", lambda record: True),
        patch("triune.cli._pid_alive", lambda pid: pid in {4242, 4243}),
        patch("triune.cli.os.kill", lambda pid, sig: killed.append(pid)),
        patch("triune.cli.subprocess.Popen", side_effect=_fake_popen),
        patch("triune.cli._wait_for_daemon_claim", side_effect=_persist_fake_daemon_claim),
    ):
        _ensure_host_daemon("http://old-server:8000")
        _ensure_host_daemon("http://new-server:9000")

    registry_files = list((tmp_path / "daemons").glob("*.json"))
    registry_text = "\n".join(path.read_text() for path in registry_files)

    assert killed == []
    assert len(registry_files) == 2
    assert "http://old-server:8000" in registry_text
    assert "http://new-server:9000" in registry_text

    # The legacy pidfile points at the most recently spawned daemon, while
    # per-target JSON records keep both targets inspectable.
    lines = pid_path.read_text().strip().splitlines()
    assert len(lines) == 2
    assert lines[1] == "http://new-server:9000"


def test_ensure_host_daemon_skips_if_alive(
    tmp_path: Path,
) -> None:
    """
    Verify _ensure_host_daemon does not spawn a second daemon when
    one is already running for the same server.

    If a second process is spawned, the user would end up with
    duplicate host registrations.
    """
    import os

    pid_path = tmp_path / "host.pid"
    # Use our own PID (known to be alive) with the same server.
    pid_path.write_text(f"{os.getpid()}\nhttp://localhost:8000\n")

    spawn_count = 0
    original_popen = subprocess.Popen

    def _counting_popen(args: list[str], **kwargs: object) -> subprocess.Popen[bytes]:
        """Count spawn attempts.

        :param args: Command args.
        :param kwargs: Popen kwargs.
        :returns: A real subprocess handle.
        """
        nonlocal spawn_count
        spawn_count += 1
        return original_popen(args, **kwargs)

    with (
        patch("triune.cli._HOST_PID_PATH", pid_path),
        patch("triune.cli.subprocess.Popen", side_effect=_counting_popen),
    ):
        _ensure_host_daemon("http://localhost:8000")

    # No process should have been spawned.
    assert spawn_count == 0, "Should not spawn a daemon when one is already alive"


def test_host_stop_treats_zombie_daemon_as_dead(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """
    Verify ``host stop`` succeeds when the recorded daemon pid is a zombie.

    A daemon process that dies while its parent never reaps it stays in
    the process table as a zombie. Zombies cannot be signalled, so a
    liveness check that treats them as alive makes ``host stop`` (even
    with ``--force``) fail forever with "did not exit" and blocks every
    subsequent ``host`` start with "already running".
    """
    monkeypatch.setattr("triune.cli._HOST_PID_PATH", tmp_path / "host.pid")

    zombie_pid = os.fork()
    if zombie_pid == 0:
        os._exit(0)
    # Wait for the child to exit WITHOUT reaping it, so it stays in the
    # process table as a zombie. os.waitid(..., WNOWAIT) would block until
    # exactly that state but is unavailable on macOS Python builds, so poll
    # the process status with a deadline — the child runs no code, so the
    # transition happens within microseconds.
    deadline = time.monotonic() + 30.0
    while psutil.Process(zombie_pid).status() != psutil.STATUS_ZOMBIE:
        if time.monotonic() > deadline:
            pytest.fail("forked child never became a zombie — test setup is broken")
    try:
        daemons_dir = tmp_path / "daemons"
        daemons_dir.mkdir()
        # The file name must match _daemon_record_path's derivation
        # (sha256 of the target, truncated) or stop's record cleanup
        # would unlink a different path than the one written here.
        record_path = daemons_dir / (hashlib.sha256(b"local").hexdigest()[:16] + ".json")
        record_path.write_text(
            json.dumps(
                {
                    "pid": zombie_pid,
                    "target": "local",
                    "mode": "local",
                    "server_url": None,
                    "log_path": None,
                    "started_at": 1781200000,
                    "host_id": "host_zombie_test",
                    "resolved_server_url": None,
                    "config_sig": None,
                }
            )
        )

        runner = CliRunner()
        # --daemon-only skips the session-stop HTTP calls; the daemon
        # process termination path is what the zombie bug breaks.
        result = runner.invoke(cli, ["host", "stop", "--all", "--daemon-only"])
    finally:
        # Reap the zombie so it doesn't outlive the test.
        os.waitpid(zombie_pid, 0)

    # Exit code 0 proves the zombie was treated as dead. A nonzero exit
    # ("Daemon ... did not exit; retry with --force.") means the
    # liveness check saw the unkillable zombie as a live daemon.
    assert result.exit_code == 0, f"host stop failed for a zombie daemon pid: {result.output}"
    # The stale registry record must be deleted, otherwise the next
    # ``host`` start still sees a conflicting "running" daemon.
    assert not record_path.exists(), (
        "stale daemon record survived stop — a subsequent host start "
        "would be blocked by an 'already running' conflict"
    )


def test_host_stop_drops_stale_foreign_daemon_record(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """
    Verify ``host stop`` drops a daemon record whose pid it cannot signal.

    A registry record can outlive its daemon: the pid may be reused by
    another user's process, or the daemon was started under a different
    account. ``_pid_alive`` reports such a pid as alive (psutil maps the
    EPERM to ``AccessDenied``), so stop falls through to ``os.kill``, which
    raises ``PermissionError``. Stop must treat the record as stale — warn
    and delete it — instead of crashing on the EPERM, even with ``--force``.
    """
    monkeypatch.setattr("triune.cli._HOST_PID_PATH", tmp_path / "host.pid")

    daemons_dir = tmp_path / "daemons"
    daemons_dir.mkdir()
    # The file name must match _daemon_record_path's derivation (sha256 of
    # the target, truncated) or stop's record cleanup would unlink a
    # different path than the one written here.
    record_path = daemons_dir / (hashlib.sha256(b"local").hexdigest()[:16] + ".json")
    record_path.write_text(
        json.dumps(
            {
                "pid": 4242,
                "target": "local",
                "mode": "local",
                "server_url": None,
                "log_path": None,
                "started_at": 1781200000,
                "host_id": "host_foreign_test",
                "resolved_server_url": None,
                "config_sig": None,
            }
        )
    )

    def _eperm_kill(pid: int, sig: int) -> None:
        """Simulate signalling a pid owned by another user (EPERM)."""
        raise PermissionError(1, "Operation not permitted")

    monkeypatch.setattr("triune.cli._pid_alive", lambda pid: True)
    # Identity is not what this test exercises — force the os.kill EPERM path.
    monkeypatch.setattr("triune.cli._pid_is_recorded_daemon", lambda record: True)
    monkeypatch.setattr("triune.cli.os.kill", _eperm_kill)

    runner = CliRunner()
    result = runner.invoke(cli, ["host", "stop", "--all", "--daemon-only", "--force"])

    # Exit code 0 proves the EPERM was treated as a stale record. A nonzero
    # exit means the PermissionError propagated out of os.kill and crashed
    # the CLI before the SIGKILL path --force is supposed to reach.
    assert result.exit_code == 0, f"host stop crashed on a foreign daemon pid: {result.output}"
    assert "owned by another user" in result.output
    assert not record_path.exists(), (
        "stale foreign daemon record survived stop — a subsequent host start "
        "would be blocked by an 'already running' conflict"
    )


def test_add_daemon_host_status_skips_http_for_dead_process() -> None:
    """Dead processes must not trigger a network round-trip.

    ``_add_daemon_host_status`` is called for every daemon record, including
    the many stale records accumulated over development sessions. Before this
    fix each dead record caused a ``GET /v1/hosts/{id}`` call that hit
    ConnectError or a remote timeout, making ``triune host status`` slow.
    A dead process cannot have an online tunnel, so the correct answer is
    ``host_status = "offline"`` with no HTTP request made.
    """
    http_calls: list[str] = []

    def _fake_http(*args: object, **kwargs: object) -> object:
        http_calls.append(str(kwargs))
        raise AssertionError("HTTP must not be called for a dead process")

    payload = {
        "process": "offline",
        "server_url": "https://example.com",
        "host_id": "host_abc123",
        "host_status": None,
        "error": None,
    }
    with patch("triune.cli._host_http_json", _fake_http):
        _add_daemon_host_status(payload)

    assert payload["host_status"] == "offline"
    assert payload["error"] is None
    assert http_calls == [], "No HTTP calls expected for a dead process"


def test_host_http_json_handles_remote_headers_oserror() -> None:
    """Auth resolution errors inside _host_http_json must return status_code=0.

    File I/O failures must leave other hosts in a status listing available.
    """
    from triune.cli import _host_http_json

    url = "https://oserror-test.example.com"

    def _raise_oserror(*_args: object, **_kwargs: object) -> object:
        raise OSError("credential file not found")

    with patch("triune.chat._remote_headers", _raise_oserror):
        result = _host_http_json(base_url=url, method="GET", path="/v1/test")

    assert result.status_code == 0
    assert "OSError" in result.body if isinstance(result.body, str) else True


# ── host --background ─────────────────────────────────────────────


def _patch_background_host_spawn(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    *,
    pid: int = 4242,
) -> tuple[list[list[str]], Path]:
    """
    Isolate ``host --background`` from real daemon spawns and log files.

    :param monkeypatch: Pytest monkeypatch fixture.
    :param tmp_path: Test-scoped directory used as the config home.
    :param pid: Fake pid the stub spawn reports, e.g. ``4242``.
    :returns: The recorded spawn argv list and the fake daemon log path.
    """
    from triune.cli import _SpawnedDaemonProcess

    monkeypatch.delenv("TRIUNE_WRAPPER_COMMAND", raising=False)
    monkeypatch.setenv("TRIUNE_CONFIG_HOME", str(tmp_path))
    monkeypatch.setattr("triune.cli._HOST_PID_PATH", tmp_path / "host.pid")
    # No fixed grace: the stubbed pid is trivially "alive", so waiting for it
    # only slows the test down.
    monkeypatch.setattr("triune.cli._BACKGROUND_HOST_GRACE_S", 0.0)
    monkeypatch.setattr(
        "triune.cli._pid_is_recorded_daemon",
        lambda record: cli_module._pid_alive(record.pid),
    )
    monkeypatch.setattr("triune.cli._pid_alive", lambda checked: checked == pid)
    monkeypatch.setattr("triune.cli._daemon_host_online", lambda record, **kwargs: True)
    monkeypatch.setattr(
        "triune.cli._daemon_host_status_probe",
        lambda record, **kwargs: cli_module._HostHttpResult(
            status_code=200, body={"status": "online"}
        ),
    )
    # Local mode waits for the server the daemon owns; no real server here.
    monkeypatch.setattr("triune.cli._discover_local_server_url", lambda: "http://127.0.0.1:6767")
    log_path = tmp_path / "host-test.log"
    log_path.write_text("")
    spawned_args: list[list[str]] = []

    def _fake_spawn(*, args: list[str], env: dict[str, str]) -> _SpawnedDaemonProcess:
        """Record the daemon argv instead of spawning a process.

        :param args: Daemon process argv.
        :param env: Daemon environment (ignored).
        :returns: Fake spawned-process metadata.
        """
        del env
        spawned_args.append(args)
        return _SpawnedDaemonProcess(pid=pid, log_path=str(log_path))

    monkeypatch.setattr("triune.cli._spawn_host_daemon_process", _fake_spawn)
    monkeypatch.setattr("triune.cli._wait_for_daemon_claim", _persist_fake_daemon_claim)
    return spawned_args, log_path


def test_host_background_spawns_detached_daemon(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """
    ``host --background`` spawns the detached daemon and reports pid + log.

    A detached daemon prints nothing to the terminal, so the pid and log
    path are the only handles the user gets on it.
    """
    spawned_args, log_path = _patch_background_host_spawn(monkeypatch, tmp_path)

    result = CliRunner().invoke(cli, ["host", "--background"])

    assert result.exit_code == 0, result.output
    assert "pid 4242" in result.output
    assert log_path.name in result.output
    # `--server` was omitted, so the stop hint omits it too — a bare `host
    # stop` resolves its target exactly like the bare `host` that started it.
    assert "triune host stop" in result.output
    assert "--server" not in result.output
    # Bare `--background` is local mode: the daemon owns the local server, so
    # its URL is reported too (the Web UI is otherwise unreachable).
    assert spawned_args and "--local" in spawned_args[0]
    assert "server: http://127.0.0.1:6767" in result.output


def test_host_background_fails_when_daemon_never_registers(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A live PID without a registered channel must not be reported as started."""
    _spawned, log_path = _patch_background_host_spawn(monkeypatch, tmp_path)
    log_path.write_text("Host registration failed: database unavailable\n")
    monkeypatch.setattr("triune.cli._daemon_host_online", lambda record, **kwargs: False)
    # The server answers (host row offline), so the failure is the generic
    # registration timeout rather than the unreachable-server error.
    monkeypatch.setattr(
        "triune.cli._daemon_host_status_probe",
        lambda record, **kwargs: cli_module._HostHttpResult(
            status_code=200, body={"status": "offline"}
        ),
    )
    monkeypatch.setattr("triune.cli._BACKGROUND_HOST_REGISTRATION_GRACE_S", 0.0)
    terminated: list[int] = []
    monkeypatch.setattr(
        "triune.cli._terminate_daemon",
        lambda record, *, force: terminated.append(record.pid),
    )

    result = CliRunner().invoke(
        cli,
        ["host", "--background", "--server", "https://server.example.test/team"],
    )

    assert result.exit_code != 0
    assert "did not register with the server" in result.output
    assert "database unavailable" in result.output
    assert "Started the host daemon" not in result.output
    assert terminated == [4242]


def test_host_background_does_not_block(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """
    ``host --background`` must not run the foreground daemon loop.

    The whole point of the flag is that the blocking ``run_host_process``
    loop (and the in-process local-server bring-up that precedes it) moves
    into the detached child.
    """
    _patch_background_host_spawn(monkeypatch, tmp_path)
    foreground_runs: list[str] = []

    def _fail_local_server() -> LocalServerStartup:
        raise AssertionError("--background must not start the local server in-process")

    with (
        patch(
            "triune.host.connect.run_host_process",
            lambda server_url, **kwargs: foreground_runs.append(server_url),
        ),
        patch("triune.cli.ensure_local_triune_server", _fail_local_server),
    ):
        result = CliRunner().invoke(cli, ["host", "--background"])

    assert result.exit_code == 0, result.output
    assert foreground_runs == []


def test_host_background_reuses_running_daemon(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """
    ``host --background`` adopts a healthy daemon instead of double-spawning.

    Two daemons for one target would register the same machine twice; the
    command reports the existing pid and returns.
    """
    from triune.cli import (
        _LOCAL_DAEMON_MARKER,
        _HostDaemonRecord,
        _write_daemon_record,
        server_config_signature,
    )

    spawned_args, _ = _patch_background_host_spawn(monkeypatch, tmp_path)
    monkeypatch.setattr(
        "triune.cli._pid_is_recorded_daemon",
        lambda record: cli_module._pid_alive(record.pid),
    )
    monkeypatch.setattr("triune.cli._pid_alive", lambda checked: checked in {4242, 5150})
    _write_daemon_record(
        _HostDaemonRecord(
            pid=5150,
            target=_LOCAL_DAEMON_MARKER,
            mode="local",
            server_url=None,
            log_path=str(tmp_path / "existing.log"),
            # Fresh record: young daemons skip the tunnel-health probe.
            started_at=int(time.time()),
            # No host_id: the tmp config home has no identity file, and a
            # mismatch would tear the "running" daemon down as stale.
            host_id=None,
            config_sig=server_config_signature(),
        )
    )

    result = CliRunner().invoke(cli, ["host", "--background", "--server", ""])

    assert result.exit_code == 0, result.output
    assert "already running (pid 5150" in result.output
    assert "server: http://127.0.0.1:6767" in result.output
    # Local mode was requested explicitly, so the stop hint says so too.
    assert 'triune host stop --server ""' in result.output
    assert spawned_args == [], "a healthy daemon must not be respawned"


def test_recycled_pid_record_is_pruned_and_host_claims(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A record whose pid now names a foreign process is stale, not a conflict.

    After a reboot the kernel recycles low pids into system daemons; a bare
    existence check made the host refuse to start forever with "already
    running (pid=724)" while the pid belonged to, e.g., root's
    wifianalyticsd. With identity validation the record is pruned and the
    foreground host claims its target normally.
    """
    from triune.cli import (
        _claim_foreground_daemon_record,
        _daemon_record_path,
        _HostDaemonRecord,
        _read_daemon_record,
        _write_daemon_record,
        server_config_signature,
    )

    monkeypatch.setattr("triune.cli._HOST_PID_PATH", tmp_path / "host.pid")
    monkeypatch.setattr("triune.cli._pid_alive", lambda pid: True)
    # Alive but NOT the daemon we recorded: the recycled-pid signature.
    monkeypatch.setattr("triune.cli._pid_is_recorded_daemon", lambda record: False)

    stale = _HostDaemonRecord(
        pid=724,
        target="https://triune.example.com",
        mode="server",
        server_url="https://triune.example.com",
        log_path=str(tmp_path / "old.log"),
        started_at=1_787_152_783,
        host_id=None,
        config_sig=server_config_signature(),
    )
    _write_daemon_record(stale)

    fresh = _HostDaemonRecord(
        pid=os.getpid(),
        target="https://triune.example.com",
        mode="server",
        server_url="https://triune.example.com",
        log_path=str(tmp_path / "new.log"),
        started_at=int(time.time()),
        host_id=None,
        config_sig=server_config_signature(),
    )
    # Without identity validation this raises "A host daemon is already
    # running (pid=724)"; with it the stale record is pruned, the claim
    # proceeds, and no stale "previous" is handed back for later restore.
    previous = _claim_foreground_daemon_record(fresh)
    assert previous is None
    current = _read_daemon_record(_daemon_record_path(fresh.target))
    assert current is not None and current.pid == fresh.pid


@pytest.mark.parametrize("legacy_matches", [True, False])
def test_installation_stop_prunes_only_recycled_registration(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, legacy_matches: bool
) -> None:
    pytest.importorskip("fcntl")
    pidfile = tmp_path / "host.pid"
    monkeypatch.setattr(cli_module, "_HOST_PID_PATH", pidfile)
    monkeypatch.setattr(
        cli_module, "systemd_stop_hint", lambda pid: "systemctl stop other.service"
    )
    record = replace(_record_for("https://example.test"), pid=os.getpid())
    cli_module._write_daemon_record(record)
    legacy_pid = record.pid if legacy_matches else record.pid + 1
    pidfile.write_text(f"{legacy_pid}\n{record.target}\n")
    with patch.object(cli_module, "_terminate_daemon") as terminate:
        assert not cli_module._stop_installation_daemon(record, force=True)
        terminate.assert_not_called()
    assert not cli_module._daemon_record_path(record.target).exists()
    if legacy_matches:
        assert not pidfile.exists()
    else:
        assert cli_module._read_host_pid_file() == (legacy_pid, record.target)


@pytest.mark.parametrize("case", ["locked", "replaced", "unverified", "systemd"])
def test_installation_stop_preserves_protected_registration(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    from triune.host.daemon_lifecycle import DaemonLifecycleLock

    pidfile = tmp_path / "host.pid"
    monkeypatch.setattr(cli_module, "_HOST_PID_PATH", pidfile)
    hint = "systemctl stop host.service" if case == "systemd" else None
    monkeypatch.setattr(cli_module, "systemd_stop_hint", lambda pid: hint)
    record = replace(_record_for("https://example.test"), pid=os.getpid())
    if case == "unverified":
        record = replace(record, started_at=0)
    elif case == "systemd":
        record = replace(record, started_at=int(time.time()))
    current = replace(record, started_at=int(time.time())) if case == "replaced" else record
    cli_module._write_daemon_record(current)
    pidfile.write_text(f"{current.pid}\n{current.target}\n")
    lock = DaemonLifecycleLock.for_target(record.target, base_dir=tmp_path)
    if case == "locked":
        pytest.importorskip("fcntl")
        assert lock.acquire()
    try:
        with patch.object(cli_module, "_terminate_daemon") as terminate:
            assert not cli_module._stop_installation_daemon(record, force=True)
            terminate.assert_not_called()
        path = cli_module._daemon_record_path(record.target)
        assert cli_module._read_daemon_record(path) == current
        assert cli_module._read_host_pid_file() == (current.pid, current.target)
    finally:
        lock.release()


def test_terminate_daemon_recycled_pid_discards_record_without_signalling(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """Terminating a recycled-pid record drops it and never signals the pid.

    The recorded pid may now belong to an innocent process (even one owned
    by this user, which os.kill WOULD terminate). Stop must warn, drop the
    stale record, and continue — killing nothing and not crashing.
    """
    from triune.cli import (
        _daemon_record_path,
        _HostDaemonRecord,
        _read_daemon_record,
        _terminate_daemon,
        _write_daemon_record,
        server_config_signature,
    )

    record = _HostDaemonRecord(
        pid=724,
        target="https://triune.example.com",
        mode="server",
        server_url="https://triune.example.com",
        log_path=str(tmp_path / "log"),
        started_at=1_787_152_783,
        host_id=None,
        config_sig=server_config_signature(),
    )
    monkeypatch.setattr("triune.cli._HOST_PID_PATH", tmp_path / "host.pid")
    _write_daemon_record(record)

    monkeypatch.setattr("triune.cli._pid_alive", lambda pid: True)
    monkeypatch.setattr("triune.cli._pid_is_recorded_daemon", lambda rec: False)

    def _forbidden_kill(pid: int, sig: int) -> None:
        raise AssertionError(f"os.kill({pid}, {sig}) reached for a recycled pid")

    monkeypatch.setattr("triune.cli.os.kill", _forbidden_kill)

    _terminate_daemon(record, force=False)

    # The stale record is gone — the operator's next start claims cleanly.
    assert _read_daemon_record(_daemon_record_path(record.target)) is None
    assert "is not this daemon" in capsys.readouterr().err


def test_terminate_daemon_permission_error_discards_record(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """EPERM from os.kill proves the pid is not ours: warn and drop the record.

    Last-resort guard for when identity validation can't rule the pid out
    (e.g. an unreadable creation time) but the signal is refused.
    """
    from triune.cli import (
        _daemon_record_path,
        _HostDaemonRecord,
        _read_daemon_record,
        _terminate_daemon,
        _write_daemon_record,
        server_config_signature,
    )

    record = _HostDaemonRecord(
        pid=4242,
        target="https://triune.example.com",
        mode="server",
        server_url="https://triune.example.com",
        log_path=str(tmp_path / "log"),
        started_at=1_787_152_783,
        host_id=None,
        config_sig=server_config_signature(),
    )
    monkeypatch.setattr("triune.cli._HOST_PID_PATH", tmp_path / "host.pid")
    _write_daemon_record(record)

    monkeypatch.setattr("triune.cli._pid_alive", lambda pid: True)
    monkeypatch.setattr("triune.cli._pid_is_recorded_daemon", lambda rec: True)

    def _eperm_kill(pid: int, sig: int) -> None:
        raise PermissionError(1, "Operation not permitted")

    monkeypatch.setattr("triune.cli.os.kill", _eperm_kill)

    _terminate_daemon(record, force=False)

    assert _read_daemon_record(_daemon_record_path(record.target)) is None
    assert "owned by another user" in capsys.readouterr().err


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-AUDIT-20261203-086"
)
def test_pid_identity_survives_slow_daemon_startup() -> None:
    """A record written well after its process spawned is still that process.

    A foreground host can spend minutes between process creation and the
    registry claim (imports, server probing, interactive sign-in), so the
    identity check must be one-sided: creation before ``started_at`` is
    always ours, no matter how much earlier.
    """
    from triune.cli import _HostDaemonRecord, _pid_is_recorded_daemon

    created = psutil.Process(os.getpid()).create_time()
    record = _HostDaemonRecord(
        pid=os.getpid(),
        target="local",
        mode="local",
        server_url=None,
        log_path=None,
        started_at=int(created) + 300,
        host_id=None,
        config_sig=None,
    )
    assert _pid_is_recorded_daemon(record) is True


def test_pid_identity_rejects_pid_created_after_record() -> None:
    """A process created long after the record's start time is a recycled pid.

    Uses the real current process against a record whose ``started_at``
    predates it — the post-reboot signature, where the original daemon died
    and the kernel handed its pid to a fresh process.
    """
    from triune.cli import _HostDaemonRecord, _pid_is_recorded_daemon

    created = psutil.Process(os.getpid()).create_time()
    record = _HostDaemonRecord(
        pid=os.getpid(),
        target="local",
        mode="local",
        server_url=None,
        log_path=None,
        started_at=int(created) - 3600,
        host_id=None,
        config_sig=None,
    )
    assert _pid_is_recorded_daemon(record) is False


def test_pid_identity_legacy_record_without_start_time_is_alive_only() -> None:
    """Records lacking a real ``started_at`` fall back to bare liveness."""
    from triune.cli import _HostDaemonRecord, _pid_is_recorded_daemon

    record = _HostDaemonRecord(
        pid=os.getpid(),
        target="local",
        mode="local",
        server_url=None,
        log_path=None,
        started_at=0,
        host_id=None,
        config_sig=None,
    )
    assert _pid_is_recorded_daemon(record) is True


def test_host_status_reports_recycled_pid_daemon_offline(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Status must not call a recycled pid an online daemon process."""
    from triune.cli import _base_daemon_status_payload, _HostDaemonRecord

    monkeypatch.setattr("triune.cli._pid_alive", lambda pid: True)
    monkeypatch.setattr("triune.cli._pid_is_recorded_daemon", lambda record: False)
    record = _HostDaemonRecord(
        pid=724,
        target="https://triune.example.com",
        mode="server",
        server_url="https://triune.example.com",
        log_path=None,
        started_at=1_787_152_783,
        host_id="host_abc",
        config_sig=None,
    )
    assert _base_daemon_status_payload(record)["process"] == "offline"


def test_host_background_preserves_remote_mount_in_stop_hint(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The detached daemon and stop hint must address the same server mount."""
    spawned_args, _ = _patch_background_host_spawn(monkeypatch, tmp_path)
    result = CliRunner().invoke(
        cli, ["host", "--background", "--server", "https://server.example.test/team"]
    )

    assert result.exit_code == 0, result.output
    assert spawned_args and "--server" in spawned_args[0]
    # Remote target: reported as-is (a server we don't own isn't discovered),
    # and named in the stop hint because a bare stop would resolve the
    # configured target instead.
    assert "server: https://server.example.test/team" in result.output
    assert "triune host stop --server https://server.example.test/team" in result.output


@pytest.mark.parametrize("command", [["host", "--background"], ["start"]])
def test_background_commands_keep_server_mounts_separate(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, command: list[str]
) -> None:
    """A live daemon under one mount cannot serve the other mount."""
    spawned, _ = _patch_background_host_spawn(monkeypatch, tmp_path)
    first, second = "https://server.example/team-a", "https://server.example/team-b"
    for server in (first, second):
        result = CliRunner().invoke(cli, [*command, "--server", server, "--no-open"])
        assert result.exit_code == 0, result.output
        assert server in result.output
    assert [args[-1] for args in spawned] == [first, second]
    for target in (first, second):
        record = cli_module._find_daemon_record(target)
        assert record is not None and record.server_url == target


def test_wait_for_daemon_claim_only_accepts_a_live_winner_on_the_same_mount(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = "https://server.example/team"
    monkeypatch.setenv("TRIUNE_CONFIG_HOME", str(tmp_path))
    monkeypatch.setattr(cli_module, "_HOST_PID_PATH", tmp_path / "host.pid")
    monkeypatch.setattr(cli_module, "_daemon_owner_is_live", lambda record: record.pid == 5150)
    winner = cli_module._SpawnedDaemonProcess(pid=5150, log_path=str(tmp_path / "winner.log"))
    loser = cli_module._SpawnedDaemonProcess(pid=4242, log_path=str(tmp_path / "loser.log"))
    _persist_fake_daemon_claim("https://server.example/other", winner)
    assert cli_module._wait_for_daemon_claim(target, loser, timeout_s=0.0) is None
    _persist_fake_daemon_claim("https://SERVER.example:443/team/", winner)
    claimed = cli_module._wait_for_daemon_claim(target, loser, timeout_s=0.0)
    assert claimed is not None and claimed.pid == winner.pid


# ── triune start ────────────────────────────────────────────────


@pytest.mark.parametrize("command", [["start"], ["host", "--background"]])
@pytest.mark.parametrize("ssh", [False, True])
def test_terminal_start_reports_one_mounted_url_after_registration(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    command: list[str],
    ssh: bool,
) -> None:
    spawned, _ = _patch_background_host_spawn(monkeypatch, tmp_path)
    monkeypatch.setattr(sys.stdout, "isatty", lambda: True)
    monkeypatch.setattr(cli_module, "_stdin_is_tty", lambda: True)
    monkeypatch.setenv("NO_COLOR", "1")
    for key in ("SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"):
        monkeypatch.delenv(key, raising=False)
    if ssh:
        monkeypatch.setenv("SSH_CONNECTION", "192.0.2.1 54321 192.0.2.2 22")
    monkeypatch.setenv("TRIUNE_WEB_BASE_PATH", "team/" if ssh else "/team/")
    monkeypatch.setattr("triune.host.local_server._read_local_server_pid_file", lambda: (1, 8123))
    monkeypatch.setattr(cli_module, "_discover_local_server_url", lambda: "http://127.0.0.1:8123")
    statuses = iter(["offline", "online"])
    monkeypatch.setattr(
        cli_module,
        "_daemon_host_status_probe",
        lambda *args, **kwargs: cli_module._HostHttpResult(200, {"status": next(statuses)}),
    )
    with patch("triune.conversation_browser.open_conversation_url") as browser:
        cli.main(args=[*command, "--server", "", "--no-open"], standalone_mode=False)
    browser.assert_not_called()
    assert "--local" in spawned[0]
    out, err = capsys.readouterr()
    assert err and "http" not in err
    assert out.count("http") == 1
    assert "http://127.0.0.1:8123/team" in out
    assert len(out.splitlines()) == (2 if ssh else 1)
    assert ("SSH server only" in out) == ssh
    assert ("Forward port 8123" in out) == ssh


def test_terminal_start_browser_failure_keeps_one_remote_link_over_ssh(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    _patch_background_host_spawn(monkeypatch, tmp_path)
    monkeypatch.setattr(sys.stdout, "isatty", lambda: True)
    monkeypatch.setattr(cli_module, "_stdin_is_tty", lambda: True)
    monkeypatch.setenv("SSH_TTY", "/dev/pts/1")
    monkeypatch.setenv("TRIUNE_WEB_BASE_PATH", "/local")
    monkeypatch.delenv("TRIUNE_HOST_NO_OPEN", raising=False)
    server = "https://server.example.test/team"
    with patch(
        "triune.conversation_browser.open_conversation_url", side_effect=OSError
    ) as browser:
        cli.main(args=["start", "--server", server], standalone_mode=False)
    browser.assert_called_once_with(server)
    out, err = capsys.readouterr()
    assert not err
    assert out.count(server) == 1 and "/local" not in out
    assert "SSH" not in out and "Forward" not in out


@pytest.mark.parametrize("flags", [[], ["--non-interactive"]])
def test_start_ssh_keeps_redirected_report_separate_from_guidance(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, flags: list[str]
) -> None:
    _, log_path = _patch_background_host_spawn(monkeypatch, tmp_path)
    monkeypatch.setenv("SSH_CLIENT", "192.0.2.1 54321 22")
    result = CliRunner().invoke(cli, ["start", "--server", "", "--no-open", *flags])
    assert result.exit_code == 0, result.output
    assert "pid 4242" in result.stdout and log_path.name in result.stdout
    assert "server: http://127.0.0.1:6767" in result.stdout
    assert "triune stop" in result.stdout and "SSH" not in result.stdout
    if flags:
        assert not result.stderr
    else:
        assert "SSH server" in result.stderr and "Forward port 6767" in result.stderr


@pytest.mark.parametrize("confirm", [False, True])
def test_tailscale_consent_controls_the_daemon_and_verified_url(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    confirm: bool,
) -> None:
    from triune.host import local_server
    from triune.host.tailscale_serve import ServePlan

    spawned, _ = _patch_background_host_spawn(monkeypatch, tmp_path)
    monkeypatch.setattr(sys.stdin, "isatty", lambda: True)
    monkeypatch.setattr(sys.stdout, "isatty", lambda: True)
    monkeypatch.delenv("TRIUNE_WEB_BASE_PATH", raising=False)
    monkeypatch.setattr(local_server, "managed_server_auth", lambda: ("header", True))
    plan = ServePlan("studio.team.ts.net", 8443, "node")
    prompts = []

    def approve(message: str, *, default: bool) -> bool:
        assert not default and not spawned
        prompts.append(message)
        return confirm

    with (
        patch.object(local_server, "local_server_status") as status,
        patch("triune.host.tailscale_serve.plan_share", return_value=plan),
        patch("click.prompt", return_value="tailscale"),
        patch("click.confirm", approve),
        patch("triune.cli.check_private_access") as check_private,
        patch("triune.host.tailscale_session.verify_share", return_value=plan.origin) as verify,
    ):
        status.return_value.running = False
        cli.main(
            args=["start", "--server", "", "--no-open", "--access", "ask"], standalone_mode=False
        )
    output = click.unstyle(capsys.readouterr().out)
    assert len(prompts) == 1
    assert plan.origin in output and "without a Triune login" in output
    assert len(spawned) == 1
    assert ("--serve-tailscale" in spawned[0]) is confirm
    assert ("--private-access" in spawned[0]) is not confirm
    if confirm:
        check_private.assert_not_called()
        verify.assert_called_once_with(plan, "http://127.0.0.1:6767")
        assert output.rstrip().endswith(plan.origin)
    else:
        assert check_private.call_count == 2
        check_private.assert_called_with("http://127.0.0.1:6767")
        verify.assert_not_called()
        assert "http://127.0.0.1:6767" in output


@pytest.mark.parametrize("method", ["ask", "tailscale"])
def test_unattended_start_cannot_opt_in_to_sharing(method: str) -> None:
    with (
        patch("triune.host.tailscale_serve.plan_share") as plan,
        patch("triune.cli._ensure_host_daemon") as start,
    ):
        result = CliRunner().invoke(
            cli, ["start", "--server", "", "--access", method, "--non-interactive"], input="y\n"
        )
    assert result.exit_code == 2 and "interactive terminal" in result.output
    plan.assert_not_called()
    start.assert_not_called()


@pytest.mark.parametrize(
    ("typed", "destination"),
    [("dev@studio", "dev@studio"), ("dev@[2001:db8::1]", "dev@2001:db8::1")],
)
def test_explicit_ssh_gives_a_complete_tunnel_and_never_opens_on_host(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    typed: str,
    destination: str,
) -> None:
    _patch_background_host_spawn(monkeypatch, tmp_path)
    monkeypatch.setattr(sys.stdin, "isatty", lambda: True)
    monkeypatch.setattr(sys.stdout, "isatty", lambda: True)
    monkeypatch.setattr("triune.cli._discover_local_server_url", lambda: "http://127.0.0.1:39137")
    with (
        patch("click.prompt", return_value=typed),
        patch("triune.cli.check_private_access") as check_private,
        patch("triune.conversation_browser.open_conversation_url") as browser,
        patch("triune.host.tailscale_serve.plan_share") as plan,
    ):
        cli.main(args=["start", "--server", "", "--access", "ssh"], standalone_mode=False)
    out = capsys.readouterr().out
    check_private.assert_called_with("http://127.0.0.1:39137")
    assert f"127.0.0.1:8767:127.0.0.1:39137 {destination}" in out
    assert "http://127.0.0.1:8767" in out
    browser.assert_not_called()
    plan.assert_not_called()


@pytest.mark.parametrize("method", ["local", "ssh"])
def test_explicit_private_start_refuses_an_existing_share(method: str) -> None:
    with (
        patch("triune.cli.check_private_access", side_effect=click.ClickException("Still shared")),
        patch("triune.cli._ensure_host_daemon") as ensure,
    ):
        result = CliRunner().invoke(cli, ["start", "--server", "", "--access", method])
    assert result.exit_code == 1
    assert "Still shared" in result.output
    assert "Open Triune" not in result.output
    ensure.assert_not_called()


@pytest.mark.parametrize(
    "destination",
    ["-oX=t", "a; b", "a b", "ssh://foo", "a:p@b", "user@-host", "bad@::1%bad", "2001::::"],
)
def test_guided_ssh_rejects_non_destinations(
    monkeypatch: pytest.MonkeyPatch, destination: str
) -> None:
    monkeypatch.setattr(sys.stdin, "isatty", lambda: True)
    monkeypatch.setattr(sys.stdout, "isatty", lambda: True)
    with (
        patch("click.prompt", return_value=destination),
        patch("triune.cli._ensure_host_daemon") as ensure,
        pytest.raises(click.UsageError, match="SSH"),
    ):
        cli.main(args=["start", "--server", "", "--access", "ssh"], standalone_mode=False)
    ensure.assert_not_called()


def test_unavailable_tailscale_can_fall_back_to_guarded_ssh(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    from triune.host.tailscale_serve import ServeError

    spawned, _ = _patch_background_host_spawn(monkeypatch, tmp_path)
    monkeypatch.setattr(sys.stdin, "isatty", lambda: True)
    monkeypatch.setattr(sys.stdout, "isatty", lambda: True)
    monkeypatch.delenv("TRIUNE_WEB_BASE_PATH", raising=False)
    with (
        patch("triune.host.local_server.local_server_status") as status,
        patch("triune.host.local_server.managed_server_auth", return_value=("header", True)),
        patch("triune.host.tailscale_serve.plan_share", side_effect=ServeError("Unavailable")),
        patch("click.confirm", return_value=True) as confirm,
        patch("click.prompt", return_value="studio"),
        patch("triune.cli.check_private_access") as check_private,
    ):
        status.return_value.running = False
        cli.main(args=["start", "--server", "", "--access", "tailscale"], standalone_mode=False)
    confirm.assert_called_once_with("Use SSH instead?", default=False)
    assert check_private.call_count == 2
    assert "--private-access" in spawned[0] and "--serve-tailscale" not in spawned[0]
    assert "127.0.0.1:6767 studio" in capsys.readouterr().out


def test_start_spawns_background_host_and_suggests_stop(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """
    ``start`` is the friendly spelling of ``host --background``.

    It must spawn the same detached daemon (local mode here, so the daemon
    brings up the local server too) and suggest ``triune stop``.
    """
    spawned_args, _ = _patch_background_host_spawn(monkeypatch, tmp_path)
    foreground_runs: list[str] = []

    with patch(
        "triune.host.connect.run_host_process",
        lambda server_url, **kwargs: foreground_runs.append(server_url),
    ):
        result = CliRunner().invoke(cli, ["start"])

    assert result.exit_code == 0, result.output
    assert foreground_runs == []
    assert "pid 4242" in result.output
    assert "server: http://127.0.0.1:6767" in result.output
    assert "triune stop" in result.output
    assert "host stop" not in result.output
    assert spawned_args and "--local" in spawned_args[0]


def test_start_hosts_on_explicit_server(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The start alias passes an explicit server mount to the detached daemon."""
    spawned_args, _ = _patch_background_host_spawn(monkeypatch, tmp_path)
    result = CliRunner().invoke(
        cli, ["start", "--server", "https://server.example.test/team", "--non-interactive"]
    )

    assert result.exit_code == 0, result.output
    assert "server: https://server.example.test/team" in result.output
    assert spawned_args == [
        [
            sys.executable,
            "-P",
            "-m",
            "triune.host._daemon_entry",
            "--server",
            "https://server.example.test/team",
        ]
    ]


@pytest.mark.parametrize(
    ("is_tty", "extra_args", "no_open_env", "config_content", "expected_opened"),
    [
        pytest.param(True, [], None, None, ["http://127.0.0.1:8123"], id="interactive-opens"),
        pytest.param(True, ["--no-open"], None, None, [], id="no-open-flag-skips"),
        pytest.param(True, [], "1", None, [], id="no-open-env-skips"),
        pytest.param(True, [], "true", None, [], id="no-open-env-true-skips"),
        pytest.param(True, [], "0", None, ["http://127.0.0.1:8123"], id="env-zero-opens"),
        pytest.param(True, [], "false", None, ["http://127.0.0.1:8123"], id="env-false-opens"),
        pytest.param(True, ["--no-open"], "0", None, [], id="flag-overrides-env"),
        pytest.param(True, ["--non-interactive"], None, None, [], id="non-interactive-skips"),
        pytest.param(False, [], None, None, [], id="no-tty-skips"),
        pytest.param(
            True, [], None, "auto_open_conversation: false\n", [], id="auto-open-disabled-skips"
        ),
        pytest.param(
            True,
            ["--no-open"],
            None,
            "auto_open_conversation: true\n",
            [],
            id="flag-overrides-config",
        ),
    ],
)
def test_host_web_ui_open_gates(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    is_tty: bool,
    extra_args: list[str],
    no_open_env: str | None,
    config_content: str | None,
    expected_opened: list[str],
) -> None:
    """Open the host web UI only when interactive and enabled."""
    if config_content is not None:
        (tmp_path / "config.yaml").write_text(config_content)
    monkeypatch.setenv("TRIUNE_CONFIG_HOME", str(tmp_path))
    monkeypatch.setattr("triune.cli._HOST_PID_PATH", tmp_path / "host.pid")
    monkeypatch.setattr("triune.cli._stdin_is_tty", lambda: is_tty)
    opened: list[str] = []

    with (
        patch(
            "triune.cli.ensure_local_triune_server",
            lambda: LocalServerStartup(url="http://127.0.0.1:8123", spawned=False),
        ),
        patch("triune.host.connect.run_host_process", lambda server_url, **kwargs: None),
        patch(
            "triune.conversation_browser.open_conversation_url",
            lambda url: opened.append(url) or True,
        ),
    ):
        result = CliRunner().invoke(
            cli, ["host", *extra_args], env={"TRIUNE_HOST_NO_OPEN": no_open_env}
        )

    assert result.exit_code == 0, result.output
    assert opened == expected_opened


@pytest.mark.parametrize("no_open", [False, True])
def test_host_remote_web_ui_open_preference(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    no_open: bool,
) -> None:
    """Honor the browser preference while preserving the remote base path."""
    monkeypatch.setenv("TRIUNE_CONFIG_HOME", str(tmp_path))
    monkeypatch.setattr("triune.cli._HOST_PID_PATH", tmp_path / "host.pid")
    monkeypatch.setattr("triune.cli._stdin_is_tty", lambda: True)
    opened: list[str] = []

    with (
        patch("triune.host.connect.run_host_process", lambda server_url, **kwargs: None),
        patch(
            "triune.conversation_browser.open_conversation_url",
            lambda url: opened.append(url) or True,
        ),
    ):
        result = CliRunner().invoke(
            cli,
            [
                "host",
                "https://server.example.test/team",
                *(["--no-open"] if no_open else []),
            ],
            env={"TRIUNE_HOST_NO_OPEN": None},
        )

    assert result.exit_code == 0, result.output
    assert opened == ([] if no_open else ["https://server.example.test/team"])


@pytest.mark.parametrize("command", [["start"], ["host", "--background"]])
@pytest.mark.parametrize(
    ("extra_args", "no_open_env", "expected_opened"),
    [
        pytest.param([], None, ["http://127.0.0.1:6767"], id="default-opens"),
        pytest.param(["--no-open"], None, [], id="flag-skips"),
        pytest.param([], "1", [], id="env-skips"),
        pytest.param([], "0", ["http://127.0.0.1:6767"], id="env-zero-opens"),
        pytest.param(["--no-open"], "0", [], id="flag-overrides-env"),
    ],
)
def test_background_host_web_ui_open_preference(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    command: list[str],
    extra_args: list[str],
    no_open_env: str | None,
    expected_opened: list[str],
) -> None:
    """Both background entry points honor the flag and environment preference."""
    _patch_background_host_spawn(monkeypatch, tmp_path)
    monkeypatch.setattr("triune.cli._stdin_is_tty", lambda: True)
    opened: list[str] = []

    with patch(
        "triune.conversation_browser.open_conversation_url",
        lambda url: opened.append(url) or True,
    ):
        result = CliRunner().invoke(
            cli, [*command, *extra_args], env={"TRIUNE_HOST_NO_OPEN": no_open_env}
        )

    assert result.exit_code == 0, result.output
    assert opened == expected_opened
