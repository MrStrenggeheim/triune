# Modified for Triune.
"""Tests for the persistent background local Triune server helpers.

Covers ``triune.host.local_server``: reuse-vs-respawn detection
(:func:`local_server_url_if_healthy`) and the spawn wiring
(:func:`ensure_local_triune_server`). The connect daemon owns this server in
``--local`` mode; the CLI discovers it via the pidfile these helpers write.
"""

from __future__ import annotations

import json
import os
import subprocess
import textwrap
from pathlib import Path
from typing import Any
from unittest.mock import call, patch

import click
import httpx
import pytest

import triune
from triune.host import local_server, tailscale_serve


@pytest.fixture
def managed_home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    for key in list(os.environ):
        if key.startswith(("TRIUNE_AUTH_", "TRIUNE_OIDC_", "TRIUNE_ACCOUNTS_")):
            monkeypatch.delenv(key)
    for key in ("TRIUNE_CONFIG", "TRIUNE_LOCAL_SINGLE_USER", "TRIUNE_DATABASE_URI"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("TRIUNE_CONFIG_HOME", str(tmp_path / "user"))
    monkeypatch.setenv("TRIUNE_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_BASE_PATH_PATH", tmp_path / "base")
    return tmp_path


@pytest.mark.parametrize(
    "settings,source,single_user",
    [
        ({}, "header", True),
        ({"AUTH_ENABLED": "no"}, "header", True),
        ({"LOCAL_SINGLE_USER": "0"}, "header", False),
        ({"AUTH_PROVIDER": "header"}, "header", False),
        ({"AUTH_PROVIDER": " HEADER ", "LOCAL_SINGLE_USER": "1"}, "header", False),
        ({"AUTH_PROVIDER": "header", "AUTH_ENABLED": "0"}, "header", False),
        ({"AUTH_ENABLED": "1"}, "accounts", False),
        ({"AUTH_PROVIDER": "accounts", "LOCAL_SINGLE_USER": "1"}, "accounts", False),
        ({"AUTH_ENABLED": "yes", "LOCAL_SINGLE_USER": "1"}, "oidc", False),
    ],
)
def test_managed_child_authenticates_with_effective_policy(
    managed_home: Path,
    monkeypatch: pytest.MonkeyPatch,
    settings: dict[str, str],
    source: str,
    single_user: bool,
) -> None:
    from starlette.requests import HTTPConnection

    from triune.cli import _apply_bind_auth_defaults
    from triune.server.auth import (
        create_auth_provider,
        local_single_user_enabled,
        resolve_auth_source,
    )

    for key, value in settings.items():
        monkeypatch.setenv("TRIUNE_" + key, value)
    monkeypatch.setenv("TRIUNE_AUTH_HEADER", "X-Proxy-User")
    monkeypatch.setenv("TRIUNE_AUTH_HEADER_STRIP_PREFIX", "team:")
    if source == "oidc":
        for key, value in {
            "ISSUER": "https://id.invalid",
            "CLIENT_ID": "fixture",
            "CLIENT_SECRET": "private-fixture",
            "COOKIE_SECRET": "ab" * 32,
            "REDIRECT_URI": "https://server.invalid/auth/callback",
            "AUTHORIZATION_ENDPOINT": "https://id.invalid/authorize",
            "TOKEN_ENDPOINT": "https://id.invalid/token",
            "JWKS_URI": "https://id.invalid/keys",
        }.items():
            monkeypatch.setenv("TRIUNE_OIDC_" + key, value)
    before = os.environ.get("TRIUNE_LOCAL_SINGLE_USER")
    signature = local_server.server_config_signature()
    with patch.object(local_server.subprocess, "Popen") as popen:
        local_server._spawn_local_server(8765, "")
    assert os.environ.get("TRIUNE_LOCAL_SINGLE_USER") == before
    env = popen.call_args.kwargs["env"]
    assert env["TRIUNE_LOCAL_SINGLE_USER"] == ("1" if single_user else "0")
    cookie = managed_home / "data/accounts-cookie-secret"
    assert cookie.exists() == (source == "accounts")
    with patch.dict(os.environ, env, clear=True):
        _apply_bind_auth_defaults("127.0.0.1")
        assert resolve_auth_source() == source
        assert local_single_user_enabled() is single_user
        assert local_server.server_config_signature() == signature
        provider = create_auth_provider()
        for kind in ("http", "websocket"):
            empty = HTTPConnection({"type": kind, "headers": []})
            assert provider.get_user_id(empty) == ("local" if single_user else None)
            if source == "header":
                headers = [(b"x-proxy-user", b"team:alice")]
                other = HTTPConnection({"type": kind, "headers": [(b"x-forwarded-email", b"bob")]})
                assert provider.get_user_id(other) == ("local" if single_user else None)
            else:
                token = provider.mint_runner_token("alice", 60)
                assert token
                headers = [(b"authorization", f"Bearer {token}".encode())]
            request = HTTPConnection({"type": kind, "headers": headers})
            assert provider.get_user_id(request) == "alice"


def test_managed_reuse_distinguishes_local_identity_and_proxy_settings(
    managed_home: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    default = local_server.server_config_signature()
    monkeypatch.setenv("TRIUNE_LOCAL_SINGLE_USER", "1")
    assert local_server.server_config_signature() == default
    monkeypatch.setenv("TRIUNE_LOCAL_SINGLE_USER", "0")
    strict = local_server.server_config_signature()
    assert strict != default
    monkeypatch.setenv("TRIUNE_AUTH_PROVIDER", "header")
    monkeypatch.setenv("TRIUNE_LOCAL_SINGLE_USER", "1")
    assert local_server.server_config_signature() == strict
    monkeypatch.setenv("TRIUNE_AUTH_HEADER", "X-Proxy-User")
    custom = local_server.server_config_signature()
    assert custom != strict
    monkeypatch.setenv("TRIUNE_AUTH_HEADER_STRIP_PREFIX", "team:")
    assert local_server.server_config_signature() != custom


def test_background_cli_replaces_local_identity_with_trusted_proxy(
    managed_home: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Keep the CLI, daemon reuse decision and effective child auth in agreement."""
    from click.testing import CliRunner
    from starlette.requests import HTTPConnection

    from triune.cli import cli
    from triune.server.auth import create_auth_provider

    signature = managed_home / "signature"
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_SIG_PATH", signature)
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_PID_PATH", managed_home / "pid")
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_LOG_REF_PATH", managed_home / "log")
    monkeypatch.setattr(local_server, "pick_local_port", lambda: 8765)
    monkeypatch.setattr(local_server, "_foreign_port_owner", lambda *_: None)
    monkeypatch.setattr(local_server, "_wait_for_local_triune_server", lambda *_: None)
    monkeypatch.setattr(
        local_server, "local_server_url_if_healthy", lambda: "http://127.0.0.1:8765"
    )
    signature.write_text(local_server.server_config_signature())
    monkeypatch.setenv("TRIUNE_AUTH_PROVIDER", "header")
    monkeypatch.setenv("TRIUNE_AUTH_HEADER", "X-Proxy-User")
    monkeypatch.setenv("TRIUNE_LOCAL_SINGLE_USER", "1")
    with (
        patch.object(local_server, "stop_local_triune_server") as stop,
        patch.object(local_server.subprocess, "Popen") as popen,
    ):
        popen.return_value.pid = 9100
        for _ in range(2):
            result = CliRunner().invoke(cli, ["server", "--background"])
            assert result.exit_code == 0, result.output
        stop.assert_called_once_with()
        popen.assert_called_once()
    with patch.dict(os.environ, popen.call_args.kwargs["env"], clear=True):
        assert signature.read_text().strip() == local_server.server_config_signature()
        provider = create_auth_provider()
        assert provider.get_user_id(HTTPConnection({"type": "http", "headers": []})) is None
        proxy = HTTPConnection({"type": "http", "headers": [(b"x-proxy-user", b"alice")]})
        assert provider.get_user_id(proxy) == "alice"


def test_managed_child_uses_operator_file_before_user_defaults(
    managed_home: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    user = managed_home / "user/config.yaml"
    user.parent.mkdir()
    user.write_text("allowed_domains: [user.invalid]\n")
    operator = managed_home / "policy.yaml"
    operator.write_text("allowed_domains: [team.invalid]\n")
    monkeypatch.setenv("TRIUNE_CONFIG", str(operator))
    monkeypatch.setenv("TRIUNE_AUTH_PROVIDER", "oidc")
    first = local_server.server_config_signature()
    with patch.object(local_server.subprocess, "Popen") as popen:
        local_server._spawn_local_server(8765, "")
    argv = popen.call_args.args[0]
    assert argv[argv.index("--config") + 1] == str(operator)
    assert str(user) not in argv
    operator.write_text("allowed_domains: [other.invalid]\n")
    changed = local_server.server_config_signature()
    assert changed != first
    monkeypatch.setenv("TRIUNE_OIDC_ALLOWED_DOMAINS", "example.invalid")
    assert local_server.server_config_signature() != changed


@pytest.mark.parametrize("protected", ["header", "accounts", "oidc", "legacy"])
def test_managed_restart_cannot_silently_grant_local_access(
    managed_home: Path, monkeypatch: pytest.MonkeyPatch, protected: str
) -> None:
    from triune import cli

    signature = managed_home / "signature"
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_SIG_PATH", signature)
    if protected == "legacy":
        signature.write_text("legacy-signature")
    else:
        monkeypatch.setenv("TRIUNE_AUTH_PROVIDER", protected)
        signature.write_text(local_server.server_config_signature())
        monkeypatch.delenv("TRIUNE_AUTH_PROVIDER")
    live = "http://127.0.0.1:8765"
    monkeypatch.setattr(local_server, "local_server_url_if_healthy", lambda: live)
    monkeypatch.setattr(cli, "local_server_url_if_healthy", lambda: live)
    with (
        patch.object(local_server, "stop_local_triune_server") as stop,
        patch.object(cli, "_terminate_daemon") as terminate,
        patch.object(cli, "stop_local_triune_server") as stop_unit,
    ):
        with pytest.raises(local_server.LocalServerStartupError, match="triune server stop"):
            local_server.ensure_local_triune_server()
        record = cli._HostDaemonRecord(
            pid=9100, target="local", mode="local", server_url=None, log_path=None, started_at=1
        )
        with pytest.raises(local_server.LocalServerStartupError, match="triune server stop"):
            cli._terminate_host_unit(record, reason="changed settings")
        stop.assert_not_called()
        terminate.assert_not_called()
        stop_unit.assert_not_called()


@pytest.mark.parametrize("fault", ["marker", "switch", "provider", "missing", "duplicate"])
def test_managed_auth_error_before_reuse_or_spawn(
    managed_home: Path, monkeypatch: pytest.MonkeyPatch, fault: str
) -> None:
    if fault in ("missing", "duplicate"):
        path = managed_home / "policy.yaml"
        if fault == "duplicate":
            path.write_text("admins: [private-fixture]\nadmins: []\n")
        monkeypatch.setenv("TRIUNE_CONFIG", str(path))
    else:
        key = {
            "marker": "LOCAL_SINGLE_USER",
            "switch": "AUTH_ENABLED",
            "provider": "AUTH_PROVIDER",
        }
        monkeypatch.setenv("TRIUNE_" + key[fault], "private-fixture")
    with (
        patch.object(local_server, "local_server_url_if_healthy") as health,
        patch.object(local_server.subprocess, "Popen") as popen,
    ):
        for start in (
            local_server.ensure_local_triune_server,
            lambda: local_server._spawn_local_server(8765, ""),
        ):
            with pytest.raises(local_server.LocalServerStartupError) as error:
                start()
            assert "private-fixture" not in str(error.value)
        health.assert_not_called()
        popen.assert_not_called()
    assert not (managed_home / "data").exists()


def test_local_server_url_if_healthy_returns_url_when_alive_and_healthy(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """A live PID plus a 200 ``/health`` yields the reusable URL.

    Both conditions must hold: the recorded process is alive and the
    server answers health. This is the fast-reuse path that avoids
    spawning a second server per invocation.
    """
    pid_file = tmp_path / "local_server.pid"
    pid_file.write_text("4242\n8123\n")
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_PID_PATH", pid_file)
    monkeypatch.setattr(local_server, "_pid_alive", lambda pid: pid == 4242)

    health_targets: list[tuple[str, bool]] = []

    class _Resp:
        status_code = 200

    def _fake_get(url: str, *, timeout: float, trust_env: bool) -> _Resp:
        health_targets.append((url, trust_env))
        return _Resp()

    monkeypatch.setattr("httpx.get", _fake_get)

    assert local_server.local_server_url_if_healthy() == "http://127.0.0.1:8123"
    # The probe must hit the recorded port's /health, proving the port from
    # the pidfile (not a hardcoded default) was used.
    assert health_targets == [("http://127.0.0.1:8123/health", False)]


def test_wait_for_local_server_bypasses_environment_proxies(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """The readiness poll must connect to loopback without system proxies."""

    class _Proc:
        @staticmethod
        def poll() -> None:
            return None

    class _Resp:
        status_code = 200

    health_targets: list[tuple[str, bool]] = []

    def _fake_get(url: str, *, timeout: float, trust_env: bool) -> _Resp:
        health_targets.append((url, trust_env))
        return _Resp()

    monkeypatch.setattr("httpx.get", _fake_get)

    local_server._wait_for_local_triune_server(
        "http://127.0.0.1:8123", _Proc(), tmp_path / "server.log"
    )

    assert health_targets == [("http://127.0.0.1:8123/health", False)]


def test_local_server_url_if_healthy_none_when_pid_dead(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """A dead recorded PID returns ``None`` without probing health.

    A stale pidfile (process gone) must not be reused. Health is never
    probed because the liveness check short-circuits first; the
    unconditional-raise stub below would fail the test if it were.
    """
    pid_file = tmp_path / "local_server.pid"
    pid_file.write_text("4242\n8123\n")
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_PID_PATH", pid_file)
    monkeypatch.setattr(local_server, "_pid_alive", lambda pid: False)

    def _must_not_probe(url: str, *, timeout: float) -> Any:
        raise AssertionError("health probed despite dead PID")

    monkeypatch.setattr("httpx.get", _must_not_probe)

    assert local_server.local_server_url_if_healthy() is None


def test_local_server_url_if_healthy_none_when_no_pidfile(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """No pidfile at all returns ``None`` (nothing to reuse)."""
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_PID_PATH", tmp_path / "absent.pid")
    assert local_server.local_server_url_if_healthy() is None


def test_ensure_local_triune_server_reuses_without_spawning(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """A healthy existing server with a matching config sig is reused.

    Reuse requires both health AND a config signature matching this
    invocation's. With the matching sig stamped, ``ensure_local_triune_server``
    must return the healthy URL without falling through to
    ``subprocess.Popen`` (the stub below fails the test if it spawns).
    """
    monkeypatch.setattr(
        local_server, "local_server_url_if_healthy", lambda: "http://127.0.0.1:8123"
    )
    # Stamp the sidecar with the signature this invocation will compute, so
    # the reuse path sees a config match.
    sig_file = tmp_path / "local_server.sig"
    sig_file.write_text(local_server.server_config_signature() + "\n")
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_SIG_PATH", sig_file)
    monkeypatch.setattr(
        local_server, "_LOCAL_SERVER_LOG_REF_PATH", tmp_path / "local_server.logpath"
    )

    def _must_not_popen(*_args: object, **_kwargs: object) -> Any:
        raise AssertionError("spawned a new server despite a healthy one existing")

    monkeypatch.setattr(local_server.subprocess, "Popen", _must_not_popen)

    result = local_server.ensure_local_triune_server()
    assert result.url == "http://127.0.0.1:8123"
    # Reused an existing healthy server — did not start a new process.
    assert result.spawned is False


def test_ensure_local_triune_server_respawns_on_config_drift(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """A healthy server with a stale config sig is stopped and respawned.

    This is the auth-drift fix: when the running server was spawned under a
    different auth source (its sidecar sig differs from this invocation's),
    reuse must NOT happen — the old server is stopped and a fresh one
    spawned so the new config takes effect.
    """
    monkeypatch.setattr(
        local_server, "local_server_url_if_healthy", lambda: "http://127.0.0.1:8123"
    )
    # A previous implicit single-user server cannot satisfy a proxy request.
    monkeypatch.delenv("TRIUNE_AUTH_PROVIDER", raising=False)
    monkeypatch.delenv("TRIUNE_AUTH_ENABLED", raising=False)
    monkeypatch.setenv("TRIUNE_LOCAL_SINGLE_USER", "1")
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_BASE_PATH_PATH", tmp_path / "base")
    sig_file = tmp_path / "local_server.sig"
    sig_file.write_text(local_server.server_config_signature() + "\n")
    monkeypatch.setenv("TRIUNE_AUTH_PROVIDER", "header")
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_SIG_PATH", sig_file)
    monkeypatch.setattr(
        local_server, "_LOCAL_SERVER_LOG_REF_PATH", tmp_path / "local_server.logpath"
    )
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_PID_PATH", tmp_path / "local_server.pid")
    monkeypatch.setattr(local_server, "pick_local_port", lambda preferred=8000: 8766)
    monkeypatch.setattr(Path, "home", classmethod(lambda _cls: tmp_path))

    stopped: list[bool] = []
    monkeypatch.setattr(local_server, "stop_local_triune_server", lambda: stopped.append(True))

    spawned: list[bool] = []

    class _Proc:
        pid = 9100

        def __init__(self, args: list[str], *, env: dict[str, str], **_kwargs: object) -> None:
            assert env["TRIUNE_LOCAL_SINGLE_USER"] == "0"
            spawned.append(True)

        def poll(self) -> None:
            return None

    monkeypatch.setattr(local_server.subprocess, "Popen", _Proc)
    monkeypatch.setattr(
        local_server,
        "_wait_for_local_triune_server",
        lambda base_url, proc, log_path, timeout=45.0: None,
    )
    # Ownership probe confirms our own child holds the port (no contention).
    monkeypatch.setattr(local_server, "_pid_listening_on_port", lambda port: 9100)

    result = local_server.ensure_local_triune_server()

    assert result.url == "http://127.0.0.1:8766"
    # A config-drift respawn started a fresh server, so it is ours.
    assert result.spawned is True
    # The stale server was stopped before the fresh one spawned.
    assert stopped == [True]
    assert spawned == [True]
    # The fresh server's sidecar carries this invocation's signature.
    assert (tmp_path / "local_server.sig").read_text().strip() == (
        local_server.server_config_signature()
    )


def test_resolve_effective_base_path_falls_back_to_persisted_when_unset(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """With no explicit opinion, the running server's persisted base path wins.

    ``TRIUNE_WEB_BASE_PATH`` is set only by the specific ``server
    --background --base-path`` invocation that chose it; every later,
    unrelated command has no opinion on it and must not be read as "root".
    """
    base_path_file = tmp_path / "local_server.base_path"
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_BASE_PATH_PATH", base_path_file)
    monkeypatch.delenv("TRIUNE_WEB_BASE_PATH", raising=False)

    # No server has ever recorded one — root.
    assert local_server._resolve_effective_base_path() == ""

    base_path_file.write_text("/proxy/6767\n")
    # Still unset this invocation — falls back to the persisted value.
    assert local_server._resolve_effective_base_path() == "/proxy/6767"

    # An explicit (even empty-after-normalization) opinion overrides it.
    monkeypatch.setenv("TRIUNE_WEB_BASE_PATH", "/")
    assert local_server._resolve_effective_base_path() == ""

    monkeypatch.setenv("TRIUNE_WEB_BASE_PATH", "/absproxy/9000")
    assert local_server._resolve_effective_base_path() == "/absproxy/9000"


def test_ensure_local_triune_server_reuses_configured_base_path_when_unset(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """An invocation with no ``--base-path`` opinion reuses a subpath server.

    Regression test: a server was launched with ``--base-path /proxy/6767``
    (its sidecars persist that). A later, unrelated invocation (``triune
    run``, ``connect``, ...) does not set ``TRIUNE_WEB_BASE_PATH`` at all.
    Before the fix, the signature computed "" for that field, never matched
    the running server's stamped signature, and every such command silently
    stopped and respawned the server back at the origin root.
    """
    monkeypatch.delenv("TRIUNE_WEB_BASE_PATH", raising=False)
    monkeypatch.setattr(
        local_server, "local_server_url_if_healthy", lambda: "http://127.0.0.1:8123"
    )
    base_path_file = tmp_path / "local_server.base_path"
    base_path_file.write_text("/proxy/6767\n")
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_BASE_PATH_PATH", base_path_file)
    # Stamp the sig as the original `--base-path /proxy/6767` launch would
    # have: computed with that value in effect.
    sig_file = tmp_path / "local_server.sig"
    sig_file.write_text(local_server.server_config_signature() + "\n")
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_SIG_PATH", sig_file)
    monkeypatch.setattr(
        local_server, "_LOCAL_SERVER_LOG_REF_PATH", tmp_path / "local_server.logpath"
    )

    def _must_not_popen(*_args: object, **_kwargs: object) -> Any:
        raise AssertionError("spawned a new server despite a healthy configured one existing")

    monkeypatch.setattr(local_server.subprocess, "Popen", _must_not_popen)

    result = local_server.ensure_local_triune_server()
    assert result.url == "http://127.0.0.1:8123"
    assert result.spawned is False


def test_ensure_local_triune_server_respawn_injects_persisted_base_path(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """A crash-recovery respawn with no explicit opinion still boots the
    replacement server under the persisted base path — not just its sidecar.

    Regression test: a server was launched with ``--base-path /proxy/6767``.
    It crashes (or a version bump forces a respawn) and this invocation
    has no ``TRIUNE_WEB_BASE_PATH`` opinion of its own.
    ``_resolve_effective_base_path`` correctly falls back to the persisted
    value for the *signature* and the *sidecar record* — but the actual
    spawned subprocess only inherits ``os.environ``, which lacks the var.
    Without explicitly injecting it into the child's env, the replacement
    server boots at root while its own freshly-stamped sidecar claims the
    configured prefix, so every later invocation "correctly" reuses a
    server that is silently wrong.
    """
    monkeypatch.delenv("TRIUNE_WEB_BASE_PATH", raising=False)
    # No healthy server — forces a spawn (stands in for a crash or a
    # version-drift respawn; either way this invocation has no base-path
    # opinion of its own).
    monkeypatch.setattr(local_server, "local_server_url_if_healthy", lambda: None)
    monkeypatch.setattr(local_server, "pick_local_port", lambda preferred=8000: 8765)
    base_path_file = tmp_path / "local_server.base_path"
    base_path_file.write_text("/proxy/6767\n")
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_BASE_PATH_PATH", base_path_file)
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_PID_PATH", tmp_path / "local_server.pid")
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_SIG_PATH", tmp_path / "local_server.sig")
    monkeypatch.setattr(
        local_server, "_LOCAL_SERVER_LOG_REF_PATH", tmp_path / "local_server.logpath"
    )
    monkeypatch.setattr(Path, "home", classmethod(lambda _cls: tmp_path))

    captured: dict[str, object] = {}

    class _Proc:
        pid = 9001

        def __init__(self, args: list[str], *, env: dict[str, str], **_kwargs: object) -> None:
            captured["env"] = env

        def poll(self) -> None:
            return None

    monkeypatch.setattr(local_server.subprocess, "Popen", _Proc)
    monkeypatch.setattr(
        local_server,
        "_wait_for_local_triune_server",
        lambda base_url, proc, log_path, timeout=45.0: None,
    )
    monkeypatch.setattr(local_server, "_pid_listening_on_port", lambda port: 9001)

    result = local_server.ensure_local_triune_server()

    assert result.spawned is True
    env = captured["env"]
    assert isinstance(env, dict)
    assert env["TRIUNE_WEB_BASE_PATH"] == "/proxy/6767"


@pytest.mark.parametrize("features", ["automations_v2", "-usage_page", "-claude_osc_status"])
def test_server_config_signature_changes_with_features(
    monkeypatch: pytest.MonkeyPatch,
    features: str,
) -> None:
    """Changing the startup feature set forces a managed-server respawn."""
    monkeypatch.delenv("TRIUNE_FEATURES", raising=False)
    default_signature = local_server.server_config_signature()

    monkeypatch.setenv("TRIUNE_FEATURES", features)
    overridden_signature = local_server.server_config_signature()

    assert default_signature != overridden_signature
    assert overridden_signature == local_server.server_config_signature()


def test_server_config_signature_changes_with_session_title_instructions(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    config_home = tmp_path / "config"
    config_home.mkdir()
    config_path = config_home / "config.yaml"
    config_path.write_text("{}\n")
    monkeypatch.setenv("TRIUNE_CONFIG_HOME", str(config_home))
    sig_default = local_server.server_config_signature()

    config_path.write_text("session_title_instructions: Prefix titles with the current date.\n")
    sig_custom = local_server.server_config_signature()

    assert sig_default != sig_custom
    assert sig_custom == local_server.server_config_signature()


def test_remote_daemon_signature_ignores_local_server_features(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Remote host daemons do not parse config for a server they do not own."""
    monkeypatch.setenv("TRIUNE_FEATURES", "not-a-feature")

    assert local_server.server_config_signature(include_features=False)


def test_server_config_signature_changes_with_version(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A package-version bump changes the signature (auth held constant).

    After an upgrade, ``ensure_local_triune_server`` detects the new version
    through the signature and respawns the local server.
    """
    from triune.server import auth as auth_mod

    # Pin auth so only the version varies between the two signatures.
    monkeypatch.setattr(auth_mod, "resolve_auth_source", lambda: "noauth")

    monkeypatch.setattr("triune.version.installed_version", lambda: "1.0.0")
    sig_old = local_server.server_config_signature()

    monkeypatch.setattr("triune.version.installed_version", lambda: "1.0.1")
    sig_new = local_server.server_config_signature()

    assert sig_old != sig_new
    # Same version → stable signature (no spurious respawns on every call).
    assert sig_new == local_server.server_config_signature()


def test_tailscale_trust_is_scoped_to_the_new_local_server(
    managed_home: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from triune.server.ws_origin import parse_allowed_origins

    existing = "https://studio.example.com"
    origin = "https://studio.team.ts.net:8443"
    monkeypatch.setenv("TRIUNE_WS_ALLOWED_ORIGINS", existing)
    monkeypatch.delenv("TRIUNE_GUIDED_ORIGIN", raising=False)
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_PID_PATH", managed_home / "local_server.pid")
    with patch.object(local_server.subprocess, "Popen") as popen:
        local_server._spawn_local_server(8765, "", share_origin=origin)
    assert "TRIUNE_GUIDED_ORIGIN" not in os.environ
    child_env = popen.call_args.kwargs["env"]
    assert child_env["TRIUNE_WS_ALLOWED_ORIGINS"] == existing
    assert child_env["TRIUNE_GUIDED_ORIGIN"] == origin
    with patch.dict(os.environ, child_env, clear=True):
        assert parse_allowed_origins() == {existing}
        with patch.object(local_server.subprocess, "Popen") as ordinary:
            local_server._spawn_local_server(8766, "")
        ordinary_env = ordinary.call_args.kwargs["env"]
        assert "TRIUNE_GUIDED_ORIGIN" not in ordinary_env
        assert ordinary_env["TRIUNE_WS_ALLOWED_ORIGINS"] == existing


def test_tailscale_does_not_bind_a_port_under_an_existing_proxy(
    managed_home: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from triune.host.tailscale_serve import ServePlan

    monkeypatch.delenv("TRIUNE_WEB_BASE_PATH", raising=False)
    plan = ServePlan("studio.team.ts.net", 443, "node")
    with (
        patch.object(local_server, "local_server_url_if_healthy", return_value=None),
        patch.object(local_server, "pick_local_port", return_value=8765),
        patch("triune.host.tailscale_serve.plan_share", return_value=plan),
        patch("triune.host.tailscale_serve.backend_in_use", return_value=True) as inspect_port,
        patch.object(local_server, "_spawn_local_server") as spawn,
        pytest.raises(local_server.LocalServerStartupError, match="already forwards"),
    ):
        local_server.ensure_local_triune_server(share=plan)
    inspect_port.assert_called_once_with(8765)
    spawn.assert_not_called()


def test_private_access_checks_the_discovered_and_actual_backend(managed_home: Path) -> None:
    with (
        patch.object(local_server, "local_server_url_if_healthy") as discover,
        patch.object(local_server, "_read_local_server_pid_file", return_value=None),
        patch.object(tailscale_serve, "available", return_value=True) as available,
        patch.object(tailscale_serve, "backend_in_use", side_effect=[False, True]) as inspect,
    ):
        discover.return_value = None
        local_server.check_private_access()
        available.assert_not_called()
        discover.return_value = "http://127.0.0.1:6767"
        local_server.check_private_access()
        with pytest.raises(click.ClickException, match=r"forwards.*8123"):
            local_server.check_private_access("http://127.0.0.1:8123")
    assert discover.call_count == 2
    assert inspect.call_args_list == [call(6767), call(8123)]


@pytest.mark.parametrize(
    "config",
    [
        {},
        {"TCP": {"8443": {"TCPForward": "localhost:9000"}}},
        {"AllowFunnel": {"work.example.ts.net:443": True}},
    ],
)
def test_private_access_allows_unrelated_routes(
    managed_home: Path, config: dict[str, object]
) -> None:
    with (
        patch.object(local_server, "_read_local_server_pid_file", return_value=None),
        patch.object(tailscale_serve.shutil, "which", return_value="/fake/tailscale"),
        patch.object(tailscale_serve, "_status", return_value=config) as status,
    ):
        local_server.check_private_access("http://127.0.0.1:6767")
    status.assert_called_once_with("/fake/tailscale", "serve")


@pytest.mark.parametrize("state", ["NeedsLogin", "Running", "unknown"])
def test_private_access_requires_positive_logout_when_routes_unreadable(
    managed_home: Path, state: str
) -> None:
    failure = tailscale_serve.ServeError("private details")
    with (
        patch.object(local_server, "_read_local_server_pid_file", return_value=None),
        patch.object(tailscale_serve.shutil, "which", return_value="/fake/tailscale"),
        patch.object(
            tailscale_serve,
            "_status",
            side_effect=[failure, failure if state == "unknown" else {"BackendState": state}],
        ),
    ):
        if state == "NeedsLogin":
            local_server.check_private_access("http://127.0.0.1:6767")
        else:
            with pytest.raises(click.ClickException, match="Cannot verify private access"):
                local_server.check_private_access("http://127.0.0.1:6767")


@pytest.mark.parametrize("receipt", [b"", b"opaque invitation"])
def test_private_access_refuses_pending_or_active_share_without_cli(
    managed_home: Path, monkeypatch: pytest.MonkeyPatch, receipt: bytes
) -> None:
    from triune.host import tailscale_session

    record = managed_home / "local_server.pid"
    record.write_text("9001\n6767\n")
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_PID_PATH", record)
    path = tailscale_session._receipt((9001, "installation"))
    path.write_bytes(receipt)
    with (
        patch.object(tailscale_serve, "available", return_value=False),
        patch.object(tailscale_serve, "backend_in_use") as inspect,
    ):
        with pytest.raises(click.ClickException, match="triune stop"):
            local_server.check_private_access("http://127.0.0.1:6767")
        assert path.read_bytes() == receipt
        record.write_text("9002\n6767\n")
        local_server.check_private_access("http://127.0.0.1:6767")
    inspect.assert_not_called()


def test_private_access_rejects_an_inaccessible_receipt(managed_home: Path) -> None:
    with (
        patch.object(local_server, "_read_local_server_pid_file", return_value=(9001, 6767)),
        patch.object(Path, "lstat", side_effect=PermissionError),
        patch.object(tailscale_serve, "available", return_value=False),
        pytest.raises(click.ClickException, match="triune stop"),
    ):
        local_server.check_private_access("http://127.0.0.1:6767")


def test_guarded_reuse_refuses_forwarding_before_config_replacement(managed_home: Path) -> None:
    with (
        patch.object(
            local_server, "local_server_url_if_healthy", return_value="http://127.0.0.1:8123"
        ),
        patch.object(local_server, "_read_local_server_pid_file", return_value=None),
        patch.object(local_server, "_read_local_server_sig", return_value="old"),
        patch.object(local_server, "stop_local_triune_server") as stop,
        patch.object(local_server, "_spawn_local_server") as spawn,
        patch.object(tailscale_serve, "available", return_value=True),
        patch.object(tailscale_serve, "backend_in_use", return_value=True) as inspect,
        pytest.raises(click.ClickException, match=r"forwards.*8123"),
    ):
        local_server.ensure_local_triune_server(guarded=True)
    inspect.assert_called_once_with(8123)
    stop.assert_not_called()
    spawn.assert_not_called()


@pytest.mark.parametrize("failure", [True, tailscale_serve.ServeError("private details")])
def test_guarded_spawn_rejects_forwarded_or_unverifiable_alternative(
    managed_home: Path, failure: bool | Exception
) -> None:
    with (
        patch.object(local_server, "local_server_url_if_healthy", return_value=None),
        patch.object(local_server, "pick_local_port", return_value=6767),
        patch.object(local_server, "_find_free_local_port", return_value=9111),
        patch.object(local_server, "_spawn_local_server") as spawn,
        patch.object(tailscale_serve, "available", return_value=True),
        patch.object(tailscale_serve, "_executable", return_value="/fake/tailscale"),
        patch.object(tailscale_serve, "_status", return_value={"BackendState": "Running"}),
        patch.object(tailscale_serve, "backend_in_use", side_effect=[True, failure]) as inspect,
        pytest.raises(click.ClickException, match="tailscale serve status") as error,
    ):
        local_server.ensure_local_triune_server(guarded=True)
    assert "private details" not in str(error.value)
    assert inspect.call_args_list == [call(6767), call(9111)]
    spawn.assert_not_called()


def test_ensure_local_triune_server_spawns_when_none_healthy(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """With no healthy server, spawn one on a loopback port and record it.

    Verifies the spawn path: a free port is bound, the server subprocess is
    launched as ``triune server`` on 127.0.0.1, the pidfile records
    ``pid\\nport``, and the chosen port is returned.
    The readiness poll is stubbed so the test does not depend on a real boot.
    """
    monkeypatch.setattr(local_server, "local_server_url_if_healthy", lambda: None)
    # ensure_local_triune_server picks the port via pick_local_port (prefers :8000,
    # falls back to a free one). Stub it to a fixed port so the assertion is
    # deterministic regardless of whether :8000 happens to be free on the box.
    monkeypatch.setattr(local_server, "pick_local_port", lambda preferred=8000: 8765)
    pid_file = tmp_path / "local_server.pid"
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_PID_PATH", pid_file)
    sig_file = tmp_path / "local_server.sig"
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_SIG_PATH", sig_file)
    monkeypatch.setattr(
        local_server, "_LOCAL_SERVER_LOG_REF_PATH", tmp_path / "local_server.logpath"
    )
    # Point the persistent data dir at tmp so the test does not write to the
    # developer's real ~/.triune.
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_BASE_PATH_PATH", tmp_path / "base")
    monkeypatch.setattr(Path, "home", classmethod(lambda _cls: tmp_path))
    monkeypatch.setenv("TRIUNE_AUTH_PROVIDER", "header")

    captured: dict[str, object] = {}

    class _Proc:
        pid = 9001

        def __init__(self, args: list[str], *, env: dict[str, str], **_kwargs: object) -> None:
            captured["args"] = args
            captured["env"] = env

        def poll(self) -> None:
            return None

    monkeypatch.setattr(local_server.subprocess, "Popen", _Proc)
    # Skip the real health poll; we assert on spawn wiring, not boot.
    monkeypatch.setattr(
        local_server,
        "_wait_for_local_triune_server",
        lambda base_url, proc, log_path, timeout=45.0: None,
    )
    # Ownership probe confirms our own child holds the port (no contention).
    monkeypatch.setattr(local_server, "_pid_listening_on_port", lambda port: 9001)

    result = local_server.ensure_local_triune_server()

    assert result.url == "http://127.0.0.1:8765"
    # Spawned a fresh server (none was healthy) — reported as ours.
    assert result.spawned is True
    args = captured["args"]
    assert isinstance(args, list)
    assert "server" in args
    assert "127.0.0.1" in args
    assert "8765" in args
    # Pidfile records PID then port — the contract _read_local_server_pid_file
    # parses; a wrong order silently breaks reuse on the next run.
    assert pid_file.read_text() == "9001\n8765\n"
    # The config-signature sidecar is stamped so a later differently-configured
    # invocation respawns instead of reusing this server.
    assert sig_file.read_text().strip() == local_server.server_config_signature()
    env = captured["env"]
    assert isinstance(env, dict)
    assert env["TRIUNE_AUTH_PROVIDER"] == "header"
    assert env["TRIUNE_LOCAL_SINGLE_USER"] == "0"


@pytest.mark.parametrize("entrypoint", ["module", "console", "runner"])
def test_spawn_local_server_preserves_runtime_and_workspace(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, entrypoint: str
) -> None:
    """Keep the selected runtime, cwd, and state paths without workspace imports."""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / "workspace_tool_module.py").write_text("def echo(message):\n    return message\n")
    conflicting = workspace / "triune"
    conflicting.mkdir()
    (conflicting / "__init__.py").write_text(
        'raise RuntimeError("conflicting workspace triune checkout was imported")\n'
    )
    monkeypatch.chdir(workspace)
    monkeypatch.setenv("TRIUNE_CONFIG_HOME", str(tmp_path / "config"))
    monkeypatch.setenv("TRIUNE_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("TRIUNE_AUTH_PROVIDER", "header")
    for name in ("PYTHONSAFEPATH", "PYTHONPATH", "TRIUNE_DATABASE_URI"):
        monkeypatch.delenv(name, raising=False)

    with patch.object(local_server.subprocess, "Popen") as popen:
        local_server._spawn_local_server(8765, "")
    popen.assert_called_once()
    args = popen.call_args.args[0]
    kwargs = popen.call_args.kwargs
    module_index = args.index("-m")
    assert args[module_index + 1 : module_index + 3] == ["triune.cli", "server"]
    # Exercise the captured interpreter options without starting a server
    # or inheriting the developer's credentials.
    probe_env = {
        name: value
        for name, value in kwargs["env"].items()
        if name in {"PATH", "SYSTEMROOT", "WINDIR", "TRIUNE_CONFIG_HOME", "TRIUNE_DATA_DIR"}
    }
    probe_env.update(HOME=str(tmp_path), USERPROFILE=str(tmp_path))
    probe = textwrap.dedent("""\
        import contextlib, importlib.util, io, json, os, runpy, sys

        startup_path = list(sys.path)
        import triune
        from triune.config import global_config_path
        from triune.host.local_server import _local_data_dir

        # --help runs the CLI entry without starting a server.
        with contextlib.redirect_stdout(io.StringIO()):
            try:
                sys.argv = ["triune.cli", "--help"]
                if os.environ["TRIUNE_TEST_ENTRYPOINT"] == "module":
                    runpy.run_module("triune.cli", run_name="__main__")
                elif os.environ["TRIUNE_TEST_ENTRYPOINT"] == "runner":
                    from triune.runner import _entry
                    async def complete():
                        pass
                    _entry._run_tunnel_from_env = complete
                    _entry.main()
                else:
                    from triune.cli import main
                    main()
            except SystemExit as exc:
                assert exc.code == 0, exc.code

        print(json.dumps(dict(
            workspace_module_found=importlib.util.find_spec("workspace_tool_module") is not None,
            dispatch_path=list(sys.path),
            safe_path=sys.flags.safe_path,
            startup_path=startup_path,
            cwd=os.getcwd(),
            runtime=triune.__file__,
            config=str(global_config_path()),
            data=str(_local_data_dir()),
        )))
    """)
    result = subprocess.run(
        [*args[:module_index], "-c", probe],
        cwd=kwargs.get("cwd"),
        env={**probe_env, "TRIUNE_TEST_ENTRYPOINT": entrypoint},
        capture_output=True,
        text=True,
        check=True,
        timeout=120,
    )
    observed = json.loads(result.stdout)
    assert "" not in observed["startup_path"]
    assert workspace.resolve() not in {Path(entry).resolve() for entry in observed["startup_path"]}
    assert observed["safe_path"] is True
    assert not observed["workspace_module_found"]
    assert "" not in observed["dispatch_path"]
    assert workspace.resolve() not in {
        Path(entry).resolve() for entry in observed["dispatch_path"]
    }
    assert Path(observed["runtime"]).resolve() == Path(triune.__file__).resolve()
    assert Path(observed["cwd"]) == workspace.resolve()
    assert Path(observed["config"]) == local_server.global_config_path()
    assert Path(observed["data"]) == local_server._local_data_dir()


def test_stop_local_triune_server_waits_for_process_exit(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """``stop_local_triune_server`` blocks until the server process dies.

    The bug: fire-and-forget SIGTERM left the port bound until the OS
    reaped the process, so the next ``ensure_local_triune_server`` or
    ``triune server`` failed to bind. The fix polls ``_pid_alive``
    until the process exits. This test verifies the poll loop runs and
    that both the pidfile and sig sidecar are cleaned up.
    """
    pid_file = tmp_path / "local_server.pid"
    sig_file = tmp_path / "local_server.sig"
    pid_file.write_text("7777\n8000\n")
    sig_file.write_text("somesig\n")
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_PID_PATH", pid_file)
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_SIG_PATH", sig_file)
    monkeypatch.setattr(
        local_server, "_LOCAL_SERVER_LOG_REF_PATH", tmp_path / "local_server.logpath"
    )

    kill_signals: list[int] = []

    def _fake_kill(pid: int, sig: int) -> None:
        kill_signals.append(sig)

    monkeypatch.setattr(local_server.os, "kill", _fake_kill)

    # Simulate the process dying after 2 alive checks.
    alive_calls = 0

    def _fake_pid_alive(pid: int) -> bool:
        nonlocal alive_calls
        alive_calls += 1
        # First two checks: alive (pre-SIGTERM guard + first poll iteration).
        # Third check: dead.
        return alive_calls <= 2

    monkeypatch.setattr(local_server, "_pid_alive", _fake_pid_alive)
    # Eliminate real sleeps — the poll interval is irrelevant in the test.
    monkeypatch.setattr(local_server.time, "sleep", lambda _s: None)

    local_server.stop_local_triune_server()

    import signal as signal_mod

    # SIGTERM was sent exactly once — the process exited before the
    # grace period, so SIGKILL was never needed.
    assert kill_signals == [signal_mod.SIGTERM], (
        f"Expected a single SIGTERM, got {kill_signals}. "
        f"If SIGKILL is present, the poll loop didn't detect the process exit."
    )
    # alive_calls >= 3 proves the poll loop ran (not just fire-and-forget).
    assert alive_calls >= 3, (
        f"_pid_alive called {alive_calls} time(s) — expected ≥3 "
        f"(guard + poll + exit-detect). If 1, the wait loop was skipped."
    )
    # Pidfile and sig sidecar cleaned up.
    assert not pid_file.exists()
    assert not sig_file.exists()


def test_stop_local_triune_server_escalates_to_sigkill(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """Grace period exhaustion escalates to SIGKILL so the port is freed.

    A wedged server that ignores SIGTERM must be force-killed, otherwise
    the port stays bound indefinitely. The test stubs ``time.monotonic``
    to simulate the grace period expiring, then verifies SIGKILL is sent.
    """
    pid_file = tmp_path / "local_server.pid"
    sig_file = tmp_path / "local_server.sig"
    pid_file.write_text("8888\n8000\n")
    sig_file.write_text("sig\n")
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_PID_PATH", pid_file)
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_SIG_PATH", sig_file)
    monkeypatch.setattr(
        local_server, "_LOCAL_SERVER_LOG_REF_PATH", tmp_path / "local_server.logpath"
    )

    kill_signals: list[int] = []

    def _fake_kill(pid: int, sig: int) -> None:
        kill_signals.append(sig)

    monkeypatch.setattr(local_server.os, "kill", _fake_kill)

    # Process stays alive through SIGTERM grace period, dies after SIGKILL.
    def _fake_pid_alive(pid: int) -> bool:
        import signal as signal_mod

        # Die only after SIGKILL has been sent.
        return signal_mod.SIGKILL not in kill_signals

    monkeypatch.setattr(local_server, "_pid_alive", _fake_pid_alive)

    # Fast-forward time so the grace period expires immediately.
    clock = [0.0]

    def _fake_monotonic() -> float:
        clock[0] += 1.0
        return clock[0]

    monkeypatch.setattr(local_server.time, "monotonic", _fake_monotonic)
    monkeypatch.setattr(local_server.time, "sleep", lambda _s: None)

    local_server.stop_local_triune_server()

    import signal as signal_mod

    # Both SIGTERM and SIGKILL must have been sent, in that order.
    assert signal_mod.SIGTERM in kill_signals, "SIGTERM was never sent"
    assert signal_mod.SIGKILL in kill_signals, (
        "SIGKILL was never sent — the grace period expiry didn't escalate"
    )
    assert kill_signals.index(signal_mod.SIGTERM) < kill_signals.index(signal_mod.SIGKILL), (
        "SIGKILL was sent before SIGTERM — escalation order is wrong"
    )
    assert not pid_file.exists()
    assert not sig_file.exists()


def test_local_data_dir_honors_data_dir_not_config_home(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """``_local_data_dir`` isolates the runtime DB via ``TRIUNE_DATA_DIR`` only.

    Two worktrees sharing ``~/.triune/chat.db`` with divergent Alembic
    heads can't migrate the shared DB, so the daemon-backed server fails to
    boot. ``TRIUNE_DATA_DIR`` is the purpose-built data-isolation knob.
    ``TRIUNE_CONFIG_HOME`` MUST NOT move the DB — it isolates config only;
    overloading it broke HOME-based data isolation (the resumption e2e tests
    set ``HOME`` to control the DB while inheriting a shared CONFIG_HOME).
    """
    monkeypatch.delenv("TRIUNE_DATA_DIR", raising=False)
    monkeypatch.delenv("TRIUNE_CONFIG_HOME", raising=False)
    # Default: ~/.triune.
    assert local_server._local_data_dir() == Path.home() / ".triune"
    # CONFIG_HOME does NOT move the data dir — a failure here means config
    # isolation is leaking back into data-dir selection.
    monkeypatch.setenv("TRIUNE_CONFIG_HOME", str(tmp_path / "cfg"))
    assert local_server._local_data_dir() == Path.home() / ".triune"
    # DATA_DIR is the data-isolation knob.
    monkeypatch.setenv("TRIUNE_DATA_DIR", str(tmp_path / "data"))
    assert local_server._local_data_dir() == tmp_path / "data"


def test_pick_local_port_returns_preferred_when_free() -> None:
    """``pick_local_port`` returns the preferred port when it's bindable.

    The local server prefers a stable port (8000) so its URL is identical
    across ``triune server`` and daemon spawns. We use an
    OS-assigned free port as ``preferred`` here so the assertion is
    deterministic regardless of what's already bound on the host (8000
    is often busy on shared CI boxes).
    """
    import socket

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        probe.bind(("127.0.0.1", 0))
        free_port = int(probe.getsockname()[1])
    # Socket closed: the port is now free, so pick must hand it straight back.

    assert local_server.pick_local_port(free_port) == free_port


def test_pick_local_port_falls_back_when_preferred_taken() -> None:
    """A bound preferred port forces a fallback to a different free port.

    Holding a listener on ``preferred`` makes its bind-test fail; the
    helper must return some OTHER, still-usable port rather than raising
    or returning the busy one — this is what lets the fallback never
    break daemon discovery (which keys off the pidfile, not the port).
    """
    import socket

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as taken:
        taken.bind(("127.0.0.1", 0))
        taken.listen(1)
        busy_port = int(taken.getsockname()[1])

        chosen = local_server.pick_local_port(busy_port)

        assert chosen != busy_port
        # The fallback must itself be bindable, not just a different number.
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as verify:
            verify.bind(("127.0.0.1", chosen))


def test_register_then_clear_local_server_round_trip(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """``register_local_server`` writes our pid+port; ``clear`` removes it.

    This is the handshake that lets a foreground ``triune server``
    advertise itself to the daemon: register writes ``<pid>\\n<port>\\n``
    so :func:`local_server_url_if_healthy` can discover it, and the
    shutdown clear leaves no stale record behind.
    """
    import os

    pid_file = tmp_path / "local_server.pid"
    sig_file = tmp_path / "local_server.sig"
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_PID_PATH", pid_file)
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_SIG_PATH", sig_file)
    monkeypatch.setattr(
        local_server, "_LOCAL_SERVER_LOG_REF_PATH", tmp_path / "local_server.logpath"
    )

    local_server.register_local_server(8000)
    assert pid_file.read_text() == f"{os.getpid()}\n8000\n"
    # The sig sidecar is written alongside the pidfile.
    assert sig_file.exists()

    local_server.clear_local_server_record()
    # Both files die together — a stale sig must not outlive the pidfile.
    assert not pid_file.exists()
    assert not sig_file.exists()


def test_register_local_server_stamps_matching_sig(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """A foreground server's sidecar matches what connect/run compute.

    The regression this guards against: ``register_local_server`` wrote only the
    pidfile, so a foreground ``triune server`` presented no sig and the
    next ``connect``/``run`` saw ``None != desired`` and stopped + respawned
    it. With the sig stamped, the reuse path in ``ensure_local_triune_server``
    short-circuits to the healthy URL WITHOUT spawning — proving the
    foreground server is now reusable. Both sides compute the signature
    from the same resolved auth source, so the two signatures agree.
    """
    pid_file = tmp_path / "local_server.pid"
    sig_file = tmp_path / "local_server.sig"
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_PID_PATH", pid_file)
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_SIG_PATH", sig_file)
    monkeypatch.setattr(
        local_server, "_LOCAL_SERVER_LOG_REF_PATH", tmp_path / "local_server.logpath"
    )

    # Foreground `triune server` advertises itself in the pidfile + sig.
    local_server.register_local_server(8000)
    assert sig_file.read_text().strip() == local_server.server_config_signature()

    # A later connect/run under the same config finds it healthy and reuses
    # it — Popen must NOT fire (that would be the stop-and-respawn bug).
    monkeypatch.setattr(
        local_server, "local_server_url_if_healthy", lambda: "http://127.0.0.1:8000"
    )

    def _must_not_popen(*_args: object, **_kwargs: object) -> Any:
        raise AssertionError("respawned a foreground server with a matching sig")

    monkeypatch.setattr(local_server.subprocess, "Popen", _must_not_popen)

    result = local_server.ensure_local_triune_server()
    assert result.url == "http://127.0.0.1:8000"
    # Reused the foreground server — no respawn (the prior respawn regression).
    assert result.spawned is False


def test_clear_local_server_record_leaves_other_pids_alone(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """Clear is a no-op when the pidfile points at a different process.

    The foreground server must never delete the record of a
    daemon-spawned server (or vice versa) on its own shutdown — only the
    process that registered itself may clear the file. We seed a foreign
    pid and assert the file survives.
    """
    import os

    pid_file = tmp_path / "local_server.pid"
    # A pid that is not ours; the value need not be alive for this check.
    pid_file.write_text(f"{os.getpid() + 1}\n9100\n")
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_PID_PATH", pid_file)

    local_server.clear_local_server_record()

    assert pid_file.exists()
    assert pid_file.read_text() == f"{os.getpid() + 1}\n9100\n"


# ---------------------------------------------------------------------------
# Server log-path sidecar — so `server --background`/`status` name the exact log
# ---------------------------------------------------------------------------


def test_ensure_local_triune_server_spawn_records_and_returns_log_path(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """A spawned server returns its captured-log path and records it for status.

    ``triune server --background`` used to be a black box — it printed only the
    URL. The spawn now threads the captured stdout/stderr log file out via
    ``LocalServerStartup.log_path`` AND into the log-path sidecar, so both
    the spawning call and a later ``server status`` can name the exact file.
    """
    monkeypatch.setattr(local_server, "local_server_url_if_healthy", lambda: None)
    monkeypatch.setattr(local_server, "pick_local_port", lambda preferred=8000: 8765)
    pid_file = tmp_path / "local_server.pid"
    sig_file = tmp_path / "local_server.sig"
    log_ref = tmp_path / "local_server.logpath"
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_PID_PATH", pid_file)
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_SIG_PATH", sig_file)
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_LOG_REF_PATH", log_ref)
    # Point the persistent data dir at tmp so logs/server lands under tmp.
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_BASE_PATH_PATH", tmp_path / "base")
    monkeypatch.setenv("TRIUNE_DATA_DIR", str(tmp_path / ".triune"))

    class _Proc:
        pid = 9001

        def __init__(self, *_args: object, **_kwargs: object) -> None: ...

        def poll(self) -> None:
            return None

    monkeypatch.setattr(local_server.subprocess, "Popen", _Proc)
    monkeypatch.setattr(
        local_server,
        "_wait_for_local_triune_server",
        lambda base_url, proc, log_path, timeout=45.0: None,
    )
    # Ownership probe confirms our own child holds the port (no contention).
    monkeypatch.setattr(local_server, "_pid_listening_on_port", lambda port: 9001)

    result = local_server.ensure_local_triune_server()

    assert result.spawned is True
    assert result.log_path is not None
    # The captured log lives under the per-user server log dir as a .log file.
    assert result.log_path.parent == tmp_path / ".triune" / "logs" / "server"
    assert result.log_path.suffix == ".log"
    assert result.log_path.name.startswith("server-")
    # Recorded in the sidecar so a later status/reuse names the same file.
    assert log_ref.read_text().strip() == str(result.log_path)

    # `server status` (health stub) surfaces the exact recorded log path —
    # not just the directory — proving the read path works end to end.
    monkeypatch.setattr(
        local_server, "local_server_url_if_healthy", lambda: "http://127.0.0.1:8765"
    )
    info = local_server.local_server_status()
    assert info.running is True
    assert info.log_path == result.log_path


def test_ensure_local_triune_server_reuse_reads_log_path_sidecar(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """Reusing a healthy server reports its log file from the sidecar.

    The reuse path never sees the original spawn's ``log_path`` variable, so
    it must read the recorded path back from the sidecar — otherwise a
    ``server --background`` that reuses an existing background server could not name
    its log. Popen must not fire (the stub fails the test if it does).
    """
    monkeypatch.setattr(
        local_server, "local_server_url_if_healthy", lambda: "http://127.0.0.1:8123"
    )
    sig_file = tmp_path / "local_server.sig"
    sig_file.write_text(local_server.server_config_signature() + "\n")
    log_ref = tmp_path / "local_server.logpath"
    recorded = tmp_path / ".triune" / "logs" / "server" / "server-cd34.log"
    log_ref.write_text(str(recorded) + "\n")
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_SIG_PATH", sig_file)
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_LOG_REF_PATH", log_ref)

    def _must_not_popen(*_args: object, **_kwargs: object) -> Any:
        raise AssertionError("spawned despite a healthy reusable server")

    monkeypatch.setattr(local_server.subprocess, "Popen", _must_not_popen)

    result = local_server.ensure_local_triune_server()

    assert result.spawned is False
    assert result.log_path == recorded


def test_register_local_server_clears_stale_log_ref(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """A foreground server clears any stale background log-path sidecar.

    A foreground ``triune server`` streams logs to its own terminal, not a
    file. If a prior background server left a log-ref sidecar behind, a later
    ``server status`` for the foreground one must NOT report that defunct
    file — register clears it so the log path resolves to ``None``.
    """
    pid_file = tmp_path / "local_server.pid"
    sig_file = tmp_path / "local_server.sig"
    log_ref = tmp_path / "local_server.logpath"
    log_ref.write_text(str(tmp_path / "stale-background.log") + "\n")
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_PID_PATH", pid_file)
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_SIG_PATH", sig_file)
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_LOG_REF_PATH", log_ref)

    local_server.register_local_server(8000)
    assert not log_ref.exists()

    monkeypatch.setattr(
        local_server, "local_server_url_if_healthy", lambda: "http://127.0.0.1:8000"
    )
    info = local_server.local_server_status()
    assert info.log_path is None


# ---------------------------------------------------------------------------
# stop_untracked_local_server — the off-switch's orphan sweep
# ---------------------------------------------------------------------------


class _FakeHealthResp:
    """Minimal stand-in for an httpx response from ``GET /health``."""

    def __init__(self, status_code: int, body: object) -> None:
        self.status_code = status_code
        self._body = body

    def json(self) -> object:
        """Return the canned decoded body."""
        return self._body


def _fake_subprocess(stdout: str | None = None, raises: BaseException | None = None) -> Any:
    """Build a stand-in for the ``subprocess`` module exposing ``run``.

    Replaces ``local_server.subprocess`` (the module's name binding) rather
    than mutating the real ``subprocess.run``, so nothing leaks across tests.

    :param stdout: ``run().stdout`` to return (the lsof ``-t`` PID lines).
    :param raises: If set, ``run`` raises this instead (e.g. lsof missing).
    """

    class _Completed:
        def __init__(self) -> None:
            self.stdout = stdout

    class _Sub:
        SubprocessError = Exception

        @staticmethod
        def run(*_args: object, **_kwargs: object) -> Any:
            if raises is not None:
                raise raises
            return _Completed()

    return _Sub


def test_stop_untracked_local_server_kills_orphan_on_default_port(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A live Triune server on :8000 with no pidfile entry is found and stopped.

    This is the reported bug: the pidfile was lost while the server lived, so
    ``stop_local_triune_server`` (pidfile-scoped) couldn't see it. The sweep must
    confirm it's our server via ``/health``, resolve its PID via lsof, and
    terminate it — returning the PID so the off-switch can report it.
    """

    installation_id = "b" * 32
    monkeypatch.setattr(local_server, "_installation_id", lambda: installation_id)

    def _healthy(url: str, *, timeout: float, trust_env: bool) -> _FakeHealthResp:
        assert trust_env is False
        return _FakeHealthResp(
            200, {"status": "ok", "installation_id": installation_id, "pid": 93359}
        )

    class _OwnProcess:
        pid = 93359

        def uids(self):
            from types import SimpleNamespace

            return SimpleNamespace(real=getattr(local_server.os, "getuid", lambda: 0)())

        def is_running(self) -> bool:
            return True

    monkeypatch.setattr("httpx.get", _healthy)
    monkeypatch.setattr(local_server, "subprocess", _fake_subprocess(stdout="93359\n"))
    monkeypatch.setattr(local_server.os, "getuid", lambda: 1000, raising=False)
    monkeypatch.setattr(local_server.psutil, "Process", lambda pid: _OwnProcess())
    monkeypatch.setattr(local_server, "systemd_stop_hint", lambda pid: None)
    terminated: list[int] = []
    monkeypatch.setattr(
        local_server, "_terminate_pid", lambda pid, **kwargs: terminated.append(pid)
    )

    result = local_server.stop_untracked_local_server(port=8000)

    # The verified listener must actually be terminated.
    assert result == 93359
    assert terminated == [93359]


def test_stop_rejects_another_installation_and_leaves_systemd_to_its_manager(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setattr(local_server, "_installation_id", lambda: "a" * 32)
    monkeypatch.setattr(
        local_server,
        "_local_server_health",
        lambda _url: {
            "status": "ok",
            "installation_id": "b" * 32,
            "pid": 93359,
        },
    )
    monkeypatch.setattr(local_server, "subprocess", _fake_subprocess(stdout="93359\n"))
    monkeypatch.setattr(
        local_server, "systemd_stop_hint", lambda pid: "systemctl stop triune.service"
    )
    monkeypatch.setattr(local_server, "_terminate_pid", _raise_if_called)

    assert local_server.stop_untracked_local_server(port=8000) is None
    assert "systemctl stop triune.service" in capsys.readouterr().err


def test_local_server_identity_is_stable_and_state_directory_scoped(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setattr(
        local_server, "_LOCAL_SERVER_PID_PATH", tmp_path / "one" / "local_server.pid"
    )
    first = local_server.initialize_local_server_identity()
    assert first is not None
    assert local_server.initialize_local_server_identity() == first
    monkeypatch.setattr(
        local_server, "_LOCAL_SERVER_PID_PATH", tmp_path / "two" / "local_server.pid"
    )
    assert local_server.initialize_local_server_identity() not in {None, first}


def test_stop_untracked_local_server_noop_when_nothing_listening(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """No ``/health`` responder → nothing killed, and lsof is never consulted.

    Guards against the off-switch killing whatever happens to hold the port:
    if there's no Triune server answering, we must not even look up a PID.
    """
    import httpx

    def _refused(url: str, *, timeout: float, trust_env: bool) -> Any:
        assert trust_env is False
        raise httpx.ConnectError("connection refused")

    monkeypatch.setattr("httpx.get", _refused)
    monkeypatch.setattr(
        local_server,
        "subprocess",
        _fake_subprocess(raises=AssertionError("lsof consulted despite no Triune server")),
    )
    monkeypatch.setattr(local_server, "_terminate_pid", _raise_if_called)

    assert local_server.stop_untracked_local_server(port=8000) is None


def test_stop_untracked_local_server_noop_on_non_triune_listener(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A 200 that isn't ``{"status": "ok"}`` is some other app — never killed."""

    def _foreign(url: str, *, timeout: float, trust_env: bool) -> _FakeHealthResp:
        assert trust_env is False
        return _FakeHealthResp(200, {"hello": "world"})

    monkeypatch.setattr("httpx.get", _foreign)
    monkeypatch.setattr(local_server, "_terminate_pid", _raise_if_called)

    assert local_server.stop_untracked_local_server(port=8000) is None


def test_stop_untracked_local_server_noop_when_lsof_unavailable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A bare health response provides no installation or PID for the fallback."""

    def _healthy(url: str, *, timeout: float, trust_env: bool) -> _FakeHealthResp:
        assert trust_env is False
        return _FakeHealthResp(200, {"status": "ok"})

    monkeypatch.setattr("httpx.get", _healthy)
    monkeypatch.setattr(
        local_server, "subprocess", _fake_subprocess(raises=FileNotFoundError("lsof"))
    )
    monkeypatch.setattr(local_server, "_terminate_pid", _raise_if_called)

    assert local_server.stop_untracked_local_server(port=8000) is None


@pytest.mark.parametrize("api", ["net_connections", "connections"])
def test_stop_verifies_loopback_without_lsof(monkeypatch: pytest.MonkeyPatch, api: str) -> None:
    from types import SimpleNamespace
    from unittest.mock import Mock

    identity = "c" * 32
    health = {"status": "ok", "installation_id": identity, "pid": 93359}
    listener = SimpleNamespace(status="LISTEN", laddr=SimpleNamespace(ip="127.0.0.1", port=8123))
    connections = Mock(return_value=[listener])
    process = SimpleNamespace(
        pid=93359,
        uids=lambda: SimpleNamespace(real=1000),
        is_running=lambda: True,
        **{api: connections},
    )
    monkeypatch.setattr(local_server.os, "getuid", lambda: 1000, raising=False)
    monkeypatch.setattr(local_server, "_installation_id", lambda: identity)
    monkeypatch.setattr(local_server, "_local_server_health", lambda url: health)
    monkeypatch.setattr(local_server, "subprocess", _fake_subprocess(raises=FileNotFoundError()))
    monkeypatch.setattr(local_server, "systemd_stop_hint", lambda pid: None)
    with (
        patch.object(local_server.psutil, "Process", return_value=process) as lookup,
        patch.object(local_server, "_terminate_pid") as terminate,
    ):
        assert local_server.stop_untracked_local_server(8123) == 93359
    lookup.assert_called_once_with(93359)
    connections.assert_called_once_with(kind="tcp")
    terminate.assert_called_once_with(93359, verified_process=process)


@pytest.mark.parametrize(
    "fault",
    [
        "denied",
        "other_uid",
        "other_pid",
        "process_pid",
        "other_port",
        "other_address",
        "wildcard",
        "established",
        "recycled",
        "changed_health",
        "changed_installation",
        "conflicting_lsof",
        "multiple_listeners",
        "systemd",
    ],
)
def test_stop_preserves_unverified_server_registration(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fault: str
) -> None:
    from types import SimpleNamespace
    from unittest.mock import Mock

    for name in ("PID", "SIG", "BASE_PATH", "LOG_REF"):
        monkeypatch.setattr(local_server, f"_LOCAL_SERVER_{name}_PATH", tmp_path / name)
    local_server._write_local_server_record(93359, 8123, "sig", "/team", tmp_path / "log")
    before = {path: path.read_bytes() for path in tmp_path.iterdir()}
    identity = "c" * 32
    health = {"status": "ok", "installation_id": identity, "pid": 93359}
    second = {**health, "pid": 93360} if fault == "changed_health" else health
    if fault == "changed_installation":
        second = {**health, "installation_id": "d" * 32}
    if fault == "other_pid":
        health["pid"] = 93360
    address = {"other_address": "127.0.0.2", "wildcard": "0.0.0.0"}.get(fault, "127.0.0.1")
    listener = SimpleNamespace(
        status="ESTABLISHED" if fault == "established" else "LISTEN",
        laddr=SimpleNamespace(ip=address, port=8124 if fault == "other_port" else 8123),
    )
    process = Mock(pid=93360 if fault == "process_pid" else health["pid"])
    process.uids.return_value.real = 1001 if fault == "other_uid" else 1000
    process.net_connections.return_value = [listener]
    if fault == "denied":
        process.net_connections.side_effect = local_server.psutil.AccessDenied(93359)
    process.is_running.return_value = fault != "recycled"
    monkeypatch.setattr(local_server.os, "getuid", lambda: 1000, raising=False)
    monkeypatch.setattr(local_server, "_installation_id", lambda: identity)
    monkeypatch.setattr(local_server, "_local_server_health", Mock(side_effect=[health, second]))
    monkeypatch.setattr(local_server.psutil, "Process", lambda pid: process)
    hint = "systemctl stop triune.service" if fault == "systemd" else None
    monkeypatch.setattr(local_server, "systemd_stop_hint", lambda pid: hint)
    stdout = "93360\n" if fault == "conflicting_lsof" else ""
    if fault == "multiple_listeners":
        stdout = "93359\n93360\n"
    monkeypatch.setattr(local_server, "subprocess", _fake_subprocess(stdout=stdout))
    with patch.object(local_server, "_terminate_pid") as terminate:
        if fault == "systemd":
            assert local_server.stop_local_triune_server(verify_installation=True) is False
        else:
            with pytest.raises(click.ClickException, match="8123"):
                local_server.stop_local_triune_server(verify_installation=True)
    terminate.assert_not_called()
    if fault == "conflicting_lsof":
        process.net_connections.assert_not_called()
    assert {path: path.read_bytes() for path in tmp_path.iterdir()} == before


def _raise_if_called(pid: int) -> None:
    """A ``_terminate_pid`` stub that fails the test if a kill is attempted."""
    raise AssertionError(f"_terminate_pid({pid}) called when nothing should be stopped")


def _patch_spawn_env(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """Point the pidfile/sig/log-ref/home at *tmp_path* for a spawn test.

    Shared setup for the port-ownership tests below; mirrors the
    per-file patching the earlier ensure_* tests do inline.

    :param monkeypatch: The test's monkeypatch fixture.
    :param tmp_path: The test's tmp dir standing in for ``$HOME``.
    """
    monkeypatch.setattr(local_server, "local_server_url_if_healthy", lambda: None)
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_PID_PATH", tmp_path / "local_server.pid")
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_SIG_PATH", tmp_path / "local_server.sig")
    monkeypatch.setattr(
        local_server, "_LOCAL_SERVER_LOG_REF_PATH", tmp_path / "local_server.logpath"
    )
    monkeypatch.setattr(Path, "home", classmethod(lambda _cls: tmp_path))
    monkeypatch.setattr(
        local_server,
        "_wait_for_local_triune_server",
        lambda base_url, proc, log_path, timeout=45.0: None,
    )


def _proc_cls_with_pids(pids: list[int], polls: list[int | None] | None = None) -> type:
    """Build a fake ``Popen`` class assigning the given pids in spawn order.

    :param pids: Pids for successive spawns, e.g. ``[9001, 9002]``.
    :param polls: Per-spawn ``poll()`` results, e.g. ``[1, None]`` for an
        exited first child and a live second. Defaults to every child
        reporting exited (returncode 1), matching the bind-race loser's
        natural EADDRINUSE death that ``_await_doomed_child_exit`` waits
        for without sleeping.
    :returns: A class usable as a ``subprocess.Popen`` monkeypatch target.
    """
    pid_iter = iter(pids)
    poll_iter = iter(polls if polls is not None else [1] * len(pids))

    class _Proc:
        def __init__(self, *_args: object, **_kwargs: object) -> None:
            self.pid = next(pid_iter)
            self._poll = next(poll_iter)

        def poll(self) -> int | None:
            return self._poll

    return _Proc


@pytest.mark.parametrize(
    ("guarded", "forwarded", "checked", "bound"),
    [
        (False, 6767, [], [6767]),
        (True, 1234, [6767], [6767]),
        (True, 6767, [6767, 9111], [9111]),
        (True, 9111, [6767, 9111, 9222], [6767, 9222]),
    ],
)
def test_private_port_selection_before_bind_and_contention_retry(
    managed_home: Path,
    monkeypatch: pytest.MonkeyPatch,
    guarded: bool,
    forwarded: int,
    checked: list[int],
    bound: list[int],
) -> None:
    _patch_spawn_env(monkeypatch, managed_home)
    owners = [4242, None] if len(bound) > 1 else [None]
    with (
        patch.object(local_server, "pick_local_port", return_value=6767),
        patch.object(local_server, "_find_free_local_port", side_effect=[9111, 9222]),
        patch.object(local_server, "_foreign_port_owner", side_effect=owners),
        patch.object(local_server.subprocess, "Popen", _proc_cls_with_pids([9001, 9002])),
        patch.object(
            local_server, "_spawn_local_server", wraps=local_server._spawn_local_server
        ) as spawn,
        patch.object(tailscale_serve, "available", return_value=True) as available,
        patch.object(
            tailscale_serve, "backend_in_use", side_effect=lambda port: port == forwarded
        ) as inspect,
    ):
        result = local_server.ensure_local_triune_server(guarded=guarded)
    if not guarded:
        available.assert_not_called()
    assert inspect.call_args_list == [call(port) for port in checked]
    assert [args.args[0] for args in spawn.call_args_list] == bound
    assert result.url == f"http://127.0.0.1:{bound[-1]}"
    assert local_server._read_local_server_pid_file() == (9000 + len(bound), bound[-1])


def test_ensure_respawns_on_free_port_when_foreign_server_owns_preferred_port(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """A foreign listener on the preferred port forces a free-port respawn.

    The stable-port preference lets two concurrent spawners (another HOME,
    a parallel test worker) race the same port: the loser's child dies
    EADDRINUSE while the winner's server answers the loser's /health
    probe. Adopting that foreign server means running against the wrong
    owner's DB and crashing when the owner stops it (the e2e
    session_id_pins flake). The spawn must instead let its doomed child
    exit naturally and respawn on an OS-assigned free port.
    """
    _patch_spawn_env(monkeypatch, tmp_path)
    monkeypatch.setattr(local_server, "pick_local_port", lambda preferred=6767: 6767)
    monkeypatch.setattr(local_server, "_find_free_local_port", lambda: 9111)
    monkeypatch.setattr(local_server.subprocess, "Popen", _proc_cls_with_pids([9001, 9002]))
    # Preferred port is owned by a foreign pid; the respawn port is ours.
    monkeypatch.setattr(
        local_server, "_pid_listening_on_port", lambda port: {6767: 4242, 9111: 9002}[port]
    )
    # The doomed child reports exited (default poll result), so the
    # terminate backstop must NOT fire: a SIGTERM mid-migration is exactly
    # the half-migrated-DB bug this flow exists to avoid.
    monkeypatch.setattr(local_server, "_terminate_pid", _raise_if_called)

    result = local_server.ensure_local_triune_server()

    # The returned URL is the respawn's free port, NOT the contended one —
    # the preferred-port spawn was never adopted.
    assert result.url == "http://127.0.0.1:9111"
    assert result.spawned is True
    # The pidfile records the respawn, so later reuse finds the real server.
    assert (tmp_path / "local_server.pid").read_text() == "9002\n9111\n"


def test_ensure_retries_when_child_dies_and_foreign_owner_holds_port(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """A child that dies during startup retries when a foreign owner holds the port.

    The bind-race loser can die fast enough that the readiness wait raises
    (child exited) before /health is ever answered. That startup failure
    is retryable when, and only when, a foreign listener owns the port —
    the failure was the race, not the server.
    """
    _patch_spawn_env(monkeypatch, tmp_path)
    monkeypatch.setattr(local_server, "pick_local_port", lambda preferred=6767: 6767)
    monkeypatch.setattr(local_server, "_find_free_local_port", lambda: 9111)
    monkeypatch.setattr(local_server.subprocess, "Popen", _proc_cls_with_pids([9001, 9002]))
    monkeypatch.setattr(
        local_server, "_pid_listening_on_port", lambda port: {6767: 4242, 9111: 9002}[port]
    )
    # The doomed child already exited (that's why the wait raised); the
    # terminate backstop must not fire on an already-dead child.
    monkeypatch.setattr(local_server, "_terminate_pid", _raise_if_called)

    waits: list[str] = []

    def _wait(base_url: str, proc: object, log_path: object, timeout: float = 45.0) -> None:
        """First (contended) wait raises like a died-at-startup child."""
        waits.append(base_url)
        if "6767" in base_url:
            raise click.ClickException("Background local server failed to start")

    monkeypatch.setattr(local_server, "_wait_for_local_triune_server", _wait)

    result = local_server.ensure_local_triune_server()

    assert result.url == "http://127.0.0.1:9111"
    # Both spawns were awaited: the contended one (raised), then the retry.
    assert waits == ["http://127.0.0.1:6767", "http://127.0.0.1:9111"]


def test_ensure_startup_failure_without_contention_raises(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """A genuine startup failure (no foreign owner) still fails loud.

    The retry is reserved for port contention. When the child dies and
    nothing foreign owns the port (a real boot failure: bad spec, import
    error), the original error must propagate after ONE spawn — retrying
    would just fail again and hide the error for another timeout.
    """
    _patch_spawn_env(monkeypatch, tmp_path)
    monkeypatch.setattr(local_server, "pick_local_port", lambda preferred=6767: 6767)
    spawn_count: list[int] = []
    proc_cls = _proc_cls_with_pids([9001])

    class _CountingProc(proc_cls):  # type: ignore[valid-type,misc]
        def __init__(self, *args: object, **kwargs: object) -> None:
            spawn_count.append(1)
            super().__init__(*args, **kwargs)

    monkeypatch.setattr(local_server.subprocess, "Popen", _CountingProc)
    # Nothing is listening on the port (the child died without binding).
    monkeypatch.setattr(local_server, "_pid_listening_on_port", lambda port: None)
    monkeypatch.setattr(local_server, "_terminate_pid", _raise_if_called)

    def _wait(base_url: str, proc: object, log_path: object, timeout: float = 45.0) -> None:
        """Simulate the child dying before ever answering /health."""
        raise click.ClickException("Background local server failed to start")

    monkeypatch.setattr(local_server, "_wait_for_local_triune_server", _wait)

    with pytest.raises(click.ClickException) as excinfo:
        local_server.ensure_local_triune_server()

    assert "failed to start" in str(excinfo.value)
    # Exactly one spawn: a non-contention failure must not retry.
    assert spawn_count == [1]


def test_ensure_fails_loud_when_port_contention_persists(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """Contention surviving the free-port respawn is an error, not a loop.

    A foreign owner on an OS-assigned free port means lsof is lying or
    something is racing us pathologically; respawning forever would hang
    the CLI. One retry, then fail loud naming the squatter pid.
    """
    _patch_spawn_env(monkeypatch, tmp_path)
    monkeypatch.setattr(local_server, "pick_local_port", lambda preferred=6767: 6767)
    monkeypatch.setattr(local_server, "_find_free_local_port", lambda: 9111)
    monkeypatch.setattr(local_server.subprocess, "Popen", _proc_cls_with_pids([9001, 9002]))
    # A foreign pid owns BOTH the preferred and the respawn port. Both
    # children report exited (default poll result), so no backstop kill.
    monkeypatch.setattr(local_server, "_pid_listening_on_port", lambda port: 4242)
    monkeypatch.setattr(local_server, "_terminate_pid", _raise_if_called)

    with pytest.raises(click.ClickException) as excinfo:
        local_server.ensure_local_triune_server()

    assert "contention persists" in str(excinfo.value)
    assert "4242" in str(excinfo.value)


def test_ensure_backstop_terminates_doomed_child_that_never_exits(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """A doomed child that never exits is terminated after the grace period.

    The natural-exit wait exists to avoid SIGTERM mid-migration, but a
    wedged child (hung import, blocked I/O) must not stall the respawn
    forever: after the grace the terminate backstop fires and the respawn
    proceeds.
    """
    _patch_spawn_env(monkeypatch, tmp_path)
    monkeypatch.setattr(local_server, "pick_local_port", lambda preferred=6767: 6767)
    monkeypatch.setattr(local_server, "_find_free_local_port", lambda: 9111)
    # First child never exits (poll None); the respawn reports exited but
    # owns its port so its poll is irrelevant.
    monkeypatch.setattr(
        local_server.subprocess, "Popen", _proc_cls_with_pids([9001, 9002], polls=[None, 1])
    )
    monkeypatch.setattr(
        local_server, "_pid_listening_on_port", lambda port: {6767: 4242, 9111: 9002}[port]
    )
    # Zero grace so the backstop fires immediately instead of waiting 45s.
    monkeypatch.setattr(local_server, "_DOOMED_CHILD_EXIT_GRACE_S", 0.0)
    terminated: list[int] = []
    monkeypatch.setattr(local_server, "_terminate_pid", terminated.append)

    result = local_server.ensure_local_triune_server()

    assert result.url == "http://127.0.0.1:9111"
    # Exactly the wedged first child was backstop-killed; the respawn
    # survived. [] would mean the wedged child leaked past the respawn.
    assert terminated == [9001]


def test_ensure_does_not_advertise_pidfile_before_ownership_confirmed(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """The pidfile is written only AFTER health + ownership are confirmed.

    Discoverers poll ``local_server_url_if_healthy`` concurrently (the
    CLI's daemon-wait loop, every 0.2s). A record written at spawn time
    advertises a port the spawn may abandon: during the contended-port
    window a foreign server answers /health for the recorded port, the
    CLI adopts that URL, and crashes when the foreign owner stops it
    (the residual e2e session_id_pins failure after the adoption fix).
    """
    _patch_spawn_env(monkeypatch, tmp_path)
    pid_file = tmp_path / "local_server.pid"
    monkeypatch.setattr(local_server, "pick_local_port", lambda preferred=6767: 6767)
    monkeypatch.setattr(local_server.subprocess, "Popen", _proc_cls_with_pids([9001]))
    monkeypatch.setattr(local_server, "_pid_listening_on_port", lambda port: 9001)

    def _wait(base_url: str, proc: object, log_path: object, timeout: float = 45.0) -> None:
        """Stand-in for the readiness window: the record must not exist yet."""
        assert not pid_file.exists(), (
            "pidfile was written before ownership confirmation; a concurrent "
            "discoverer could adopt a contended port the spawn later abandons"
        )

    monkeypatch.setattr(local_server, "_wait_for_local_triune_server", _wait)

    result = local_server.ensure_local_triune_server()

    assert result.url == "http://127.0.0.1:6767"
    # Once confirmed, the record IS advertised for reuse/discovery.
    assert pid_file.read_text() == "9001\n6767\n"


def test_wait_adopts_a_slow_boot_while_the_process_is_alive(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """A server that outlives the ready timeout but is still booting is adopted.

    A first boot (cold imports + DB migrations) has taken ~40s in the
    wild — past the ready timeout. While the child process is alive the
    wait must extend to the boot ceiling instead of failing a server
    that is seconds from healthy (and then leaking it).
    """

    class _Proc:
        pid = 4321

        @staticmethod
        def poll() -> None:
            return None

    class _Resp:
        status_code = 200

    calls = {"n": 0}

    def _fake_get(url: str, *, timeout: float, trust_env: bool) -> _Resp:
        del url, timeout, trust_env
        calls["n"] += 1
        if calls["n"] < 3:
            raise httpx.ConnectError("not ready yet")
        return _Resp()

    monkeypatch.setattr("httpx.get", _fake_get)

    local_server._wait_for_local_triune_server(
        "http://127.0.0.1:8123",
        _Proc(),
        tmp_path / "server.log",
        timeout=0.05,
        boot_ceiling=30.0,
    )

    assert calls["n"] == 3


def test_wait_stops_the_spawned_server_when_the_boot_ceiling_expires(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """Exhausting the wait stops our own child before raising.

    Raising while the spawned server keeps running leaves a healthy but
    untracked orphan (the failure path clears the pidfile record) — the
    exact leak behind background servers accumulating on a dev box.
    """

    class _Proc:
        pid = 4321

        def __init__(self) -> None:
            self.terminated = False
            self.killed = False
            self._exited = False

        def poll(self) -> int | None:
            return 0 if self._exited else None

        def terminate(self) -> None:
            self.terminated = True
            self._exited = True

        def kill(self) -> None:
            self.killed = True

        def wait(self, timeout: float | None = None) -> int:
            del timeout
            return 0

    def _fake_get(url: str, *, timeout: float, trust_env: bool) -> None:
        del url, timeout, trust_env
        raise httpx.ConnectError("never ready")

    monkeypatch.setattr("httpx.get", _fake_get)
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_PID_PATH", tmp_path / "local_server.pid")
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_SIG_PATH", tmp_path / "local_server.sig")
    proc = _Proc()

    with pytest.raises(click.ClickException):
        local_server._wait_for_local_triune_server(
            "http://127.0.0.1:8123",
            proc,
            tmp_path / "server.log",
            timeout=0.05,
            boot_ceiling=0.3,
        )

    assert proc.terminated is True
    assert proc.killed is False


def test_wait_fails_fast_without_stopping_a_child_that_already_died(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """A dead child fails immediately; there is nothing left to stop."""

    class _Proc:
        pid = 4321
        terminated = False

        @staticmethod
        def poll() -> int:
            return 1

        def terminate(self) -> None:
            type(self).terminated = True

    monkeypatch.setattr(local_server, "_LOCAL_SERVER_PID_PATH", tmp_path / "local_server.pid")
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_SIG_PATH", tmp_path / "local_server.sig")
    proc = _Proc()

    with pytest.raises(click.ClickException):
        local_server._wait_for_local_triune_server(
            "http://127.0.0.1:8123",
            proc,
            tmp_path / "server.log",
            timeout=5.0,
            boot_ceiling=5.0,
        )

    assert proc.terminated is False


def test_log_tail_redacts_credentials_and_strips_control_sequences(tmp_path: Path) -> None:
    """
    Regression for the credential-exposure review finding: migration errors
    deliberately embed the full db_uri (``user:password@host``) for a
    copy-pasteable command, and that traceback lands in the server log. The
    surfaced tail must redact URL userinfo — terminal output routinely gets
    pasted into bug reports. ANSI/control sequences from captured subprocess
    output must be stripped so the log cannot inject terminal control.
    """
    log = tmp_path / "server-20260101-000000-000000.log"
    log.write_text(
        "RuntimeError: ... Take a backup of your database, then run\n"
        "    triune debug db-upgrade 'postgresql+psycopg://user:secret@host/db'\n"
        "Set-Cookie: session=synthetic-cookie; Path=/\n"
        "DATABASE_PASSWORD synthetic-pass status=401\n"
        "password authentication failed for user example\n"
        "\x1b[31mred alert\x1b[0m and a bell \x07 plus \x1b]0;title\x1b\\\n"
    )

    tail = local_server._read_log_tail(log)

    assert "secret" not in tail  # the password never reaches the terminal
    assert "[REDACTED]@host/db" in tail  # host part stays readable
    assert "synthetic" not in tail
    assert "Set-Cookie: [REDACTED]\nDATABASE_PASSWORD [REDACTED] status=401" in tail
    assert "password authentication failed for user example" in tail
    assert "\x1b" not in tail and "\x07" not in tail  # no terminal control
    assert "red alert" in tail  # visible text survives


def test_failure_record_roundtrip_requires_matching_pid(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """
    The failure record must be surfaced only for the daemon attempt the CLI
    was waiting on: the recorded writer PID has to match. Freshness alone is
    not correlation — a record from another attempt (or a concurrent
    foreground server) must be dropped. Consumed on read either way, so a
    later unrelated failure can never resurface it.
    """
    import os

    monkeypatch.setenv("TRIUNE_DATA_DIR", str(tmp_path))
    log_dir = tmp_path / "logs" / "server"
    log_dir.mkdir(parents=True)
    failed = log_dir / "server-20260101-000000-000000.log"
    failed.write_text("ModuleNotFoundError: No module named 'psycopg'\n")

    local_server._record_server_startup_failure(failed)

    # Matching PID (the recorder is this process): exact log surfaces.
    result = local_server.consume_failed_server_log_tail(os.getpid())
    assert result is not None
    path, tail = result
    assert path == failed
    assert "No module named 'psycopg'" in tail
    # Consumed: a second read finds nothing.
    assert local_server.consume_failed_server_log_tail(os.getpid()) is None

    # Mismatched PID: record is dropped (and still consumed), never shown.
    local_server._record_server_startup_failure(failed)
    assert local_server.consume_failed_server_log_tail(os.getpid() + 1) is None
    assert local_server.consume_failed_server_log_tail(os.getpid()) is None


def test_failure_record_ignores_stale_unknown_and_garbage(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """
    A stale record (old log mtime), an unknown daemon PID, or a degenerate
    sidecar must yield ``None`` — better no tail than a misleading one, and
    never an exception.
    """
    import os
    import time

    monkeypatch.setenv("TRIUNE_DATA_DIR", str(tmp_path))
    log_dir = tmp_path / "logs" / "server"
    log_dir.mkdir(parents=True)
    log = log_dir / "server-20260101-000000-000000.log"
    log.write_text("old failure\n")
    ancient = time.time() - 24 * 3600
    os.utime(log, (ancient, ancient))

    record_path = tmp_path / "local_server_failed.logpath"
    pid = os.getpid()
    # Stale: the referenced log was last written far outside the window.
    record_path.write_text(f"{log}\n{pid}\n")
    assert local_server.consume_failed_server_log_tail(pid) is None
    # Unknown daemon PID: nothing can be attributed.
    record_path.write_text(f"{log}\n{pid}\n")
    assert local_server.consume_failed_server_log_tail(None) is None
    # Missing PID line (legacy/corrupt record).
    record_path.write_text(f"{log}\n")
    assert local_server.consume_failed_server_log_tail(pid) is None
    # Non-numeric PID line.
    record_path.write_text(f"{log}\nnot-a-pid\n")
    assert local_server.consume_failed_server_log_tail(pid) is None
    # Record pointing at a vanished log file.
    record_path.write_text(f"{log_dir / 'gone.log'}\n{pid}\n")
    assert local_server.consume_failed_server_log_tail(pid) is None


def test_read_log_tail_is_bounded(tmp_path: Path) -> None:
    """
    Tailing must not read the whole file: a long-lived server's log can be
    hundreds of MB. Only the trailing block is read, and the last lines
    survive intact.
    """
    log = tmp_path / "big.log"
    filler = "x" * 100
    with log.open("w") as fh:
        for i in range(5000):  # ~500 KB, well past the 64 KB tail window
            fh.write(f"{filler} {i}\n")
        fh.write("FINAL: ModuleNotFoundError: No module named 'psycopg'\n")

    tail = local_server._read_log_tail(log, max_lines=50)

    assert "FINAL: ModuleNotFoundError" in tail
    assert len(tail.splitlines()) == 50


def test_read_log_tail_never_leaks_credentials_from_a_chopped_first_line(
    tmp_path: Path,
) -> None:
    """
    The 64 KiB tail window can start mid-line, chopping the ``scheme://``
    prefix off a credential-bearing URI while leaving ``user:password@host``
    in the retained fragment — which the userinfo redaction (anchored on
    ``://``) would then miss. The partial first line must be discarded so
    the chopped fragment can never reach the terminal.
    """
    log = tmp_path / "server.log"
    password = "hunter2secret" * 6000  # one ~78 KB line, larger than the window
    with log.open("w") as fh:
        fh.write(f"connecting to postgresql+psycopg://user:{password}@host/db failed\n")
        for i in range(10):
            fh.write(f"context line {i}\n")
        fh.write("ModuleNotFoundError: No module named 'psycopg'\n")

    tail = local_server._read_log_tail(log, max_lines=50)

    assert "hunter2secret" not in tail  # the chopped fragment never surfaces
    assert "ModuleNotFoundError" in tail  # complete trailing lines survive
    assert "context line 9" in tail


def test_read_log_tail_suppresses_single_oversized_line(tmp_path: Path) -> None:
    """
    A log that is one line larger than the tail window has no complete line
    inside the window; surfacing the fragment could leak a chopped
    credential, so the tail is suppressed with a placeholder instead.
    """
    log = tmp_path / "server.log"
    log.write_text("postgresql+psycopg://user:" + "s3cr3tvalue" * 7000 + "@host/db\n")

    tail = local_server._read_log_tail(log)

    assert "s3cr3tvalue" not in tail
    assert tail == "(log tail suppressed: last line exceeds the tail read window)"


def test_spawn_normalizes_paas_postgres_uri(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """
    ``TRIUNE_DATABASE_URI=postgres://…`` (PaaS style) is not a SQLAlchemy
    dialect and bare ``postgresql://`` selects the psycopg2 driver no extra
    ships. The spawn path must canonicalize both to ``postgresql+psycopg://``
    — the same normalization the Docker entrypoint applies.
    """
    monkeypatch.setenv("TRIUNE_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("TRIUNE_DATABASE_URI", "postgres://user:pw@127.0.0.1:5432/db")

    captured_args: list[str] = []

    class _Proc:
        pid = 4242

        def __init__(self, args: list[str], **_kwargs: Any) -> None:
            captured_args.extend(args)

    monkeypatch.setattr(local_server.subprocess, "Popen", _Proc)

    local_server._spawn_local_server(6767, "")

    uri = captured_args[captured_args.index("--database-uri") + 1]
    assert uri == "postgresql+psycopg://user:pw@127.0.0.1:5432/db"


def test_local_server_base_path_applies_only_to_the_local_server(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The configured prefix is returned for the local managed server (loopback
    on the recorded pidfile port), and never for a remote --server or a
    different port, even when this machine's sidecar/env names a base path.

    Probe-free: matches against the recorded pidfile, not a /health probe."""
    monkeypatch.setattr(local_server, "_read_local_server_pid_file", lambda: (4242, 6767))
    monkeypatch.setenv("TRIUNE_WEB_BASE_PATH", "/proxy/6767")

    # Local managed server URL -> carries the prefix (trailing slash tolerated).
    assert local_server.local_server_base_path("http://127.0.0.1:6767") == "/proxy/6767"
    assert local_server.local_server_base_path("http://127.0.0.1:6767/") == "/proxy/6767"
    assert local_server.local_server_base_path("http://localhost:6767") == "/proxy/6767"
    # A remote --server is a different host -> never inherits the local prefix.
    assert local_server.local_server_base_path("https://remote.example.com") == ""
    # A different loopback port is a different server -> no prefix.
    assert local_server.local_server_base_path("http://127.0.0.1:9999") == ""


def test_local_server_base_path_empty_for_root_local_server(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A local server with no configured base path yields "" (root, unchanged)."""
    monkeypatch.setattr(local_server, "_read_local_server_pid_file", lambda: (4242, 6767))
    monkeypatch.setenv("TRIUNE_WEB_BASE_PATH", "")
    assert local_server.local_server_base_path("http://127.0.0.1:6767") == ""


def test_local_server_base_path_empty_when_no_local_server(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """With no local server pidfile, there is nothing to prefix."""
    monkeypatch.setattr(local_server, "_read_local_server_pid_file", lambda: None)
    monkeypatch.setenv("TRIUNE_WEB_BASE_PATH", "/proxy/6767")
    assert local_server.local_server_base_path("http://127.0.0.1:6767") == ""


def test_runtime_module_subprocesses_use_safe_import_paths() -> None:
    """Keep every runtime Python module launch from adding its inherited cwd."""
    import ast

    import triune_client

    violations = []
    launches = 0
    for package in (triune, triune_client):
        root = Path(package.__file__).parent
        for path in root.rglob("*.py"):
            for node in ast.walk(ast.parse(path.read_text())):
                if isinstance(node, (ast.List, ast.Tuple)):
                    args = node.elts
                elif isinstance(node, ast.Call):
                    args = node.args
                else:
                    continue
                for i, arg in enumerate(args):
                    if not (
                        isinstance(arg, ast.Attribute)
                        and arg.attr == "executable"
                        and isinstance(arg.value, ast.Name)
                        and arg.value.id == "sys"
                    ):
                        continue
                    options = []
                    for option in args[i + 1 :]:
                        if not isinstance(option, ast.Constant) or not isinstance(
                            option.value, str
                        ):
                            break
                        if option.value == "-m":
                            launches += 1
                            if not {"-P", "-I"}.intersection(options):
                                violations.append(f"{path.relative_to(root)}:{arg.lineno}")
                            break
                        options.append(option.value)
    assert launches > 0
    assert violations == []
