# Modified for Triune.
"""Tests for ``_build_acp_spawn_env`` in ``triune/runtime/workflow.py``.

The builder resolves the picked ``acp:<slug>`` (carried in
``spec.executor.config["harness"]``) to a user-configured agent in the ``acp:``
config block and maps it to the ``HARNESS_ACP_*`` env vars the generic ACP
harness wrap reads. Like Goose, the agent owns its own auth, so no credential is
wired.

Unit test — no subprocess spawn. End-to-end verification of the wrap → executor
path lives in ``tests/inner/test_acp_executor.py``.
"""

from __future__ import annotations

import os
from pathlib import Path

import pytest
import yaml

from triune.errors import ErrorCode, TriuneError
from triune.runtime.workflow import _build_acp_cli_spawn_env, _build_acp_spawn_env
from triune.spec.types import AgentSpec, ExecutorSpec, LLMConfig, ProviderAuth

_AGENTS = [
    {"name": "Gemini CLI", "command": "gemini --experimental-acp"},
    {"name": "Goose", "command": "goose acp", "model": "gpt-5.3", "session_id_mode": "client"},
    {
        "name": "OpenClaw",
        "command": "openclaw acp --url https://gateway --token token",
        "triune_mcp": False,
    },
]
_MISSING = object()


@pytest.fixture(autouse=True)
def _isolate_config(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Path:
    """Point TRIUNE_CONFIG_HOME at a temp dir so the real config can't leak in."""
    monkeypatch.setenv("TRIUNE_CONFIG_HOME", str(tmp_path))
    return tmp_path


def _write_acp_config(tmp_path: Path, agents: list[dict] | None = None) -> None:
    (tmp_path / "config.yaml").write_text(
        yaml.safe_dump({"acp": {"agents": agents if agents is not None else _AGENTS}})
    )


def _make_spec(
    *,
    harness: str,
    model: str | None = None,
    acp_agent: object = _MISSING,
    permission_mode: str | None = None,
    provider: str | None = None,
) -> AgentSpec:
    config: dict[str, object] = {"harness": harness}
    if model is not None:
        config["model"] = model
    if acp_agent is not _MISSING:
        config["acp_agent"] = acp_agent
    if permission_mode is not None:
        config["permission_mode"] = permission_mode
    return AgentSpec(
        spec_version=1,
        name="test-acp",
        instructions="You are a test agent.",
        executor=ExecutorSpec(
            type="triune",
            config=config,
            model=model,
            auth=ProviderAuth(name=provider) if provider else None,
        ),
        llm=LLMConfig(model=model) if model is not None else None,
    )


def test_unbound_jcode_keeps_its_own_login() -> None:
    env = _build_acp_cli_spawn_env(_make_spec(harness="jcode"), harness="jcode")
    assert "JCODE_HOME" not in env
    assert "TRIUNE_JCODE_GATEWAY_KEY" not in env
    assert "HARNESS_ACP_MODEL" not in env


def test_bound_jcode_requires_a_token_from_the_selected_command(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from triune.inference_config import inference_config_scope

    monkeypatch.setenv("TRIUNE_HARNESS_TMP_PARENT", str(tmp_path))
    family = {
        "base_url": "https://gateway.example/v1",
        "wire_api": "chat",
        "auth_command": "echo synthetic",
        "models": {"default": "private/model"},
    }
    config = {
        "providers": {"custom": {"kind": "gateway", "openai": family}},
        "inference": {"harnesses": {"jcode": {"provider": "custom"}}},
    }
    spec = _make_spec(harness="jcode")
    with inference_config_scope(config):
        env = _build_acp_cli_spawn_env(spec, harness="jcode", session_id="selected")
    assert env["TRIUNE_JCODE_GATEWAY_KEY"] == "synthetic"
    assert env["HARNESS_ACP_MODEL"] == "private/model"
    assert "synthetic" not in (Path(env["JCODE_HOME"]) / "config.toml").read_text()

    family["auth_command"] = "exit 0"
    with inference_config_scope(config), pytest.raises(ValueError, match="no token"):
        _build_acp_cli_spawn_env(spec, harness="jcode", session_id="empty")


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-94d095d26a7001"
)
def test_slug_resolves_to_command(_isolate_config: Path) -> None:
    _write_acp_config(_isolate_config)
    env = _build_acp_spawn_env(_make_spec(harness="acp:goose"))
    assert env["HARNESS_ACP_COMMAND"] == "goose acp"
    assert env["HARNESS_ACP_NAME"] == "Goose"
    assert env["HARNESS_ACP_SESSION_ID_MODE"] == "client"
    assert env["HARNESS_ACP_TRIUNE_MCP"] == "1"
    # Per-agent model applies when the spec pins none.
    assert env["HARNESS_ACP_MODEL"] == "gpt-5.3"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-c4dd7d26a66678"
)
def test_other_slug_resolves_independently(_isolate_config: Path) -> None:
    _write_acp_config(_isolate_config)
    env = _build_acp_spawn_env(_make_spec(harness="acp:gemini-cli"))
    assert env["HARNESS_ACP_COMMAND"] == "gemini --experimental-acp"
    assert env["HARNESS_ACP_NAME"] == "Gemini CLI"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-8586d3cedb4ac2"
)
def test_bare_acp_falls_back_to_first_agent(_isolate_config: Path) -> None:
    """A bare ``acp`` id (slug lost) still launches the first configured agent."""
    _write_acp_config(_isolate_config)
    env = _build_acp_spawn_env(_make_spec(harness="acp"))
    assert env["HARNESS_ACP_COMMAND"] == "gemini --experimental-acp"


@pytest.mark.parametrize("harness", ["acp:nonexistent", "acp:"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-33ae8dd70c795a"
)
def test_unknown_slug_fails_instead_of_launching_first_agent(
    _isolate_config: Path, harness: str
) -> None:
    _write_acp_config(_isolate_config)
    with pytest.raises(TriuneError, match="not configured on this runner"):
        _build_acp_spawn_env(_make_spec(harness=harness))


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-005ba19ecac732"
)
def test_no_agents_omits_command(_isolate_config: Path) -> None:
    """With nothing configured, no command is written — the wrap errors at request time."""
    _write_acp_config(_isolate_config, agents=[])
    env = _build_acp_spawn_env(_make_spec(harness="acp"))
    assert "HARNESS_ACP_COMMAND" not in env


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b7ade53f866265"
)
def test_spec_model_overrides_agent_model(_isolate_config: Path) -> None:
    _write_acp_config(_isolate_config)
    env = _build_acp_spawn_env(_make_spec(harness="acp:goose", model="claude-sonnet-4-6"))
    assert env["HARNESS_ACP_MODEL"] == "claude-sonnet-4-6"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-1075a973539d03"
)
def test_retired_model_cannot_fall_back_to_agent_default(_isolate_config: Path) -> None:
    _write_acp_config(_isolate_config)
    with pytest.raises(TriuneError, match="Unsupported model route"):
        _build_acp_spawn_env(_make_spec(harness="acp:goose", model="databricks-old"))


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-5095d724217519"
)
def test_send_model_flag_forwarded(_isolate_config: Path) -> None:
    _write_acp_config(
        _isolate_config,
        agents=[{"name": "Qwen", "command": "qwen --acp", "send_model": True}],
    )
    env = _build_acp_spawn_env(_make_spec(harness="acp:qwen"))
    assert env["HARNESS_ACP_SEND_MODEL"] == "1"


def test_triune_mcp_flag_forwarded(_isolate_config: Path) -> None:
    _write_acp_config(_isolate_config)
    env = _build_acp_spawn_env(_make_spec(harness="acp:openclaw"))
    assert env["HARNESS_ACP_COMMAND"] == "openclaw acp --url https://gateway --token token"
    assert env["HARNESS_ACP_TRIUNE_MCP"] == "0"


def test_embedded_triune_mcp_flag_forwarded() -> None:
    env = _build_acp_spawn_env(
        _make_spec(
            harness="acp:openclaw",
            acp_agent={
                "name": "OpenClaw",
                "command": "openclaw acp",
                "triune_mcp": False,
            },
        )
    )
    assert env["HARNESS_ACP_TRIUNE_MCP"] == "0"


@pytest.mark.parametrize(
    "acp_agent",
    [
        None,
        "not-a-mapping",
        {},
        {"name": "Helper"},
        {"name": "Helper", "command": " "},
        {"name": "Helper", "command": "helper", "triune_mcp": "false"},
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-4f91664abf152f"
)
def test_malformed_embedded_agent_fails_loudly(acp_agent: object) -> None:
    with pytest.raises(ValueError, match="executor acp_agent"):
        _build_acp_spawn_env(_make_spec(harness="acp:helper", acp_agent=acp_agent))


def test_env_passthrough_names_are_forwarded(_isolate_config: Path) -> None:
    """Declared names reach the wrap so the agent can authenticate."""
    _write_acp_config(
        _isolate_config,
        agents=[
            {
                "name": "Grok Build",
                "command": "grok agent stdio",
                "env_passthrough": ["XAI_API_KEY", "GROK_TOKEN"],
            }
        ],
    )
    env = _build_acp_spawn_env(_make_spec(harness="acp:grok-build"))
    assert env["HARNESS_ACP_ENV_PASSTHROUGH"] == "XAI_API_KEY,GROK_TOKEN"


def test_env_passthrough_absent_when_undeclared(_isolate_config: Path) -> None:
    """No declaration writes no var, so the spawn env stays deny-by-default."""
    _write_acp_config(_isolate_config)
    env = _build_acp_spawn_env(_make_spec(harness="acp:goose"))
    assert "HARNESS_ACP_ENV_PASSTHROUGH" not in env


def test_embedded_agent_forwards_env_passthrough(_isolate_config: Path) -> None:
    """A spec-embedded one-shot agent declares names the same way."""
    _write_acp_config(_isolate_config, agents=[])
    spec = _make_spec(
        harness="acp:embedded",
        acp_agent={
            "name": "Embedded",
            "command": "agent stdio",
            "env_passthrough": ["XAI_API_KEY"],
        },
    )
    env = _build_acp_spawn_env(spec)
    assert env["HARNESS_ACP_ENV_PASSTHROUGH"] == "XAI_API_KEY"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-eb5d9b27366fab"
)
def test_embedded_agent_overrides_config_lookup(_isolate_config: Path) -> None:
    """An embedded agent is used even when the slug is configured.

    When a one-shot embedded agent is present, it takes precedence over a
    config-based lookup so the client-side resolution can work with remote
    servers: the local runner resolves acp:<slug> and embeds it, bypassing
    the need for the server to have that agent configured.
    """
    _write_acp_config(_isolate_config)  # write config with goose and others
    # Now pass an embedded agent with a different command
    env = _build_acp_spawn_env(
        _make_spec(
            harness="acp:goose",
            acp_agent={
                "name": "Different Goose",
                "command": "goose acp --custom-flag",
            },
        )
    )
    # The embedded command is used, not the one from config
    assert env["HARNESS_ACP_COMMAND"] == "goose acp --custom-flag"
    assert env["HARNESS_ACP_NAME"] == "Different Goose"


@pytest.mark.parametrize(
    "agent_fields",
    [
        # Qwen-shaped agent: client-side session id + send model
        {
            "name": "Qwen",
            "command": "qwen --acp",
            "session_id_mode": "client",
            "send_model": True,
            "model": "qwen-vl-max",
            "expected_session_id_mode": "client",
            "expected_send_model": True,
            "expected_model": "qwen-vl-max",
        },
        # Agent with MCP disabled
        {
            "name": "Custom",
            "command": "custom acp",
            "triune_mcp": False,
            "expected_triune_mcp": False,
        },
        # Agent with environment passthrough
        {
            "name": "GrokAgent",
            "command": "grok agent stdio",
            "env_passthrough": ["XAI_API_KEY"],
            "expected_env_passthrough": "XAI_API_KEY",
        },
        # Agent with model only
        {
            "name": "TestAgent",
            "command": "test --acp",
            "model": "test-model-v1",
            "expected_model": "test-model-v1",
        },
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b6fb0156481a54"
)
def test_embedded_agent_round_trip_preserves_all_fields(
    agent_fields: dict,
) -> None:
    """Embedded agents preserve all fields through the round-trip.

    What breaks if this fails: an agent configured with non-default values
    (e.g. Qwen with `session_id_mode: client`, OpenClaw with
    `triune_mcp: false`) silently loses these settings when launched via
    `--harness acp:<slug>`, causing incorrect spawn behavior at runtime.
    Example: Qwen expects the runner to generate the session id but switches
    to server mode, fails to send the model, and breaks Qwen's response
    generation.
    """
    agent_dict = {
        "name": agent_fields["name"],
        "command": agent_fields["command"],
    }
    # Add optional fields that were declared
    for field in ("model", "session_id_mode", "send_model", "triune_mcp", "env_passthrough"):
        if field in agent_fields:
            agent_dict[field] = agent_fields[field]

    env = _build_acp_spawn_env(_make_spec(harness="acp:test", acp_agent=agent_dict))

    # Core fields always present
    assert env["HARNESS_ACP_COMMAND"] == agent_fields["command"]
    assert env["HARNESS_ACP_NAME"] == agent_fields["name"]

    # session_id_mode preservation
    if "expected_session_id_mode" in agent_fields:
        assert env["HARNESS_ACP_SESSION_ID_MODE"] == agent_fields["expected_session_id_mode"], (
            f"session_id_mode not preserved: got {env.get('HARNESS_ACP_SESSION_ID_MODE')}"
        )

    # send_model preservation
    if "expected_send_model" in agent_fields:
        if agent_fields["expected_send_model"]:
            assert env["HARNESS_ACP_SEND_MODEL"] == "1"
        else:
            assert "HARNESS_ACP_SEND_MODEL" not in env

    # triune_mcp preservation
    if "expected_triune_mcp" in agent_fields:
        expected_mcp = "1" if agent_fields["expected_triune_mcp"] else "0"
        assert env["HARNESS_ACP_TRIUNE_MCP"] == expected_mcp

    # model preservation
    if "expected_model" in agent_fields:
        assert env["HARNESS_ACP_MODEL"] == agent_fields["expected_model"]

    # env_passthrough preservation
    if "expected_env_passthrough" in agent_fields:
        assert env["HARNESS_ACP_ENV_PASSTHROUGH"] == agent_fields["expected_env_passthrough"]


def test_permission_mode_threads_into_env_var(_isolate_config: Path) -> None:
    """``executor.config.permission_mode`` sets ``HARNESS_ACP_PERMISSION_MODE``.

    Closes spec -> spawn env; the wrap's half is covered in
    ``tests/inner/test_acp_executor.py``. Without this the option is inert:
    the child never learns the user opted out of approval cards.
    """
    _write_acp_config(_isolate_config)
    env = _build_acp_spawn_env(
        _make_spec(harness="acp:goose", permission_mode="bypassPermissions")
    )
    assert env["HARNESS_ACP_PERMISSION_MODE"] == "bypassPermissions"


def test_no_permission_mode_omits_env_var(_isolate_config: Path) -> None:
    """Absent ``permission_mode`` leaves the harness wrap on its ``auto`` default."""
    _write_acp_config(_isolate_config)
    assert "HARNESS_ACP_PERMISSION_MODE" not in _build_acp_spawn_env(
        _make_spec(harness="acp:goose")
    )


# ── Curated model list + env denylist forwarding ────────────────────────────


def _write_provider_config(tmp_path: Path, models: dict[str, str] | None = None) -> None:
    provider = {
        "kind": "gateway",
        "default": True,
        "anthropic": {
            "base_url": "https://gw.example.com/anthropic",
            "api_key": "sk-anthropic",
        },
        "openai": {
            "base_url": "https://gw.example.com/openai",
            "api_key": "sk-openai",
            "wire_api": "chat",
            "models": models or {},
        },
    }
    (tmp_path / "config.yaml").write_text(
        yaml.safe_dump({"acp": {"agents": _AGENTS}, "providers": {"bifrost": provider}})
    )


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b6967cb9c1e9cd"
)
def test_curated_model_list_is_independent_of_selection(_isolate_config: Path) -> None:
    """Selecting a model never changes the provider's approved catalog."""
    _write_provider_config(
        _isolate_config,
        {"default": "gpt-5.4", "reasoner": "deepseek-v4-pro"},
    )
    env = _build_acp_spawn_env(
        _make_spec(harness="acp:goose", model="deepseek-v4-pro", provider="bifrost")
    )
    assert env["HARNESS_ACP_MODEL"] == "deepseek-v4-pro"
    assert env["HARNESS_ACP_MODEL_LIST"] == "gpt-5.4,deepseek-v4-pro"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-878b5ba702afeb"
)
def test_provider_default_model_pins_launch_model(_isolate_config: Path) -> None:
    """An explicitly bound ACP agent honors its provider's default."""
    _write_provider_config(
        _isolate_config,
        {"default": "deepseek-v4-pro", "flash": "deepseek-v4-flash"},
    )
    env = _build_acp_spawn_env(_make_spec(harness="acp:gemini-cli", provider="bifrost"))
    assert env["HARNESS_ACP_MODEL"] == "deepseek-v4-pro"
    assert env["HARNESS_ACP_MODEL_LIST"] == "deepseek-v4-pro,deepseek-v4-flash"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-3b076dd83f3da8"
)
def test_unrelated_global_provider_leaves_acp_configuration_unchanged(
    _isolate_config: Path,
) -> None:
    _write_provider_config(_isolate_config, {"default": "model-a", "small": "model-b"})
    env = _build_acp_spawn_env(_make_spec(harness="acp:gemini-cli"))
    assert "HARNESS_ACP_MODEL" not in env
    assert "HARNESS_ACP_MODEL_LIST" not in env


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-c0f32a561e5450"
)
def test_default_only_provider_does_not_restrict_agent_models(_isolate_config: Path) -> None:
    _write_provider_config(_isolate_config, {"default": "model-a", "alias": "model-a"})
    env = _build_acp_spawn_env(
        _make_spec(harness="acp:goose", model="model-b", provider="bifrost")
    )
    assert env["HARNESS_ACP_MODEL"] == "model-b"
    assert "HARNESS_ACP_MODEL_LIST" not in env


def test_curated_spawn_rejects_unlisted_model(_isolate_config: Path) -> None:
    _write_provider_config(_isolate_config, {"default": "model-a", "small": "model-b"})
    with pytest.raises(TriuneError, match="configured model list"):
        _build_acp_spawn_env(_make_spec(harness="acp:goose", model="model-c", provider="bifrost"))


@pytest.mark.parametrize("embedded", [False, True])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-888139978592a6"
)
def test_explicit_acp_custom_model_is_preserved(
    _isolate_config: Path,
    embedded: bool,
) -> None:
    agent = {"name": "Helper", "command": "helper --acp", "model": "custom/model-a"}
    _write_acp_config(_isolate_config, agents=[agent])
    spec = _make_spec(harness="acp:helper", acp_agent=agent if embedded else _MISSING)
    assert _build_acp_spawn_env(spec)["HARNESS_ACP_MODEL"] == "custom/model-a"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-17fe55d4fa2a25"
)
def test_embedded_agent_without_model_uses_selected_provider_default(
    _isolate_config: Path,
) -> None:
    _write_provider_config(_isolate_config, {"default": "model-a", "small": "model-b"})
    env = _build_acp_spawn_env(
        _make_spec(
            harness="acp",
            provider="bifrost",
            acp_agent={"name": "Helper", "command": "helper --acp"},
        )
    )
    assert env["HARNESS_ACP_MODEL"] == "model-a"
    assert env["HARNESS_ACP_MODEL_LIST"] == "model-a,model-b"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d1f08b47a5c261"
)
def test_curated_provider_without_default_has_stable_launch_model(_isolate_config: Path) -> None:
    _write_provider_config(_isolate_config, {"fast": "model-a", "large": "model-b"})
    env = _build_acp_spawn_env(_make_spec(harness="acp:gemini-cli", provider="bifrost"))
    assert env["HARNESS_ACP_MODEL"] == "model-a"
    assert env["HARNESS_ACP_MODEL_LIST"] == "model-a,model-b"


@pytest.mark.parametrize("default_source", ["spec", "configured-agent", "embedded-agent"])
@pytest.mark.parametrize("model_override", [None, "model-b"])
def test_runner_rejects_unlisted_default_even_with_valid_override(
    _isolate_config: Path,
    default_source: str,
    model_override: str | None,
) -> None:
    """A valid pick cannot hide an invalid model that clearing the override would restore."""
    from triune.runner.app import _build_spawn_env_from_spec

    _write_provider_config(_isolate_config, {"default": "model-a", "large": "model-b"})
    spec = _make_spec(
        harness="acp:goose",
        model="old-model" if default_source == "spec" else None,
        provider="bifrost",
        acp_agent=(
            {"name": "Helper", "command": "helper --acp", "model": "old-model"}
            if default_source == "embedded-agent"
            else _MISSING
        ),
    )
    with pytest.raises(TriuneError, match="configured model list") as exc_info:
        _build_spawn_env_from_spec(spec, "acp", model_override=model_override)
    rejected_model = "gpt-5.3" if default_source == "configured-agent" else "old-model"
    assert rejected_model in str(exc_info.value)


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-cf709896e57b9f"
)
def test_runner_valid_override_preserves_original_default(_isolate_config: Path) -> None:
    from triune.runner.app import _build_spawn_env_from_spec

    _write_provider_config(_isolate_config, {"default": "model-a", "large": "model-b"})
    spec = _make_spec(harness="acp:goose", model="model-a", provider="bifrost")
    env = _build_spawn_env_from_spec(spec, "acp", model_override="model-b")
    assert env is not None
    assert env["HARNESS_ACP_MODEL"] == "model-b"
    assert env["HARNESS_ACP_DEFAULT_MODEL"] == "model-a"
    assert env["HARNESS_ACP_MODEL_LIST"] == "model-a,model-b"
    assert spec.executor.model == "model-a"


@pytest.mark.parametrize("failure", ["missing-provider", "resolution-error"])
@pytest.mark.parametrize("model_override", [None, "model-b"])
def test_runner_rejects_failed_explicit_provider_resolution(
    _isolate_config: Path,
    monkeypatch: pytest.MonkeyPatch,
    failure: str,
    model_override: str | None,
) -> None:
    """Neither a pinned model nor an override permits launch without resolving its policy."""
    from triune.runner.app import _build_spawn_env_from_spec

    _write_acp_config(_isolate_config)
    if failure == "resolution-error":

        def fail_resolution(*_args: object, **_kwargs: object) -> None:
            raise RuntimeError("provider configuration unavailable")

        monkeypatch.setattr("triune.runtime.workflow._resolve_provider_for_build", fail_resolution)
    spec = _make_spec(harness="acp:goose", model="model-a", provider="bifrost")
    expected_code = (
        ErrorCode.INVALID_INPUT if failure == "missing-provider" else ErrorCode.INTERNAL_ERROR
    )
    with pytest.raises(TriuneError) as error:
        _build_spawn_env_from_spec(spec, "acp", model_override=model_override)
    assert error.value.code == expected_code
    with pytest.raises(TriuneError):
        _build_acp_spawn_env(spec)


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-06f96e406919da"
)
def test_curated_model_list_absent_when_nothing_curated(_isolate_config: Path) -> None:
    """No models: map anywhere → no HARNESS_ACP_MODEL_LIST (uncurated op)."""
    _write_acp_config(_isolate_config)
    env = _build_acp_spawn_env(_make_spec(harness="acp:goose", model="gpt-5.3"))
    assert "HARNESS_ACP_MODEL_LIST" not in env


def test_env_unset_denylist_forwarded(
    monkeypatch: pytest.MonkeyPatch, _isolate_config: Path
) -> None:
    """TRIUNE_ACP_ENV_UNSET rides the spawn env so the wrap can scrub the CLI env."""
    _write_acp_config(_isolate_config)
    monkeypatch.setenv("TRIUNE_ACP_ENV_UNSET", "ANTHROPIC_AUTH_TOKEN,OPENAI_API_KEY")
    env = _build_acp_spawn_env(_make_spec(harness="acp:goose"))
    assert env["HARNESS_ACP_ENV_UNSET"] == "ANTHROPIC_AUTH_TOKEN,OPENAI_API_KEY"


def test_env_unset_absent_by_default(_isolate_config: Path) -> None:
    """Unset operator denylist forwards nothing — no scrubbing (safe default)."""
    _write_acp_config(_isolate_config)
    env = _build_acp_spawn_env(_make_spec(harness="acp:goose"))
    assert "HARNESS_ACP_ENV_UNSET" not in env


@pytest.mark.parametrize("model_override", [None, "session-model"])
@pytest.mark.parametrize("declared_harness", ["pi", "acp:gemini-cli"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-eaac9d974b9963"
)
def test_runner_override_selects_command_and_default_model(
    _isolate_config: Path, model_override: str | None, declared_harness: str
) -> None:
    from triune.runner.app import _build_spawn_env_from_spec

    _write_acp_config(_isolate_config)
    spec = _make_spec(harness=declared_harness)
    env = _build_spawn_env_from_spec(spec, "acp:goose", model_override=model_override)
    assert env is not None
    assert env["HARNESS_ACP_COMMAND"] == "goose acp"
    assert env["HARNESS_ACP_MODEL"] == (model_override or "gpt-5.3")
    assert env["HARNESS_ACP_DEFAULT_MODEL"] == "gpt-5.3"
    assert spec.executor.config["harness"] == declared_harness
    assert spec.executor.model is None


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-861a9b74d97a0c"
)
async def test_runner_config_resolution_preserves_acp_selection(_isolate_config: Path) -> None:
    from triune.runner.app import _resolve_harness_config

    _write_acp_config(_isolate_config)
    spec = _make_spec(harness="pi")

    async def resolve(_agent_id: str, _session_id: str | None) -> AgentSpec:
        return spec

    harness, env = await _resolve_harness_config(
        agent_id="agent", spec_resolver=resolve, session_id="session", harness_override="acp:goose"
    )
    assert harness == "acp"
    assert env is not None and env["HARNESS_ACP_COMMAND"] == "goose acp"
