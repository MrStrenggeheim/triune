# Modified for Triune.
"""Offline checks for explicit live bench configuration."""

from __future__ import annotations

import json
import os
from dataclasses import replace
from pathlib import Path

import pytest
import yaml

from tests.harness_bench.profile import resolve_profile
from tests.harness_bench.runtime_env import bench_creds_skip_reason, resolve_bench_env
from triune.onboarding.provider_config import default_provider_for_harness


@pytest.fixture(autouse=True)
def _clean_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for prefix in ("OPENAI", "ANTHROPIC"):
        monkeypatch.delenv(f"{prefix}_BASE_URL", raising=False)
        monkeypatch.delenv(f"{prefix}_API_KEY", raising=False)


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d2f8ac51da6cc1"
)
def test_ambient_openai_wins_and_skips_resolver(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("OPENAI_BASE_URL", "https://api.example.test/v1")
    monkeypatch.setenv("OPENAI_API_KEY", "synthetic-openai")
    monkeypatch.setenv("ANTHROPIC_BASE_URL", "https://messages.example.test")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "synthetic-anthropic")
    agents, claude, codex, pi = (
        resolve_profile(name) for name in ("openai-agents", "claude-sdk", "codex", "pi")
    )
    env = resolve_bench_env(agents, claude, codex, pi)
    assert env.base_env["OPENAI_BASE_URL"] == "https://api.example.test/v1"
    assert env.base_env["OPENAI_API_KEY"] == "synthetic-openai"
    assert "synthetic" not in repr(env)

    # Server and native transports use the same isolated config as each other.
    config = (env.write_provider_config(tmp_path) / "config.yaml").read_text()
    assert "synthetic" not in config
    for harness, family in (("codex-native", "openai"), ("claude-native", "anthropic")):
        provider = default_provider_for_harness(yaml.safe_load(config), harness)
        assert provider is not None
        route = provider.family(family)
        assert route is not None
        assert route.base_url == os.environ[f"{family.upper()}_BASE_URL"]
        assert route.api_key == os.environ[f"{family.upper()}_API_KEY"]

    # Exercise the actual SDK adapters, including Pi's single-family selection.
    for profile in (agents, claude, codex, pi):
        spawn = env.sdk_env(profile)
        assert spawn[f"{profile.env_prefix}MODEL"] == profile.model
        assert f"{profile.env_prefix}GATEWAY_AUTH_COMMAND" not in spawn
        if profile in (claude, pi):
            assert spawn[f"{profile.env_prefix}API_KEY"] == "synthetic-anthropic"
            assert "synthetic-openai" not in str(spawn)
        else:
            assert spawn[f"{profile.env_prefix}GATEWAY_BASE_URL"] == "https://api.example.test/v1"
            assert spawn[f"{profile.env_prefix}API_KEY"] == "synthetic-openai"
            assert "synthetic-anthropic" not in str(spawn)
    assert json.loads(env.sdk_env(pi)["HARNESS_PI_GATEWAY_BASE_URLS"]) == {
        "claude": "https://messages.example.test"
    }
    pi_openai = env.sdk_env(replace(pi, model="gpt-5.4"))
    assert json.loads(pi_openai["HARNESS_PI_GATEWAY_BASE_URLS"]) == {
        "openai": "https://api.example.test/v1"
    }
    assert pi_openai["HARNESS_PI_API_KEY"] == "synthetic-openai"
    assert "HARNESS_PI_GATEWAY_AUTH_COMMAND" not in pi_openai
    assert "synthetic-anthropic" not in str(pi_openai)
    monkeypatch.setenv("OPENAI_BASE_URL", "https://other.example.test/v1")
    with pytest.raises(OSError, match="OPENAI_BASE_URL"):
        env.sdk_env(codex)
    assert env.sdk_env(claude)["HARNESS_CLAUDE_SDK_MODEL"] == claude.model


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-214707e45375e8"
)
def test_skip_reason_none_when_ambient(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("OPENAI_BASE_URL", "https://api.example.test/v1")
    monkeypatch.setenv("OPENAI_API_KEY", "synthetic")
    assert bench_creds_skip_reason(resolve_profile("codex")) is None
    assert bench_creds_skip_reason(resolve_profile("claude-sdk")) is not None
    monkeypatch.setenv("OPENAI_BASE_URL", "https://api.example.test/v1?token=private")
    with pytest.raises(OSError, match="OPENAI_BASE_URL") as err:
        resolve_bench_env(resolve_profile("codex"))
    assert "private" not in str(err.value)


def test_child_environment_selects_only_requested_routes(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("OPENAI_BASE_URL", "http://127.0.0.1:1234/mock/v1")
    monkeypatch.setenv("OPENAI_API_KEY", "synthetic-openai")
    monkeypatch.setenv("ANTHROPIC_BASE_URL", "https://messages.example.test")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "synthetic-anthropic")
    monkeypatch.setenv("TRIUNE_CONFIG_HOME", "/synthetic/config")
    monkeypatch.setenv("TRIUNE_AUTH_PROVIDER", "oidc")
    unrelated = (
        "CI_JOB_TOKEN",
        "SSH_AUTH_SOCK",
        "TRIUNE_OIDC_CLIENT_SECRET",
        "TRIUNE_RUNNER_TUNNEL_TOKEN",
        "HARNESS_CODEX_GATEWAY_AUTH_COMMAND",
        "OPENAI_CUSTOM_HEADERS",
        "TRIUNE_OPENAI_API_KEY",
        "HTTPS_PROXY",
        "UNRELATED_SETTING",
    )
    for name in unrelated:
        monkeypatch.setenv(name, "unrelated")
    codex = resolve_bench_env(resolve_profile("codex"))
    assert codex.base_env["OPENAI_BASE_URL"] == "http://127.0.0.1:1234/mock/v1"
    assert codex.base_env["OPENAI_API_KEY"] == "synthetic-openai"
    assert codex.base_env["TRIUNE_DISABLE_TELEMETRY"] == "1"
    assert codex.base_env["TRIUNE_AUTH_PROVIDER"] == "oidc"
    assert codex.base_env["PATH"] == os.environ["PATH"]
    assert not codex.base_env.keys() & set(unrelated)
    assert "TRIUNE_CONFIG_HOME" not in codex.base_env
    assert "ANTHROPIC_API_KEY" not in codex.base_env
    assert "ANTHROPIC_BASE_URL" not in codex.base_env
    claude = resolve_bench_env(resolve_profile("claude-native"))
    assert claude.base_env["ANTHROPIC_API_KEY"] == "synthetic-anthropic"
    assert "OPENAI_API_KEY" not in claude.base_env
    assert "OPENAI_BASE_URL" not in claude.base_env
    assert os.environ["OPENAI_CUSTOM_HEADERS"] == "unrelated"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d7b918a2773506"
)
def test_skip_reason_when_no_creds_anywhere() -> None:
    reason = bench_creds_skip_reason(resolve_profile("openai-agents"))
    assert reason is not None
    assert "OPENAI_BASE_URL" in reason and "OPENAI_API_KEY" in reason


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-82d73cbf7a2b04"
)
def test_skip_reason_none_when_gateway_not_required() -> None:
    assert bench_creds_skip_reason(resolve_profile("pi-native"), require_gateway=False) is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-7ce673e66f78a9"
)
def test_resolve_env_tolerates_missing_creds_when_gateway_optional() -> None:
    env = resolve_bench_env(resolve_profile("pi-native"), require_gateway=False)
    assert "OPENAI_API_KEY" not in env.base_env
    assert "OPENAI_BASE_URL" not in env.base_env
    assert env.provider_config == {}


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-0a20ec589a2ada"
)
def test_resolve_env_still_raises_when_gateway_required(monkeypatch: pytest.MonkeyPatch) -> None:
    profile = resolve_profile("openai-agents")
    with pytest.raises(OSError, match="OPENAI_API_KEY"):
        resolve_bench_env(profile)
    monkeypatch.setenv("OPENAI_API_KEY", "synthetic")
    monkeypatch.setenv("OPENAI_BASE_URL", "   ")
    monkeypatch.setenv("ANTHROPIC_BASE_URL", "https://messages.example.test")
    with pytest.raises(OSError, match="OPENAI_BASE_URL"):
        resolve_bench_env(profile)
    with pytest.raises(OSError, match="ANTHROPIC_API_KEY"):
        resolve_bench_env(resolve_profile("claude-sdk"))


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-8c6479a04bf0fb"
)
def test_resolve_env_uses_creds_when_present_even_if_optional(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("OPENAI_BASE_URL", "https://api.example.test/v1")
    monkeypatch.setenv("OPENAI_API_KEY", "synthetic")
    pi = replace(resolve_profile("pi-native"), model="gpt-5.4")
    monkeypatch.setenv("TRIUNE_CONFIG_HOME", "/synthetic/config")
    monkeypatch.setenv("CURSOR_API_KEY", "synthetic-cursor")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "orphan-key")
    env = resolve_bench_env(pi, require_gateway=False)
    assert env.base_env["OPENAI_API_KEY"] == "synthetic"
    assert env.base_env["OPENAI_BASE_URL"] == "https://api.example.test/v1"
    assert env.provider_config == {}
    assert env.base_env["TRIUNE_CONFIG_HOME"] == "/synthetic/config"
    assert "CURSOR_API_KEY" not in env.base_env
    claude = resolve_bench_env(replace(pi, model="claude-sonnet-4-6"), require_gateway=False)
    assert "OPENAI_API_KEY" not in claude.base_env
    assert "ANTHROPIC_API_KEY" not in claude.base_env
    cursor = resolve_bench_env(resolve_profile("cursor-native"), require_gateway=False)
    assert cursor.base_env["CURSOR_API_KEY"] == "synthetic-cursor"
    assert "OPENAI_API_KEY" not in cursor.base_env
    assert "ANTHROPIC_API_KEY" not in cursor.base_env
