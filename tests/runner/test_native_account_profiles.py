# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Synthetic account selection and cold-resume checks."""

import asyncio
import sys
from pathlib import Path
from types import ModuleType, SimpleNamespace
from unittest.mock import AsyncMock, Mock

import httpx
import pytest

from omnigent.harnesses.claude_native import main as claude
from omnigent.harnesses.codex_native import main as codex
from omnigent.harnesses.codex_native.app_server import (
    _bridge_account_login,
    _codex_resume_permission_params,
    build_codex_remote_args,
)
from omnigent.harnesses.codex_native.bridge import (
    bridge_dir_for_bridge_id,
    codex_home_for_bridge_dir,
)
from omnigent.runner.identity import RUNNER_ID_ENV_VAR
from omnigent.runner.native.account_profiles import (
    account_auth_env_unset,
    account_codex_bridge_id,
    account_history_has_context,
    record_account_runtime,
    require_committed_account_history,
    runner_account_home,
    runner_account_id,
    validate_codex_account_launch_args,
)


@pytest.mark.parametrize(
    "harness,config_env", [("codex-native", "CODEX_HOME"), ("claude-native", "CLAUDE_CONFIG_DIR")]
)
def test_runner_uses_only_the_host_bound_profile(monkeypatch, tmp_path, harness, config_env):
    account_id = "a" * 32
    module = ModuleType("omnigent.host.harness_accounts")
    profile_home = Mock(return_value=tmp_path)
    monkeypatch.setattr(module, "profile_home", profile_home, raising=False)
    monkeypatch.setitem(sys.modules, module.__name__, module)
    monkeypatch.setenv("TRIUNE_HARNESS_ACCOUNT_ID", account_id)
    monkeypatch.setenv(config_env, str(tmp_path))
    assert runner_account_id() == account_id
    assert runner_account_home(harness, account_id) == tmp_path
    profile_home.assert_called_once_with(harness, account_id)
    monkeypatch.setenv(config_env, str(tmp_path / "other"))
    with pytest.raises(RuntimeError, match="did not provision"):
        runner_account_home(harness, account_id)


def test_bridge_namespace_isolates_each_account_and_runner(monkeypatch):
    monkeypatch.setenv(RUNNER_ID_ENV_VAR, "runner-first")
    account_id = "a" * 32
    assert account_codex_bridge_id("conv", None) is None
    assert account_codex_bridge_id("conv", "default") is None
    first = account_codex_bridge_id("conv", account_id)
    assert first != account_codex_bridge_id("conv", "b" * 32)
    monkeypatch.setenv(RUNNER_ID_ENV_VAR, "runner-next")
    assert first != account_codex_bridge_id("conv", account_id)
    monkeypatch.setenv("TRIUNE_HARNESS_ACCOUNT_ID", "default")
    assert runner_account_id() == "default"
    monkeypatch.setenv("TRIUNE_HARNESS_ACCOUNT_ID", "../invalid")
    with pytest.raises(RuntimeError, match="Invalid runner harness account binding"):
        runner_account_id()


def test_default_switch_requires_committed_history_after_named_launch(tmp_path):
    default_bridge = tmp_path / "default"
    assert not require_committed_account_history(None, default_bridge)
    assert require_committed_account_history("default", default_bridge)
    record_account_runtime(tmp_path / "named", default_bridge)
    assert require_committed_account_history(None, default_bridge)


def test_codex_chat_homes_share_only_the_selected_login(tmp_path: Path, monkeypatch):
    monkeypatch.setenv(RUNNER_ID_ENV_VAR, "runner-first")
    monkeypatch.setattr("omnigent.harnesses.codex_native.bridge._BRIDGE_ROOT", tmp_path)
    source = tmp_path / "account"
    source.mkdir()
    (source / "auth.json").touch()
    (source / "config.toml").touch()
    first = account_codex_bridge_id("conv-first", "a" * 32)
    second = account_codex_bridge_id("conv-second", "a" * 32)
    assert first is not None and second is not None and first != second
    homes = [codex_home_for_bridge_dir(bridge_dir_for_bridge_id(key)) for key in (first, second)]
    for home in homes:
        home.mkdir(parents=True)
        _bridge_account_login(source, home)
        assert list(home.iterdir()) == [home / "auth.json"]
        assert (home / "auth.json").resolve() == source / "auth.json"
    other = tmp_path / "other"
    other.mkdir()
    (other / "auth.json").touch()
    with pytest.raises(RuntimeError, match="different login binding"):
        _bridge_account_login(other, homes[0])
    other_bridge = account_codex_bridge_id("conv-first", "b" * 32)
    assert other_bridge is not None
    other_private = codex_home_for_bridge_dir(bridge_dir_for_bridge_id(other_bridge))
    other_private.mkdir(parents=True)
    _bridge_account_login(other, other_private)
    assert (other_private / "auth.json").resolve() == other / "auth.json"
    assert codex_home_for_bridge_dir(bridge_dir_for_bridge_id("conv-first")) not in homes


def test_codex_named_account_preserves_ask_for_approval_permissions():
    args = [
        "--sandbox",
        "workspace-write",
        "--ask-for-approval",
        "on-request",
        "-c",
        'approvals_reviewer="user"',
    ]
    validate_codex_account_launch_args(args)
    launch_args = build_codex_remote_args(
        codex_args=args, thread_id=None, remote_url="ws://127.0.0.1:1234"
    )
    assert launch_args[: len(args)] == args
    assert _codex_resume_permission_params(args) == {
        "sandbox": "workspace-write",
        "approvalPolicy": "on-request",
        "approvalsReviewer": "user",
    }
    for override in (["-c", 'model_provider="other"'], ["--oss"], ["--local-provider=ollama"]):
        with pytest.raises(RuntimeError, match="CLI config overrides"):
            validate_codex_account_launch_args([*args, *override])


def test_missing_native_id_distinguishes_committed_context_from_a_first_prompt():
    metadata = {"type": "resource_event"}
    user = {"type": "message", "role": "user"}
    assistant = {"type": "message", "role": "assistant"}
    assert not account_history_has_context([metadata])
    assert account_history_has_context([metadata, user])
    assert not account_history_has_context([metadata, user], forwarding_prompt=True)
    assert account_history_has_context([metadata, user, assistant], forwarding_prompt=True)


def test_named_login_clears_ambient_auth_and_routing(monkeypatch):
    for name in ("OPENAI_BASE_URL", "DATABRICKS_CODEX_TOKEN", "CLAUDE_CODE_USE_BEDROCK"):
        monkeypatch.setenv(name, "unused-fixture")
    assert {"OPENAI_BASE_URL", "DATABRICKS_CODEX_TOKEN", "CODEX_API_KEY"} <= set(
        account_auth_env_unset("codex-native")
    )
    assert {"ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK"} <= set(
        account_auth_env_unset("claude-native")
    )


@pytest.fixture
def inline_resume_offloads(monkeypatch):
    async def inline_offload(func, *args, **kwargs):
        return func(*args, **kwargs)

    native_asyncio = SimpleNamespace(**{**vars(asyncio), "to_thread": inline_offload})
    monkeypatch.setattr(claude, "asyncio", native_asyncio)
    monkeypatch.setattr(codex, "asyncio", native_asyncio)


@pytest.mark.asyncio
async def test_profile_resume_rebuilds_both_native_histories_from_committed_items(
    monkeypatch, tmp_path, inline_resume_offloads
):
    monkeypatch.setattr("omnigent.harnesses.replay_budget.ENCODINGS", {})
    native_id = "019e96aa-0be2-7343-8d3b-6f914d60936b"
    workspace = tmp_path / "same workspace"
    workspace.mkdir()
    workspace_file = workspace / "notes.txt"
    workspace_file.write_text("workspace content", encoding="utf-8")
    monkeypatch.setenv(RUNNER_ID_ENV_VAR, "runner-first")
    monkeypatch.setattr("omnigent.harnesses.codex_native.bridge._BRIDGE_ROOT", tmp_path / "codex")
    items = [
        {
            "id": "msg_fixture",
            "response_id": "turn-fixture",
            "type": "message",
            "role": "user",
            "content": [{"type": "input_text", "text": "Committed @reference context"}],
        }
    ]
    transport = httpx.MockTransport(
        lambda _request: httpx.Response(200, json={"data": items, "has_more": False})
    )
    async with (
        asyncio.timeout(8),
        httpx.AsyncClient(base_url="http://fixture", transport=transport) as client,
    ):
        for account_id in ("default", "a" * 32, "b" * 32, "default"):
            bridge_id = account_codex_bridge_id("conv", account_id) or "conv"
            codex_home = codex_home_for_bridge_dir(bridge_dir_for_bridge_id(bridge_id))
            claude_home = tmp_path / "claude" / account_id
            monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(claude_home))
            rollout = await codex._ensure_local_codex_resume_rollout(
                client,
                session_id="conv",
                external_session_id=native_id,
                codex_home=codex_home,
                workspace=workspace,
                codex_path=None,
                model_provider="openai",
                require_committed_history=True,
            )
            transcript = await claude._ensure_local_claude_resume_transcript(
                client,
                session_id="conv",
                external_session_id=native_id,
                workspace=workspace,
                bridge_dir=tmp_path / "claude-bridge",
                require_committed_history=True,
            )
            assert transcript is not None
            assert rollout.is_relative_to(codex_home)
            assert transcript.is_relative_to(claude_home / "projects")
            for history in (rollout, transcript):
                body = history.read_text(encoding="utf-8")
                assert native_id in body
                assert str(workspace) in body
                assert "Committed @reference context" in body
                assert "Old default-only context" not in body
                if account_id == "default":
                    history.write_text(
                        body.replace("Committed @reference context", "Old default-only context"),
                        encoding="utf-8",
                    )
            assert workspace_file.read_text(encoding="utf-8") == "workspace content"


@pytest.mark.asyncio
async def test_profile_switch_refuses_local_resume_when_committed_history_is_unavailable(
    monkeypatch, tmp_path
):
    native_id = "019e96aa-0be2-7343-8d3b-6f914d60936b"
    codex_error = codex._CodexResumeHistoryUnavailableError("server unavailable")
    claude_error = claude._ResumeHistoryUnavailableError("server unavailable")
    monkeypatch.setattr(
        codex, "_fetch_all_session_items_for_codex_resume", AsyncMock(side_effect=codex_error)
    )
    monkeypatch.setattr(
        claude, "_fetch_all_session_items_for_claude_resume", AsyncMock(side_effect=claude_error)
    )
    codex_local = Mock()
    claude_local = Mock()
    dead_letters = AsyncMock()
    monkeypatch.setattr(codex, "_find_codex_rollout", codex_local)
    monkeypatch.setattr(codex, "_replay_dead_letters_before_resume", dead_letters)
    monkeypatch.setattr(claude, "_is_resumable_claude_transcript", claude_local, raising=False)
    monkeypatch.setattr(claude, "_claude_projects_dir", lambda: tmp_path)
    async with httpx.AsyncClient() as client:
        with pytest.raises(type(codex_error)):
            await codex._ensure_local_codex_resume_rollout(
                client,
                session_id="conv",
                external_session_id=native_id,
                codex_home=tmp_path,
                workspace=tmp_path,
                codex_path=None,
                model_provider="openai",
                require_committed_history=True,
            )
        with pytest.raises(type(claude_error)):
            await claude._ensure_local_claude_resume_transcript(
                client,
                session_id="conv",
                external_session_id=native_id,
                workspace=tmp_path,
                require_committed_history=True,
            )
    codex_local.assert_not_called()
    claude_local.assert_not_called()
    dead_letters.assert_not_called()


@pytest.mark.asyncio
async def test_empty_claude_history_can_start_fresh_after_switch(
    monkeypatch, tmp_path, inline_resume_offloads
):
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(tmp_path / "claude"))
    transport = httpx.MockTransport(
        lambda _request: httpx.Response(200, json={"data": [], "has_more": False})
    )
    async with httpx.AsyncClient(base_url="http://fixture", transport=transport) as client:
        transcript = await claude._ensure_local_claude_resume_transcript(
            client,
            session_id="conv",
            external_session_id="019e96aa-0be2-7343-8d3b-6f914d60936b",
            workspace=tmp_path,
            bridge_dir=tmp_path / "bridge",
            require_committed_history=True,
        )
    assert transcript is None
