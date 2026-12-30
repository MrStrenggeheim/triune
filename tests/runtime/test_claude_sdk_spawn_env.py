# Modified for Triune.
"""
Tests for ``_build_claude_sdk_spawn_env`` in
``triune/runtime/workflow.py``.

The spawn-env builder maps ``spec.executor`` fields to
``HARNESS_CLAUDE_SDK_*`` env vars that the claude-sdk harness wrap reads
at executor-construction time.  Mirrors the pattern of
``test_openai_agents_sdk_spawn_env.py`` for the openai-agents harness.

This is a unit test — no subprocess spawn, no real claude CLI.
"""

from __future__ import annotations

import os
from pathlib import Path

import pytest
import yaml as _yaml

from triune.runtime.workflow import _build_claude_sdk_spawn_env
from triune.spec.types import (
    AgentSpec,
    ApiKeyAuth,
    ExecutorSpec,
    LLMConfig,
)


@pytest.fixture(autouse=True)
def _isolate_global_config(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """
    Point TRIUNE_CONFIG_HOME at an empty temp dir for every test in
    this file so tests that don't explicitly set up a global config are
    not affected by the developer's real ``~/.triune/config.yaml``.

    :param monkeypatch: Pytest monkeypatch fixture.
    :param tmp_path: Temporary directory for the isolated config.
    """
    monkeypatch.setenv("TRIUNE_CONFIG_HOME", str(tmp_path))
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("USERPROFILE", str(tmp_path))


def _make_spec(
    *,
    model: str | None = "claude-sonnet-4-6",
    auth: ApiKeyAuth | None = None,
) -> AgentSpec:
    """
    Build a minimal claude-sdk :class:`AgentSpec` for spawn-env tests.

    :param model: Model identifier threaded into executor config and
        ``spec.llm``, e.g. ``"claude-sonnet-4-6"``.
    :param auth: Typed auth object placed on ``spec.executor.auth``.
        ``None`` omits it (harness falls back to legacy / global config).
    :returns: A populated :class:`AgentSpec`.
    """
    config: dict[str, object] = {"harness": "claude-sdk"}
    if model is not None:
        config["model"] = model
    return AgentSpec(
        spec_version=1,
        name="test-claude-sdk",
        instructions="You are a test agent.",
        executor=ExecutorSpec(type="triune", config=config, model=model, auth=auth),
        llm=LLMConfig(model=model) if model is not None else None,
    )


@pytest.mark.parametrize("preset", [None, "claude_code"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-a9dc4b179e904e"
)
def test_system_prompt_preset_is_scoped_to_the_agent(monkeypatch, preset) -> None:
    monkeypatch.setenv("HARNESS_CLAUDE_SDK_SYSTEM_PROMPT_PRESET", "claude_code")
    spec = _make_spec()
    if preset is not None:
        spec.executor.config["system_prompt_preset"] = preset
    env = _build_claude_sdk_spawn_env(spec, workdir=None)
    assert env["HARNESS_CLAUDE_SDK_SYSTEM_PROMPT_PRESET"] == (preset or "")


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-494e5fd5f3be2e"
)
def test_anthropic_prefixed_model_is_stripped_for_the_claude_cli() -> None:
    """
    ``executor.model: anthropic/<name>`` hands the claude CLI the bare
    ``<name>`` — the CLI rejects vendor-prefixed model ids.

    Failure means a spec pinning the provider-routed spelling gets its
    prefixed id forwarded verbatim to the Anthropic Messages endpoint,
    where the claude CLI errors with "There's an issue with the selected
    model".
    """
    spec = _make_spec(model="anthropic/claude-sonnet-4-6")
    env = _build_claude_sdk_spawn_env(spec, workdir=None)

    assert env["HARNESS_CLAUDE_SDK_MODEL"] == "claude-sonnet-4-6"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-2f161b6089201e"
)
def test_bare_model_is_passed_through_unchanged() -> None:
    """A bare (unprefixed) model id reaches the claude CLI as written."""
    spec = _make_spec(model="claude-sonnet-4-6")
    env = _build_claude_sdk_spawn_env(spec, workdir=None)

    assert env["HARNESS_CLAUDE_SDK_MODEL"] == "claude-sonnet-4-6"


def test_api_key_auth_passes_key_without_command() -> None:
    spec = _make_spec(model=None, auth=ApiKeyAuth(api_key="synthetic-key"))
    env = _build_claude_sdk_spawn_env(spec, workdir=None)

    assert env["HARNESS_CLAUDE_SDK_API_KEY"] == "synthetic-key"
    assert "HARNESS_CLAUDE_SDK_API_KEY_HELPER" not in env
    assert "HARNESS_CLAUDE_SDK_GATEWAY" not in env


def test_api_key_auth_with_special_chars_is_shell_safe() -> None:
    """Only the key slot can change with an inline key."""
    settings = []
    for key in ("synthetic", "synthetic-$weird 'key'"):
        spec = _make_spec(model=None, auth=ApiKeyAuth(api_key=key))
        env = _build_claude_sdk_spawn_env(spec, workdir=None)
        assert env.pop("HARNESS_CLAUDE_SDK_API_KEY") == key
        settings.append(env)
    assert settings[0] == settings[1]


def test_global_api_key_routes_to_custom_endpoint(tmp_path: Path) -> None:
    auth = {"type": "api_key", "api_key": "test-key", "base_url": "https://gateway.test/api"}
    (tmp_path / "config.yaml").write_text(_yaml.safe_dump({"auth": auth}))
    env = _build_claude_sdk_spawn_env(_make_spec())

    assert env["HARNESS_CLAUDE_SDK_GATEWAY"] == "true"
    assert env["HARNESS_CLAUDE_SDK_GATEWAY_BASE_URL"] == auth["base_url"]
    assert env["HARNESS_CLAUDE_SDK_API_KEY"] == auth["api_key"]
    assert "HARNESS_CLAUDE_SDK_GATEWAY_AUTH_COMMAND" not in env
    assert "HARNESS_CLAUDE_SDK_API_KEY_HELPER" not in env
