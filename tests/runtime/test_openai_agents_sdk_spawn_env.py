# Modified for Triune.
"""
Tests for ``_build_openai_agents_sdk_spawn_env`` in
``triune/runtime/workflow.py``.

The spawn-env builder maps ``spec.executor`` fields to
``HARNESS_OPENAI_AGENTS_*`` env vars that the openai-agents harness
wrap reads at first-turn time. Mirrors the
the spawn-env pattern used by the other SDK-style harness tests.

This is a unit test — no subprocess spawn, no real httpx. End-to-end
verification of the spawn-env → wrap → runtime executor → gateway
path lives in the harness e2e tests.
"""

from __future__ import annotations

import os
import tempfile
from pathlib import Path

import pytest
import yaml as _yaml

from triune.errors import TriuneError
from triune.runtime.workflow import _build_openai_agents_sdk_spawn_env, _load_global_auth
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

    Redirect HOME as well to isolate Codex CLI configuration.

    Tests that need a specific global config write their own config.yaml
    into a separate temp dir and set TRIUNE_CONFIG_HOME themselves —
    that setenv call wins because monkeypatch applies in call order.
    """
    monkeypatch.setenv("TRIUNE_CONFIG_HOME", str(tmp_path))
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("USERPROFILE", str(tmp_path))


def _make_spec(
    *,
    model: str | None = "gpt-5.4-mini",
    use_responses: object | None = None,
    reasoning_item_id_policy: object | None = None,
    auth: ApiKeyAuth | None = None,
) -> AgentSpec:
    """
    Build a minimal openai-agents :class:`AgentSpec` for the
    spawn-env tests.

    :param model: ``spec.executor.config["model"]``; ``None`` omits
        the model from the executor config.
    :param use_responses: ``spec.executor.config["use_responses"]``;
        ``None`` omits it (executor default applies). The parser normally
        supplies this as a string, while direct callers may provide a bool.
    :param auth: Typed auth object placed on ``spec.executor.auth``;
        ``None`` omits it (harness falls back to legacy/env-var paths).
    :returns: A populated :class:`AgentSpec`.
    """
    config: dict[str, object] = {"harness": "openai-agents"}
    if model is not None:
        config["model"] = model
    if use_responses is not None:
        config["use_responses"] = use_responses
    if reasoning_item_id_policy is not None:
        config["reasoning_item_id_policy"] = reasoning_item_id_policy
    return AgentSpec(
        spec_version=1,
        name="test-openai-agents",
        instructions="You are a test agent.",
        executor=ExecutorSpec(type="triune", config=config, model=model, auth=auth),
        llm=LLMConfig(model=model) if model is not None else None,
    )


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-1004df8c915197"
)
def test_model_threads_into_env_var() -> None:
    """``executor.config["model"]`` is encoded into ``HARNESS_OPENAI_AGENTS_MODEL``."""
    env = _build_openai_agents_sdk_spawn_env(_make_spec(model="gpt-5.4-mini"))
    assert env["HARNESS_OPENAI_AGENTS_MODEL"] == "gpt-5.4-mini"


@pytest.mark.parametrize(
    ("use_responses", "expected"),
    [
        ("False", "false"),
        ("True", "true"),
        (False, "false"),
        (True, "true"),
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-0b73f7931e329f"
)
def test_use_responses_config_value_is_interpreted_as_boolean(
    monkeypatch: pytest.MonkeyPatch, use_responses: object, expected: str
) -> None:
    """Stringified YAML booleans must not be evaluated by Python truthiness."""
    monkeypatch.setattr(
        "triune.runtime.workflow._resolve_provider_for_build",
        lambda *args, **kwargs: None,
    )
    env = _build_openai_agents_sdk_spawn_env(
        _make_spec(model="gpt-4o", use_responses=use_responses)
    )
    assert env["HARNESS_OPENAI_AGENTS_USE_RESPONSES"] == expected


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-39d8b81993a4ef"
)
def test_use_responses_false_encodes_as_false_string() -> None:
    """``use_responses: false`` encodes as the string ``"false"``."""
    env = _build_openai_agents_sdk_spawn_env(_make_spec(use_responses=False))
    assert env["HARNESS_OPENAI_AGENTS_USE_RESPONSES"] == "false"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-7fb8addfe0d3ab"
)
def test_use_responses_true_encodes_as_true_string() -> None:
    """``use_responses: true`` encodes as the string ``"true"``."""
    env = _build_openai_agents_sdk_spawn_env(_make_spec(use_responses=True))
    assert env["HARNESS_OPENAI_AGENTS_USE_RESPONSES"] == "true"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-2765634b15ffd7"
)
def test_use_responses_absent_omits_env_var() -> None:
    """When ``use_responses`` is unset, the env var is omitted (harness default applies)."""
    env = _build_openai_agents_sdk_spawn_env(_make_spec(use_responses=None))
    assert "HARNESS_OPENAI_AGENTS_USE_RESPONSES" not in env


@pytest.mark.parametrize("policy", ["preserve", "omit"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-3bb2f587493ac6"
)
def test_reasoning_item_id_policy_threads_into_env_var(
    monkeypatch: pytest.MonkeyPatch,
    policy: str,
) -> None:
    monkeypatch.setattr(
        "triune.runtime.workflow._resolve_provider_for_build",
        lambda *args, **kwargs: None,
    )
    env = _build_openai_agents_sdk_spawn_env(
        _make_spec(model="gpt-4o", reasoning_item_id_policy=policy)
    )
    assert env["HARNESS_OPENAI_AGENTS_REASONING_ITEM_ID_POLICY"] == policy


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b231735cced901"
)
def test_reasoning_item_id_policy_absent_omits_env_var() -> None:
    env = _build_openai_agents_sdk_spawn_env(_make_spec(reasoning_item_id_policy=None))
    assert "HARNESS_OPENAI_AGENTS_REASONING_ITEM_ID_POLICY" not in env


@pytest.mark.parametrize("policy", ["invalid", True, ["preserve"]])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-a44399260fc2c4"
)
def test_reasoning_item_id_policy_rejects_invalid_values(policy: object) -> None:
    with pytest.raises(ValueError, match="reasoning_item_id_policy"):
        _build_openai_agents_sdk_spawn_env(_make_spec(reasoning_item_id_policy=policy))


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-53125dfea9ca7c"
)
def test_no_model_produces_no_model_env_var() -> None:
    """A spec with no model produces no ``HARNESS_OPENAI_AGENTS_MODEL`` env var."""
    env = _build_openai_agents_sdk_spawn_env(_make_spec(model=None))
    assert "HARNESS_OPENAI_AGENTS_MODEL" not in env


def test_api_key_auth_sets_api_key_env_var() -> None:
    """
    ``executor.auth: {type: api_key, api_key: sk-test}`` sets
    ``HARNESS_OPENAI_AGENTS_API_KEY``.

    Failure means ApiKeyAuth on the spec is silently dropped and the
    harness falls back to ambient OPENAI_API_KEY resolution instead.
    """
    spec = _make_spec(
        model="gpt-4o",
        auth=ApiKeyAuth(api_key="sk-test-456"),
    )
    env = _build_openai_agents_sdk_spawn_env(spec)

    assert env["HARNESS_OPENAI_AGENTS_API_KEY"] == "sk-test-456"


def test_spec_auth_takes_precedence_over_global_config(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """
    When the spec declares ``executor.auth``, the global config auth
    block is ignored.

    Failure means per-spec auth is silently overridden by the global
    config, breaking spec self-containment.
    """
    with tempfile.TemporaryDirectory() as td:
        cfg_path = Path(td) / "config.yaml"
        cfg_path.write_text(_yaml.dump({"auth": {"type": "api_key", "api_key": "global-key"}}))
        monkeypatch.setenv("TRIUNE_CONFIG_HOME", td)

        spec = _make_spec(
            model="gpt-5.4-mini",
            auth=ApiKeyAuth(api_key="spec-key"),
        )
        env = _build_openai_agents_sdk_spawn_env(spec)

    assert env["HARNESS_OPENAI_AGENTS_API_KEY"] == "spec-key"


def test_global_config_auth_used_when_spec_auth_absent(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """
    When the spec has no ``executor.auth``, the global config ``auth:``
    block provides the fallback credentials.

    Failure means users must declare auth in every agent YAML and
    cannot rely on the once-configured global default from
    ``triune setup``.
    """
    with tempfile.TemporaryDirectory() as td:
        cfg_path = Path(td) / "config.yaml"
        cfg_path.write_text(_yaml.dump({"auth": {"type": "api_key", "api_key": "global-key"}}))
        monkeypatch.setenv("TRIUNE_CONFIG_HOME", td)

        spec = _make_spec(model="gpt-5.4-mini", auth=None)
        env = _build_openai_agents_sdk_spawn_env(spec)

    assert env["HARNESS_OPENAI_AGENTS_API_KEY"] == "global-key"


@pytest.mark.parametrize(
    "auth",
    [
        {"type": "databricks", "profile": "old"},
        {"type": "api_key", "api_key": "private", "profile": "old"},
        {"type": "api_key", "api_key": "private", "base_url": " "},
        {"type": "api_key", "api_key": "$EMPTY_KEY"},
    ],
)
def test_invalid_global_auth_fails_before_ambient_selection(
    auth: dict[str, str], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "config.yaml").write_text(_yaml.safe_dump({"auth": auth}))
    monkeypatch.setenv("OPENAI_API_KEY", "ambient")
    monkeypatch.setenv("EMPTY_KEY", "")
    with pytest.raises(TriuneError) as error:
        _build_openai_agents_sdk_spawn_env(_make_spec())
    assert "private" not in str(error.value)


@pytest.mark.parametrize("config", ["profile: old", "auth: [", "auth: invalid", "- invalid"])
def test_global_auth_rejects_unusable_configuration(tmp_path: Path, config: str) -> None:
    (tmp_path / "config.yaml").write_text(config)
    with pytest.raises(TriuneError):
        _load_global_auth()


def test_load_global_auth_api_key(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """
    ``_load_global_auth()`` returns an :class:`ApiKeyAuth` when the
    config file has ``auth: {type: api_key, api_key: …}`` and expands
    env-var references.
    """
    monkeypatch.setenv("MY_GLOBAL_KEY", "sk-global-999")
    with tempfile.TemporaryDirectory() as td:
        cfg_path = Path(td) / "config.yaml"
        cfg_path.write_text(_yaml.dump({"auth": {"type": "api_key", "api_key": "$MY_GLOBAL_KEY"}}))
        monkeypatch.setenv("TRIUNE_CONFIG_HOME", td)
        result = _load_global_auth()

    assert isinstance(result, ApiKeyAuth)
    assert result.api_key == "sk-global-999"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-257a46d118bcbc"
)
def test_load_global_auth_missing_file(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """``_load_global_auth()`` returns ``None`` when no config file exists."""
    with tempfile.TemporaryDirectory() as td:
        monkeypatch.setenv("TRIUNE_CONFIG_HOME", td)
        result = _load_global_auth()

    assert result is None


def test_load_global_auth_api_key_with_base_url(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """
    ``_load_global_auth()`` parses ``base_url`` from the global config
    and expands env-var references in it.

    Failure means a user who configures a custom endpoint in
    ``~/.triune/config.yaml`` via an env-var reference has the
    literal ``$VAR`` string passed as the base URL.
    """
    monkeypatch.setenv("MY_GLOBAL_KEY", "sk-global-abc")
    monkeypatch.setenv("MY_BASE_URL", "https://my-gateway.example.com/v1")
    with tempfile.TemporaryDirectory() as td:
        cfg_path = Path(td) / "config.yaml"
        cfg_path.write_text(
            _yaml.dump(
                {
                    "auth": {
                        "type": "api_key",
                        "api_key": "$MY_GLOBAL_KEY",
                        "base_url": "$MY_BASE_URL",
                    }
                }
            )
        )
        monkeypatch.setenv("TRIUNE_CONFIG_HOME", td)
        result = _load_global_auth()

    assert isinstance(result, ApiKeyAuth)
    assert result.api_key == "sk-global-abc"
    assert result.base_url == "https://my-gateway.example.com/v1"


def test_load_global_auth_unresolved_env_var_raises(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """
    ``_load_global_auth()`` raises when ``api_key`` contains an unresolved
    ``$VAR`` reference (the env var is not set).

    Failure means a config with ``api_key: $MISSING_KEY`` silently passes
    the literal ``$MISSING_KEY`` string to the API, producing a confusing
    401 "invalid API key" error rather than a clear configuration error.
    """
    from triune.errors import TriuneError

    monkeypatch.delenv("MISSING_KEY", raising=False)
    with tempfile.TemporaryDirectory() as td:
        cfg_path = Path(td) / "config.yaml"
        cfg_path.write_text(_yaml.dump({"auth": {"type": "api_key", "api_key": "$MISSING_KEY"}}))
        monkeypatch.setenv("TRIUNE_CONFIG_HOME", td)

        with pytest.raises(TriuneError):
            _load_global_auth()


def test_api_key_auth_base_url_sets_base_url_env_var() -> None:
    """
    ``executor.auth: {type: api_key, base_url: …}`` writes
    ``HARNESS_OPENAI_AGENTS_GATEWAY_BASE_URL`` alongside the API key.

    Failure means the custom endpoint declared in the spec is silently
    dropped and the executor uses the default OpenAI endpoint instead.
    """
    spec = _make_spec(
        model="gpt-4o",
        auth=ApiKeyAuth(api_key="sk-test-789", base_url="https://my-gw.example.com/v1"),
    )
    env = _build_openai_agents_sdk_spawn_env(spec)

    assert env["HARNESS_OPENAI_AGENTS_API_KEY"] == "sk-test-789"
    assert env["HARNESS_OPENAI_AGENTS_GATEWAY_BASE_URL"] == "https://my-gw.example.com/v1"


def test_api_key_auth_without_base_url_omits_base_url_env_var() -> None:
    """
    When ``executor.auth.base_url`` is absent, the base-URL env var is
    not written so the executor uses the default OpenAI endpoint.
    """
    spec = _make_spec(model="gpt-4o", auth=ApiKeyAuth(api_key="sk-test-000"))
    env = _build_openai_agents_sdk_spawn_env(spec)

    assert env["HARNESS_OPENAI_AGENTS_API_KEY"] == "sk-test-000"
    assert "HARNESS_OPENAI_AGENTS_GATEWAY_BASE_URL" not in env
