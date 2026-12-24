# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Exercise managed native account storage with disposable local fixtures."""

import asyncio
import os
import re
import subprocess
import sys
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from omnigent.host import harness_accounts as accounts
from omnigent.host import workbench_terminals
from omnigent.host.connect import HostProcess, _build_runner_env
from omnigent.host.frames import (
    HostLaunchRunnerFrame,
    HostStopRunnerFrame,
    HostTerminalRequestFrame,
    decode_host_frame,
)
from omnigent.host.identity import HostIdentity
from omnigent.onboarding import harness_install

pytestmark = pytest.mark.skipif(
    sys.platform != "linux", reason="Managed profile storage is Linux-only"
)


@pytest.fixture(autouse=True)
def isolated_account_data(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setattr(accounts, "data_dir", lambda: tmp_path)
    monkeypatch.setattr(accounts, "supports_harness_accounts", lambda: True)


def write_fixture(path):
    path.touch(mode=0o600)
    path.write_text("synthetic fixture")
    return path


@pytest.mark.parametrize(
    ("harness", "credential", "default_home"),
    [
        ("codex-native", "auth.json", ".codex"),
        ("claude-native", ".credentials.json", ".claude"),
    ],
)
def test_removal_deletes_only_selected_credentials(
    tmp_path, monkeypatch, harness, credential, default_home
):
    account = accounts.create_harness_account(harness, "  Work account  ")
    account_id = account["id"]
    assert re.fullmatch(r"[0-9a-f]{32}", account_id)
    assert account["name"] == "Work account"
    home = accounts.profile_home(harness, account_id)
    assert home.stat().st_mode & 0o777 == 0o700
    selected = write_fixture(home / credential)
    marker = write_fixture(home / "synthetic-session")
    sibling = accounts.create_harness_account(harness, "Sibling")
    sibling_home = accounts.profile_home(harness, sibling["id"])
    sibling_login = write_fixture(sibling_home / credential)
    default = tmp_path / default_home
    default.mkdir()
    default_login = write_fixture(default / credential)
    monkeypatch.setenv(accounts.PROFILE_ENV[harness], str(default))
    with pytest.raises(ValueError):
        accounts.remove_harness_account(harness, "default")
    for exclusive in (False, True):
        with accounts.use_harness_account(harness, account_id, exclusive=exclusive):
            with pytest.raises(accounts.HarnessAccountInUse):
                accounts.remove_harness_account(harness, account_id)
            assert selected.read_text() == "synthetic fixture"
            assert {**account, "signed_in": None} in accounts.list_harness_accounts(harness)

    accounts.remove_harness_account(harness, account_id)
    assert not selected.exists()
    assert marker.read_text() == sibling_login.read_text() == default_login.read_text()
    assert accounts.list_harness_accounts(harness) == [{**sibling, "signed_in": None}]
    with pytest.raises(FileNotFoundError):
        accounts.profile_home(harness, account_id)


@pytest.mark.parametrize("operation", ["rename", "unlink"])
def test_removal_error_preserves_selectable_account(monkeypatch, operation):
    harness = "codex-native"
    account = accounts.create_harness_account(harness, "Work")
    home = accounts.profile_home(harness, account["id"])
    credential = write_fixture(home / "auth.json")
    original = getattr(accounts.os, operation)

    def fail(source, *args, **kwargs):
        if source in {"auth.json", "account.json"}:
            raise PermissionError("fixture refusal")
        return original(source, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(accounts.os, operation, fail)
        with pytest.raises(PermissionError, match="fixture refusal"):
            accounts.remove_harness_account(harness, account["id"])
        assert accounts.profile_home(harness, account["id"]) == home
        assert credential.read_text() == "synthetic fixture"
        assert not (home.parent / "retired.json").exists()
    accounts.remove_harness_account(harness, account["id"])
    assert not credential.exists()


def test_removal_retries_retired_account_and_handles_unsigned_profile():
    harness = "claude-native"
    account_id = accounts.create_harness_account(harness, "Retired")["id"]
    home = accounts.profile_home(harness, account_id)
    credential = write_fixture(home / ".credentials.json")
    (home.parent / "account.json").rename(home.parent / "retired.json")
    assert not accounts.list_harness_accounts(harness)
    with pytest.raises(FileNotFoundError), accounts.use_harness_account(harness, account_id):
        pytest.fail("A retired profile cannot acquire a lease for use")

    accounts.remove_harness_account(harness, account_id)
    assert not credential.exists()
    accounts.remove_harness_account(harness, account_id)
    unsigned_id = accounts.create_harness_account(harness, "Unsigned")["id"]
    accounts.remove_harness_account(harness, unsigned_id)
    assert not accounts.list_harness_accounts(harness)


@pytest.mark.parametrize("component", ["data", "root", "harness", "account", "home", "lease"])
def test_removal_rejects_linked_storage(tmp_path, monkeypatch, component):
    harness = "codex-native"
    data = tmp_path / "data"
    monkeypatch.setattr(accounts, "data_dir", lambda: data)
    account_id = accounts.create_harness_account(harness, "Work")["id"]
    home = accounts.profile_home(harness, account_id)
    credential = write_fixture(home / "auth.json")
    entry = {
        "data": data,
        "root": home.parents[2],
        "harness": home.parents[1],
        "account": home.parent,
        "home": home,
        "lease": home.parent / "lease",
    }[component]
    target = tmp_path / "unmanaged"
    entry.rename(target)
    entry.symlink_to(target, target_is_directory=target.is_dir())
    with pytest.raises(ValueError, match="Invalid managed"):
        accounts.remove_harness_account(harness, account_id)
    assert credential.read_text() == "synthetic fixture"
    assert (home.parent / "account.json").is_file()
    assert not (home.parent / "retired.json").exists()


@pytest.mark.parametrize("kind", ["symlink", "hardlink", "directory", "fifo"])
def test_removal_rejects_hostile_credential_entry(tmp_path, kind):
    harness = "codex-native"
    account_id = accounts.create_harness_account(harness, "Work")["id"]
    home = accounts.profile_home(harness, account_id)
    credential = home / "auth.json"
    unmanaged = write_fixture(tmp_path / "unmanaged")
    if kind == "symlink":
        credential.symlink_to(unmanaged)
    elif kind == "hardlink":
        credential.hardlink_to(unmanaged)
    elif kind == "directory":
        credential.mkdir()
    else:
        os.mkfifo(credential, 0o600)

    with pytest.raises(ValueError, match="Invalid managed"):
        accounts.remove_harness_account(harness, account_id)
    assert accounts.list_harness_accounts(harness)[0]["signed_in"] is None
    assert unmanaged.read_text() == "synthetic fixture"
    assert accounts.profile_home(harness, account_id) == home
    assert not (home.parent / "retired.json").exists()


def test_removal_keeps_credential_deletion_in_the_open_profile(tmp_path, monkeypatch):
    harness = "codex-native"
    account_id = accounts.create_harness_account(harness, "Work")["id"]
    home = accounts.profile_home(harness, account_id)
    write_fixture(home / "auth.json")
    unmanaged = tmp_path / "unmanaged"
    unmanaged.mkdir()
    unmanaged_login = write_fixture(unmanaged / "auth.json")
    original_home = home.with_name("original-home")
    rename = os.rename

    def replace_home(source, target, **kwargs):
        rename(source, target, **kwargs)
        if source == "account.json":
            rename(home, original_home)
            home.symlink_to(unmanaged, target_is_directory=True)

    monkeypatch.setattr(accounts.os, "rename", replace_home)
    accounts.remove_harness_account(harness, account_id)
    assert not (original_home / "auth.json").exists()
    assert unmanaged_login.read_text() == "synthetic fixture"


def test_storage_rejects_traversal_and_linked_profile_homes(tmp_path):
    account_id = accounts.create_harness_account("claude-native", "Second")["id"]
    with pytest.raises(ValueError):
        accounts.profile_home("claude-native", "../host")
    with pytest.raises(ValueError):
        accounts.create_harness_account("../../outside", "Second")
    with pytest.raises(ValueError):
        accounts.create_harness_account("claude-native", "Control\ncharacter")
    with pytest.raises(FileNotFoundError):
        accounts.profile_home("codex-native", account_id)

    home = accounts.profile_home("claude-native", account_id)
    home.rmdir()
    home.symlink_to(tmp_path, target_is_directory=True)
    assert not accounts.list_harness_accounts("claude-native")
    with pytest.raises(ValueError, match="Invalid managed"):
        accounts.remove_harness_account("claude-native", account_id)


@pytest.mark.parametrize(
    ("harness", "credential", "status_args", "status_output"),
    [
        ("codex-native", "auth.json", ["login", "status"], b"Logged in"),
        ("claude-native", ".credentials.json", ["auth", "status"], b'{"loggedIn":true}'),
    ],
)
def test_switch_check_verifies_only_selected_profile(
    monkeypatch, harness, credential, status_args, status_output
):
    account_id = accounts.create_harness_account(harness, "Selected")["id"]
    assert accounts.list_harness_accounts(harness)[0]["signed_in"] is False
    frame = HostTerminalRequestFrame(
        "check-request",
        "accounts",
        "~",
        "harness_accounts",
        {"action": "check", "harness": harness, "account_id": account_id},
    )
    with pytest.raises(ValueError, match="Sign in"):
        HostProcess._harness_account_request(frame)
    home = accounts.profile_home(harness, account_id)
    credentials = home / credential
    credentials.write_text("synthetic fixture")
    credentials.chmod(0o600)
    if harness == "codex-native":
        config = home / "config.toml"
        config.write_text(config.read_text() + 'model = "fixture"\n')
    monkeypatch.setenv("CLAUDE_CODE_OAUTH_TOKEN", "ambient-fixture")
    monkeypatch.setenv("OPENAI_API_KEY", "ambient-fixture")
    monkeypatch.setattr(harness_install, "ui_login_binary", lambda slug: f"/synthetic/{slug}")
    exit_code = 0

    probes = []

    def run(argv, *, env, cwd, **_kwargs):
        probes.append(argv)
        assert argv[1:] == status_args
        assert cwd == home
        assert env[accounts.PROFILE_ENV[harness]] == str(home)
        assert "CLAUDE_CODE_OAUTH_TOKEN" not in env and "OPENAI_API_KEY" not in env
        return subprocess.CompletedProcess(argv, exit_code, stdout=status_output)

    monkeypatch.setattr(accounts.subprocess, "run", run)
    assert accounts.list_harness_accounts(harness)[0]["signed_in"] is None
    assert HostProcess._harness_account_request(frame) == {}
    for _ in range(3):
        assert accounts.list_harness_accounts(harness) == [
            {"id": account_id, "name": "Selected", "signed_in": True}
        ]
    assert len(probes) == 1
    credentials.unlink()
    write_fixture(credentials)
    assert accounts.list_harness_accounts(harness)[0]["signed_in"] is None
    assert HostProcess._harness_account_request(frame) == {}
    exit_code = 1
    if harness == "claude-native":
        status_output = b'{"loggedIn":false}'
    with pytest.raises(ValueError, match="Sign in"):
        HostProcess._harness_account_request(frame)
    expected = False if harness == "claude-native" else None
    assert accounts.list_harness_accounts(harness)[0]["signed_in"] is expected


@pytest.mark.parametrize(
    ("code", "output"),
    [(1, b'{"loggedIn":true}'), (0, b'{"loggedIn":"true"}'), (0, b"private fixture")],
)
async def test_claude_readiness_requires_positive_status_json(monkeypatch, code, output, caplog):
    harness = "claude-native"
    account_id = accounts.create_harness_account(harness, "Selected")["id"]
    home = accounts.profile_home(harness, account_id)
    write_fixture(home / ".credentials.json")
    monkeypatch.setattr(harness_install, "ui_login_binary", lambda _slug: "/synthetic/claude")
    monkeypatch.setattr(
        accounts.subprocess,
        "run",
        lambda argv, **_kwargs: subprocess.CompletedProcess(argv, code, stdout=output),
    )
    with pytest.raises(accounts.HarnessAccountProbeFailed) as exc:
        accounts.require_account_login(harness, home)
    assert accounts.account_error_response(exc.value)[0] == 502
    assert accounts.list_harness_accounts(harness)[0]["signed_in"] is None
    host = HostProcess(HostIdentity("host_synthetic", "Test"), "http://localhost:8000")
    result = await host._handle_launch(
        HostLaunchRunnerFrame(
            "launch", "fixture", str(home), harness=harness, harness_account_id=account_id
        )
    )
    assert result.status == "failed" and result.error_code is None
    assert result.error and "Could not verify" in result.error
    assert "private fixture" not in result.error + caplog.text


def test_default_claude_check_ignores_cached_positive(monkeypatch):
    binary = "/synthetic/claude"
    monkeypatch.setenv("ANTHROPIC_API_KEY", "synthetic")
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", "/synthetic/default")
    monkeypatch.setattr(harness_install, "ui_login_binary", lambda slug: binary)
    monkeypatch.setattr(harness_install, "harness_cli_binary", lambda key: binary)
    monkeypatch.setattr(harness_install, "_LOGIN_PROBE_CACHE", {})
    frame = HostTerminalRequestFrame(
        "check",
        "accounts",
        "~",
        "harness_accounts",
        {"action": "check_default", "harness": "claude-native"},
    )
    outputs = iter(['{"loggedIn":true}', '{"loggedIn":false}', "private fixture"])

    def run(argv, **kwargs):
        assert argv == [binary, "auth", "status"]
        assert kwargs["env"]["CLAUDE_CONFIG_DIR"] == "/synthetic/default"
        assert "ANTHROPIC_API_KEY" not in kwargs["env"]
        return subprocess.CompletedProcess(argv, 0, stdout=next(outputs))

    monkeypatch.setattr(accounts.subprocess, "run", run)
    assert HostProcess._harness_account_request(frame) == {"signed_in": True}
    assert harness_install.harness_cli_logged_in("anthropic")
    assert HostProcess._harness_account_request(frame) == {"signed_in": False}
    with pytest.raises(accounts.HarnessAccountProbeFailed):
        HostProcess._harness_account_request(frame)


@pytest.mark.parametrize(
    ("before", "login", "provider", "after"),
    [
        ("needs-auth", True, False, True),
        (True, False, False, "needs-auth"),
        (True, None, False, "auth-probe-failed"),
        (True, False, True, True),
        ("needs-auth", False, True, True),
        ("probe-failed", True, False, "probe-failed"),
        ("version-too-low", True, False, "version-too-low"),
    ],
)
async def test_default_check_publishes_before_reply(monkeypatch, before, login, provider, after):
    host = HostProcess(HostIdentity("host_synthetic", "Test"), "http://localhost:8000")
    host._replace_capabilities(
        {"claude-native": before, "native-claude": before, "claude-sdk": False}, {}
    )
    monkeypatch.setattr("omnigent.host.connect.claude_provider_configured", lambda: provider)

    def check(env):
        if login is None:
            raise harness_install.LoginProbeFailed
        return login

    monkeypatch.setattr(harness_install, "check_default_claude_login", check)
    sent = AsyncMock()
    monkeypatch.setattr(host, "_send_text", sent)
    frame = HostTerminalRequestFrame(
        "request",
        "accounts",
        "~",
        "harness_accounts",
        {"action": "check_default", "harness": "claude-native"},
    )
    await host._dispatch_host_frame(object(), frame)
    *updates, reply = [decode_host_frame(call.args[1]) for call in sent.await_args_list]
    if login is None:
        assert reply.error_status == 502 and not reply.payload
    else:
        assert reply.payload == {"signed_in": login}
    expected = {"claude-native": after, "native-claude": after, "claude-sdk": False}
    assert host._configured_harnesses == expected
    assert [update.configured_harnesses for update in updates] == (
        [expected] if before != after else []
    )


@pytest.mark.parametrize("slug", ["claude", "codex"])
@pytest.mark.parametrize("machine", [False, True])
async def test_logout_only_selected_subscription(tmp_path, monkeypatch, slug, machine):
    harness = f"{slug}-native"
    key = accounts.PROFILE_ENV[harness]
    monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("OPENAI_API_KEY", "ambient")
    monkeypatch.setenv("CLAUDE_CODE_OAUTH_TOKEN", "ambient")
    profile = accounts.create_harness_account(harness, "Work")
    named = accounts.profile_home(harness, profile["id"])
    default = tmp_path / f".{slug}"
    default.mkdir()
    home, sibling = (default, named) if machine else (named, default)
    account_id = "default" if machine else profile["id"]
    credential = "auth.json" if slug == "codex" else ".credentials.json"
    selected = write_fixture(home / credential)
    other = write_fixture(sibling / credential)
    marker = write_fixture(home / "history")
    monkeypatch.setattr(harness_install, "ui_login_binary", lambda name: f"/synthetic/{name}")
    monkeypatch.setattr("omnigent.host.connect.harness_launch_readiness", lambda _: "needs-auth")
    monkeypatch.setattr("omnigent.host.connect.claude_provider_configured", lambda: False)
    calls = []

    def run(argv, *, env, cwd, **kwargs):
        assert cwd == home and env.get(key) == (None if machine else str(home))
        assert "OPENAI_API_KEY" not in env and "CLAUDE_CODE_OAUTH_TOKEN" not in env
        assert argv[0] == f"/synthetic/{slug}"
        calls.append(argv[1:])
        if argv[-1] == "logout":
            selected.unlink()
            return subprocess.CompletedProcess(argv, 0, b"", b"")
        if slug == "codex":
            output = b"Logged in using ChatGPT" if selected.exists() else b"Not logged in"
            return subprocess.CompletedProcess(argv, int(not selected.exists()), b"", output)
        output = (
            b'{"loggedIn":true,"authMethod":"claude.ai"}'
            if selected.exists()
            else b'{"loggedIn":false}'
        )
        return subprocess.CompletedProcess(argv, 0, output, b"")

    monkeypatch.setattr(accounts.subprocess, "run", run)
    host = HostProcess(HostIdentity("host_synthetic", "Test"), "http://localhost:8000")
    host._replace_capabilities({harness: True}, {})
    sent = AsyncMock()
    monkeypatch.setattr(host, "_send_text", sent)
    frame = HostTerminalRequestFrame(
        "logout",
        "accounts",
        "~",
        "harness_accounts",
        {"action": "logout", "harness": harness, "account_id": account_id},
    )
    lease = (
        accounts.use_machine_login(harness)
        if machine
        else accounts.use_harness_account(harness, account_id)
    )
    with lease, pytest.raises(accounts.HarnessAccountInUse):
        host._harness_account_request(frame)
    assert not calls
    await host._dispatch_host_frame(object(), frame)
    reply = decode_host_frame(sent.await_args.args[1])
    assert reply.payload == {"signed_in": False}, reply.error
    assert host._configured_harnesses == {harness: "needs-auth" if machine else True}
    status = ["login", "status"] if slug == "codex" else ["auth", "status"]
    assert calls == [status, ["logout"] if slug == "codex" else ["auth", "logout"], status]
    assert marker.exists() and other.exists() and not selected.exists()
    assert accounts.profile_home(harness, profile["id"]) == named
    if not machine:
        assert accounts.list_harness_accounts(harness) == [{**profile, "signed_in": False}]


@pytest.mark.parametrize(
    "case", ["external", "redirect", "keyring", "timeout", "failed", "ambiguous", "still-in"]
)
def test_logout_refuses_external_or_unverified_result(tmp_path, monkeypatch, case):
    home = tmp_path / ".codex"
    home.mkdir()
    credential = write_fixture(home / "auth.json")
    monkeypatch.setenv("CODEX_HOME", str(tmp_path if case == "redirect" else home))
    if case == "keyring":
        write_fixture(home / "config.toml").write_text('cli_auth_credentials_store = "keyring"')
    monkeypatch.setattr(harness_install, "ui_login_binary", lambda _: "/synthetic/codex")
    calls = []

    def run(argv, **kwargs):
        calls.append(argv[-1])
        if case == "timeout":
            raise subprocess.TimeoutExpired(argv, 5)
        if case == "external":
            return subprocess.CompletedProcess(argv, 0, b"", b"API key configured")
        if case == "failed" and argv[-1] == "logout":
            return subprocess.CompletedProcess(argv, 1, b"", b"private-marker")
        if case == "ambiguous" and len(calls) == 3:
            return subprocess.CompletedProcess(argv, 1, b"", b"Error checking login status")
        return subprocess.CompletedProcess(argv, 0, b"", b"Logged in using ChatGPT")

    monkeypatch.setattr(accounts.subprocess, "run", run)
    with pytest.raises((ValueError, accounts.HarnessAccountProbeFailed)) as exc:
        accounts.logout_harness_account("codex-native", "default")
    assert "private-marker" not in str(exc.value)
    assert credential.exists()
    assert ("logout" in calls) == (case in {"failed", "ambiguous", "still-in"})


def test_claude_logout_rejects_external_login_and_credential_replacement(monkeypatch):
    harness = "claude-native"
    account_id = accounts.create_harness_account(harness, "Work")["id"]
    home = accounts.profile_home(harness, account_id)
    credential = write_fixture(home / ".credentials.json")
    monkeypatch.setattr(harness_install, "ui_login_binary", lambda _: "/synthetic/claude")
    replace = False

    def run(argv, **kwargs):
        assert argv[1:] == ["auth", "status"]
        if replace:
            credential.rename(home / "old")
            write_fixture(credential)
            return subprocess.CompletedProcess(
                argv, 0, b'{"loggedIn":true,"authMethod":"claude.ai"}'
            )
        return subprocess.CompletedProcess(argv, 0, b'{"loggedIn":true,"authMethod":"api_key"}')

    monkeypatch.setattr(accounts.subprocess, "run", run)
    with pytest.raises(ValueError, match="subscription"):
        accounts.logout_harness_account(harness, account_id)
    replace = True
    with pytest.raises(accounts.HarnessAccountInUse):
        accounts.logout_harness_account(harness, account_id)


def test_codex_readiness_rejects_non_file_auth_config(monkeypatch):
    harness = "codex-native"
    account_id = accounts.create_harness_account(harness, "Selected")["id"]
    home = accounts.profile_home(harness, account_id)
    write_fixture(home / "auth.json")
    (home / "config.toml").write_text('cli_auth_credentials_store = "keyring"\n')

    def unexpected_probe(_slug):
        pytest.fail("Unsafe settings must be rejected before locating a sign-in CLI")

    monkeypatch.setattr(harness_install, "ui_login_binary", unexpected_probe)
    with pytest.raises(ValueError, match="require file-backed sign-in"):
        accounts.require_account_login(harness, home)


@pytest.mark.parametrize("machine", [False, True])
async def test_named_login_uses_private_tty_and_holds_account_until_close(
    tmp_path, monkeypatch, machine
):
    account_id = accounts.create_harness_account("claude-native", "Test")["id"]
    home = accounts.profile_home("claude-native", account_id)
    monkeypatch.setenv("CLAUDE_CODE_OAUTH_TOKEN", "ambient-fixture")
    monkeypatch.setattr(harness_install, "ui_login_binary", lambda _slug: "/synthetic/claude")
    registry = workbench_terminals.HostWorkbenchTerminals(tmp_path / "terminals.json", ["bash"])
    instance = SimpleNamespace(
        launch=AsyncMock(), close=AsyncMock(), socket_path="private", tmux_target="login"
    )

    def create(_name, _channel, spec):
        if not machine:
            assert spec.env["CLAUDE_CONFIG_DIR"] == str(home)
            assert "CLAUDE_CODE_OAUTH_TOKEN" not in spec.env
        assert spec.inherit_env is machine and spec.log_file is None
        return SimpleNamespace(instance=instance, cwd=home)

    async def bridge(channel, **_kwargs):
        with pytest.raises(accounts.HarnessAccountInUse):
            accounts.logout_harness_account("claude-native", "default" if machine else account_id)
        if not machine:
            write_fixture(home / ".credentials.json")
        await channel.close(code=workbench_terminals.WS_CLOSE_TERMINAL_NOT_FOUND)

    async def send(frame):
        assert frame.event == "close"
        assert accounts.list_harness_accounts("claude-native")[0]["signed_in"] is (
            False if machine else None
        )

    monkeypatch.setattr(
        accounts.subprocess,
        "run",
        lambda *_args, **_kwargs: pytest.fail("Terminal close must not probe sign-in"),
    )

    async def immediate(function, *args, **kwargs):
        return function(*args, **kwargs)

    monkeypatch.setattr(workbench_terminals.asyncio, "to_thread", immediate)
    monkeypatch.setattr(workbench_terminals, "create_terminal_instance", create)
    monkeypatch.setattr(workbench_terminals, "bridge_tmux_control_to_websocket", bridge)
    async with asyncio.timeout(5):
        await registry.attach_harness_login(
            "claude", "private", send, AsyncMock(), account_id=None if machine else account_id
        )
    instance.close.assert_awaited_once()
    accounts.remove_harness_account("claude-native", account_id)


@pytest.mark.parametrize("machine", [False, True])
async def test_named_runner_uses_trusted_environment_and_holds_lease(
    tmp_path, monkeypatch, machine
):
    harness = "codex-native"
    account_id = accounts.create_harness_account(harness, "Selected")["id"]
    home = accounts.profile_home(harness, account_id)
    monkeypatch.setenv("OMNIGENT_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("CODEX_HOME", str(tmp_path / "ambient"))
    monkeypatch.setenv("OPENAI_API_KEY", "ambient-fixture")
    monkeypatch.setenv("OMNIGENT_RUNNER_ENV_PASSTHROUGH", accounts.ACCOUNT_ENV)
    monkeypatch.setenv(accounts.ACCOUNT_ENV, "untrusted-env")
    ambient = _build_runner_env(
        {
            "OPENAI_API_KEY": "ambient-fixture",
            "CODEX_HOME": "ambient",
            accounts.ACCOUNT_ENV: "untrusted-env",
            "OMNIGENT_RUNNER_ENV_PASSTHROUGH": accounts.ACCOUNT_ENV,
        },
        server_url="http://localhost:8000",
        runner_id="synthetic",
        binding_token="synthetic",
        workspace=str(tmp_path),
        parent_pid=0,
    )
    assert ambient["CODEX_HOME"] == "ambient" and ambient["OPENAI_API_KEY"] == "ambient-fixture"
    assert accounts.ACCOUNT_ENV not in ambient

    async def immediate(function, *args, **kwargs):
        return function(*args, **kwargs)

    monkeypatch.setattr(asyncio, "to_thread", immediate)
    monkeypatch.setattr(harness_install, "required_cli_readiness", lambda _harness: True)
    monkeypatch.setattr("omnigent.host.connect.harness_launch_readiness", lambda _: True)
    host = HostProcess(HostIdentity("host_synthetic", "Test"), "http://localhost:8000")
    monkeypatch.setattr(host, "_current_auth_token", lambda **_kwargs: None)
    invoked = []

    def verified(selected_harness, profile):
        invoked.append((selected_harness, profile))

    monkeypatch.setattr(accounts, "require_account_login", verified)
    process = SimpleNamespace(pid=1234, returncode=None)
    process.poll = lambda: process.returncode

    def spawn(env, *_args):
        if machine:
            assert not invoked and accounts.ACCOUNT_ENV not in env
        else:
            assert invoked == [(harness, home)]
            assert env[accounts.ACCOUNT_ENV] == account_id and env["CODEX_HOME"] == str(home)
            assert "OPENAI_API_KEY" not in env
        return process, tmp_path / "synthetic.log"

    async def stop(_proc, _reason):
        process.returncode = 0

    monkeypatch.setattr(host, "_spawn_runner_proc", spawn)
    monkeypatch.setattr(host, "_stop_runner_and_trigger", stop)
    try:
        result = await host._handle_launch(
            HostLaunchRunnerFrame(
                "launch",
                "test-token",
                str(tmp_path),
                harness=harness,
                harness_account_id="default" if machine else account_id,
            )
        )
        assert result.status == "launched" and result.runner_id is not None, result.error
        with pytest.raises(accounts.HarnessAccountInUse):
            accounts.logout_harness_account(harness, "default" if machine else account_id)
        stopped = await host._handle_stop(HostStopRunnerFrame("stop", result.runner_id))
        assert stopped.status == "stopped"
        with accounts.use_machine_login(harness, exclusive=True):
            pass
        accounts.remove_harness_account(harness, account_id)
    finally:
        for task in host._watcher_tasks:
            task.cancel()
        await asyncio.gather(*host._watcher_tasks, return_exceptions=True)


@pytest.mark.parametrize("op", ["harness_accounts", "claude_login", "harness_login"])
@pytest.mark.parametrize("error_type", [FileNotFoundError, ValueError, OSError])
async def test_named_account_errors_use_public_messages(tmp_path, monkeypatch, op, error_type):
    monkeypatch.setenv("OMNIGENT_DATA_DIR", str(tmp_path))
    host = HostProcess(HostIdentity("host_synthetic", "Test"), "http://localhost:8000")
    private_error = error_type("/synthetic/private/profile.json token-fixture")
    host_request = AsyncMock(side_effect=private_error)
    login_request = AsyncMock(side_effect=private_error)
    sent = AsyncMock()
    monkeypatch.setattr(host, "_run_host_subprocess_in_thread", host_request)
    monkeypatch.setattr(host._workbench_terminals, "attach_harness_login", login_request)
    monkeypatch.setattr(host, "_send_text", sent)

    if op == "harness_accounts":
        params = {"action": "check", "harness": "claude-native", "account_id": "a" * 32}
    else:
        params = {"harness": "claude", "account_id": "a" * 32, "channel_id": "b" * 32}
    frame = HostTerminalRequestFrame("request", "accounts", "~", op, params)
    await host._dispatch_host_frame(object(), frame)
    sent.assert_awaited_once()
    wire = sent.await_args.args[1]
    assert "/synthetic/private/" not in wire and "token-fixture" not in wire
    result = decode_host_frame(wire)
    expected_status = {FileNotFoundError: 404, ValueError: 400, OSError: 502}[error_type]
    assert result.error_status == expected_status
