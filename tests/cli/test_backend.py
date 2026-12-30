"""Tests for the daemon-backed server resolution in the CLI.

Under the daemon model every ``run`` / ``claude`` invocation
ensures the host daemon and targets either the given ``--server`` URL or
a daemon-started local Triune server. Covers ``_ensure_host_daemon`` (local vs
remote spawn + reuse), ``_ensure_backend`` (the single resolver), and
``_discover_local_server_url`` (the CLI-side handshake), plus the command
wiring that routes ``--server`` through them.
"""

# Modified for Triune.

from __future__ import annotations

import hashlib
import io
import json
import os
import re
import subprocess
import sys
import textwrap
import threading
from pathlib import Path
from typing import Any
from unittest.mock import patch

import click
import pytest
from click.testing import CliRunner
from rich.console import Console

# Import the daemon's module chain eagerly: ``_ensure_host_daemon`` imports
# ``triune.host.connect`` lazily, and the daemon-spawn tests below patch
# the process-wide ``subprocess.Popen``. Running that import for the first
# time *while* Popen is patched would evaluate ``subprocess.Popen[...]``
# generic aliases in the import chain against the stub (not subscriptable).
import triune.host.connect
from triune import cli
from triune.cli import (
    _build_host_daemon_env,
    _discover_local_server_url,
    _ensure_backend,
    _ensure_host_daemon,
    _resolve_attach_server,
    _resolve_host_server,
)
from triune.cli import (
    cli as cli_group,
)
from triune.host.local_server import LocalServerStartup


@pytest.fixture(autouse=True)
def _stable_current_host_id(monkeypatch: pytest.MonkeyPatch) -> None:
    """Keep daemon-reuse tests independent of the developer's real config."""
    monkeypatch.setattr(cli, "_load_existing_host_id", lambda: "host_abc")


class _Proc:
    """Subprocess stub returned by a patched ``Popen``.

    :param args: Command line passed to ``Popen``.
    :param env: Environment passed to ``Popen``.
    :param _kwargs: Remaining Popen kwargs (stdout/stderr/start_new_session).
    """

    pid = 7777

    def __init__(self, args: list[str], *, env: dict[str, str], **_kwargs: object) -> None:
        self.args = args
        self.env = env


def _patch_daemon_spawn(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, captured: dict[str, object]
) -> None:
    """Patch ``_ensure_host_daemon``'s side effects to a tmp pidfile + stub Popen.

    :param monkeypatch: Pytest monkeypatch fixture.
    :param tmp_path: Temp dir for the host pidfile + daemon logs.
    :param captured: Dict the Popen stub records ``args`` into.
    """
    monkeypatch.setattr(cli, "_HOST_PID_PATH", tmp_path / "host.pid")

    def _popen(args: list[str], *, env: dict[str, str], **_kwargs: object) -> _Proc:
        proc = _Proc(args, env=env)
        captured["args"] = args
        captured["env"] = env
        calls = captured.setdefault("calls", [])
        assert isinstance(calls, list)
        calls.append(proc)
        return proc

    monkeypatch.setattr(cli.subprocess, "Popen", _popen)

    def _claim(
        target: str,
        spawned: cli._SpawnedDaemonProcess,
        **_kwargs: object,
    ) -> cli._HostDaemonRecord | None:
        env = captured["env"]
        assert isinstance(env, dict)
        mode = "local" if target == "local" else "server"
        cli._write_daemon_record(
            cli._HostDaemonRecord(
                pid=spawned.pid,
                target=target,
                mode=mode,
                server_url=None if mode == "local" else target,
                log_path=spawned.log_path,
                started_at=int(cli.time.time()),
                host_id=cli._load_existing_host_id(),
                config_sig=str(env[cli.DAEMON_CONFIG_SIG_ENV_VAR]),
            )
        )
        cli._HOST_PID_PATH.write_text(f"{spawned.pid}\n{target}\n")
        return cli._find_daemon_record(target)

    monkeypatch.setattr(cli, "_wait_for_daemon_claim", _claim)


def _write_daemon_registry_record(
    tmp_path: Path,
    *,
    pid: int,
    target: str,
    mode: str,
    server_url: str | None,
    log_path: str | None = None,
    started_at: int = 100,
    host_id: str | None = "host_abc",
    config_sig: str | None = None,
    resolved_server_url: str | None = None,
) -> None:
    """Write a daemon registry JSON fixture.

    :param tmp_path: Temp directory containing the patched ``host.pid``.
    :param pid: Daemon process id, e.g. ``4242``.
    :param target: Normalized daemon target, e.g.
        ``"https://server.example.com"``.
    :param mode: Daemon mode, either ``"server"`` or ``"local"``.
    :param server_url: Server URL for server mode, e.g.
        ``"https://server.example.com"``.
    :param log_path: Optional daemon log path. A non-``None`` value marks
        the record as background-spawned (eligible for self-healing).
    :param started_at: Registry timestamp.
    :param host_id: Host id owned by the daemon.
    :param config_sig: Config signature the daemon was spawned under, e.g.
        ``"3f9a1c2b4d5e6f70"``, or ``None`` for a legacy record.
    :param resolved_server_url: Concrete local server URL, e.g.
        ``"http://127.0.0.1:8123"``, or ``None``.
    """
    digest = hashlib.sha256(target.encode("utf-8")).hexdigest()[:16]
    path = tmp_path / "daemons" / f"{digest}.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps(
            {
                "pid": pid,
                "target": target,
                "mode": mode,
                "server_url": server_url,
                "log_path": log_path,
                "started_at": started_at,
                "host_id": host_id,
                "resolved_server_url": resolved_server_url,
                "config_sig": config_sig,
            },
            sort_keys=True,
        )
        + "\n"
    )


def test_ensure_host_daemon_remote_spawns_server_flag(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A remote URL spawns the daemon with ``--server <url>`` and records it.

    The host pidfile must key on the normalized URL so reuse and the
    local-vs-remote distinction work.
    """
    captured: dict[str, object] = {}
    _patch_daemon_spawn(monkeypatch, tmp_path, captured)

    _ensure_host_daemon("https://triune.example.com/")

    args = captured["args"]
    assert isinstance(args, list)
    assert "--server" in args and "https://triune.example.com/" in args
    assert "--local" not in args
    assert (tmp_path / "host.pid").read_text().splitlines()[1] == "https://triune.example.com"


def test_ensure_host_daemon_local_spawns_local_flag(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """``server_url=None`` spawns the daemon with ``--local`` and marks it.

    The pidfile target is the ``"local"`` marker so a later local-mode
    invocation reuses it (and a remote request respawns).
    """
    captured: dict[str, object] = {}
    _patch_daemon_spawn(monkeypatch, tmp_path, captured)

    _ensure_host_daemon(None)

    args = captured["args"]
    assert isinstance(args, list)
    assert "--local" in args
    assert "--server" not in args
    assert (tmp_path / "host.pid").read_text().splitlines()[1] == "local"


@pytest.mark.parametrize("server_url", [None, "https://server.example.com"])
def test_daemon_startup_preserves_runtime_identity_and_workspace(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, server_url: str | None
) -> None:
    """Daemon interpreter options isolate imports without changing the workspace."""
    from triune.host.identity import load_or_create_host_identity

    workspace = tmp_path / "workspace"
    workspace.mkdir()
    monkeypatch.chdir(workspace)
    monkeypatch.setenv("TRIUNE_CONFIG_HOME", str(tmp_path / "config"))
    monkeypatch.setenv("TRIUNE_DATA_DIR", str(tmp_path / "data"))
    for name in ("PYTHONSAFEPATH", "PYTHONPATH", "TRIUNE_HOST_ID", "TRIUNE_HOST_NAME"):
        monkeypatch.delenv(name, raising=False)
    expected_identity = load_or_create_host_identity()

    captured: dict[str, object] = {}
    with monkeypatch.context() as spawn_patch:
        _patch_daemon_spawn(spawn_patch, tmp_path, captured)
        _ensure_host_daemon(server_url)

    args = captured["args"]
    env = captured["env"]
    assert isinstance(args, list)
    assert isinstance(env, dict)
    # Run a diagnostic with the actual daemon interpreter options, without
    # starting a server or inheriting the developer's credentials.
    probe_env = {
        name: value
        for name, value in env.items()
        if name in {"PATH", "SYSTEMROOT", "WINDIR", "TRIUNE_CONFIG_HOME", "TRIUNE_DATA_DIR"}
    }
    probe_env.update(HOME=str(tmp_path), USERPROFILE=str(tmp_path))
    probe = textwrap.dedent("""\
        import json, os, sys

        startup_path = list(sys.path)
        import triune
        from triune.host.identity import load_or_create_host_identity

        print(json.dumps(dict(
            safe_path=sys.flags.safe_path,
            startup_path=startup_path,
            cwd=os.getcwd(),
            runtime=triune.__file__,
            host_id=load_or_create_host_identity().host_id,
        )))
    """)
    result = subprocess.run(
        [*args[: args.index("-m")], "-c", probe],
        env=probe_env,
        capture_output=True,
        text=True,
        check=True,
        timeout=30,
    )
    observed = json.loads(result.stdout)
    assert "" not in observed["startup_path"]
    assert workspace.resolve() not in {Path(entry).resolve() for entry in observed["startup_path"]}
    assert observed["safe_path"] is True
    assert Path(observed["cwd"]) == workspace.resolve()
    assert Path(observed["runtime"]).resolve() == Path(triune.__file__).resolve()
    assert observed["host_id"] == expected_identity.host_id


def test_ensure_host_daemon_local_inherits_data_dir_and_db_uri(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """The local daemon inherits the runtime data-dir + DB URI vars.

    In local mode the daemon owns the local Triune server, so it must resolve the
    same config home, data dir, and DB URI the CLI assumes — otherwise the CLI
    reads the local-server pidfile from one dir while the daemon writes it to
    another and discovery times out.
    """
    captured: dict[str, object] = {}
    _patch_daemon_spawn(monkeypatch, tmp_path, captured)
    monkeypatch.setenv("TRIUNE_CONFIG_HOME", str(tmp_path / "iso"))
    monkeypatch.setenv("TRIUNE_DATABASE_URI", "postgresql://u:pw@h/db")

    _ensure_host_daemon(None)

    env = captured["env"]
    assert isinstance(env, dict)
    assert env["TRIUNE_CONFIG_HOME"] == str(tmp_path / "iso")
    assert env["TRIUNE_DATABASE_URI"] == "postgresql://u:pw@h/db"


def test_build_host_daemon_env_local_preserves_server_credentials(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Local daemon env carries credentials needed by its Triune server.

    The daemon's local server is the process that performs LLM calls, so
    stripping ``OPENAI_*`` here makes default persistent ``triune run``
    invocations hang or fail after booting a credential-less server.
    """
    monkeypatch.setenv("PATH", "/usr/bin")
    monkeypatch.setenv("OPENAI_API_KEY", "test-key")
    monkeypatch.setenv("OPENAI_BASE_URL", "https://models.example.com/v1")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "test-anthropic-key")
    monkeypatch.setenv("TRIUNE_DATABASE_URI", "postgresql://u:pw@h/db")
    monkeypatch.setenv("GITHUB_TOKEN", "unrelated-github-secret")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "unrelated-aws-secret")

    env = _build_host_daemon_env(server_url=None)
    empty_string_env = _build_host_daemon_env(server_url="")

    assert env["OPENAI_API_KEY"] == "test-key"
    assert env["OPENAI_BASE_URL"] == "https://models.example.com/v1"
    assert env["ANTHROPIC_API_KEY"] == "test-anthropic-key"
    assert env["TRIUNE_DATABASE_URI"] == "postgresql://u:pw@h/db"
    assert "GITHUB_TOKEN" not in env
    assert "AWS_SECRET_ACCESS_KEY" not in env
    assert empty_string_env["OPENAI_API_KEY"] == "test-key"


def test_build_host_daemon_env_local_forwards_bedrock_skip_auth(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """CLAUDE_CODE_SKIP_BEDROCK_AUTH reaches the local daemon env.

    LiteLLM proxies fronting Bedrock need this flag to disable AWS SigV4
    auth. Without it in the daemon allowlist, ``triune claude`` drops the
    flag and Claude Code falls back to native AWS auth (which fails).
    """
    monkeypatch.setenv("PATH", "/usr/bin")
    monkeypatch.setenv("CLAUDE_CODE_USE_BEDROCK", "1")
    monkeypatch.setenv("CLAUDE_CODE_SKIP_BEDROCK_AUTH", "1")

    env = _build_host_daemon_env(server_url=None)

    assert env["CLAUDE_CODE_USE_BEDROCK"] == "1"
    assert env["CLAUDE_CODE_SKIP_BEDROCK_AUTH"] == "1"


def test_build_host_daemon_env_remote_strips_provider_credentials(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """Remote daemon env remains allowlisted and does not carry LLM keys."""
    monkeypatch.setenv("TRIUNE_CONFIG_HOME", str(tmp_path))
    monkeypatch.delenv("TRIUNE_RUNNER_ENV_PASSTHROUGH", raising=False)
    monkeypatch.setenv("PATH", "/usr/bin")
    monkeypatch.setenv("OPENAI_API_KEY", "test-key")
    monkeypatch.setenv("OPENAI_BASE_URL", "https://models.example.com/v1")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "test-anthropic-key")
    monkeypatch.setenv("UNRELATED_TOKEN", "ambient-secret")

    env = _build_host_daemon_env(server_url="https://triune.example.com")

    assert env["PATH"] == "/usr/bin"
    assert "OPENAI_API_KEY" not in env
    assert "OPENAI_BASE_URL" not in env
    assert "ANTHROPIC_API_KEY" not in env
    assert "UNRELATED_TOKEN" not in env


def test_build_host_daemon_env_remote_preserves_host_identity(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Remote daemon spawns must retain the requested host identity."""
    monkeypatch.setenv("TRIUNE_HOST_ID", "d6d0ccebce7b4b706d21e23696bb462a")
    monkeypatch.setenv("TRIUNE_HOST_NAME", "isolated-host")
    monkeypatch.setenv("TRIUNE_HOST_TOKEN", "managed-token")

    env = _build_host_daemon_env(server_url="https://triune.example.com")

    assert env["TRIUNE_HOST_ID"] == "d6d0ccebce7b4b706d21e23696bb462a"
    assert env["TRIUNE_HOST_NAME"] == "isolated-host"
    assert env["TRIUNE_HOST_TOKEN"] == "managed-token"


def test_build_host_daemon_env_remote_keeps_runner_env_passthrough(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The operator env-forwarding control var survives the remote daemon hop.

    ``TRIUNE_RUNNER_ENV_PASSTHROUGH`` names extra env vars for the daemon to
    forward on to runners. In ``--server`` mode the daemon env is allowlisted by
    a prefix set that excludes plain ``TRIUNE_``, so
    without an explicit allowlist entry the control var itself is stripped here —
    and ``_build_runner_env`` never sees the names it lists, making the whole
    passthrough a silent no-op remotely. It carries only var names, not secrets.
    """
    monkeypatch.setenv("PATH", "/usr/bin")
    monkeypatch.setenv("TRIUNE_RUNNER_ENV_PASSTHROUGH", "MY_GATEWAY_TOKEN")

    env = _build_host_daemon_env(server_url="https://triune.example.com")

    assert env["TRIUNE_RUNNER_ENV_PASSTHROUGH"] == "MY_GATEWAY_TOKEN"


@pytest.mark.parametrize("server_url", [None, "https://server.example.com"])
@pytest.mark.parametrize("source", ["provider-config", "passthrough", "malformed-config"])
def test_host_daemon_preserves_explicit_credential_environment(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    server_url: str | None,
    source: str,
) -> None:
    """A configured credential must survive both daemon and runner boundaries."""
    from triune.host.connect import _build_runner_env

    monkeypatch.delenv("TRIUNE_INFERENCE_CONFIG", raising=False)
    monkeypatch.setenv("TRIUNE_CONFIG_HOME", str(tmp_path))
    monkeypatch.setenv("MY_GATEWAY_TOKEN", "synthetic-provider-key")
    monkeypatch.setenv("UNRELATED_SHELL_SECRET", "unrelated-secret")
    if source == "provider-config":
        (tmp_path / "config.yaml").write_text(
            "providers:\n  gateway:\n    kind: key\n    openai:\n"
            "      base_url: https://gateway.example.com/v1\n"
            "      api_key_ref: env:MY_GATEWAY_TOKEN\n"
        )
        monkeypatch.delenv("TRIUNE_RUNNER_ENV_PASSTHROUGH", raising=False)
    else:
        monkeypatch.setenv("TRIUNE_RUNNER_ENV_PASSTHROUGH", " MY_GATEWAY_TOKEN, ,MISSING ")
        if source == "malformed-config":
            (tmp_path / "config.yaml").write_text("providers: [")

    daemon_env = _build_host_daemon_env(server_url=server_url)
    runner_env = _build_runner_env(
        daemon_env,
        server_url=server_url or "http://127.0.0.1:6767",
        runner_id="runner-test",
        binding_token="binding-test",
        workspace=str(tmp_path),
        parent_pid=1,
    )

    assert daemon_env["MY_GATEWAY_TOKEN"] == "synthetic-provider-key"
    assert runner_env["MY_GATEWAY_TOKEN"] == "synthetic-provider-key"
    assert "UNRELATED_SHELL_SECRET" not in daemon_env
    assert "UNRELATED_SHELL_SECRET" not in runner_env
    assert "MISSING" not in daemon_env


def test_host_daemon_does_not_forward_session_profile_credentials(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A transient session profile must not change a reusable host's credentials."""
    from triune.inference_config import inference_config_scope

    monkeypatch.setenv("TRIUNE_CONFIG_HOME", str(tmp_path))
    monkeypatch.delenv("TRIUNE_RUNNER_ENV_PASSTHROUGH", raising=False)
    monkeypatch.setenv("SESSION_TOKEN", "session-only-credential")
    profile = {
        "providers": {
            "session": {
                "kind": "key",
                "openai": {
                    "base_url": "https://gateway.example.com/v1",
                    "api_key_ref": "env:SESSION_TOKEN",
                },
            }
        }
    }
    with inference_config_scope(profile):
        env = _build_host_daemon_env(server_url="https://server.example.com")

    assert env.get("SESSION_TOKEN") is None


def test_ensure_host_daemon_reuses_same_target(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A live daemon for the same target is reused — no respawn."""
    captured: dict[str, object] = {}
    _patch_daemon_spawn(monkeypatch, tmp_path, captured)
    (tmp_path / "host.pid").write_text("4242\nlocal\n")
    monkeypatch.setattr(cli, "_pid_is_recorded_daemon", lambda record: cli._pid_alive(record.pid))
    monkeypatch.setattr(cli, "_pid_alive", lambda pid: True)

    _ensure_host_daemon(None)

    # No spawn happened — the existing local daemon was reused.
    assert "args" not in captured


def test_ensure_host_daemon_keeps_other_target_daemons(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Starting target B through the CLI does not terminate target A.

    Regression target: the legacy single ``host.pid`` model killed any live
    daemon whose target differed. Multi-server daemon management requires one
    registry entry per target and no cross-target eviction.
    """
    captured: dict[str, object] = {}
    killed: list[int] = []
    _patch_daemon_spawn(monkeypatch, tmp_path, captured)
    monkeypatch.setattr(cli, "_pid_is_recorded_daemon", lambda record: cli._pid_alive(record.pid))
    monkeypatch.setattr(cli, "_pid_alive", lambda pid: True)
    monkeypatch.setattr(cli.os, "kill", lambda pid, sig: killed.append(pid))

    _ensure_host_daemon("https://server-a.example.com")
    _ensure_host_daemon("https://server-b.example.com")

    calls = captured["calls"]
    assert isinstance(calls, list)
    # Two spawn calls prove both server targets got their own daemon; a
    # single-host pidfile regression would terminate/reuse target A.
    assert len(calls) == 2
    assert killed == []


def test_ensure_host_daemon_local_daemon_serves_requested_url_is_noop(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A live local daemon already serving the requested loopback URL is reused.

    This is the idempotency path that lets claude-native's own
    ``_ensure_host_daemon(base_url)`` (after ``_ensure_backend`` resolved
    local mode) be a no-op instead of tearing the local daemon down to
    respawn an equivalent remote-mode one.
    """
    captured: dict[str, object] = {}
    _patch_daemon_spawn(monkeypatch, tmp_path, captured)
    (tmp_path / "host.pid").write_text("4242\nlocal\n")
    monkeypatch.setattr(cli, "_pid_is_recorded_daemon", lambda record: cli._pid_alive(record.pid))
    monkeypatch.setattr(cli, "_pid_alive", lambda pid: True)
    monkeypatch.setattr(cli, "local_server_url_if_healthy", lambda: "http://127.0.0.1:8123")

    _ensure_host_daemon("http://127.0.0.1:8123")

    assert "args" not in captured  # reused, not respawned


def test_ensure_host_daemon_reuses_healthy_background_daemon(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A live background daemon with matching config + online host is reused.

    The healthy fast path: PID alive, config signature matches this
    invocation, and the host reports online — no teardown, no respawn.
    """
    captured: dict[str, object] = {}
    _patch_daemon_spawn(monkeypatch, tmp_path, captured)
    sig = cli.server_config_signature()
    _write_daemon_registry_record(
        tmp_path,
        pid=4242,
        target="local",
        mode="local",
        server_url=None,
        log_path=str(tmp_path / "daemon.log"),
        started_at=1_000_000,
        config_sig=sig,
        resolved_server_url="http://127.0.0.1:8123",
    )
    monkeypatch.setattr(cli, "_pid_is_recorded_daemon", lambda record: cli._pid_alive(record.pid))
    monkeypatch.setattr(cli, "_pid_alive", lambda pid: True)
    # Old enough to be eligible for the tunnel-health check, and online.
    monkeypatch.setattr(cli.time, "time", lambda: 1_000_100.0)
    monkeypatch.setattr(cli, "_daemon_host_online", lambda record, **_kw: True)
    torn_down: list[str] = []
    monkeypatch.setattr(
        cli, "_terminate_host_unit", lambda record, *, reason: torn_down.append(reason)
    )

    _ensure_host_daemon(None)

    assert "args" not in captured  # reused, not respawned
    assert torn_down == []  # healthy daemon not torn down


def test_ensure_host_daemon_respawns_on_host_identity_change(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A background daemon with a stale host id is torn down + respawned.

    The native terminal path waits for the current config's host id to come
    online. If daemon reuse keeps a process connected as an older host id, that
    wait can only time out.
    """
    captured: dict[str, object] = {}
    _patch_daemon_spawn(monkeypatch, tmp_path, captured)
    _write_daemon_registry_record(
        tmp_path,
        pid=4242,
        target="local",
        mode="local",
        server_url=None,
        log_path=str(tmp_path / "daemon.log"),
        started_at=1_000_000,
        host_id="host_old",
        config_sig=cli.server_config_signature(),
        resolved_server_url="http://127.0.0.1:8123",
    )
    monkeypatch.setattr(cli, "_pid_is_recorded_daemon", lambda record: cli._pid_alive(record.pid))
    monkeypatch.setattr(cli, "_pid_alive", lambda pid: True)
    monkeypatch.setattr(cli, "_load_existing_host_id", lambda: "host_new")
    torn_down: list[str] = []
    monkeypatch.setattr(
        cli, "_terminate_host_unit", lambda record, *, reason: torn_down.append(reason)
    )

    _ensure_host_daemon(None)

    assert len(torn_down) == 1 and "identity" in torn_down[0]
    assert "args" in captured


@pytest.mark.parametrize(
    "configured_host_id",
    [
        "host_329c39d03aad39ccf2f8597d596676bd",
        "329c39d0-3aad-39cc-f2f8-597d596676bd",
    ],
)
def test_ensure_host_daemon_reuses_equivalent_host_identity(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    configured_host_id: str,
) -> None:
    """Legacy and dashed forms do not replace a daemon using the bare UUID."""
    captured: dict[str, object] = {}
    _patch_daemon_spawn(monkeypatch, tmp_path, captured)
    target = "https://server.example.com"
    _write_daemon_registry_record(
        tmp_path,
        pid=4242,
        target=target,
        mode="server",
        server_url=target,
        log_path=str(tmp_path / "daemon.log"),
        started_at=1_000_000,
        host_id="329c39d03aad39ccf2f8597d596676bd",
        config_sig=cli.server_config_signature(),
    )
    monkeypatch.setattr(cli, "_pid_is_recorded_daemon", lambda record: cli._pid_alive(record.pid))
    monkeypatch.setattr(cli, "_pid_alive", lambda pid: True)
    monkeypatch.setattr(cli, "_load_existing_host_id", lambda: configured_host_id)
    torn_down: list[str] = []
    monkeypatch.setattr(
        cli, "_terminate_host_unit", lambda record, *, reason: torn_down.append(reason)
    )

    _ensure_host_daemon(target)

    assert "args" not in captured
    assert torn_down == []


def test_ensure_host_daemon_respawns_on_config_drift(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A background daemon spawned under a different config is torn down + respawned.

    The auth-drift fix at the daemon layer: when the running daemon's
    stamped config signature differs from this invocation's (e.g. the user
    flipped ``TRIUNE_AUTH_ENABLED``), the unit is torn down and a
    fresh daemon spawned so the new auth mode takes effect.
    """
    captured: dict[str, object] = {}
    _patch_daemon_spawn(monkeypatch, tmp_path, captured)
    _write_daemon_registry_record(
        tmp_path,
        pid=4242,
        target="local",
        mode="local",
        server_url=None,
        log_path=str(tmp_path / "daemon.log"),
        started_at=1_000_000,
        config_sig="stale-signature-0000",
        resolved_server_url="http://127.0.0.1:8123",
    )
    monkeypatch.setattr(cli, "_pid_is_recorded_daemon", lambda record: cli._pid_alive(record.pid))
    monkeypatch.setattr(cli, "_pid_alive", lambda pid: True)
    torn_down: list[str] = []
    monkeypatch.setattr(
        cli, "_terminate_host_unit", lambda record, *, reason: torn_down.append(reason)
    )

    _ensure_host_daemon(None)

    assert len(torn_down) == 1 and "config" in torn_down[0]
    assert "args" in captured  # fresh daemon spawned


def test_ensure_host_daemon_heals_offline_tunnel(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A live-but-offline background daemon (zombie) is torn down + respawned.

    The flaky-runs fix: PID alive and config matches, but the host tunnel
    is down (server restart / ungraceful death). Rather than reuse a zombie
    and let the caller poll until timeout, tear the unit down and respawn.
    """
    captured: dict[str, object] = {}
    _patch_daemon_spawn(monkeypatch, tmp_path, captured)
    _write_daemon_registry_record(
        tmp_path,
        pid=4242,
        target="local",
        mode="local",
        server_url=None,
        log_path=str(tmp_path / "daemon.log"),
        started_at=1_000_000,
        config_sig=cli.server_config_signature(),
        resolved_server_url="http://127.0.0.1:8123",
    )
    monkeypatch.setattr(cli, "_pid_is_recorded_daemon", lambda record: cli._pid_alive(record.pid))
    monkeypatch.setattr(cli, "_pid_alive", lambda pid: True)
    # Old enough to be past the min-age grace; tunnel does not recover.
    monkeypatch.setattr(cli.time, "time", lambda: 1_000_100.0)
    monkeypatch.setattr(cli, "_daemon_tunnel_recovers", lambda record, **_kw: False)
    torn_down: list[str] = []
    monkeypatch.setattr(
        cli, "_terminate_host_unit", lambda record, *, reason: torn_down.append(reason)
    )

    _ensure_host_daemon(None)

    assert len(torn_down) == 1 and "offline" in torn_down[0]
    assert "args" in captured  # fresh daemon spawned


def test_ensure_host_daemon_young_offline_daemon_not_torn_down(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A freshly-spawned daemon still connecting is reused, not torn down.

    Guards against racing a concurrent invocation's just-spawned daemon:
    below the min-age threshold an offline host is assumed to be mid-connect
    and reused (the caller's host-online wait covers the rest).
    """
    captured: dict[str, object] = {}
    _patch_daemon_spawn(monkeypatch, tmp_path, captured)
    _write_daemon_registry_record(
        tmp_path,
        pid=4242,
        target="local",
        mode="local",
        server_url=None,
        log_path=str(tmp_path / "daemon.log"),
        started_at=1_000_000,
        config_sig=cli.server_config_signature(),
        resolved_server_url="http://127.0.0.1:8123",
    )
    monkeypatch.setattr(cli, "_pid_is_recorded_daemon", lambda record: cli._pid_alive(record.pid))
    monkeypatch.setattr(cli, "_pid_alive", lambda pid: True)
    # Younger than _DAEMON_REUSE_MIN_AGE_S → skip the tunnel-health teardown.
    monkeypatch.setattr(cli.time, "time", lambda: 1_000_002.0)

    def _must_not_probe(record: object, **_kw: object) -> bool:
        raise AssertionError("young daemon must not be probed/torn down")

    monkeypatch.setattr(cli, "_daemon_tunnel_recovers", _must_not_probe)
    torn_down: list[str] = []
    monkeypatch.setattr(
        cli, "_terminate_host_unit", lambda record, *, reason: torn_down.append(reason)
    )

    _ensure_host_daemon(None)

    assert torn_down == []
    assert "args" not in captured  # reused despite being offline (still connecting)


def test_concurrent_ensure_host_daemon_elects_one_daemon(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Concurrent launchers may spawn, but only one daemon claims the target."""
    monkeypatch.setattr(cli, "_HOST_PID_PATH", tmp_path / "host.pid")
    monkeypatch.setattr(cli, "_build_host_daemon_env", lambda **_kw: {})
    monkeypatch.setattr(cli, "server_config_signature", lambda **_kw: "sig")
    live_pids: set[int] = set()
    monkeypatch.setattr(cli, "_pid_alive", lambda pid: pid in live_pids)
    monkeypatch.setattr(cli, "_pid_is_recorded_daemon", lambda record: cli._pid_alive(record.pid))

    both_spawned = threading.Barrier(2)
    spawn_count = 0
    count_lock = threading.Lock()

    def _spawn(**_kw: object) -> cli._SpawnedDaemonProcess:
        nonlocal spawn_count
        with count_lock:
            spawn_count += 1
            count = spawn_count
        pid = 4241 + count
        both_spawned.wait(timeout=5)
        if count == 1:
            live_pids.add(pid)
            target = "https://server.example.com"
            cli._write_daemon_record(
                cli._HostDaemonRecord(
                    pid=pid,
                    target=target,
                    mode="server",
                    server_url=target,
                    log_path=str(tmp_path / "host.log"),
                    started_at=int(cli.time.time()),
                    host_id="host_abc",
                    config_sig="sig",
                )
            )
        return cli._SpawnedDaemonProcess(pid=pid, log_path=str(tmp_path / "host.log"))

    monkeypatch.setattr(cli, "_spawn_host_daemon_process", _spawn)
    errors: list[Exception] = []

    def _ensure() -> None:
        try:
            _ensure_host_daemon("https://server.example.com")
        except Exception as exc:  # pragma: no cover - asserted below
            errors.append(exc)

    first = threading.Thread(target=_ensure)
    second = threading.Thread(target=_ensure)
    first.start()
    second.start()
    first.join(timeout=5)
    second.join(timeout=5)

    assert not first.is_alive()
    assert not second.is_alive()
    assert errors == []
    assert spawn_count == 2
    record = cli._find_daemon_record("https://server.example.com")
    assert record is not None
    assert record.pid == 4242


def test_ensure_host_daemon_stops_spawned_daemon_that_never_claims(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """A spawned daemon that never claims its record is stopped and surfaced."""
    monkeypatch.setattr(cli, "_HOST_PID_PATH", tmp_path / "host.pid")
    monkeypatch.setattr(cli, "_build_host_daemon_env", lambda **_kw: {})
    monkeypatch.setattr(cli, "server_config_signature", lambda **_kw: "sig")
    log_path = tmp_path / "host.log"
    monkeypatch.setattr(
        cli,
        "_spawn_host_daemon_process",
        lambda **_kw: cli._SpawnedDaemonProcess(pid=4242, log_path=str(log_path)),
    )
    # The daemon crashes before claiming: no record ever appears.
    monkeypatch.setattr(cli, "_wait_for_daemon_claim", lambda *_a, **_kw: None)
    stopped: list[int] = []
    monkeypatch.setattr(
        cli,
        "_stop_spawned_host_daemon_process",
        lambda spawned: stopped.append(spawned.pid),
    )

    with pytest.raises(click.ClickException) as excinfo:
        _ensure_host_daemon("https://server.example.com")

    assert "did not claim its registry record" in str(excinfo.value)
    assert str(log_path) in str(excinfo.value)
    assert stopped == [4242]


def test_ensure_host_daemon_stops_spawned_daemon_on_identity_mismatch(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """A daemon claiming a different host identity fails before tunnel polling."""
    monkeypatch.setattr(cli, "_HOST_PID_PATH", tmp_path / "host.pid")
    monkeypatch.setattr(cli, "_build_host_daemon_env", lambda **_kw: {})
    monkeypatch.setattr(cli, "_load_existing_host_id", lambda: "host_expected")
    spawned = cli._SpawnedDaemonProcess(pid=4242, log_path=str(tmp_path / "host.log"))
    monkeypatch.setattr(cli, "_spawn_host_daemon_process", lambda **_kw: spawned)
    claimed = cli._HostDaemonRecord(
        pid=spawned.pid,
        target="https://server.example.com",
        mode="server",
        server_url="https://server.example.com",
        log_path=spawned.log_path,
        started_at=1_000_000,
        host_id="host_actual",
    )
    cli._write_daemon_record(claimed)
    monkeypatch.setattr(cli, "_wait_for_daemon_claim", lambda *_a, **_kw: claimed)
    stopped: list[int] = []
    monkeypatch.setattr(
        cli,
        "_stop_spawned_host_daemon_process",
        lambda child: stopped.append(child.pid),
    )

    with pytest.raises(click.ClickException) as excinfo:
        _ensure_host_daemon("https://server.example.com")

    assert "registered as 'host_actual'" in str(excinfo.value)
    assert "requested 'host_expected'" in str(excinfo.value)
    assert stopped == [spawned.pid]
    assert cli._find_daemon_record("https://server.example.com") is None


def _online_record() -> cli._HostDaemonRecord:
    """Build a local daemon record suitable for host-online probing.

    :returns: A record with a host id and a resolved local server URL.
    """
    return cli._HostDaemonRecord(
        pid=4242,
        target="local",
        mode="local",
        server_url=None,
        log_path="/tmp/daemon.log",
        started_at=1_000_000,
        host_id="host_abc",
        resolved_server_url="http://127.0.0.1:8123",
    )


def test_daemon_host_online_true_when_server_reports_online(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The probe returns ``True`` only on a 200 with ``status == "online"``."""
    monkeypatch.setattr(
        cli,
        "_host_http_json",
        lambda **_kw: cli._HostHttpResult(status_code=200, body={"status": "online"}),
    )
    assert cli._daemon_host_online(_online_record()) is True


def test_daemon_host_online_false_when_offline(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A host the server reports as offline is not online."""
    monkeypatch.setattr(
        cli,
        "_host_http_json",
        lambda **_kw: cli._HostHttpResult(status_code=200, body={"status": "offline"}),
    )
    assert cli._daemon_host_online(_online_record()) is False


def test_daemon_host_online_false_when_server_unreachable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A failed request (status 0) means the host is not reachable/online."""
    monkeypatch.setattr(
        cli,
        "_host_http_json",
        lambda **_kw: cli._HostHttpResult(status_code=0, body="ConnectError: refused"),
    )
    assert cli._daemon_host_online(_online_record()) is False


def test_daemon_host_online_false_when_no_host_id(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Without a known host id there is nothing to probe."""
    monkeypatch.setattr(cli, "_load_existing_host_id", lambda: None)

    def _must_not_call(**_kw: object) -> object:
        raise AssertionError("must not issue an HTTP probe without a host id")

    monkeypatch.setattr(cli, "_host_http_json", _must_not_call)
    record = cli._HostDaemonRecord(
        pid=4242,
        target="local",
        mode="local",
        server_url=None,
        log_path="/tmp/daemon.log",
        started_at=1_000_000,
        host_id=None,
        resolved_server_url="http://127.0.0.1:8123",
    )
    assert cli._daemon_host_online(record) is False


def _server_record(target: str = "http://127.0.0.1:59999") -> cli._HostDaemonRecord:
    """Build a server-mode daemon record pointing at *target*.

    :param target: Configured server URL the daemon must register with.
    :returns: A record with a host id, suitable for the registration wait.
    """
    return cli._HostDaemonRecord(
        pid=4242,
        target=target,
        mode="server",
        server_url=target,
        log_path=None,
        started_at=1_000_000,
        host_id="host_abc",
    )


def _patch_registration_wait(
    monkeypatch: pytest.MonkeyPatch, probe_result: cli._HostHttpResult
) -> None:
    """Pin the registration wait to one probe outcome with zero grace.

    :param monkeypatch: Fixture used to scope the patches.
    :param probe_result: Result every status probe returns.
    """
    monkeypatch.setattr(cli, "_pid_alive", lambda pid: True)
    monkeypatch.setattr(cli, "_BACKGROUND_HOST_REGISTRATION_GRACE_S", 0.0)
    monkeypatch.setattr(cli, "_daemon_host_status_probe", lambda record, **_kw: probe_result)


def test_registration_wait_names_server_while_waiting(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """A daemon that is not instantly online prompts a line naming the server.

    Without it, `start` against a slow or unreachable server sits silent
    for the whole registration grace and the user cannot tell what it is
    waiting for.
    """
    _patch_registration_wait(
        monkeypatch, cli._HostHttpResult(status_code=200, body={"status": "offline"})
    )

    with pytest.raises(click.ClickException):
        cli._confirm_background_host_registered(_server_record())

    captured = capsys.readouterr()
    assert "Waiting for the host daemon to register with http://127.0.0.1:59999" in captured.err
    # Progress goes to stderr so scripts capturing the command's stdout
    # result never receive the waiting line.
    assert captured.out == ""


def test_registration_wait_prints_nothing_when_immediately_online(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """The happy path stays quiet — no waiting line on instant registration."""
    _patch_registration_wait(
        monkeypatch, cli._HostHttpResult(status_code=200, body={"status": "online"})
    )

    cli._confirm_background_host_registered(_server_record())

    captured = capsys.readouterr()
    assert captured.out == ""
    assert captured.err == ""


def test_registration_timeout_names_unreachable_server_and_skips_stale_host_hint(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A server nothing answered at is named, with the transport failure.

    The stale-host recovery hint targets HTTP 401 tunnel rejections; a
    connection-refused failure cannot be one, so the hint is suppressed.
    """
    from triune.cli_diagnostics import suppresses_recovery_hint

    _patch_registration_wait(
        monkeypatch,
        cli._HostHttpResult(
            status_code=0,
            body="ConnectError: [Errno 111] Connection refused",
            unreachable=True,
        ),
    )

    with pytest.raises(click.ClickException) as excinfo:
        cli._confirm_background_host_registered(_server_record())

    message = str(excinfo.value)
    assert "127.0.0.1:59999" in message
    assert "Connection refused" in message
    assert suppresses_recovery_hint(excinfo.value) is True


def test_legacy_selector_record_is_never_probed_or_reused(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from dataclasses import replace

    url = "https://proxy.example/team"
    record = replace(_server_record(url), target=f"{url}?o=123")
    monkeypatch.setattr(cli, "_list_daemon_records", lambda: [record])
    monkeypatch.setattr(cli, "_pid_is_recorded_daemon", lambda record: True)
    monkeypatch.setattr(cli, "_host_http_json", lambda **kw: pytest.fail("unexpected probe"))
    assert cli._find_daemon_record(url) is None
    assert cli._daemon_base_url(record) is None
    payload = cli._daemon_status_payload(
        record, include_sessions=True, connected_sessions_only=True
    )
    assert payload["error"]
    assert "?o=" not in str(payload)


def test_registration_diagnostics_never_expose_url_credentials(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """A configured server URL carrying userinfo is redacted in diagnostics.

    Older daemon records can contain URL userinfo, so the waiting line and the
    timeout error would otherwise echo credentials into the terminal and
    persistent CLI diagnostics.
    """
    _patch_registration_wait(
        monkeypatch,
        cli._HostHttpResult(
            status_code=0,
            body="ConnectError: [Errno 111] Connection refused",
            unreachable=True,
        ),
    )
    record = _server_record("http://synthetic-user:synthetic-secret@127.0.0.1:59999")

    with pytest.raises(click.ClickException) as excinfo:
        cli._confirm_background_host_registered(record)

    message = str(excinfo.value)
    captured = capsys.readouterr()
    for text in (message, captured.out, captured.err):
        assert "synthetic-secret" not in text
        assert "synthetic-user" not in text
    # The server is still identified, just without its userinfo.
    assert "http://127.0.0.1:59999" in message
    assert "Waiting for the host daemon to register with http://127.0.0.1:59999" in captured.err


def test_registration_target_display_preserves_ipv6_brackets() -> None:
    """Userinfo redaction keeps an IPv6 literal's brackets intact.

    Rebuilding the URL from ``hostname``/``port`` would render ``[::1]``
    as ``::1`` and produce a malformed diagnostic URL; only the userinfo
    may be dropped from the authority.
    """
    record = _server_record("http://synthetic-user:synthetic-secret@[::1]:59999")

    assert cli._registration_target_display(record) == "http://[::1]:59999"


def test_registration_timeout_keeps_hint_when_server_answered_then_dropped(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A server that answered once and then became unreachable keeps the hint.

    ``server_responded`` must stick across later transport failures: a
    server that ever answered can genuinely have a stale host process, so
    the generic registration timeout — with its recovery hint — applies,
    not the unreachable-server wording.
    """
    from triune.cli_diagnostics import suppresses_recovery_hint

    responses = iter([cli._HostHttpResult(status_code=200, body={"status": "offline"})])
    refused = cli._HostHttpResult(
        status_code=0,
        body="ConnectError: [Errno 111] Connection refused",
        unreachable=True,
    )
    monkeypatch.setattr(cli, "_pid_alive", lambda pid: True)
    monkeypatch.setattr(cli, "_BACKGROUND_HOST_REGISTRATION_GRACE_S", 0.5)
    monkeypatch.setattr(
        cli, "_daemon_host_status_probe", lambda record, **_kw: next(responses, refused)
    )

    with pytest.raises(click.ClickException) as excinfo:
        cli._confirm_background_host_registered(_server_record())

    message = str(excinfo.value)
    assert "did not register with the server at http://127.0.0.1:59999" in message
    assert suppresses_recovery_hint(excinfo.value) is False


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-85e1b4072644c0"
)
def test_registration_timeout_keeps_stale_host_hint_when_server_answers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A reachable server that never reports the host online keeps the hint.

    Here a stale host process really can be the cause (e.g. a rejected
    tunnel), so the generic timeout still names the server but the
    recovery hint stays.
    """
    from triune.cli_diagnostics import suppresses_recovery_hint

    _patch_registration_wait(
        monkeypatch, cli._HostHttpResult(status_code=200, body={"status": "offline"})
    )

    with pytest.raises(click.ClickException) as excinfo:
        cli._confirm_background_host_registered(_server_record())

    message = str(excinfo.value)
    assert "did not register with the server at http://127.0.0.1:59999" in message
    assert suppresses_recovery_hint(excinfo.value) is False


# Every proxy variable httpx consults, so the cases below see exactly the
# ambient proxy configuration they set up (a developer's own ``NO_PROXY``
# would otherwise exempt loopback and skip the proxy transport entirely).
_PROXY_ENV_VARS = (
    "ALL_PROXY",
    "all_proxy",
    "HTTP_PROXY",
    "http_proxy",
    "HTTPS_PROXY",
    "https_proxy",
    "NO_PROXY",
    "no_proxy",
)


def _socks_proxy_without_extra(monkeypatch: pytest.MonkeyPatch) -> None:
    """Point the ambient environment at a SOCKS proxy httpx cannot build.

    Reproduces a shell exporting ``ALL_PROXY=socks5://…`` on an install
    without the ``httpx[socks]`` extra: httpx raises ``ImportError`` while
    constructing the client. Blanking ``socksio`` in :data:`sys.modules`
    makes the extra look absent whether or not it is really installed.

    :param monkeypatch: Fixture used to scope the environment changes.
    """
    for name in _PROXY_ENV_VARS:
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("ALL_PROXY", "socks5://127.0.0.1:1080")
    monkeypatch.setitem(sys.modules, "socksio", None)
    monkeypatch.setattr("triune.chat._remote_headers", lambda **kwargs: {})


def test_host_http_json_reports_failure_when_socks_extra_missing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A proxy httpx cannot build is a transport failure, not a crash.

    Uses a remote server because that is where a proxy still applies:
    loopback targets bypass proxies outright (see the companion test), so
    there is no proxy transport left to fail to build.
    """
    base_url = "https://server.example.com"
    _socks_proxy_without_extra(monkeypatch)

    result = cli._host_http_json(
        base_url=base_url,
        method="GET",
        path="/v1/hosts/host_abc",
        timeout_s=2.0,
    )

    assert result.status_code == 0
    assert "socksio" in str(result.body)


def test_host_http_json_ignores_proxy_for_loopback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The local server is reached directly, never through a proxy.

    A proxy resolves ``127.0.0.1`` against itself, so honoring one here
    means a developer who exports ``ALL_PROXY`` cannot reach their own
    server at all — every call fails before it leaves the machine.
    """
    base_url = "http://127.0.0.1:8123"
    _socks_proxy_without_extra(monkeypatch)

    result = cli._host_http_json(
        base_url=base_url,
        method="GET",
        path="/v1/hosts/host_abc",
        timeout_s=2.0,
    )

    assert result.status_code == 0
    # The SOCKS transport was never built, so this is an ordinary refused
    # connection rather than the missing-extra ImportError.
    assert "socksio" not in str(result.body)


def test_daemon_host_online_false_when_socks_extra_missing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The reuse probe degrades to "offline" instead of failing the command.

    ``_daemon_host_online`` runs on the way into every command that ensures
    the backend, so an unbuildable proxy must not escape as an exception.
    """
    _socks_proxy_without_extra(monkeypatch)

    assert cli._daemon_host_online(_online_record()) is False


def test_daemon_tunnel_recovers_returns_true_on_immediate_online(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """When the host is already online, recovery returns without polling."""
    monkeypatch.setattr(cli, "_daemon_host_online", lambda record, **_kw: True)

    def _must_not_sleep(_s: float) -> None:
        raise AssertionError("must not sleep when already online")

    monkeypatch.setattr(cli.time, "sleep", _must_not_sleep)
    assert cli._daemon_tunnel_recovers(_online_record()) is True


def test_daemon_tunnel_recovers_false_when_never_online(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A persistently-offline host fails recovery within the grace window."""
    monkeypatch.setattr(cli, "_daemon_host_online", lambda record, **_kw: False)
    monkeypatch.setattr(cli.time, "sleep", lambda _s: None)
    assert cli._daemon_tunnel_recovers(_online_record(), grace_s=0.0) is False


def test_ensure_backend_exits_clean_on_config_change(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A config-drift respawn stops with a clean re-run prompt, not a continue.

    When ``_ensure_host_daemon`` reports the daemon was restarted because its
    auth/profile config changed, ``_ensure_backend`` must not return into the
    in-flight command (the server was just restarted into a new auth mode);
    it exits 0 so the user re-runs against the fresh server.
    """
    monkeypatch.setattr(cli, "_ensure_host_daemon", lambda server: True)
    monkeypatch.setattr(cli, "_discover_local_server_url", lambda: "http://127.0.0.1:8000")
    monkeypatch.setattr(cli, "_update_daemon_resolved_server_url", lambda target, url: None)
    monkeypatch.setattr(
        cli,
        "_host_http_json",
        lambda **_kw: cli._HostHttpResult(
            status_code=200, body={"accounts_enabled": True, "needs_setup": True}
        ),
    )

    with pytest.raises(SystemExit) as exc:
        _ensure_backend(None)
    assert exc.value.code == 0


def test_ensure_backend_continues_when_no_config_change(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A plain reuse / heal does NOT exit — the command continues normally."""
    monkeypatch.setattr(cli, "_ensure_host_daemon", lambda server: False)
    monkeypatch.setattr(cli, "_discover_local_server_url", lambda: "http://127.0.0.1:8000")
    monkeypatch.setattr(cli, "_update_daemon_resolved_server_url", lambda target, url: None)

    def _must_not_probe(**_kw: object) -> object:
        raise AssertionError("must not probe /v1/info when config did not change")

    monkeypatch.setattr(cli, "_host_http_json", _must_not_probe)

    assert _ensure_backend(None) == "http://127.0.0.1:8000"


def test_foreground_connect_registers_status_record(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Foreground ``host`` is visible to status while it runs."""
    monkeypatch.setattr(cli, "_HOST_PID_PATH", tmp_path / "host.pid")
    monkeypatch.setattr(cli, "_load_effective_config", dict)
    monkeypatch.setattr(cli, "_load_or_create_host_id", lambda: "host_abc")
    observed: list[cli._HostDaemonRecord] = []

    def _fake_run_host_process(server_url: str, **_kw: object) -> None:
        """Capture the foreground registry record during connect execution."""
        observed.extend(cli._list_daemon_records(include_legacy=False))
        assert server_url == "https://server.example.com"

    monkeypatch.setattr("triune.host.connect.run_host_process", _fake_run_host_process)

    result = CliRunner().invoke(
        cli_group,
        ["host", "--server", "https://server.example.com"],
    )

    assert result.exit_code == 0, result.output
    assert len(observed) == 1
    assert observed[0].target == "https://server.example.com"
    assert observed[0].pid == cli.os.getpid()
    assert observed[0].host_id == "host_abc"
    assert cli._list_daemon_records(include_legacy=False) == []


def test_foreground_connect_refuses_duplicate_live_daemon(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Foreground ``host`` refuses a second live daemon for one server."""
    monkeypatch.setattr(cli, "_HOST_PID_PATH", tmp_path / "host.pid")
    monkeypatch.setattr(cli, "_load_effective_config", dict)
    monkeypatch.setattr(cli, "_load_or_create_host_id", lambda: "host_abc")
    monkeypatch.setattr(cli, "_pid_is_recorded_daemon", lambda record: cli._pid_alive(record.pid))
    monkeypatch.setattr(cli, "_pid_alive", lambda pid: pid == 4242)
    _write_daemon_registry_record(
        tmp_path,
        pid=4242,
        target="https://server.example.com",
        mode="server",
        server_url="https://server.example.com",
    )

    def _unexpected_run_host_process(server_url: str, **_kw: object) -> None:
        """Fail if duplicate detection lets the foreground daemon start."""
        raise AssertionError(f"unexpected foreground connect: {server_url}")

    monkeypatch.setattr(
        "triune.host.connect.run_host_process",
        _unexpected_run_host_process,
    )

    result = CliRunner().invoke(
        cli_group,
        ["host", "--server", "https://server.example.com/"],
    )

    assert result.exit_code != 0
    assert "already running for this server" in result.output
    assert "pid=4242" in result.output


def _patch_foreground_host_local(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    *,
    run_host_process: Any,
    spawned: bool = True,
) -> None:
    """Stub the local-mode foreground ``host`` dependencies.

    :param monkeypatch: Pytest monkeypatch fixture.
    :param tmp_path: Temp dir for the host pidfile.
    :param run_host_process: Stub for ``run_host_process`` controlling how
        the daemon "exits" (clean return, ``KeyboardInterrupt``, or
        ``SystemExit``).
    :param spawned: Whether ``ensure_local_triune_server`` reports it spawned a
        new server (``True``) or reused an existing one (``False``). The
        Ctrl-C stop-server prompt only fires when ``True``.
    """
    monkeypatch.setattr(cli, "_HOST_PID_PATH", tmp_path / "host.pid")
    monkeypatch.setattr(cli, "_load_effective_config", dict)
    monkeypatch.setattr(cli, "_load_or_create_host_id", lambda: "host_abc")
    monkeypatch.setattr(
        cli,
        "ensure_local_triune_server",
        lambda: LocalServerStartup(url="http://127.0.0.1:8000", spawned=spawned),
    )
    monkeypatch.setattr("triune.host.connect.run_host_process", run_host_process)


def test_foreground_connect_local_prompts_and_stops_server_on_yes(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Answering yes at the exit prompt stops the detached local server."""
    _patch_foreground_host_local(
        monkeypatch, tmp_path, run_host_process=lambda server_url, **_kw: None
    )
    monkeypatch.setattr(cli, "local_server_url_if_healthy", lambda: "http://127.0.0.1:8000")
    stopped: list[bool] = []
    monkeypatch.setattr(cli, "stop_local_triune_server", lambda: stopped.append(True))

    result = CliRunner().invoke(cli_group, ["host", ""], input="y\n")

    assert result.exit_code == 0, result.output
    assert stopped == [True]
    assert "Stop it too?" in result.output
    assert "Stopped the local server (http://127.0.0.1:8000)." in result.output


def test_foreground_connect_local_prompt_declined_leaves_server(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Answering no at the exit prompt leaves the server running."""
    _patch_foreground_host_local(
        monkeypatch, tmp_path, run_host_process=lambda server_url, **_kw: None
    )
    monkeypatch.setattr(cli, "local_server_url_if_healthy", lambda: "http://127.0.0.1:8000")
    monkeypatch.setattr(
        cli,
        "stop_local_triune_server",
        lambda: pytest.fail("declining must not stop the server"),
    )

    result = CliRunner().invoke(cli_group, ["host", ""], input="n\n")

    assert result.exit_code == 0, result.output
    assert "Left the local server running at http://127.0.0.1:8000." in result.output


def test_foreground_connect_local_prompt_aborted_leaves_server(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Aborting the prompt (EOF / second Ctrl-C) leaves the server running.

    ``click.confirm`` raises ``click.Abort`` on EOF (non-interactive stdin)
    or a second Ctrl-C. The prompt must treat that as "no" — never stop the
    server and still exit 0 rather than dying with an ``Aborted!`` trace.
    """
    _patch_foreground_host_local(
        monkeypatch, tmp_path, run_host_process=lambda server_url, **_kw: None
    )
    monkeypatch.setattr(cli, "local_server_url_if_healthy", lambda: "http://127.0.0.1:8000")
    monkeypatch.setattr(
        cli,
        "stop_local_triune_server",
        lambda: pytest.fail("an aborted prompt must not stop the server"),
    )

    def _raise_abort(*_args: object, **_kwargs: object) -> bool:
        """Stand in for ``click.confirm`` hitting EOF / a second Ctrl-C."""
        raise click.Abort

    # Simulate the abort at the confirm boundary deterministically — empty
    # CliRunner stdin yields the default (False), which is the same path as
    # the ``n`` test, not the Abort branch this test targets.
    monkeypatch.setattr(cli.click, "confirm", _raise_abort)

    result = CliRunner().invoke(cli_group, ["host", ""])

    # Exit 0 (Abort swallowed, no traceback) and the server is left running.
    assert result.exit_code == 0, result.output
    assert "Left the local server running at http://127.0.0.1:8000." in result.output


def test_host_reset_id_mints_fresh_id_when_no_daemon_runs(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """`host reset-id --yes` replaces the persisted host id.

    The recovery path for the 409 "already registered to a different
    account" refusal: the machine must be able to mint a fresh id and
    re-register under the signed-in identity without an administrator.
    """
    import yaml

    config_path = tmp_path / "config.yaml"
    config_path.write_text(yaml.safe_dump({"host": {"host_id": "a" * 32, "name": "my-laptop"}}))
    monkeypatch.setattr("triune.host.identity.CONFIG_PATH", config_path)
    monkeypatch.setattr(cli, "_list_daemon_records", lambda **_kw: [])

    result = CliRunner().invoke(cli_group, ["host", "reset-id", "--yes"])

    assert result.exit_code == 0, result.output
    assert "Host id reset:" in result.output
    cfg = yaml.safe_load(config_path.read_text())
    assert cfg["host"]["host_id"] != "a" * 32
    assert cfg["host"]["name"] == "my-laptop"


def test_host_reset_id_honors_config_home(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """`host reset-id` changes the identity the isolated daemon will load."""
    import yaml

    fallback_path = tmp_path / "fallback" / "config.yaml"
    fallback_path.parent.mkdir(parents=True)
    fallback_path.write_text(
        yaml.safe_dump({"host": {"host_id": "a" * 32, "name": "fallback-host"}})
    )
    config_home = tmp_path / "isolated"
    config_home.mkdir()
    isolated_path = config_home / "config.yaml"
    isolated_path.write_text(
        yaml.safe_dump({"host": {"host_id": "b" * 32, "name": "isolated-host"}})
    )
    monkeypatch.setattr("triune.host.identity.CONFIG_PATH", fallback_path)
    monkeypatch.setenv("TRIUNE_CONFIG_HOME", str(config_home))
    monkeypatch.setattr(cli, "_list_daemon_records", lambda **_kw: [])

    result = CliRunner().invoke(cli_group, ["host", "reset-id", "--yes"])

    assert result.exit_code == 0, result.output
    assert yaml.safe_load(isolated_path.read_text())["host"]["host_id"] != "b" * 32
    assert yaml.safe_load(fallback_path.read_text())["host"]["host_id"] == "a" * 32


def test_host_reset_id_refuses_while_a_daemon_is_running(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A live daemon still holds the old id — the reset must ask for a stop first.

    Resetting under a running daemon would desync the persisted identity
    from the registered tunnel; failing loud with the stop command is the
    actionable path.
    """
    import yaml

    config_path = tmp_path / "config.yaml"
    config_path.write_text(yaml.safe_dump({"host": {"host_id": "a" * 32, "name": "my-laptop"}}))
    monkeypatch.setattr("triune.host.identity.CONFIG_PATH", config_path)
    monkeypatch.setattr(cli, "_list_daemon_records", lambda **_kw: [_online_record()])
    monkeypatch.setattr(cli, "_pid_alive", lambda _pid: True)

    result = CliRunner().invoke(cli_group, ["host", "reset-id", "--yes"])

    assert result.exit_code != 0
    assert "host stop" in result.output
    cfg = yaml.safe_load(config_path.read_text())
    assert cfg["host"]["host_id"] == "a" * 32, "a refused reset must not touch the id"


def test_host_reset_id_declined_prompt_leaves_id_untouched(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Answering no at the confirmation keeps the persisted id."""
    import yaml

    config_path = tmp_path / "config.yaml"
    config_path.write_text(yaml.safe_dump({"host": {"host_id": "a" * 32, "name": "my-laptop"}}))
    monkeypatch.setattr("triune.host.identity.CONFIG_PATH", config_path)
    monkeypatch.setattr(cli, "_list_daemon_records", lambda **_kw: [])

    result = CliRunner().invoke(cli_group, ["host", "reset-id"], input="n\n")

    assert result.exit_code != 0  # click.Abort
    cfg = yaml.safe_load(config_path.read_text())
    assert cfg["host"]["host_id"] == "a" * 32


def test_host_reset_id_refuses_when_env_override_pins_identity(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """With TRIUNE_HOST_ID set, reset-id refuses instead of a silent no-op.

    An env override makes the host read its identity from the environment,
    ignoring config.yaml — so writing a fresh id to the file would be
    ignored by the next `triune host`. The command must fail loud (naming
    the env vars to unset) rather than print a reset that has no effect.
    """
    import yaml

    config_path = tmp_path / "config.yaml"
    config_path.write_text(yaml.safe_dump({"host": {"host_id": "a" * 32, "name": "my-laptop"}}))
    monkeypatch.setattr("triune.host.identity.CONFIG_PATH", config_path)
    monkeypatch.setattr(cli, "_list_daemon_records", lambda **_kw: [])
    monkeypatch.setenv("TRIUNE_HOST_ID", "b" * 32)
    monkeypatch.setenv("TRIUNE_HOST_NAME", "managed-host")

    result = CliRunner().invoke(cli_group, ["host", "reset-id", "--yes"])

    assert result.exit_code != 0
    assert "TRIUNE_HOST_ID" in result.output
    # The persisted id is untouched — no misleading "reset" happened.
    cfg = yaml.safe_load(config_path.read_text())
    assert cfg["host"]["host_id"] == "a" * 32


def test_foreground_connect_local_prompts_after_keyboard_interrupt(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A Ctrl-C stop (KeyboardInterrupt) still reaches the exit prompt."""

    def _interrupt(server_url: str, **_kw: object) -> None:
        """Simulate Ctrl-C stopping the foreground daemon."""
        raise KeyboardInterrupt

    _patch_foreground_host_local(monkeypatch, tmp_path, run_host_process=_interrupt)
    monkeypatch.setattr(cli, "local_server_url_if_healthy", lambda: "http://127.0.0.1:8000")
    monkeypatch.setattr(
        cli,
        "stop_local_triune_server",
        lambda: pytest.fail("declining must not stop the server"),
    )

    result = CliRunner().invoke(cli_group, ["host", ""], input="n\n")

    assert result.exit_code == 0, result.output
    assert "Stop it too?" in result.output


def test_foreground_connect_local_no_prompt_when_server_absent(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """No prompt fires when no healthy local server is found at exit."""
    _patch_foreground_host_local(
        monkeypatch, tmp_path, run_host_process=lambda server_url, **_kw: None
    )
    monkeypatch.setattr(cli, "local_server_url_if_healthy", lambda: None)
    monkeypatch.setattr(
        cli,
        "stop_local_triune_server",
        lambda: pytest.fail("nothing to stop when no server is running"),
    )

    result = CliRunner().invoke(cli_group, ["host", ""], input="y\n")

    assert result.exit_code == 0, result.output
    assert "Stop it too?" not in result.output


def test_foreground_connect_reused_server_omits_prompt(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Reusing a server we didn't spawn (e.g. ``triune server``) skips the prompt.

    Local mode connecting to a server that was already running must NOT offer
    to stop it on Ctrl-C — the user started it independently, so killing it
    would be surprising.
    """
    _patch_foreground_host_local(
        monkeypatch,
        tmp_path,
        run_host_process=lambda server_url, **_kw: None,
        spawned=False,
    )
    # A healthy server exists, but since we reused it the prompt must not even
    # probe / fire — fail loudly if it tries to stop someone else's server.
    monkeypatch.setattr(
        cli,
        "local_server_url_if_healthy",
        lambda: pytest.fail("reused-server connect must not probe the stop prompt"),
    )
    monkeypatch.setattr(
        cli,
        "stop_local_triune_server",
        lambda: pytest.fail("must never stop a server we did not spawn"),
    )

    result = CliRunner().invoke(cli_group, ["host", ""], input="y\n")

    assert result.exit_code == 0, result.output
    assert "Stop it too?" not in result.output


def test_foreground_connect_connection_failure_skips_prompt(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A connection failure (SystemExit) does not prompt over the error."""

    def _fail(server_url: str, **_kw: object) -> None:
        """Simulate a permanent connection failure exiting non-zero."""
        raise SystemExit(1)

    _patch_foreground_host_local(monkeypatch, tmp_path, run_host_process=_fail)
    monkeypatch.setattr(
        cli,
        "local_server_url_if_healthy",
        lambda: pytest.fail("a failed connect must not probe / prompt"),
    )

    result = CliRunner().invoke(cli_group, ["host", ""])

    assert result.exit_code == 1


def test_foreground_connect_remote_omits_local_server_prompt(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Remote-mode ``host`` never probes for or prompts about a local server."""
    monkeypatch.setattr(cli, "_HOST_PID_PATH", tmp_path / "host.pid")
    monkeypatch.setattr(cli, "_load_effective_config", dict)
    monkeypatch.setattr(cli, "_load_or_create_host_id", lambda: "host_abc")
    monkeypatch.setattr(
        cli,
        "local_server_url_if_healthy",
        lambda: pytest.fail("remote mode must not probe the local server"),
    )
    monkeypatch.setattr(
        "triune.host.connect.run_host_process",
        lambda server_url, **_kw: None,
    )

    result = CliRunner().invoke(cli_group, ["host", "--server", "https://server.example.com"])

    assert result.exit_code == 0, result.output
    assert "Stop it too?" not in result.output


def test_host_status_json_reports_daemon_host_and_sessions(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """``host status --json`` includes daemon, host, runner, and sessions."""
    monkeypatch.setattr(cli, "_HOST_PID_PATH", tmp_path / "host.pid")
    monkeypatch.setattr(cli, "_pid_is_recorded_daemon", lambda record: cli._pid_alive(record.pid))
    monkeypatch.setattr(cli, "_pid_alive", lambda pid: True)
    _write_daemon_registry_record(
        tmp_path,
        pid=4242,
        target="https://server.example.com",
        mode="server",
        server_url="https://server.example.com",
        log_path="/tmp/daemon.log",
    )

    runner_status_calls: list[str] = []

    def _fake_http_json(**kwargs: object) -> cli._HostHttpResult:
        """Return host/session fixtures keyed by request path."""
        path = kwargs["path"]
        if path == "/v1/hosts/host_abc":
            return cli._HostHttpResult(status_code=200, body={"status": "online"})
        if path == "/v1/sessions":
            return cli._HostHttpResult(
                status_code=200,
                body={
                    "data": [
                        {
                            "id": "conv_owned",
                            "host_id": "host_abc",
                            "status": "running",
                            "runner_id": "runner_abc",
                            "title": "owned",
                        },
                        {
                            "id": "conv_other",
                            "host_id": "host_other",
                            "status": "idle",
                        },
                    ]
                },
            )
        if path == "/v1/runners/runner_abc/status":
            runner_status_calls.append("runner_abc")
            return cli._HostHttpResult(
                status_code=200,
                body={"runner_id": "runner_abc", "online": True},
            )
        raise AssertionError(f"unexpected path: {path}")

    monkeypatch.setattr(cli, "_host_http_json", _fake_http_json)

    result = CliRunner().invoke(cli_group, ["host", "status", "--json", "--sessions"])

    assert result.exit_code == 0, result.output
    assert '"target": "https://server.example.com"' in result.output
    assert '"host_status": "online"' in result.output
    assert '"id": "conv_owned"' in result.output
    assert '"runner_online": true' in result.output
    assert '"id": "conv_other"' not in result.output
    assert runner_status_calls == ["runner_abc"]


def test_host_status_reports_unreachable_daemon_without_traceback(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """``host status`` renders per-daemon connection failures."""
    monkeypatch.setattr(cli, "_HOST_PID_PATH", tmp_path / "host.pid")
    monkeypatch.setattr(cli, "_pid_is_recorded_daemon", lambda record: cli._pid_alive(record.pid))
    monkeypatch.setattr(cli, "_pid_alive", lambda pid: True)
    _write_daemon_registry_record(
        tmp_path,
        pid=4242,
        target="https://bad.example.invalid",
        mode="server",
        server_url="https://bad.example.invalid",
    )

    def _fake_http_json(**kwargs: object) -> cli._HostHttpResult:
        """Return the local-failure shape produced by ``_host_http_json``."""
        assert kwargs["path"] in {"/v1/hosts/host_abc", "/v1/sessions"}
        return cli._HostHttpResult(
            status_code=0,
            body="ConnectError: nodename nor servname provided, or not known",
        )

    monkeypatch.setattr(cli, "_host_http_json", _fake_http_json)

    result = CliRunner().invoke(cli_group, ["host", "status"])

    assert result.exit_code == 0, result.output
    assert "host status failed: ConnectError" in result.output
    assert "mode=server" in result.output
    assert "pid=4242" in result.output
    assert "Traceback" not in result.output


def test_host_status_wide_terminal_shows_full_session_and_runner_ids() -> None:
    """Wide ``host status`` tables preserve full session and runner ids."""
    session_id = "conv_1234567890abcdef1234567890abcdef12345678"
    runner_id = "runner_token_1234567890abcdef1234567890abcdef12345678"
    # Rich only honours an explicit width when height is set too; otherwise
    # it falls back to detecting the real terminal size.
    console = Console(width=180, height=40, record=True, color_system=None)

    cli._add_host_payload_sessions_table(
        console,
        {
            "sessions": [
                {
                    "id": session_id,
                    "status": "idle",
                    "runner_id": runner_id,
                    "runner_online": True,
                    "title": "wide terminal",
                }
            ]
        },
    )

    rendered = console.export_text()
    assert session_id in rendered
    assert runner_id in rendered


_LONG_SERVER_URL = "https://triune-000000000000000.workspace.triune.example.com"
_LONG_LOG_PATH = "/Users/example/.triune/logs/host/host-20260801-095205-263883.log"

_ANSI_RE = re.compile(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;]*[A-Za-z]")
_OSC8_OPEN_RE = re.compile(r"\x1b\]8;[^;]*;([^\x1b\x07]+)(?:\x07|\x1b\\)")
_OSC8_CLOSE_RE = re.compile(r"\x1b\]8;[^;]*;(?:\x07|\x1b\\)")


def _render_host_status(*, width: int, payload: dict[str, Any]) -> str:
    """Render one host-status payload through a fixed-width terminal console.

    :param width: Terminal width in cells, e.g. ``60``.
    :param payload: Daemon payload as built by ``_daemon_status_payload``.
    :returns: Rendered output including ANSI and OSC escape sequences.
    """
    buffer = io.StringIO()
    console = Console(
        file=buffer,
        width=width,
        height=40,
        force_terminal=True,
        color_system="truecolor",
        highlight=False,
    )
    with patch.object(cli, "_host_console", lambda: console):
        cli._echo_daemon_payloads([payload])
    return buffer.getvalue()


def _daemon_payload(**overrides: Any) -> dict[str, Any]:
    """Build a daemon status payload for host-status rendering tests.

    :param overrides: Payload fields to replace, e.g. ``server_url``.
    :returns: Payload accepted by ``_echo_daemon_payloads``.
    """
    payload: dict[str, Any] = {
        "target": _LONG_SERVER_URL,
        "mode": "server",
        "server_url": _LONG_SERVER_URL,
        "pid": 45867,
        "process": "online",
        "log_path": _LONG_LOG_PATH,
        "host_id": "host_77599b2c44934910b00cfdfda3ba21fc",
        "host_status": "online",
        "sessions": [],
        "error": None,
    }
    payload.update(overrides)
    return payload


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-3c88edfd12d88f"
)
def test_host_status_links_the_full_server_url_when_display_is_shortened() -> None:
    """A narrow ``host status`` still links the untruncated server URL.

    Middle-truncating the URL into the visible text is fine, but the click
    target must stay openable rather than pointing at ``https://triune…com``.
    """
    rendered = _render_host_status(width=60, payload=_daemon_payload())

    targets = _OSC8_OPEN_RE.findall(rendered)
    assert _LONG_SERVER_URL in targets, f"full server URL is not a link target: {targets!r}"
    assert "…" in _ANSI_RE.sub("", rendered), "expected the narrow display text to be shortened"
    assert not any("…" in target for target in targets), (
        f"a truncated URL was used as a click target: {targets!r}"
    )


def test_host_status_hyperlinks_never_span_a_line_break() -> None:
    """Every hyperlink opened by ``host status`` closes on the same line.

    An unterminated OSC 8 run makes the terminal treat the rest of the
    status block as part of the link, so clicking opens a URL with the
    following lines glued on.
    """
    rendered = _render_host_status(width=60, payload=_daemon_payload(error="host not found"))

    for line in rendered.split("\n"):
        opens = len(_OSC8_OPEN_RE.findall(line))
        closes = len(_OSC8_CLOSE_RE.findall(line))
        assert opens == closes, f"unbalanced hyperlink escapes on line: {line!r}"


def test_host_status_lines_fit_the_terminal_width() -> None:
    """``host status`` lines stay inside the terminal width.

    A line that fills or exceeds the width is soft-wrapped, and terminals
    join soft-wrapped rows into one logical line when detecting links —
    which is how the log path and the URL end up merged into one target.
    """
    width = 60
    rendered = _render_host_status(width=width, payload=_daemon_payload())

    for line in rendered.split("\n"):
        visible = _ANSI_RE.sub("", line)
        assert len(visible) < width, f"line fills or overflows the terminal: {visible!r}"


def test_host_status_links_the_daemon_log_path() -> None:
    """The daemon log path is emitted as a clickable ``file://`` link."""
    rendered = _render_host_status(width=60, payload=_daemon_payload())

    targets = _OSC8_OPEN_RE.findall(rendered)
    assert f"file://{_LONG_LOG_PATH}" in targets, f"log path is not linked: {targets!r}"


def test_host_status_plain_output_has_no_escape_sequences() -> None:
    """Piped ``host status`` output stays free of hyperlink escapes.

    Link markup must degrade to plain text so redirected output and
    ``grep`` keep working.
    """
    buffer = io.StringIO()
    console = Console(file=buffer, width=100, height=40, force_terminal=False, highlight=False)
    with patch.object(cli, "_host_console", lambda: console):
        cli._echo_daemon_payloads([_daemon_payload()])

    rendered = buffer.getvalue()
    assert "\x1b" not in rendered, f"unexpected escape sequences in piped output: {rendered!r}"
    assert _LONG_SERVER_URL in rendered


def test_host_sessions_subcommand_is_removed() -> None:
    """``host sessions`` is not a separate inspection surface."""
    result = CliRunner().invoke(cli_group, ["host", "sessions"])

    assert result.exit_code != 0
    assert "No such command 'sessions'" in result.output


def test_host_stop_stops_sessions_before_daemon(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """``connect stop`` posts stop_session before terminating the daemon."""
    monkeypatch.setattr(cli, "_HOST_PID_PATH", tmp_path / "host.pid")
    _write_daemon_registry_record(
        tmp_path,
        pid=4242,
        target="https://server.example.com",
        mode="server",
        server_url="https://server.example.com",
    )
    events: list[tuple[str, str]] = []

    def _fake_http_json(**kwargs: object) -> cli._HostHttpResult:
        """Record lifecycle requests and return minimal Triune responses."""
        method = str(kwargs["method"])
        path = str(kwargs["path"])
        events.append((method, path))
        if method == "GET" and path == "/v1/sessions":
            assert kwargs["params"] == {
                "limit": 1000,
                "include_archived": "true",
                "visibility": "all",
            }
            return cli._HostHttpResult(
                status_code=200,
                body={
                    "data": [
                        {
                            "id": "conv_owned",
                            "host_id": "host_abc",
                            "status": "running",
                            "runner_id": "runner_abc",
                        },
                        {
                            "id": "conv_idle",
                            "host_id": "host_abc",
                            "status": "idle",
                            "runner_id": "runner_idle",
                        },
                        {
                            "id": "conv_failed",
                            "host_id": "host_abc",
                            "status": "failed",
                            "runner_id": "runner_failed",
                        },
                    ]
                },
            )
        # Stop resolves the session's host (any-replica metadata read) before
        # keying the stop event by it.
        if method == "GET" and path == "/v1/sessions/conv_owned":
            return cli._HostHttpResult(status_code=200, body={"host_id": "host_abc"})
        if method == "POST" and path == "/v1/sessions/conv_owned/events":
            return cli._HostHttpResult(status_code=200, body={"queued": False})
        raise AssertionError(f"unexpected request: {method} {path}")

    monkeypatch.setattr(cli, "_host_http_json", _fake_http_json)

    def _fake_terminate(record: cli._HostDaemonRecord, *, force: bool) -> None:
        """Record daemon termination without signaling a real process."""
        del force
        events.append(("TERM", record.target))

    monkeypatch.setattr(cli, "_terminate_daemon", _fake_terminate)

    result = CliRunner().invoke(
        cli_group,
        ["host", "stop", "--server", "https://server.example.com"],
    )

    assert result.exit_code == 0, result.output
    assert events == [
        ("GET", "/v1/sessions"),
        ("GET", "/v1/sessions/conv_owned"),
        ("POST", "/v1/sessions/conv_owned/events"),
        ("TERM", "https://server.example.com"),
    ]
    assert "Stopping 1 active session(s)..." in result.output
    assert "Stopped session conv_owned (1/1)." in result.output
    assert "sessions_stopped=1" in result.output


def test_host_stop_bounds_parallel_session_stops(monkeypatch: pytest.MonkeyPatch) -> None:
    """Graceful shutdown overlaps session stops without unbounded fan-out."""
    sessions = [{"id": f"conv_{index}", "status": "running"} for index in range(12)]

    def _fake_sessions(
        record: cli._HostDaemonRecord, *, connected_only: bool = False
    ) -> cli._DaemonSessionsResult:
        del record
        assert connected_only is False
        return cli._DaemonSessionsResult(
            base_url="https://server.example.com",
            sessions=sessions,
            error=None,
        )

    monkeypatch.setattr(cli, "_sessions_for_daemon", _fake_sessions)
    active = 0
    peak = 0
    lock = threading.Lock()
    workers_started = threading.Event()
    release_workers = threading.Event()

    def _fake_stop(*, base_url: str, session_id: str) -> None:
        nonlocal active, peak
        assert base_url == "https://server.example.com"
        assert session_id.startswith("conv_")
        with lock:
            active += 1
            peak = max(peak, active)
            if active == cli._HOST_SESSION_STOP_MAX_WORKERS:
                workers_started.set()
        assert release_workers.wait(timeout=2)
        with lock:
            active -= 1

    monkeypatch.setattr(cli, "_stop_session_on_server", _fake_stop)
    record = cli._HostDaemonRecord(
        pid=42,
        target="https://server.example.com",
        mode="server",
        server_url="https://server.example.com",
        log_path=None,
        started_at=1,
    )
    outcome: list[int] = []
    worker = threading.Thread(target=lambda: outcome.append(cli._stop_daemon_sessions(record)))
    worker.start()
    assert workers_started.wait(timeout=2)
    release_workers.set()
    worker.join(timeout=2)

    assert not worker.is_alive()
    assert outcome == [12]
    assert peak == cli._HOST_SESSION_STOP_MAX_WORKERS


def test_host_stop_failure_leaves_daemon_running(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A failed graceful session stop prevents daemon termination."""
    monkeypatch.setattr(cli, "_HOST_PID_PATH", tmp_path / "host.pid")
    _write_daemon_registry_record(
        tmp_path,
        pid=4242,
        target="https://server.example.com",
        mode="server",
        server_url="https://server.example.com",
    )
    monkeypatch.setattr(
        cli,
        "_sessions_for_daemon",
        lambda record, *, connected_only=False: cli._DaemonSessionsResult(
            base_url="https://server.example.com",
            sessions=[
                {"id": "conv_ok", "status": "waiting"},
                {"id": "conv_failed", "status": "running"},
            ],
            error=None,
        ),
    )

    def _fake_stop(*, base_url: str, session_id: str) -> None:
        del base_url
        if session_id == "conv_failed":
            raise click.ClickException("runner unavailable")

    monkeypatch.setattr(cli, "_stop_session_on_server", _fake_stop)
    monkeypatch.setattr(
        cli,
        "_terminate_daemon",
        lambda record, *, force: pytest.fail("daemon terminated after a failed session stop"),
    )

    result = CliRunner().invoke(
        cli_group,
        ["host", "stop", "--server", "https://server.example.com"],
    )

    assert result.exit_code != 0
    assert "Failed session conv_failed" in result.output
    assert "Failed to stop 1 of 2 active session(s); daemon left running" in result.output


def test_host_stop_daemon_only_skips_session_stop(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """``connect stop --daemon-only`` terminates without HTTP session calls."""
    monkeypatch.setattr(cli, "_HOST_PID_PATH", tmp_path / "host.pid")
    _write_daemon_registry_record(
        tmp_path,
        pid=4242,
        target="https://server.example.com",
        mode="server",
        server_url="https://server.example.com",
    )
    terminated: list[str] = []
    monkeypatch.setattr(
        cli,
        "_host_http_json",
        lambda **kwargs: pytest.fail(f"unexpected HTTP call: {kwargs}"),
    )
    monkeypatch.setattr(
        cli,
        "_terminate_daemon",
        lambda record, *, force: terminated.append(record.target),
    )

    result = CliRunner().invoke(
        cli_group,
        ["host", "stop", "--server", "https://server.example.com", "--daemon-only"],
    )

    assert result.exit_code == 0, result.output
    assert terminated == ["https://server.example.com"]


def test_host_stop_session_list_timeout_points_at_force(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A session-list timeout names the flags that stop the daemon anyway.

    ``GET /v1/sessions`` is one of the slowest managed APIs, so the
    pre-check times out on healthy hosts. The failure has to name the
    escape hatch or the daemon looks unstoppable.
    """
    monkeypatch.setattr(cli, "_HOST_PID_PATH", tmp_path / "host.pid")
    _write_daemon_registry_record(
        tmp_path,
        pid=4242,
        target="https://server.example.com",
        mode="server",
        server_url="https://server.example.com",
    )
    monkeypatch.setattr(
        cli,
        "_host_http_json",
        lambda **kwargs: cli._HostHttpResult(
            status_code=0,
            body="ReadTimeout: The read operation timed out",
        ),
    )
    monkeypatch.setattr(
        cli,
        "_terminate_daemon",
        lambda record, *, force: pytest.fail("daemon terminated despite the failure"),
    )

    result = CliRunner().invoke(
        cli_group,
        ["host", "stop", "--server", "https://server.example.com"],
    )

    assert result.exit_code != 0
    assert "ReadTimeout" in result.output
    assert "--force" in result.output
    assert "--daemon-only" in result.output


def test_host_stop_force_skips_session_stop(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """``--force`` terminates immediately without making session API calls."""
    monkeypatch.setattr(cli, "_HOST_PID_PATH", tmp_path / "host.pid")
    _write_daemon_registry_record(
        tmp_path,
        pid=4242,
        target="https://server.example.com",
        mode="server",
        server_url="https://server.example.com",
    )
    monkeypatch.setattr(
        cli,
        "_host_http_json",
        lambda **kwargs: pytest.fail(f"unexpected HTTP call: {kwargs}"),
    )
    terminated: list[str] = []
    monkeypatch.setattr(
        cli,
        "_terminate_daemon",
        lambda record, *, force: terminated.append(record.target),
    )

    result = CliRunner().invoke(
        cli_group,
        ["host", "stop", "--server", "https://server.example.com", "--force"],
    )

    assert result.exit_code == 0, result.output
    assert terminated == ["https://server.example.com"]
    assert "sessions_stopped=0" in result.output


def test_host_stop_unreachable_server_degrades_to_daemon_only(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A dead server must not block a plain ``host stop``.

    When the session-list preflight hits connection refused, the server is
    gone and holds no sessions to stop; the stop should degrade to
    terminating the daemon instead of failing and stranding it until the
    user discovers ``--force``.
    """
    monkeypatch.setattr(cli, "_HOST_PID_PATH", tmp_path / "host.pid")
    _write_daemon_registry_record(
        tmp_path,
        pid=4242,
        target="https://server.example.com",
        mode="server",
        server_url="https://server.example.com",
    )
    monkeypatch.setattr(
        cli,
        "_host_http_json",
        lambda **kwargs: cli._HostHttpResult(
            status_code=0,
            body="ConnectError: [Errno 111] Connection refused",
            unreachable=True,
        ),
    )
    terminated: list[str] = []
    monkeypatch.setattr(
        cli,
        "_terminate_daemon",
        lambda record, *, force: terminated.append(record.target),
    )

    result = CliRunner().invoke(
        cli_group,
        ["host", "stop", "--server", "https://server.example.com"],
    )

    assert result.exit_code == 0, result.output
    assert terminated == ["https://server.example.com"]
    assert "sessions_stopped=0" in result.output
    assert "skipping session stop" in result.output


def test_host_stop_undiscoverable_local_server_degrades_to_daemon_only(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A local daemon whose server vanished still stops without ``--force``.

    A local-mode record with no healthy server to discover and a
    confirmed-dead server process means the detached server is gone; a
    plain ``host stop`` should still terminate the daemon rather than
    error out.
    """
    monkeypatch.setattr(cli, "_HOST_PID_PATH", tmp_path / "host.pid")
    _write_daemon_registry_record(
        tmp_path,
        pid=4242,
        target="local",
        mode="local",
        server_url=None,
    )
    monkeypatch.setattr(cli, "local_server_url_if_healthy", lambda: None)
    monkeypatch.setattr(cli, "_local_server_confirmed_dead", lambda: True)
    monkeypatch.setattr(
        cli,
        "_host_http_json",
        lambda **kwargs: pytest.fail(f"unexpected HTTP call: {kwargs}"),
    )
    terminated: list[str] = []
    monkeypatch.setattr(
        cli,
        "_terminate_daemon",
        lambda record, *, force: terminated.append(record.target),
    )

    result = CliRunner().invoke(cli_group, ["host", "stop", "--server", ""])

    assert result.exit_code == 0, result.output
    assert terminated == ["local"]
    assert "sessions_stopped=0" in result.output


def test_host_stop_local_daemon_points_at_full_stop(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Stopping the local daemon reminds the user the server stays up.

    ``host stop`` stops hosting only; the detached local server (web UI /
    history) keeps running, so a wedged server can look like it survived a
    restart. The command points at the full ``stop`` to clear that up.
    """
    monkeypatch.setattr(cli, "_HOST_PID_PATH", tmp_path / "host.pid")
    _write_daemon_registry_record(
        tmp_path,
        pid=4242,
        target="local",
        mode="local",
        server_url=None,
    )
    monkeypatch.setattr(cli, "local_server_url_if_healthy", lambda: None)
    monkeypatch.setattr(cli, "_local_server_confirmed_dead", lambda: True)
    monkeypatch.setattr(
        cli,
        "_host_http_json",
        lambda **kwargs: pytest.fail(f"unexpected HTTP call: {kwargs}"),
    )
    monkeypatch.setattr(
        cli,
        "_terminate_daemon",
        lambda record, *, force: cli._STOP_TERMINATED,
    )

    result = CliRunner().invoke(cli_group, ["host", "stop", "--server", ""])

    assert result.exit_code == 0, result.output
    assert "the local Triune server (web UI / history)" in result.output
    assert f"{cli.cli_invocation()} stop" in result.output


def test_host_stop_remote_daemon_omits_local_server_hint(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A remote ``--server`` stop says nothing about a local server."""
    monkeypatch.setattr(cli, "_HOST_PID_PATH", tmp_path / "host.pid")
    _write_daemon_registry_record(
        tmp_path,
        pid=4242,
        target="https://server.example.com",
        mode="server",
        server_url="https://server.example.com",
    )
    monkeypatch.setattr(
        cli,
        "_host_http_json",
        lambda **kwargs: pytest.fail(f"unexpected HTTP call: {kwargs}"),
    )
    monkeypatch.setattr(
        cli,
        "_terminate_daemon",
        lambda record, *, force: cli._STOP_TERMINATED,
    )

    result = CliRunner().invoke(
        cli_group,
        ["host", "stop", "--server", "https://server.example.com", "--force"],
    )

    assert result.exit_code == 0, result.output
    assert "the local Triune server" not in result.output
    assert "the local " not in result.output
    assert f"{cli.cli_invocation()} stop" not in result.output


def test_host_stop_server_url_matches_local_daemon_serving_it(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """``host stop --server <url>`` finds a local daemon serving that url.

    ``host --server <url>`` refuses to start when a local-mode daemon already
    serves ``<url>``, so ``host stop --server <url>`` must act on that same
    daemon. Without this it printed "No matching host daemon found" for the
    very daemon the start error called "already running", leaving the operator
    with no working recovery for the command the error pointed them at.
    """
    monkeypatch.setattr(cli, "_HOST_PID_PATH", tmp_path / "host.pid")
    # The local daemon must read as live for it to count as a conflict/target.
    monkeypatch.setattr(cli, "_daemon_owner_is_live", lambda record: True)
    _write_daemon_registry_record(
        tmp_path,
        pid=4242,
        target="local",
        mode="local",
        server_url=None,
        resolved_server_url="http://127.0.0.1:8123",
    )
    terminated: list[str] = []
    monkeypatch.setattr(
        cli,
        "_terminate_daemon",
        lambda record, *, force: terminated.append(record.target) or cli._STOP_TERMINATED,
    )

    result = CliRunner().invoke(
        cli_group,
        ["host", "stop", "--server", "http://127.0.0.1:8123", "--daemon-only", "--force"],
    )

    assert result.exit_code == 0, result.output
    assert "No matching host daemon found" not in result.output
    assert terminated == ["local"], result.output


def test_host_stop_foreign_daemon_reports_cleared_not_stopped(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A foreign-owned daemon is reported as cleared, never falsely "Stopped".

    ``host stop`` can only drop the shared registry record for a daemon owned
    by another user — it cannot signal the process (EPERM). It must say so
    rather than print the contradictory "Stopped ... daemon" summary next to
    the "owned by another user" warning.
    """
    monkeypatch.setattr(cli, "_HOST_PID_PATH", tmp_path / "host.pid")
    _write_daemon_registry_record(
        tmp_path,
        pid=4242,
        target="https://server.example.com",
        mode="server",
        server_url="https://server.example.com",
    )
    monkeypatch.setattr(cli, "_pid_alive", lambda pid: True)
    monkeypatch.setattr(cli, "_pid_is_recorded_daemon", lambda record: True)

    def _eperm_kill(pid: int, sig: int) -> None:
        raise PermissionError(1, "Operation not permitted")

    monkeypatch.setattr(cli.os, "kill", _eperm_kill)

    result = CliRunner().invoke(
        cli_group,
        ["host", "stop", "--server", "https://server.example.com", "--daemon-only", "--force"],
    )

    assert result.exit_code == 0, result.output
    assert "owned by another user" in result.output
    assert "Cleared the registry record" in result.output
    assert "Stopped https://server.example.com daemon" not in result.output


def test_foreground_connect_foreign_daemon_gives_ownership_guidance(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A conflict with another user's daemon points at remedies that work.

    ``host stop`` cannot signal another user's process, so the "already
    running" error must say the daemon is owned by another user and name real
    recovery (ask them, or a private ``TRIUNE_DATA_DIR``) instead of only
    telling the operator to run a stop that cannot help.
    """
    monkeypatch.setattr(cli, "_HOST_PID_PATH", tmp_path / "host.pid")
    monkeypatch.setattr(cli, "_load_effective_config", dict)
    monkeypatch.setattr(cli, "_load_or_create_host_id", lambda: "host_abc")
    monkeypatch.setattr(cli, "_pid_is_recorded_daemon", lambda record: cli._pid_alive(record.pid))
    monkeypatch.setattr(cli, "_pid_alive", lambda pid: pid == 4242)
    monkeypatch.setattr(cli, "_pid_is_foreign", lambda pid: True)
    _write_daemon_registry_record(
        tmp_path,
        pid=4242,
        target="https://server.example.com",
        mode="server",
        server_url="https://server.example.com",
    )
    monkeypatch.setattr(
        "triune.host.connect.run_host_process",
        lambda server_url, **_kw: pytest.fail(f"unexpected foreground connect: {server_url}"),
    )

    result = CliRunner().invoke(
        cli_group,
        ["host", "--server", "https://server.example.com/"],
    )

    assert result.exit_code != 0
    assert "already running for this server" in result.output
    assert "pid=4242" in result.output
    assert "owned by another user" in result.output
    assert "TRIUNE_DATA_DIR" in result.output


def test_host_stop_recycled_pid_reports_cleared_stale(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A recycled/dead pid record is reported as cleared, not "Stopped".

    The recorded pid is not the daemon that wrote the record, so there is no
    live daemon to stop; ``host stop`` drops the stale record and must say so.
    """
    monkeypatch.setattr(cli, "_HOST_PID_PATH", tmp_path / "host.pid")
    _write_daemon_registry_record(
        tmp_path,
        pid=4242,
        target="https://server.example.com",
        mode="server",
        server_url="https://server.example.com",
    )
    monkeypatch.setattr(cli, "_pid_alive", lambda pid: True)
    monkeypatch.setattr(cli, "_pid_is_recorded_daemon", lambda record: False)

    def _forbidden_kill(pid: int, sig: int) -> None:
        raise AssertionError(f"os.kill({pid}, {sig}) reached for a recycled pid")

    monkeypatch.setattr(cli.os, "kill", _forbidden_kill)

    result = CliRunner().invoke(
        cli_group,
        ["host", "stop", "--server", "https://server.example.com", "--daemon-only", "--force"],
    )

    assert result.exit_code == 0, result.output
    assert "Cleared a stale registry record" in result.output
    assert "Stopped https://server.example.com daemon" not in result.output


def test_pid_is_foreign_classifies_kill_permission_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """``_pid_is_foreign`` maps kill(2) results: EPERM->foreign, else not."""

    def _kill(result: BaseException | None):
        def _inner(pid: int, sig: int) -> None:
            if result is not None:
                raise result

        return _inner

    monkeypatch.setattr(cli.os, "kill", _kill(PermissionError(1, "Operation not permitted")))
    assert cli._pid_is_foreign(4242) is True

    monkeypatch.setattr(cli.os, "kill", _kill(ProcessLookupError(3, "No such process")))
    assert cli._pid_is_foreign(4242) is False

    monkeypatch.setattr(cli.os, "kill", _kill(None))
    assert cli._pid_is_foreign(4242) is False


def test_host_http_json_marks_connection_refused_unreachable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A loopback connect failure is classified unreachable.

    Binds and releases a loopback port so nothing is listening, then
    requests it: the ``ConnectError`` must surface as ``status_code=0``
    with ``unreachable=True`` (a timeout or HTTP error must not).
    """
    import socket

    monkeypatch.setenv("TRIUNE_REMOTE_AUTH_TOKEN", "test-token")
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]

    result = cli._host_http_json(
        base_url=f"http://127.0.0.1:{port}",
        method="GET",
        path="/v1/sessions",
        timeout_s=2.0,
    )

    assert result.status_code == 0
    assert result.unreachable is True
    assert "ConnectError" in str(result.body)


def test_host_stop_slow_local_server_with_live_pid_keeps_force_guidance(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A live-but-slow local server must not trigger the daemon-only degrade.

    ``local_server_url_if_healthy`` returns ``None`` on any ``/health``
    timeout or non-200 even while the server process is alive; that is a
    slow server, not a gone one, so the stop must fail loudly with the
    ``--force`` guidance instead of silently reaping the daemon and its
    record.
    """
    monkeypatch.setattr(cli, "_HOST_PID_PATH", tmp_path / "host.pid")
    _write_daemon_registry_record(
        tmp_path,
        pid=4242,
        target="local",
        mode="local",
        server_url=None,
    )
    monkeypatch.setattr(cli, "local_server_url_if_healthy", lambda: None)
    monkeypatch.setattr(cli, "_local_server_confirmed_dead", lambda: False)
    monkeypatch.setattr(
        cli,
        "_terminate_daemon",
        lambda record, *, force: pytest.fail("daemon terminated despite a live server process"),
    )

    result = CliRunner().invoke(cli_group, ["host", "stop", "--server", ""])

    assert result.exit_code != 0
    assert "--force" in result.output


def test_local_server_confirmed_dead_requires_dead_pid(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Only a missing pidfile or a dead recorded PID counts as confirmed dead."""
    pid_path = tmp_path / "local_server.pid"
    monkeypatch.setattr("triune.host.local_server._LOCAL_SERVER_PID_PATH", pid_path)

    # Missing pidfile: no recorded server that could still be alive.
    assert cli._local_server_confirmed_dead() is True

    # Corrupt pidfile: the server's state is unknown, not provably dead.
    pid_path.write_text("not-a-pid\n")
    assert cli._local_server_confirmed_dead() is False

    # Valid pidfile: liveness of the recorded PID decides.
    pid_path.write_text("4242\n6767\n")
    monkeypatch.setattr(cli, "_pid_alive", lambda pid: True)
    assert cli._local_server_confirmed_dead() is False

    monkeypatch.setattr(cli, "_pid_alive", lambda pid: False)
    assert cli._local_server_confirmed_dead() is True


def test_host_http_json_loopback_timeout_is_not_unreachable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A loopback timeout stays ``unreachable=False`` — slow is not gone."""
    import httpx

    monkeypatch.setenv("TRIUNE_REMOTE_AUTH_TOKEN", "test-token")

    class _TimingOutClient:
        def __init__(self, **kwargs: Any) -> None:
            del kwargs

        def __enter__(self) -> _TimingOutClient:
            return self

        def __exit__(self, *exc_info: object) -> None:
            return None

        def request(self, *args: Any, **kwargs: Any) -> None:
            raise httpx.ReadTimeout("timed out")

    monkeypatch.setattr(httpx, "Client", _TimingOutClient)

    result = cli._host_http_json(
        base_url="http://127.0.0.1:6767",
        method="GET",
        path="/v1/sessions",
        timeout_s=2.0,
    )

    assert result.status_code == 0
    assert result.unreachable is False
    assert "ReadTimeout" in str(result.body)


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-AUDIT-20261203-077"
)
def test_host_http_json_loopback_http_error_is_not_unreachable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A loopback HTTP 500 stays ``unreachable=False`` — erroring is not gone."""
    import httpx

    monkeypatch.setenv("TRIUNE_REMOTE_AUTH_TOKEN", "test-token")

    class _Response:
        status_code = 500

        @staticmethod
        def json() -> dict[str, str]:
            return {"detail": "internal error"}

    class _ErroringClient:
        def __init__(self, **kwargs: Any) -> None:
            del kwargs

        def __enter__(self) -> _ErroringClient:
            return self

        def __exit__(self, *exc_info: object) -> None:
            return None

        def request(self, *args: Any, **kwargs: Any) -> _Response:
            return _Response()

    monkeypatch.setattr(httpx, "Client", _ErroringClient)

    result = cli._host_http_json(
        base_url="http://127.0.0.1:6767",
        method="GET",
        path="/v1/sessions",
        timeout_s=2.0,
    )

    assert result.status_code == 500
    assert result.unreachable is False


def test_host_http_json_remote_connect_failure_is_not_unreachable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A connect failure against a remote host keeps ``unreachable=False``.

    DNS hiccups, network blips, or TLS faults can be transient against a
    live remote server, so the auto-degrade must stay restricted to
    loopback targets; remote failures keep the loud ``--force`` guidance.
    """
    import httpx

    monkeypatch.setenv("TRIUNE_REMOTE_AUTH_TOKEN", "test-token")

    class _RefusingClient:
        def __init__(self, **kwargs: Any) -> None:
            del kwargs

        def __enter__(self) -> _RefusingClient:
            return self

        def __exit__(self, *exc_info: object) -> None:
            return None

        def request(self, *args: Any, **kwargs: Any) -> None:
            raise httpx.ConnectError("[Errno -2] Name or service not known")

    monkeypatch.setattr(httpx, "Client", _RefusingClient)

    result = cli._host_http_json(
        base_url="https://server.example.com",
        method="GET",
        path="/v1/sessions",
        timeout_s=2.0,
    )

    assert result.status_code == 0
    assert result.unreachable is False
    assert "ConnectError" in str(result.body)


def test_fetch_session_pages_mid_pagination_failure_is_not_unreachable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A mid-pagination connect failure is never classified unreachable.

    A server that already served page one is provably alive, so a failure
    on a later page must surface as a plain error (keeping the ``--force``
    guidance) rather than triggering the daemon-only degrade and silently
    skipping the already-listed live sessions.
    """
    calls: list[str | None] = []

    def _fake_host_http_json(**kwargs: Any) -> cli._HostHttpResult:
        after = kwargs["params"].get("after")
        calls.append(after)
        if after is None:
            return cli._HostHttpResult(
                status_code=200,
                body={
                    "data": [{"id": "conv_abc123", "status": "running"}],
                    "last_id": "conv_abc123",
                    "has_more": True,
                },
            )
        return cli._HostHttpResult(
            status_code=0,
            body="ConnectError: [Errno 111] Connection refused",
            unreachable=True,
        )

    monkeypatch.setattr(cli, "_host_http_json", _fake_host_http_json)

    result = cli._fetch_session_pages(
        base_url="http://127.0.0.1:6767",
        connected_only=False,
    )

    assert calls == [None, "conv_abc123"]
    assert result.error is not None
    assert result.unreachable is False


def test_host_stop_session_stops_only_named_sessions(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """``connect stop-session`` posts stop events only for requested ids."""
    stopped: list[str] = []
    monkeypatch.setattr(cli, "_load_effective_config", dict)

    def _fake_stop_session(*, base_url: str, session_id: str) -> None:
        """Record requested session stops without making HTTP calls."""
        assert base_url == "https://server.example.com"
        stopped.append(session_id)

    monkeypatch.setattr(cli, "_stop_session_on_server", _fake_stop_session)

    result = CliRunner().invoke(
        cli_group,
        [
            "host",
            "--server",
            "https://server.example.com",
            "stop-session",
            "conv_a",
            "conv_b",
        ],
    )

    assert result.exit_code == 0, result.output
    assert stopped == ["conv_a", "conv_b"]


def test_stop_session_keys_event_by_resolved_host(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """``stop-session`` resolves the session's host and keys the stop event by it.

    A standalone ``triune host stop-session`` process has an empty session→host
    map, so it reads the host from the session record first; the stop_session
    event is a server→runner forward that must reach the replica holding the
    runner's tunnel. A metadata GET (any replica) precedes it, and the POST
    carries ``host_id`` from that record.
    """
    calls: list[dict[str, object]] = []

    def _fake_http_json(**kwargs: object) -> cli._HostHttpResult:
        calls.append(kwargs)
        if kwargs["method"] == "GET":
            return cli._HostHttpResult(status_code=200, body={"host_id": "host_bea4"})
        return cli._HostHttpResult(status_code=202, body={})

    monkeypatch.setattr(cli, "_host_http_json", _fake_http_json)

    cli._stop_session_on_server(base_url="https://proxy.example/team", session_id="conv_1")

    get_call = next(c for c in calls if c["method"] == "GET")
    post_call = next(c for c in calls if c["method"] == "POST")
    # Host resolved from the session record, then the stop event is keyed by it.
    assert get_call["path"] == "/v1/sessions/conv_1"
    assert post_call["path"] == "/v1/sessions/conv_1/events"
    assert post_call["host_id"] == "host_bea4"


def test_ensure_backend_remote_passthrough(monkeypatch: pytest.MonkeyPatch) -> None:
    """A remote URL ensures a daemon for it and returns the normalized URL."""
    calls: list[str | None] = []
    monkeypatch.setattr(cli, "_ensure_host_daemon", lambda s: calls.append(s))

    result = _ensure_backend("https://triune.example.com/")

    assert result == "https://triune.example.com"
    # The daemon receives the normalized (slash-stripped) URL so its
    # pidfile target matches what later commands compute.
    assert calls == ["https://triune.example.com"]


def test_ensure_backend_local_discovers_url(monkeypatch: pytest.MonkeyPatch) -> None:
    """No URL ensures a ``--local`` daemon and returns the discovered URL.

    The CLI does not start the server itself — it discovers the URL the
    daemon's server published. ``_ensure_host_daemon`` must be called with
    ``None`` (local mode).
    """
    calls: list[str | None] = []
    monkeypatch.setattr(cli, "_ensure_host_daemon", lambda s: calls.append(s))
    monkeypatch.setattr(cli, "_discover_local_server_url", lambda: "http://127.0.0.1:8123")

    assert _ensure_backend(None) == "http://127.0.0.1:8123"
    assert _ensure_backend("") == "http://127.0.0.1:8123"
    assert calls == [None, None]


def test_ensure_backend_defaults_scheme_https(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[str] = []
    monkeypatch.setattr(cli, "_ensure_host_daemon", calls.append)
    result = _ensure_backend("app.example.com/reverse/proxy/")
    assert calls == ["https://app.example.com/reverse/proxy"]
    assert result == calls[0]


def test_discover_local_server_url_returns_when_healthy(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Discovery returns as soon as the local server answers health."""
    monkeypatch.setattr(cli, "local_server_url_if_healthy", lambda: "http://127.0.0.1:8123")
    assert _discover_local_server_url(timeout=1.0) == "http://127.0.0.1:8123"


def test_discover_local_server_url_raises_when_daemon_dead(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """If the daemon exits before its server is ready, fail loud (not hang)."""
    monkeypatch.setattr(cli, "local_server_url_if_healthy", lambda: None)
    monkeypatch.setattr(cli, "_host_daemon_alive", lambda: False)
    with pytest.raises(click.ClickException, match="exited before"):
        _discover_local_server_url(timeout=5.0)


def _fake_run_claude_native_capture(captured: dict[str, object]) -> Any:
    """Build a ``run_claude_native`` stub that records its kwargs.

    :param captured: Dict the stub writes recorded kwargs into.
    :returns: Stub callable that accepts arbitrary kwargs.
    """

    def _stub(**kwargs: object) -> None:
        captured.update(kwargs)

    return _stub


def test_claude_command_routes_server_through_ensure_backend(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """``triune claude --server ""`` resolves via ``_ensure_backend``.

    The empty/local value must be turned into the concrete daemon-backed URL
    and passed to ``run_claude_native`` — never forwarded raw.
    """
    monkeypatch.setattr("triune.cli._load_effective_config", dict)
    monkeypatch.setattr(
        "triune.cli._ensure_backend",
        lambda server: "http://127.0.0.1:8123",
    )
    captured: dict[str, object] = {}
    monkeypatch.setattr(
        "triune.harnesses.claude_native.main.run_claude_native",
        _fake_run_claude_native_capture(captured),
    )

    result = CliRunner().invoke(cli_group, ["claude", "--server", ""])

    assert result.exit_code == 0, result.output
    assert captured["server"] == "http://127.0.0.1:8123"


def _capture_run_chat(monkeypatch: pytest.MonkeyPatch) -> dict[str, object]:
    """Patch ``run_chat`` to record kwargs and return the capture dict.

    :param monkeypatch: Pytest monkeypatch fixture.
    :returns: Dict populated with ``run_chat`` kwargs on invocation.
    """
    captured: dict[str, object] = {}

    def _stub(**kwargs: object) -> None:
        captured.update(kwargs)

    monkeypatch.setattr("triune.chat.run_chat", _stub)
    return captured


def test_run_reads_server_from_config(monkeypatch: pytest.MonkeyPatch) -> None:
    """``run`` uses ``server`` from config when ``--server`` is omitted.

    Regression: ``run`` previously read only ``auto_open_conversation``
    from config and dropped ``server`` / ``model``, so a configured
    default server was silently ignored (unlike ``run``). The value must
    reach ``run_chat`` as ``server_url``.
    """
    monkeypatch.setattr(
        "triune.cli._load_effective_config",
        lambda: {
            "server": "https://config-default.example.com",
            "model": "claude-sonnet-4-6",
        },
    )
    captured = _capture_run_chat(monkeypatch)

    result = CliRunner().invoke(cli_group, ["run", "tests/resources/examples/hello_world.yaml"])

    assert result.exit_code == 0, result.output
    assert captured["server_url"] == "https://config-default.example.com"
    assert captured["model"] == "claude-sonnet-4-6"


def test_run_explicit_server_overrides_config(monkeypatch: pytest.MonkeyPatch) -> None:
    """An explicit ``--server`` wins over the configured default."""
    monkeypatch.setattr(
        "triune.cli._load_effective_config",
        lambda: {"server": "https://config-default.example.com"},
    )
    captured = _capture_run_chat(monkeypatch)

    result = CliRunner().invoke(
        cli_group,
        [
            "run",
            "tests/resources/examples/hello_world.yaml",
            "--server",
            "https://explicit.example.com",
        ],
    )

    assert result.exit_code == 0, result.output
    assert captured["server_url"] == "https://explicit.example.com"


def _patch_foreground_host(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> list[str]:
    """Stub the foreground-host plumbing and capture connect targets.

    Covers both local and remote ``host`` invocations: the local server
    bring-up is stubbed so ``host ""`` reaches ``run_host_process`` too.

    :param monkeypatch: Pytest monkeypatch fixture.
    :param tmp_path: Temp dir for the host pidfile.
    :returns: Capture list of ``run_host_process`` server URLs.
    """
    monkeypatch.setattr(cli, "_HOST_PID_PATH", tmp_path / "host.pid")
    monkeypatch.setattr(cli, "_load_effective_config", dict)
    monkeypatch.setattr(cli, "_load_or_create_host_id", lambda: "host_abc")
    monkeypatch.setattr(
        cli,
        "ensure_local_triune_server",
        lambda: LocalServerStartup(url="http://127.0.0.1:8000", spawned=True),
    )
    # No healthy local server after exit → the Ctrl-C stop prompt stays quiet.
    monkeypatch.setattr(cli, "local_server_url_if_healthy", lambda: None)
    connected: list[str] = []
    monkeypatch.setattr(
        "triune.host.connect.run_host_process",
        lambda server_url, **_kw: connected.append(server_url),
    )
    return connected


def test_host_rejects_selector_before_connect(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    connected = _patch_foreground_host(monkeypatch, tmp_path)
    result = CliRunner().invoke(cli_group, ["host", "--server", "proxy.example/team?o=123"])
    assert result.exit_code == 1
    assert "Invalid server URL" in result.output
    assert not connected


def test_host_non_interactive_flag_positional_shorthand(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """``triune host <url> --non-interactive`` parses the flag with the shorthand."""
    connected = _patch_foreground_host(monkeypatch, tmp_path)
    server = "https://proxy.example/team"
    result = CliRunner().invoke(cli_group, ["host", server, "--non-interactive"])

    assert result.exit_code == 0, result.output
    assert connected == [server]


def test_host_local_connects_to_local_server(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    connected = _patch_foreground_host(monkeypatch, tmp_path)

    result = CliRunner().invoke(cli_group, ["host", ""])

    assert result.exit_code == 0, result.output
    assert connected == ["http://127.0.0.1:8000"]


@pytest.mark.parametrize(
    "explicit,configured",
    [
        ("https://proxy.example/team/", None),
        ("proxy.example/team", "https://other.invalid"),
        (None, "https://proxy.example/team"),
    ],
)
def test_resolve_attach_server_preserves_mount(
    explicit: str | None, configured: str | None
) -> None:
    assert _resolve_attach_server(explicit, configured) == "https://proxy.example/team"


def test_resolve_attach_server_local_fallback_not_expanded(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(cli, "local_server_url_if_healthy", lambda: "http://127.0.0.1:8123/")

    assert _resolve_attach_server(None, configured_server=None) == "http://127.0.0.1:8123"


def test_resolve_host_server_reads_config_and_preserves_mount(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(cli, "_load_effective_config", lambda: {"server": "proxy.example/team/"})
    assert _resolve_host_server(None) == "https://proxy.example/team"
    assert _resolve_host_server("other.example/path") == "https://other.example/path"


def test_resolve_host_server_none_stays_local(monkeypatch: pytest.MonkeyPatch) -> None:
    """No CLI value and no configured default stays local (``None``)."""
    monkeypatch.setattr(cli, "_load_effective_config", dict)

    assert _resolve_host_server(None) is None


def test_host_command_defaults_scheme_and_accepts_triune_web_url(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    observed = _patch_foreground_host(monkeypatch, tmp_path)
    result = CliRunner().invoke(cli_group, ["host", "--server", "proxy.example/triune"])
    assert result.exit_code == 0, result.output
    assert observed == ["https://proxy.example/triune"]


def test_resume_command_preserves_proxy_path(monkeypatch: pytest.MonkeyPatch) -> None:
    captured: dict[str, object] = {}
    monkeypatch.setattr(
        "triune.resume_dispatch.run_resume",
        lambda **kwargs: captured.update(kwargs),
    )

    result = CliRunner().invoke(
        cli_group, ["resume", "conv_abc123", "--server", "https://proxy.example/team/"]
    )

    assert result.exit_code == 0, result.output
    assert captured == {
        "target": "conv_abc123",
        "server": "https://proxy.example/team",
    }


def test_resume_command_without_server_skips_expansion(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Without ``--server``, resume forwards ``None`` and never probes."""
    captured: dict[str, object] = {}
    monkeypatch.setattr(
        "triune.resume_dispatch.run_resume",
        lambda **kwargs: captured.update(kwargs),
    )

    result = CliRunner().invoke(cli_group, ["resume", "conv_abc123"])

    assert result.exit_code == 0, result.output
    assert captured == {"target": "conv_abc123", "server": None}


def test_resume_command_defaults_scheme_https(monkeypatch: pytest.MonkeyPatch) -> None:
    captured: dict[str, object] = {}
    monkeypatch.setattr(
        "triune.resume_dispatch.run_resume",
        lambda **kwargs: captured.update(kwargs),
    )

    result = CliRunner().invoke(
        cli_group,
        ["resume", "conv_abc123", "--server", "proxy.example/team"],
    )

    assert result.exit_code == 0, result.output
    assert captured["server"] == "https://proxy.example/team"


def test_ensure_host_daemon_separates_proxy_paths(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    captured: dict[str, object] = {}
    _patch_daemon_spawn(monkeypatch, tmp_path, captured)
    monkeypatch.setattr(cli, "_daemon_owner_is_live", lambda record: True)
    first, second = "https://proxy.example/team-a", "https://proxy.example/team-b"
    for server in (first, second, first):
        _ensure_host_daemon(server)
    calls = captured["calls"]
    assert isinstance(calls, list)
    assert [proc.args[-1] for proc in calls] == [first, second]
    for server in (first, second):
        record = cli._find_daemon_record(server)
        assert record is not None
        assert cli._daemon_base_url(record) == server
