"""CLI preflight must finish before changing user state or reusing a server."""

from __future__ import annotations

import os
from pathlib import Path
from unittest.mock import Mock

import httpx
import pytest
from click.testing import CliRunner

from tests._helpers.providers import isolate_provider_resolution
from triune import cli


@pytest.fixture
def startup_home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("TRIUNE_DATA_DIR", str(tmp_path / "data"))
    # Track keys that startup itself may add so they are restored on teardown.
    for key in ("TRIUNE_LOCAL_SINGLE_USER", "TRIUNE_AUTH_ENABLED"):
        monkeypatch.setenv(key, "")
    for key in list(os.environ):
        if key.startswith(("TRIUNE_ACCOUNTS_", "TRIUNE_OIDC_", "TRIUNE_AUTH_")):
            monkeypatch.delenv(key)
    for key in ("TRIUNE_CONFIG", "TRIUNE_LOCAL_SINGLE_USER", "TRIUNE_ADMIN_CREDENTIALS_PATH"):
        monkeypatch.delenv(key, raising=False)
    isolate_provider_resolution(monkeypatch, tmp_path / "user")
    return tmp_path


@pytest.mark.parametrize(
    "contents",
    [
        "auth: [private-fixture",
        "auth: null",
        "auth: {type: api_key, api_key: private-fixture, base_url: []}",
        "providers: {private-fixture: {kind: bad}}",
        "providers: {a: {kind: cli-config, cli: [private-fixture]}}",
        "providers: {a: {kind: subscription, cli: codex, default: private-fixture}}",
        "providers: {}\nproviders: {}",
        "inference: {harnesses: {codex: {provider: private-fixture}}}",
    ],
)
def test_invalid_user_settings_block_setup_launch_and_login(
    startup_home: Path, monkeypatch: pytest.MonkeyPatch, contents: str
) -> None:
    path = startup_home / "user/config.yaml"
    path.write_text(contents)
    unexpected = Mock(side_effect=AssertionError("unexpected startup side effect"))
    monkeypatch.setattr(cli, "_run_configure_harnesses_interactive", unexpected)
    monkeypatch.setattr(cli, "_dispatch_run", unexpected)
    monkeypatch.setattr(cli, "_run_background_server", unexpected)
    monkeypatch.setattr(httpx, "get", unexpected)
    for args in (
        ["setup"],
        ["run", "--harness", "claude"],
        ["config", "set", "--global", "model=new"],
        ["login", "https://server.invalid/team"],
        ["server", "--background"],
    ):
        result = CliRunner().invoke(cli.cli, args)
        assert result.exit_code == 1 and "Error:" in result.output, (args, result.exception)
        assert "private-fixture" not in result.output
        assert path.read_text() == contents
    unexpected.assert_not_called()


@pytest.mark.parametrize("scope", ["cli: codex, default: true", "cli: pi, default: pi"])
def test_ambiguous_defaults_require_repair_before_launch_or_write(
    startup_home: Path, scope: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = startup_home / "user/config.yaml"
    contents = f"providers:\n  a: &entry {{kind: subscription, {scope}}}\n  b: *entry"
    path.write_text(contents)
    launch = Mock()
    monkeypatch.setattr(cli, "_dispatch_run", launch)
    for args in (["run"], ["config", "set", "--global", "model=new"], ["server", "--background"]):
        result = CliRunner().invoke(cli.cli, args)
        assert result.exit_code == 1 and "triune setup" in result.output
        assert path.read_text() == contents
    launch.assert_not_called()


def test_invalid_project_config_cannot_be_overwritten(
    startup_home: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = startup_home / ".triune"
    project.mkdir()
    path = project / "config.yaml"
    contents = "model: private-fixture\nmodel: other\n"
    path.write_text(contents)
    launch = Mock()
    monkeypatch.setattr(cli, "_dispatch_run", launch)
    for args in (["config", "set", "model=new"], ["run", "--harness", "codex"]):
        result = CliRunner().invoke(cli.cli, args)
        assert result.exit_code == 1 and "private-fixture" not in result.output
        assert path.read_text() == contents
    launch.assert_not_called()


@pytest.mark.parametrize(
    "contents,environment",
    [
        (None, {}),
        ("", {}),
        ("[]", {}),
        ("allowed_domains: [private-fixture", {}),
        ("allowed_domains: [private-fixture]\nallowed_domains: []", {}),
        ("allowed_domains: [null]", {}),
        ("admins: [42]", {}),
        ("policies: {private-fixture: {type: bad}}", {}),
        ("sandbox: private-fixture", {}),
        ("execution_timeout: private-fixture", {}),
        ("{}", {"AUTH_ENABLED": ""}),
        ("{}", {"LOCAL_SINGLE_USER": "private-fixture"}),
        ("{}", {"AUTH_ENABLED": "on", "AUTH_PROVIDER": "header"}),
        ("{}", {"AUTH_ENABLED": "private-fixture", "AUTH_PROVIDER": "accounts"}),
        ("{}", {"AUTH_PROVIDER": "private-fixture", "AUTH_ENABLED": "0"}),
        ("{}", {"AUTH_PROVIDER": "oidc", "OIDC_ISSUER": "https://id.invalid"}),
        ("{}", {"AUTH_ENABLED": "yes", "ACCOUNTS_COOKIE_SECRET": "private-fixture"}),
        ("{}", {"AUTH_ENABLED": "1", "ACCOUNTS_BASE_URL": "https://private-fixture@host"}),
        ("{}", {"AUTH_ENABLED": "1", "ACCOUNTS_SESSION_TTL_HOURS": "private-fixture"}),
    ],
)
def test_invalid_startup_stops_before_bind_reuse_or_storage(
    startup_home: Path,
    monkeypatch: pytest.MonkeyPatch,
    contents: str | None,
    environment: dict[str, str],
) -> None:
    path = startup_home / "server.yaml"
    if contents is not None:
        path.write_text(contents)
    monkeypatch.setenv("TRIUNE_CONFIG", str(path))
    for key, value in environment.items():
        monkeypatch.setenv("TRIUNE_" + key, value)
    unexpected = Mock(side_effect=AssertionError("unexpected startup side effect"))
    monkeypatch.setattr(cli, "_bind_server_listener", unexpected)
    monkeypatch.setattr(cli, "_ensure_sqlite_parent_dir", unexpected)
    monkeypatch.setattr(cli, "ensure_local_triune_server", unexpected)
    monkeypatch.setattr("triune.host.local_server.local_server_url_if_healthy", unexpected)
    monkeypatch.setattr("triune.server.accounts_secret.load_or_generate_cookie_secret", unexpected)
    monkeypatch.setattr(httpx, "get", unexpected)
    for options in (["--background"], ["start"], ["--host", "0.0.0.0", "--port", "0"]):
        result = CliRunner().invoke(cli.cli, ["server", *options])
        assert result.exit_code == 1 and "Error:" in result.output, (options, result.exception)
        assert "private-fixture" not in result.output
    unexpected.assert_not_called()
    assert not (startup_home / "data").exists()


@pytest.mark.parametrize("command", ["start", "host", "run"])
@pytest.mark.parametrize("fault", ["auth", "config"])
def test_invalid_local_startup_precedes_adoption_and_daemon_recovery(
    startup_home: Path, monkeypatch: pytest.MonkeyPatch, command: str, fault: str
) -> None:
    if fault == "auth":
        monkeypatch.setenv("TRIUNE_AUTH_ENABLED", "private-fixture")
    else:
        path = startup_home / "operator.yaml"
        path.write_text("allowed_domains: [private-fixture")
        monkeypatch.setenv("TRIUNE_CONFIG", str(path))
    unexpected = Mock(side_effect=AssertionError("unexpected startup side effect"))
    monkeypatch.setattr(cli, "_adopt_ambient_credentials", unexpected)
    monkeypatch.setattr(cli, "_find_daemon_record", lambda _: None)
    monkeypatch.setattr(cli, "_reuse_existing_daemon_record", unexpected)
    monkeypatch.setattr(cli, "ensure_local_triune_server", unexpected)
    result = CliRunner().invoke(cli.cli, [command])
    assert result.exit_code == 1 and "Error:" in result.output, result.exception
    assert "private-fixture" not in result.output
    unexpected.assert_not_called()


def test_login_rejection_keeps_server_payload_private(
    startup_home: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(httpx, "get", Mock(return_value=httpx.Response(401)))
    rejection = httpx.Response(400, json={"error": "private-fixture"})
    monkeypatch.setattr(httpx, "post", Mock(return_value=rejection))
    result = CliRunner().invoke(cli.cli, ["login", "https://server.invalid/team"])
    assert result.exit_code == 1 and "Login request rejected" in result.output
    assert "private-fixture" not in result.output
    assert not (startup_home / "user/config.yaml").exists()


@pytest.mark.parametrize(
    "host,settings,expected",
    [
        ("127.0.0.1", {}, ("header", True)),
        ("localhost", {"AUTH_ENABLED": "no"}, ("header", True)),
        ("0.0.0.0", {"LOCAL_SINGLE_USER": "1"}, ("header", True)),
        ("0.0.0.0", {}, ("accounts", False)),
        ("127.0.0.1", {"AUTH_ENABLED": "yes"}, ("accounts", False)),
    ],
)
def test_server_bind_defaults_reach_background_startup(
    startup_home: Path,
    monkeypatch: pytest.MonkeyPatch,
    host: str,
    settings: dict[str, str],
    expected: tuple[str, bool],
) -> None:
    from triune.server.auth import local_single_user_enabled, resolve_auth_source

    for key, value in settings.items():
        monkeypatch.setenv("TRIUNE_" + key, value)
    seen = []

    def observe() -> None:
        seen.append((resolve_auth_source(), local_single_user_enabled()))

    monkeypatch.setattr(cli, "_run_background_server", observe)
    result = CliRunner().invoke(cli.cli, ["server", "--background", "--host", host])
    assert result.exit_code == 0, result.output
    assert seen == [expected]


@pytest.mark.parametrize(
    "host,settings",
    [
        ("127.0.0.1", {"AUTH_PROVIDER": "header"}),
        ("127.0.0.1", {"AUTH_PROVIDER": "header", "LOCAL_SINGLE_USER": "1"}),
        ("127.0.0.1", {"LOCAL_SINGLE_USER": "0"}),
        ("0.0.0.0", {"AUTH_ENABLED": "0"}),
        ("0.0.0.0", {"AUTH_PROVIDER": "header", "LOCAL_SINGLE_USER": "1"}),
    ],
)
def test_strict_header_server_cannot_be_replaced_by_single_user_child(
    startup_home: Path, monkeypatch: pytest.MonkeyPatch, host: str, settings: dict[str, str]
) -> None:
    from triune.host.local_server import LocalServerStartup
    from triune.server.auth import local_single_user_enabled

    for key, value in settings.items():
        monkeypatch.setenv("TRIUNE_" + key, value)

    spawn = Mock(return_value=LocalServerStartup("http://127.0.0.1:8765", True, None))
    monkeypatch.setattr(cli, "ensure_local_triune_server", spawn)
    result = CliRunner().invoke(cli.cli, ["server", "--background", "--host", host])
    assert result.exit_code == 0, result.output
    assert not local_single_user_enabled()
    spawn.assert_called_once_with()


@pytest.mark.parametrize("command", [["start"], ["host"], ["host", "enable"], ["run"]])
def test_direct_host_cannot_bypass_trusted_proxy(
    startup_home: Path, monkeypatch: pytest.MonkeyPatch, command: list[str]
) -> None:
    monkeypatch.setenv("TRIUNE_AUTH_PROVIDER", "header")
    monkeypatch.setenv("TRIUNE_LOCAL_SINGLE_USER", "1")
    monkeypatch.setattr(cli, "_find_daemon_record", lambda _: None)
    unexpected = Mock(side_effect=AssertionError("unexpected startup side effect"))
    monkeypatch.setattr(cli, "_adopt_ambient_credentials", unexpected)
    monkeypatch.setattr("triune.host.service.enable_user_host_service", unexpected)
    monkeypatch.setattr(cli, "ensure_local_triune_server", unexpected)
    monkeypatch.setattr(cli, "_reuse_existing_daemon_record", unexpected)
    result = CliRunner().invoke(cli.cli, command)
    assert result.exit_code == 1 and "--server" in result.output
    unexpected.assert_not_called()
