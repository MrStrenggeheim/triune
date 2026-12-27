"""Triune manual updates and compatibility with legacy command options."""

# Modified for Triune.

from __future__ import annotations

import os
from pathlib import Path
from unittest.mock import Mock

import pytest
from click.testing import CliRunner

from omnigent.cli import cli
from omnigent.host.local_server import LocalServerInfo
from omnigent.update_check import (
    TRIUNE_UPDATE_GUIDANCE,
    _build_nightly_upgrade_suggestion,
    _InstalledWheelInfo,
    _newest_nightly_version,
    _upgrade_failure_message,
)


@pytest.mark.parametrize("command", ["upgrade", "update"])
@pytest.mark.parametrize(
    ("options", "exit_code"),
    [
        ([], 1),
        (["--check"], 0),
        (["--dry-run"], 0),
        (["--force"], 1),
        (["--pre"], 1),
        (["--pre", "--check"], 0),
        (["--nightly"], 1),
        (["--nightly", "--check"], 0),
        (["--nightly", "--dry-run"], 0),
        (["--nightly", "--target-version", "0.9.0"], 1),
        (["--target-version", "0.9.0", "--extra", "server", "--extra", "host"], 1),
    ],
)
def test_manual_update_never_probes_installs_or_stops_sessions(
    monkeypatch: pytest.MonkeyPatch, command: str, options: list[str], exit_code: int
) -> None:
    """Even --force must leave the running installation and its sessions alone."""
    blocked = {}
    for target in (
        "omnigent.update_check.fetch_latest_version",
        "omnigent.update_check._latest_nightly_version",
        "omnigent.update_check._remote_git_head",
        "omnigent.update_check._probe_installed_distribution",
        "omnigent.update_check._run_upgrade_command",
        "omnigent.cli._drain_and_stop_local_server",
        "omnigent.cli._wait_for_local_sessions_to_drain",
        "omnigent.cli._stop_local_server_and_daemon",
        "subprocess.Popen",
        "socket.getaddrinfo",
        "socket.socket.connect",
    ):
        blocked[target] = Mock(name=target, side_effect=AssertionError(f"Unexpected {target}"))
        monkeypatch.setattr(target, blocked[target])

    result = CliRunner().invoke(cli, [command, *options])

    for operation in blocked.values():
        operation.assert_not_called()
    assert result.exit_code == exit_code, result.output
    assert result.stdout == ("" if exit_code else f"{TRIUNE_UPDATE_GUIDANCE}\n")
    assert result.stderr == (f"Error: {TRIUNE_UPDATE_GUIDANCE}\n" if exit_code else "")
    assert "https://github.com/MrStrenggeheim/triune (branch main)" in result.output
    assert "git pull --ff-only" in result.output
    assert "No package index or release check was performed." in result.output
    assert "your previous install is intact" not in result.output


def test_upgrade_index_unreachable(monkeypatch: pytest.MonkeyPatch) -> None:
    """Guidance stays accurate on a machine without an accessible package index."""
    fetch = Mock(side_effect=OSError("offline"))
    monkeypatch.setattr("omnigent.update_check.fetch_latest_version", fetch)

    result = CliRunner().invoke(cli, ["upgrade"])

    assert result.exit_code == 1
    assert "No package index or release check was performed." in result.output
    fetch.assert_not_called()


def test_upgrade_rejects_dev_clone(monkeypatch: pytest.MonkeyPatch) -> None:
    """A source checkout is redirected to ``git pull``, not upgraded."""
    monkeypatch.setattr("omnigent.update_check._find_repo_root", lambda: Path("/repo"))

    result = CliRunner().invoke(cli, ["upgrade"])

    assert result.exit_code != 0
    assert "git pull" in result.output


def test_upgrade_rejects_editable(monkeypatch: pytest.MonkeyPatch) -> None:
    """An editable install is redirected to ``git pull``, not upgraded."""
    editable = _InstalledWheelInfo(
        install_time_epoch=0.0,
        installer="uv",
        vcs_url="file:///Users/me/omnigent",
        commit_sha=None,
        is_editable=True,
        package_version="0.1.0",
        detected_installer="uv",
    )
    monkeypatch.setattr("omnigent.update_check._find_repo_root", lambda: None)
    monkeypatch.setattr("omnigent.update_check._read_installed_wheel_info", lambda: editable)

    result = CliRunner().invoke(cli, ["upgrade"])

    assert result.exit_code != 0
    assert "git pull" in result.output


def test_count_running_sessions_ignores_idle_connected(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Only ``status == "running"`` sessions count; idle-connected ones don't."""
    from omnigent.cli import _count_running_sessions, _SessionPagesResult

    sessions = [
        {"id": "a", "status": "idle"},
        {"id": "b", "status": "running"},
        {"id": "c", "status": "idle"},
        {"id": "d", "status": "running"},
        {"id": "e"},  # missing status → not running
    ]
    monkeypatch.setattr(
        "omnigent.cli._fetch_session_pages",
        lambda **_kw: _SessionPagesResult(sessions=sessions, error=None),
    )

    assert _count_running_sessions("http://127.0.0.1:6767") == 2


def test_drain_returns_immediately_when_only_idle_connected(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """Regression: 39 idle-but-connected sessions must not block the drain.

    Previously the drain counted *connected* sessions, so a box with idle
    sessions holding their connection open hung ``omni upgrade`` forever.
    """
    from omnigent.cli import _SessionPagesResult, _wait_for_local_sessions_to_drain

    monkeypatch.setattr(
        "omnigent.cli.local_server_status",
        lambda: LocalServerInfo(running=True, pid=1, port=6767, url="http://127.0.0.1:6767"),
    )
    monkeypatch.setattr(
        "omnigent.cli._fetch_session_pages",
        lambda **_kw: _SessionPagesResult(
            sessions=[{"id": f"conv_{i}", "status": "idle"} for i in range(39)], error=None
        ),
    )

    _wait_for_local_sessions_to_drain()  # must return, not hang

    assert "Waiting for" not in capsys.readouterr().out


# ── ``omni update`` alias ────────────────────────────────────────────


def test_update_is_alias_for_upgrade_same_callback() -> None:
    """``update`` and ``upgrade`` resolve to the exact same Click command.

    The alias is registered by handing the *same* Command object to the
    group under a second name, so its callback, options and help must be
    identical — there is no second implementation to drift from ``upgrade``.
    """
    update_cmd = cli.commands["update"]
    upgrade_cmd = cli.commands["upgrade"]

    assert update_cmd is upgrade_cmd
    assert update_cmd.callback is upgrade_cmd.callback
    # Same option surface (--check / --force / --pre).
    assert [p.name for p in update_cmd.params] == [p.name for p in upgrade_cmd.params]


def test_update_suppresses_update_check_like_upgrade() -> None:
    """``update`` is special-cased alongside ``upgrade`` in the skip set."""
    from omnigent.cli import _should_skip_update_check

    assert _should_skip_update_check(["update"]) is True
    assert _should_skip_update_check(["upgrade"]) is True


def _nightly_ls_remote(*names: str) -> str:
    """Synthesize ``git ls-remote --tags`` output for the given tag names."""
    sha = "0" * 40
    return "".join(f"{sha}\trefs/tags/{name}\n" for name in names)


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-dd6373cdfb70b9"
)
def test_newest_nightly_version_filters_and_sorts() -> None:
    """Only vX.Y.Z.devYYYYMMDD tags count; PEP 440 order survives version bumps."""
    out = _nightly_ls_remote(
        "v0.4.0.dev0",  # legacy stray: no 8-digit datestamp
        "v0.8.0rc1",  # rc: not a nightly
        "v0.8.0",  # final: not a nightly
        "v0.8.0.dev20260731",
        "v0.8.0.dev20260801",
        "v0.8.0.dev20260801^{}",  # annotated-tag peel line
        "v0.9.0.dev20260801",
        "v0.10.0.dev20260101",  # older date but newer version: wins
    )
    assert _newest_nightly_version(out) == "0.10.0.dev20260101"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-80c50e5572f865"
)
def test_newest_nightly_version_none_when_no_nightlies() -> None:
    """No nightly-shaped tags (or no output at all) → None."""
    assert _newest_nightly_version("") is None
    assert _newest_nightly_version(_nightly_ls_remote("v0.8.0", "v0.8.0rc1")) is None


@pytest.mark.parametrize("installer", ["uv", "pip", "pipx", "conda"])
@pytest.mark.parametrize("vcs_url", [None, "git+https://example.test/fork.git"])
def test_nightly_suggestions_are_manual_even_with_extras(
    installer: str, vcs_url: str | None
) -> None:
    info = _InstalledWheelInfo(
        install_time_epoch=0.0,
        installer=installer,
        vcs_url=vcs_url,
        commit_sha=None,
        is_editable=False,
        package_version="0.1.0",
        detected_installer=installer,
        extras=("all",),
    )
    suggestion = _build_nightly_upgrade_suggestion(
        info, "0.9.0.dev20260804", extra_overrides=("server",)
    )
    assert suggestion.runnable is False
    assert suggestion.command == TRIUNE_UPDATE_GUIDANCE
    assert "existing extras" in suggestion.command
    assert "git+" not in suggestion.command
    assert "reinstall omnigent" not in suggestion.command


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-fb758292a155b5"
)
def test_nightly_uv_never_uses_destructive_force() -> None:
    """A nightly request must never remove the working uv environment."""
    version = "0.9.0.dev20260804"
    for extras in ((), ("databricks",)):
        for vcs_url in (None, "git+https://github.com/a-fork/omnigent.git"):
            info = _InstalledWheelInfo(
                install_time_epoch=0.0,
                installer="uv",
                vcs_url=vcs_url,
                commit_sha=None,
                is_editable=False,
                package_version="0.8.2",
                detected_installer="uv",
                extras=extras,
            )
            suggestion = _build_nightly_upgrade_suggestion(info, version)
            assert "--force" not in suggestion.command
            assert suggestion.runnable is False
            assert suggestion.command == TRIUNE_UPDATE_GUIDANCE


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-19b090e41f5170"
)
def test_upgrade_failure_message_reports_a_destroyed_install(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A failed upgrade must not claim the old install survived when it didn't."""
    monkeypatch.setattr(
        "omnigent.update_check._probe_installed_distribution", lambda: (None, None)
    )

    message = _upgrade_failure_message(1, {"databricks"})

    assert "your previous install is intact" not in message
    assert "no longer installed" in message
    # Actionable recovery, preserving the extras this install had.
    assert "install.sh | sh -s -- --extra databricks" in message
    assert "omnigent login" in message
    assert "OMNIGENT_SKIP_WEB_UI=true" in message


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-1a7376cba4ff0a"
)
def test_upgrade_failure_message_confirms_a_surviving_install(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """When the probe still finds omnigent, the reassuring message is correct."""
    monkeypatch.setattr(
        "omnigent.update_check._probe_installed_distribution", lambda: ("0.8.2", None)
    )

    message = _upgrade_failure_message(1)

    assert message == "Upgrade command exited with status 1; your previous install is intact."
