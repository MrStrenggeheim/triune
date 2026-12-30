# Modified for Triune.
"""
Tests for the generic-provider routing branch of the per-harness spawn-env
builders in ``triune/runtime/workflow.py``.

Test provider selection and the exact environment passed to each harness.
"""

from __future__ import annotations

import json
import logging
import os
import socket
import sys
import time
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
import yaml as _yaml

from triune.errors import TriuneError
from triune.onboarding import ambient, harness_install
from triune.runtime.workflow import (
    _build_antigravity_spawn_env,
    _build_claude_sdk_spawn_env,
    _build_codex_spawn_env,
    _build_copilot_spawn_env,
    _build_cursor_spawn_env,
    _build_goose_spawn_env,
    _build_hermes_spawn_env,
    _build_kimi_spawn_env,
    _build_openai_agents_sdk_spawn_env,
    _build_pi_spawn_env,
    _build_qwen_spawn_env,
    _resolve_catalog_default_model,
    _resolve_provider_for_build,
)
from triune.spec.types import (
    AgentSpec,
    ApiKeyAuth,
    ExecutorSpec,
    LLMConfig,
    ProviderAuth,
)

_CATALOG_DEFAULTS = {
    ("anthropic", "claude"): "catalog-anthropic-default",
    ("openai", "openai"): "catalog-openai-default",
}


@pytest.fixture(autouse=True)
def _clear_ambient_keys(monkeypatch: pytest.MonkeyPatch) -> None:
    """
    Clear ambient vendor keys and gateway routing so they cannot leak into
    the spawn env.

    Ambient provider detection pairs API keys with their endpoint settings.
    Clear both so a developer's configured gateway cannot redirect test requests.

    :param monkeypatch: Pytest monkeypatch fixture.
    """
    for var in (
        "ANTHROPIC_API_KEY",
        "OPENAI_API_KEY",
        "OPENAI_BASE_URL",
        "ANTHROPIC_BASE_URL",
        "ANTHROPIC_MODEL",
        "ANTHROPIC_CUSTOM_HEADERS",
    ):
        monkeypatch.delenv(var, raising=False)
        monkeypatch.delenv(f"TRIUNE_{var}", raising=False)
    monkeypatch.setattr(
        "triune.runtime.workflow._resolve_catalog_default_model",
        lambda provider_name, family, *, context: _CATALOG_DEFAULTS[(provider_name, family)],
    )
    monkeypatch.setattr(
        "triune.models.model_catalog.resolve_catalog_model",
        lambda provider_name, *, family, **kwargs: SimpleNamespace(
            model_id=_CATALOG_DEFAULTS[(provider_name, family)]
        ),
    )


@pytest.fixture(autouse=True)
def _isolate_ambient_provider_state(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """Isolate host state ambient provider detection reads (issue #4279).

    Ambient sources leak past ``$TRIUNE_CONFIG_HOME``:

    - Redirect HOME and USERPROFILE to isolate CLI configuration.
    - On macOS ``_claude_login_detected()`` falls back to ``claude auth status``,
      which reads the **Keychain** — no ``$HOME`` override can hide it. A
      signed-in Mac would inject a ``subscription`` provider that outranks the
      test's own configured entry, so stub it to "not logged in". Tests that
      exercise a detected login can still override this in call order.
    """
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("USERPROFILE", str(tmp_path))
    monkeypatch.setattr("triune.onboarding.ambient._claude_login_detected", lambda: False)
    monkeypatch.setattr(ambient, "CLAUDE_CODE_MANAGED_SETTINGS_PATHS", ())


@pytest.fixture
def config_home(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Path:
    """
    Point ``$TRIUNE_CONFIG_HOME`` at an isolated temp dir.

    Both the readout (provider_config) and the spawn-env builders read the
    global config through this env var, so writing a ``config.yaml`` under
    *tmp_path* exercises the real file-loading path the runtime uses.

    :param monkeypatch: Pytest monkeypatch fixture.
    :param tmp_path: Per-test temp directory.
    :returns: The temp directory used as the config home.
    """
    monkeypatch.setenv("TRIUNE_CONFIG_HOME", str(tmp_path))
    return tmp_path


def _write_config(config_home: Path, config: dict[str, object]) -> None:
    """
    Write *config* as ``config.yaml`` under *config_home*.

    :param config_home: The ``$TRIUNE_CONFIG_HOME`` directory.
    :param config: The config mapping to serialize, e.g.
        ``{"providers": {"openrouter": {...}}}``.
    """
    (config_home / "config.yaml").write_text(_yaml.safe_dump(config))


def _make_spec(
    *,
    harness: str,
    model: str | None = None,
    use_responses: object | None = None,
    auth: ApiKeyAuth | ProviderAuth | None = None,
    os_env: object | None = None,
) -> AgentSpec:
    """
    Build a minimal :class:`AgentSpec` for a given harness.

    :param harness: Harness name placed in ``executor.config["harness"]``,
        e.g. ``"claude-sdk"`` / ``"codex"`` / ``"openai-agents"`` / ``"pi"``.
    :param model: Spec-level model, e.g. ``"my-model"``. ``None`` omits it
        so the provider family's ``models.default`` supplies the model.
    :param use_responses: ``executor.config["use_responses"]``. ``None`` omits
        it; strings model values produced by standard bundle parsing.
    :param auth: Typed auth on ``spec.executor.auth``. ``None`` omits it, so
        the no-auth global-default provider path applies.
    :returns: A populated :class:`AgentSpec`.
    """
    config: dict[str, object] = {"harness": harness}
    if model is not None:
        config["model"] = model
    if use_responses is not None:
        config["use_responses"] = use_responses
    return AgentSpec(
        spec_version=1,
        name=f"test-{harness}",
        instructions="You are a test agent.",
        executor=ExecutorSpec(type="triune", config=config, model=model, auth=auth),
        llm=LLMConfig(model=model) if model is not None else None,
        os_env=os_env,  # type: ignore[arg-type]
    )


@pytest.mark.parametrize(
    ("harness", "build"),
    [
        ("antigravity", _build_antigravity_spawn_env),
        ("cursor", _build_cursor_spawn_env),
        ("copilot", _build_copilot_spawn_env),
    ],
)
@pytest.mark.parametrize("endpoint", ["https://synthetic-user@gateway.invalid/v1", "", " ", None])
def test_fixed_endpoint_sdk_rejects_misdirected_or_blank_credentials(
    harness, build, endpoint, monkeypatch, caplog
) -> None:
    auth = ApiKeyAuth(api_key="synthetic-key" if endpoint is not None else " ", base_url=endpoint)
    spec = _make_spec(harness=harness, auth=auth)
    resolve_model = Mock(side_effect=AssertionError("unexpected environment construction"))
    spawn = AsyncMock(side_effect=AssertionError("unexpected process launch"))
    monkeypatch.setattr("triune.runtime.workflow._resolve_spec_model", resolve_model)
    monkeypatch.setattr("asyncio.create_subprocess_exec", spawn)
    with pytest.raises(
        TriuneError, match="base_url" if endpoint is not None else "nonempty"
    ) as err:
        build(spec)
    resolve_model.assert_not_called()
    spawn.assert_not_called()
    assert "synthetic" not in str(err.value) + caplog.text


def _assert_static_key(env: dict[str, str], prefix: str, expected: str) -> None:
    assert env[f"{prefix}_API_KEY"] == expected
    assert f"{prefix}_GATEWAY_AUTH_COMMAND" not in env
    assert f"{prefix}_API_KEY_HELPER" not in env


def _key_family(
    base_url: str,
    api_key: str,
    default_model: str,
    *,
    wire_api: str | None = None,
) -> dict[str, object]:
    """
    Build a single provider-family config block (inline static key).

    :param base_url: Family endpoint base URL, e.g.
        ``"https://openrouter.ai/api/v1"``.
    :param api_key: Inline static key value, e.g. ``"sk-test-123"``.
    :param default_model: The family's ``models.default``, e.g. ``"gpt-4o"``.
    :returns: A family mapping ready to nest under a provider entry.
    """
    family: dict[str, object] = {
        "base_url": base_url,
        "api_key": api_key,
        "models": {"default": default_model},
    }
    if wire_api is not None:
        family["wire_api"] = wire_api
    return family


def _anthropic_default_config() -> dict[str, object]:
    """
    Return a config with a single ``default: true`` anthropic ``key`` provider.

    :returns: A config mapping for an anthropic-family default provider.
    """
    return {
        "providers": {
            "vendor-anthropic": {
                "kind": "key",
                "default": True,
                "anthropic": _key_family(
                    "https://anthropic.example.com/v1",
                    "sk-ant-secret",
                    "claude-default-model",
                ),
            }
        }
    }


def _openai_default_config() -> dict[str, object]:
    """
    Return a config with a single ``default: true`` openai ``key`` provider.

    :returns: A config mapping for an openai-family default provider.
    """
    return {
        "providers": {
            "vendor-openai": {
                "kind": "key",
                "default": True,
                "openai": _key_family(
                    "https://openai.example.com/v1",
                    "sk-oai-secret",
                    "gpt-default-model",
                ),
            }
        }
    }


# ── Global-default selection, per harness ──────────────────────────────────


def test_claude_sdk_uses_anthropic_global_default(config_home: Path) -> None:
    """
    A ``default: true`` anthropic provider routes the claude-sdk harness.

    The SDK must receive the URL, auth command, model and gateway flag together.
    """
    _write_config(config_home, _anthropic_default_config())
    spec = _make_spec(harness="claude-sdk")  # no auth, no model → use default

    env = _build_claude_sdk_spawn_env(spec, workdir=None)

    assert env["HARNESS_CLAUDE_SDK_GATEWAY"] == "true"
    assert env["HARNESS_CLAUDE_SDK_GATEWAY_BASE_URL"] == "https://anthropic.example.com/v1"
    # Host is the origin (scheme://netloc) of the base URL, not the full URL.
    _assert_static_key(env, "HARNESS_CLAUDE_SDK", "sk-ant-secret")
    # No spec model → the family's models.default supplies the model.
    assert env["HARNESS_CLAUDE_SDK_MODEL"] == "claude-default-model"


def test_detected_ambient_key_routes_with_no_config(
    config_home: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A fresh machine with only an ambient key routes via the detected provider.

    No ``config.yaml`` is written — the only credential is an ambient
    ``ANTHROPIC_API_KEY``. The spawn-env builder must merge that detection
    (``effective_config_with_detected``) and route the claude-sdk harness
    through it, so "first run without configure" works. Failure means a
    fresh machine would emit no gateway vars and the harness would hit
    api.anthropic.com with no key. HOME is isolated so a real CLI login on
    the test box can't shadow the env-key detection.
    """
    monkeypatch.setenv("HOME", str(config_home))
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-detected")
    spec = _make_spec(harness="claude-sdk")  # no auth, no config file

    env = _build_claude_sdk_spawn_env(spec, workdir=None)

    # The detected anthropic key became the routed provider.
    assert env["HARNESS_CLAUDE_SDK_GATEWAY"] == "true"
    assert env["HARNESS_CLAUDE_SDK_GATEWAY_BASE_URL"] == "https://api.anthropic.com"
    _assert_static_key(env, "HARNESS_CLAUDE_SDK", "sk-ant-detected")
    # No pinned model on the detected entry → the catalog default fills in
    # (non-empty), rather than leaving the model unset.
    assert env["HARNESS_CLAUDE_SDK_MODEL"]


def test_global_auth_beats_ambient_key(config_home: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _write_config(config_home, {"auth": {"type": "api_key", "api_key": "test-key"}})
    monkeypatch.setenv("HOME", str(config_home))
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-shadow")
    spec = _make_spec(harness="claude-sdk")  # no executor.auth, no providers:

    env = _build_claude_sdk_spawn_env(spec, workdir=None)

    _assert_static_key(env, "HARNESS_CLAUDE_SDK", "test-key")
    # The ambient key never leaked into the spawn env (no provider shadowing).
    assert "sk-ant-shadow" not in repr(env)


def test_codex_uses_openai_global_default(config_home: Path) -> None:
    """
    A ``default: true`` openai provider routes the codex harness.

    Asserts the codex gateway vars plus ``HARNESS_CODEX_WIRE_API`` defaulting
    to ``responses``. Failure means codex is not picking up the openai-family
    default, or the wire-API default regressed.
    """
    _write_config(config_home, _openai_default_config())
    spec = _make_spec(harness="codex")

    env = _build_codex_spawn_env(spec, workdir=None)

    assert env["HARNESS_CODEX_GATEWAY"] == "true"
    assert env["HARNESS_CODEX_GATEWAY_BASE_URL"] == "https://openai.example.com/v1"
    _assert_static_key(env, "HARNESS_CODEX", "sk-oai-secret")
    assert env["HARNESS_CODEX_MODEL"] == "gpt-default-model"
    # Codex defaults to the Responses wire API when the family omits wire_api.
    assert env["HARNESS_CODEX_WIRE_API"] == "responses"


@pytest.mark.parametrize("auth_source", ["spec", "global"])
@pytest.mark.parametrize("endpoint_url", [None, "https://openrouter.ai/api/v1"])
def test_codex_inline_api_key_routes_to_declared_endpoint(
    config_home: Path,
    auth_source: str,
    endpoint_url: str | None,
) -> None:
    """Inline auth supplies both the key and endpoint, overriding a default when explicit."""
    api_key = "test-key with ' quotes"
    auth = ApiKeyAuth(api_key=api_key, base_url=endpoint_url)
    if auth_source == "spec":
        _write_config(config_home, _openai_default_config())
    else:
        _write_config(
            config_home,
            {"auth": {"type": "api_key", "api_key": api_key, "base_url": endpoint_url}},
        )
    spec = _make_spec(
        harness="codex",
        model="test-model",
        auth=auth if auth_source == "spec" else None,
    )

    env = _build_codex_spawn_env(spec)

    assert env["HARNESS_CODEX_GATEWAY"] == "true"
    assert env["HARNESS_CODEX_GATEWAY_BASE_URL"] == (endpoint_url or "https://api.openai.com/v1")
    _assert_static_key(env, "HARNESS_CODEX", api_key)
    assert env["HARNESS_CODEX_MODEL"] == "test-model"
    assert env["HARNESS_CODEX_WIRE_API"] == "responses"


@pytest.mark.parametrize("fragment", [None, "wrong-key"])
def test_codex_resolved_api_key_preserves_literal_dollars(
    config_home: Path, monkeypatch: pytest.MonkeyPatch, fragment: str | None
) -> None:
    """Provider synthesis must not interpret an already-resolved secret as config."""
    _write_config(config_home, {})
    monkeypatch.delenv("TRIUNE_KEY_FRAGMENT", raising=False)
    if fragment is None:
        monkeypatch.delenv("KEY_FRAGMENT", raising=False)
    else:
        monkeypatch.setenv("KEY_FRAGMENT", fragment)
    api_key = "test-$KEY_FRAGMENT-'quoted'"
    spec = _make_spec(harness="codex", model="test-model", auth=ApiKeyAuth(api_key=api_key))

    env = _build_codex_spawn_env(spec)

    _assert_static_key(env, "HARNESS_CODEX", api_key)


def test_codex_rejects_chat_only_openrouter_before_harness_spawn(config_home: Path) -> None:
    """A chat-only OpenRouter route fails before Codex can make a bad request."""
    _write_config(
        config_home,
        {
            "providers": {
                "openrouter": {
                    "kind": "gateway",
                    "default": True,
                    "openai": _key_family(
                        "https://openrouter.ai/api/v1",
                        "sk-or-test",
                        "stealth/ox-alpha",
                        wire_api="chat",
                    ),
                }
            }
        },
    )
    spec = _make_spec(harness="codex")

    with pytest.raises(TriuneError) as raised:
        _build_codex_spawn_env(spec, workdir=None)

    message = str(raised.value).lower()
    assert "codex" in message
    assert "chat" in message
    assert "responses" in message
    assert "openrouter.ai/api/v1" not in message
    assert "sk-or-test" not in message


def test_codex_accepts_explicit_responses_wire_at_same_provider_url(config_home: Path) -> None:
    """The chat-wire guard does not reject a Responses-capable route by vendor name."""
    _write_config(
        config_home,
        {
            "providers": {
                "openrouter": {
                    "kind": "gateway",
                    "default": True,
                    "openai": _key_family(
                        "https://openrouter.ai/api/v1",
                        "sk-or-test",
                        "openai/gpt-5",
                        wire_api="responses",
                    ),
                }
            }
        },
    )
    spec = _make_spec(harness="codex")

    env = _build_codex_spawn_env(spec, workdir=None)

    assert env["HARNESS_CODEX_GATEWAY_BASE_URL"] == "https://openrouter.ai/api/v1"
    assert env["HARNESS_CODEX_WIRE_API"] == "responses"


def test_codex_falls_back_to_first_available_openai_credential(
    config_home: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """
    A configured-but-not-default openai credential routes the codex head at spawn.

    A launch can use a configured OpenAI key without persisting it as the default.

    HOME is isolated and OPENROUTER cleared so the only openai-family credential
    in play is the configured-but-not-default one (no ambient login/key shadows
    the fallback).
    """
    monkeypatch.setenv("HOME", str(config_home))
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    config = {
        "providers": {
            "vendor-openai": {  # configured, but NOT marked default
                "kind": "key",
                "openai": _key_family(
                    "https://openai.example.com/v1",
                    "sk-oai-secret",
                    "gpt-default-model",
                ),
            }
        }
    }
    _write_config(config_home, config)
    before = (config_home / "config.yaml").read_text()
    spec = _make_spec(harness="codex")  # unpinned, no auth — like Debby's GPT head

    env = _build_codex_spawn_env(spec, workdir=None)

    # The fallback credentialed the head — full gateway wiring, same as a default.
    assert env["HARNESS_CODEX_GATEWAY"] == "true"
    assert env["HARNESS_CODEX_GATEWAY_BASE_URL"] == "https://openai.example.com/v1"
    _assert_static_key(env, "HARNESS_CODEX", "sk-oai-secret")
    # Resolved per spawn — the user's config is NOT mutated (no default written).
    assert (config_home / "config.yaml").read_text() == before
    # The fallback is spawn-only: the readout-style resolver (flag off, the
    # default) still returns nothing, so /model won't show an unchosen default.
    assert _resolve_provider_for_build(spec, harness_type="codex") is None


def test_claude_sdk_falls_back_to_first_available_anthropic_credential(
    config_home: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """
    A configured-but-not-default anthropic credential routes the BRAIN head at spawn.

    Launch fallback must leave both the saved config and provider readout unchanged.
    """
    monkeypatch.setenv("HOME", str(config_home))
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    config = {
        "providers": {
            "vendor-anthropic": {  # configured, but NOT marked default
                "kind": "key",
                "anthropic": _key_family(
                    "https://anthropic.example.com/v1",
                    "sk-ant-secret",
                    "claude-default-model",
                ),
            }
        }
    }
    _write_config(config_home, config)
    before = (config_home / "config.yaml").read_text()
    spec = _make_spec(harness="claude-sdk")  # unpinned, no auth — like Debby's Claude head

    env = _build_claude_sdk_spawn_env(spec, workdir=None)

    assert env["HARNESS_CLAUDE_SDK_GATEWAY"] == "true"
    assert env["HARNESS_CLAUDE_SDK_GATEWAY_BASE_URL"] == "https://anthropic.example.com/v1"
    _assert_static_key(env, "HARNESS_CLAUDE_SDK", "sk-ant-secret")
    assert (config_home / "config.yaml").read_text() == before
    assert _resolve_provider_for_build(spec, harness_type="claude-sdk") is None


@pytest.fixture
def managed_claude_settings(config_home: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """Use an isolated enterprise Claude credential instead of host settings."""
    settings = config_home / "managed-settings.json"
    settings.write_text(json.dumps({"apiKeyHelper": "managed-credential print"}))
    monkeypatch.setattr(ambient, "CLAUDE_CODE_MANAGED_SETTINGS_PATHS", (settings,))
    return settings


@pytest.mark.parametrize("configured_subscription", [True, False])
@pytest.mark.parametrize("credential", ["helper", "gateway"])
def test_claude_sdk_managed_credential_beats_unselected_saved_key(
    config_home: Path,
    managed_claude_settings: Path,
    configured_subscription: bool,
    credential: str,
) -> None:
    """An unpinned SDK parent keeps the CLI's managed auth and model."""
    if credential == "gateway":
        managed_claude_settings.write_text(json.dumps({"env": {"CLAUDE_CODE_USE_GATEWAY": "1"}}))
    providers: dict[str, object] = {
        "anthropic": {
            "kind": "key",
            "anthropic": _key_family(
                "https://api.anthropic.com", "saved-key", "unrelated-saved-model"
            ),
        }
    }
    if configured_subscription:
        providers["claude-subscription"] = {"kind": "subscription", "cli": "claude"}
    _write_config(config_home, {"providers": providers})
    before = (config_home / "config.yaml").read_text()
    spec = _make_spec(harness="claude-sdk")

    env = _build_claude_sdk_spawn_env(spec, workdir=None)

    assert not any(key.startswith("HARNESS_CLAUDE_SDK_GATEWAY") for key in env)
    assert "HARNESS_CLAUDE_SDK_API_KEY_HELPER" not in env
    assert "HARNESS_CLAUDE_SDK_MODEL" not in env
    for for_launch in (True, False):
        provider = _resolve_provider_for_build(
            spec, harness_type="claude-sdk", for_launch=for_launch
        )
        assert provider is not None
        assert provider.kind == "subscription"
        assert provider.cli == "claude"
    assert (config_home / "config.yaml").read_text() == before


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d525df54b24a14"
)
def test_claude_sdk_managed_fallback_preserves_spec_model(
    config_home: Path, managed_claude_settings: Path
) -> None:
    """Letting the CLI own auth must not remove an explicitly pinned model."""
    _write_config(
        config_home,
        {
            "providers": {
                "anthropic": {
                    "kind": "key",
                    "anthropic": _key_family(
                        "https://api.anthropic.com", "saved-key", "unrelated-saved-model"
                    ),
                },
                "claude-subscription": {"kind": "subscription", "cli": "claude"},
            }
        },
    )
    spec = _make_spec(harness="claude-sdk", model="managed-pinned-model")

    env = _build_claude_sdk_spawn_env(spec, workdir=None)

    assert env["HARNESS_CLAUDE_SDK_MODEL"] == "managed-pinned-model"
    assert "HARNESS_CLAUDE_SDK_GATEWAY" not in env


@pytest.mark.parametrize("harness", ["claude-native", "native-claude"])
def test_claude_sdk_managed_fallback_does_not_change_native_resolution(
    config_home: Path, managed_claude_settings: Path, harness: str
) -> None:
    """Native Claude retains its own fallback despite sharing the SDK adapter."""
    _write_config(
        config_home,
        {"providers": {"claude-subscription": {"kind": "subscription", "cli": "claude"}}},
    )

    assert (
        _resolve_provider_for_build(
            _make_spec(harness=harness), harness_type="claude-sdk", actual_harness=harness
        )
        is None
    )


@pytest.mark.parametrize("selection", ["named", "default"])
def test_claude_sdk_explicit_provider_beats_managed_fallback(
    config_home: Path, managed_claude_settings: Path, selection: str
) -> None:
    """Managed CLI credentials do not override an intentional provider choice."""
    key_provider: dict[str, object] = {
        "kind": "key",
        "anthropic": _key_family("https://selected.example.com", "selected-key", "selected-model"),
    }
    if selection == "default":
        key_provider["default"] = ["anthropic"]
    _write_config(config_home, {"providers": {"selected": key_provider}})
    spec = _make_spec(
        harness="claude-sdk",
        auth=ProviderAuth(name="selected") if selection == "named" else None,
    )

    env = _build_claude_sdk_spawn_env(spec, workdir=None)

    assert env["HARNESS_CLAUDE_SDK_GATEWAY"] == "true"
    assert env["HARNESS_CLAUDE_SDK_GATEWAY_BASE_URL"] == "https://selected.example.com"
    _assert_static_key(env, "HARNESS_CLAUDE_SDK", "selected-key")
    assert env["HARNESS_CLAUDE_SDK_MODEL"] == "selected-model"


def test_claude_sdk_managed_url_without_credentials_keeps_saved_key_fallback(
    config_home: Path, managed_claude_settings: Path
) -> None:
    """A managed endpoint alone cannot authenticate the SDK parent."""
    managed_claude_settings.write_text(
        json.dumps({"env": {"ANTHROPIC_BASE_URL": "https://managed.example.com"}})
    )
    _write_config(
        config_home,
        {
            "providers": {
                "anthropic": {
                    "kind": "key",
                    "anthropic": _key_family(
                        "https://api.anthropic.com", "saved-key", "saved-model"
                    ),
                },
                "claude-subscription": {"kind": "subscription", "cli": "claude"},
            }
        },
    )

    env = _build_claude_sdk_spawn_env(_make_spec(harness="claude-sdk"), workdir=None)

    _assert_static_key(env, "HARNESS_CLAUDE_SDK", "saved-key")
    assert env["HARNESS_CLAUDE_SDK_MODEL"] == "saved-model"


def test_openai_agents_uses_openai_global_default(config_home: Path) -> None:
    """
    A ``default: true`` openai provider routes the openai-agents-sdk harness.

    Unlike the gateway harnesses, openai-agents takes the API key directly
    (``HARNESS_OPENAI_AGENTS_API_KEY``) directly.
    Failure means the openai-agents builder's early-return provider branch is
    not firing, or the key/base_url/model are mis-emitted.
    """
    _write_config(config_home, _openai_default_config())
    spec = _make_spec(harness="openai-agents")

    env = _build_openai_agents_sdk_spawn_env(spec)

    assert env["HARNESS_OPENAI_AGENTS_GATEWAY_BASE_URL"] == "https://openai.example.com/v1"
    # Static key → passed directly (not as an auth command) for this harness.
    assert env["HARNESS_OPENAI_AGENTS_API_KEY"] == "sk-oai-secret"
    assert env["HARNESS_OPENAI_AGENTS_MODEL"] == "gpt-default-model"
    assert "HARNESS_OPENAI_AGENTS_GATEWAY_AUTH_COMMAND" not in env


@pytest.mark.parametrize(
    ("use_responses", "expected"),
    [("False", "false"), ("True", "true")],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-41c3521d451179"
)
def test_openai_agents_provider_preserves_use_responses_flag(
    config_home: Path, use_responses: str, expected: str
) -> None:
    """The provider early-return path also interprets stringified flags."""
    _write_config(config_home, _openai_default_config())
    spec = _make_spec(
        harness="openai-agents",
        model="gpt-test",
        use_responses=use_responses,
    )

    env = _build_openai_agents_sdk_spawn_env(spec)

    assert env["HARNESS_OPENAI_AGENTS_USE_RESPONSES"] == expected


@pytest.mark.parametrize(
    "auth",
    [ApiKeyAuth(api_key=""), ApiKeyAuth(api_key="test-key", base_url=" ")],
)
def test_invalid_inline_auth_cannot_select_an_ambient_endpoint(
    config_home: Path, auth: ApiKeyAuth
) -> None:
    _write_config(config_home, _anthropic_default_config())
    with pytest.raises(TriuneError, match="nonempty"):
        _build_claude_sdk_spawn_env(_make_spec(harness="claude-sdk", auth=auth))


def test_openai_agents_command_uses_the_configured_endpoint(config_home: Path) -> None:
    family = {
        "base_url": "https://gateway.example/openai/v1",
        "auth_command": "test-key print",
        "wire_api": "chat",
        "models": {"default": "private/chat"},
    }
    entry = {"kind": "gateway", "openai": family, "default": True}
    _write_config(config_home, {"providers": {"custom": entry}})
    env = _build_openai_agents_sdk_spawn_env(_make_spec(harness="openai-agents"))
    assert env == {
        "HARNESS_OPENAI_AGENTS_MODEL": "private/chat",
        "HARNESS_OPENAI_AGENTS_GATEWAY_AUTH_COMMAND": "test-key print",
        "HARNESS_OPENAI_AGENTS_GATEWAY_BASE_URL": "https://gateway.example/openai/v1",
        "HARNESS_OPENAI_AGENTS_USE_RESPONSES": "false",
    }


@pytest.mark.parametrize("shared_key", [False, True])
@pytest.mark.parametrize(
    ("model", "endpoint", "wire"),
    [
        (None, "claude", None),
        ("private/messages", "claude", None),
        ("private/completions", "openai", "chat"),
        ("claude-test", "claude", None),
        ("gpt-test", "openai", "chat"),
    ],
)
def test_pi_pairs_selected_endpoint_with_its_credential(
    config_home: Path, shared_key: bool, model: str | None, endpoint: str, wire: str | None
) -> None:
    from triune.inner.pi_executor import _build_models_json

    keys = {"claude": "first", "openai": "first" if shared_key else "second"}
    entry = {
        "kind": "gateway",
        "default": "pi",
        "anthropic": _key_family("https://claude.example", keys["claude"], "private/messages"),
        "openai": _key_family(
            "https://openai.example", keys["openai"], "private/completions", wire_api="chat"
        ),
    }
    _write_config(config_home, {"providers": {"custom": entry}})

    env = _build_pi_spawn_env(_make_spec(harness="pi", model=model))

    urls = json.loads(env["HARNESS_PI_GATEWAY_BASE_URLS"])
    assert urls == {endpoint: f"https://{endpoint}.example"}
    _assert_static_key(env, "HARNESS_PI", keys[endpoint])
    assert env["HARNESS_PI_MODEL"] == (model or "private/messages")
    assert env.get("HARNESS_PI_GATEWAY_OPENAI_WIRE_API") == wire

    rendered = _build_models_json(
        token=keys[endpoint],
        base_urls=urls,
        model=env["HARNESS_PI_MODEL"],
        openai_wire_api=env.get("HARNESS_PI_GATEWAY_OPENAI_WIRE_API"),
    )
    (provider,) = rendered["providers"].values()
    assert provider["baseUrl"] == urls[endpoint]
    assert provider["api"] == ("anthropic-messages" if wire is None else "openai-completions")


def test_pi_binding_preserves_opaque_model_family_and_policy(config_home: Path) -> None:
    entry = {
        "kind": "gateway",
        "anthropic": _key_family("https://messages.example", "first", "private/messages"),
        "openai": _key_family("https://responses.example", "second", "private/responses"),
    }
    binding = {
        "provider": "custom",
        "model_allowlist": ["private/messages", "private/responses"],
    }
    _write_config(
        config_home,
        {"providers": {"custom": entry}, "inference": {"harnesses": {"pi": binding}}},
    )
    env = _build_pi_spawn_env(_make_spec(harness="pi", model="private/messages"))
    _assert_static_key(env, "HARNESS_PI", "first")
    assert json.loads(env["HARNESS_PI_GATEWAY_BASE_URLS"]) == {
        "claude": "https://messages.example"
    }
    assert "HARNESS_PI_GATEWAY_OPENAI_WIRE_API" not in env
    with pytest.raises(TriuneError, match="configured model list"):
        _build_pi_spawn_env(_make_spec(harness="pi", model="unlisted"))


def test_pi_runner_override_selects_credentials_before_spawn(config_home: Path) -> None:
    from triune.runner.app import _build_spawn_env_from_spec

    entry = {
        "kind": "gateway",
        "default": "pi",
        "anthropic": _key_family("https://messages.example", "first", "claude-test"),
        "openai": _key_family("https://responses.example", "second", "gpt-test"),
    }
    _write_config(config_home, {"providers": {"custom": entry}})
    spec = _make_spec(harness="pi", model="claude-test")
    env = _build_spawn_env_from_spec(spec, "pi", model_override="gpt-test")
    assert env is not None
    assert env["HARNESS_PI_MODEL"] == "gpt-test"
    assert json.loads(env["HARNESS_PI_GATEWAY_BASE_URLS"]) == {
        "openai": "https://responses.example"
    }
    _assert_static_key(env, "HARNESS_PI", "second")


def test_pi_unavailable_family_cannot_redirect_an_explicit_model(
    config_home: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("MISSING_KEY", raising=False)
    monkeypatch.delenv("TRIUNE_MISSING_KEY", raising=False)
    entry = {
        "kind": "gateway",
        "default": "pi",
        "anthropic": _key_family("https://messages.example", "$MISSING_KEY", "private/messages"),
        "openai": {
            "base_url": "https://responses.example",
            "auth_command": "test-key print",
            "models": {"default": "private/responses"},
            "wire_api": "responses",
        },
    }
    _write_config(config_home, {"providers": {"custom": entry}})
    env = _build_pi_spawn_env(_make_spec(harness="pi"))
    assert env["HARNESS_PI_MODEL"] == "private/responses"
    assert env["HARNESS_PI_GATEWAY_AUTH_COMMAND"] == "test-key print"
    assert env["HARNESS_PI_GATEWAY_OPENAI_WIRE_API"] == "responses"
    assert json.loads(env["HARNESS_PI_GATEWAY_BASE_URLS"]) == {
        "openai": "https://responses.example"
    }
    with pytest.raises(TriuneError, match="MISSING_KEY"):
        _build_pi_spawn_env(_make_spec(harness="pi", model="private/messages"))


def test_pi_uses_anthropic_global_default(config_home: Path) -> None:
    """
    A ``default: true`` anthropic provider routes the pi harness.

    Pi uses the key ``claude`` for the Anthropic endpoint.
    """
    _write_config(config_home, _anthropic_default_config())
    spec = _make_spec(harness="pi")

    env = _build_pi_spawn_env(spec, workdir=None)

    assert env["HARNESS_PI_GATEWAY"] == "true"
    # pi keys the base-URL JSON by its own family names ("claude" / "openai").
    assert env["HARNESS_PI_GATEWAY_BASE_URLS"] == (
        '{"claude": "https://anthropic.example.com/v1"}'
    )
    _assert_static_key(env, "HARNESS_PI", "sk-ant-secret")
    assert env["HARNESS_PI_MODEL"] == "claude-default-model"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d593c4e8fbfd63"
)
def test_pi_gateway_routing_log_reports_the_resolved_base_url(
    config_home: Path, caplog: pytest.LogCaptureFixture
) -> None:
    """
    The runner's routing log reports pi's plural ``_BASE_URLS`` key.

    pi's generic-provider path emits only ``HARNESS_PI_GATEWAY_BASE_URLS``
    (per-family JSON), so a log that reads just the singular
    ``HARNESS_PI_GATEWAY_BASE_URL`` says ``base_url=None`` on a run that
    routed fine. Failure means that fallback is gone and the line is
    misleading again.
    """
    from triune.runner.app import _build_spawn_env_from_spec

    _write_config(config_home, _anthropic_default_config())

    with caplog.at_level(logging.INFO, logger="triune.runner.app"):
        env = _build_spawn_env_from_spec(_make_spec(harness="pi"), "pi")

    assert env is not None
    assert "HARNESS_PI_GATEWAY_BASE_URL" not in env  # only the plural key is set
    line = next(
        rec.getMessage() for rec in caplog.records if "gateway routing" in rec.getMessage()
    )
    # Compare against the env value itself: the line must carry the plural
    # key's URLs, not just some host substring.
    assert f"base_url={env['HARNESS_PI_GATEWAY_BASE_URLS']}" in line


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-c463e5b8d12027"
)
def test_pi_threads_generic_openai_wire_api(config_home: Path) -> None:
    """Pi routes a generic OpenAI provider using configured wire metadata."""
    config = _openai_default_config()
    provider = config["providers"]["vendor-openai"]
    provider["openai"] = _key_family(
        "https://openai.example.com/v1",
        "sk-oai-secret",
        "gpt-default-model",
        wire_api="responses",
    )
    _write_config(config_home, config)

    env = _build_pi_spawn_env(_make_spec(harness="pi"), workdir=None)

    assert env["HARNESS_PI_GATEWAY_OPENAI_WIRE_API"] == "responses"


# ── Named ProviderAuth selection ───────────────────────────────────────────


def test_named_provider_auth_selects_provider_over_global_default(config_home: Path) -> None:
    """
    ``executor.auth: {type: provider, name: X}`` selects X over the default.

    The config has TWO anthropic ``key`` providers: a ``default: true`` one
    and a non-default ``named`` one. A spec naming the non-default provider
    must route through it, proving the named branch beats the global-default
    branch. Failure means the named ProviderAuth lookup is ignored and the
    global default wins (wrong endpoint + key).
    """
    config: dict[str, object] = {
        "providers": {
            "vendor-default": {
                "kind": "key",
                "default": True,
                "anthropic": _key_family(
                    "https://default.example.com/v1", "sk-default", "default-model"
                ),
            },
            "vendor-named": {
                "kind": "key",
                "anthropic": _key_family(
                    "https://named.example.com/v1", "sk-named", "named-model"
                ),
            },
        }
    }
    _write_config(config_home, config)
    spec = _make_spec(harness="claude-sdk", auth=ProviderAuth(name="vendor-named"))

    env = _build_claude_sdk_spawn_env(spec, workdir=None)

    # The NAMED provider, not the default, supplies the endpoint + key.
    assert env["HARNESS_CLAUDE_SDK_GATEWAY_BASE_URL"] == "https://named.example.com/v1"
    _assert_static_key(env, "HARNESS_CLAUDE_SDK", "sk-named")
    assert env["HARNESS_CLAUDE_SDK_MODEL"] == "named-model"


def test_named_provider_auth_missing_provider_fails_loud(config_home: Path) -> None:
    """
    A ProviderAuth naming an undeclared provider raises a clear error.

    Failure (no raise) means a typo'd / unconfigured provider name would
    silently fall through to ambient credentials instead of failing loud.
    """
    _write_config(config_home, _anthropic_default_config())
    spec = _make_spec(harness="claude-sdk", auth=ProviderAuth(name="does-not-exist"))

    with pytest.raises(Exception, match="does-not-exist"):
        _build_claude_sdk_spawn_env(spec, workdir=None)


def test_named_provider_auth_survives_inference_config_overlay(
    config_home: Path,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """
    ``executor.auth: {type: provider, name: X}`` finds the local provider even
    when ``TRIUNE_INFERENCE_CONFIG`` is active and would otherwise displace it.

    Server bindings still take precedence over local credentials.
    """
    import json

    # User's ~/.triune/config.yaml has their custom gateway provider.
    _write_config(
        config_home,
        {
            "providers": {
                "local-gateway": {
                    "kind": "gateway",
                    "anthropic": {
                        "base_url": "https://local.example/messages",
                        "auth_command": "test-credential print",
                        "models": {"default": "claude-custom"},
                    },
                }
            }
        },
    )

    server_inference = {
        "providers": {
            "some-server-gateway": {
                "kind": "gateway",
                "anthropic": {
                    "base_url": "https://server.example/messages",
                    "auth_command": "echo server-token",
                    "models": {"default": "server-model"},
                },
            }
        },
        "inference": {},
    }
    inference_path = tmp_path / "inference.json"
    inference_path.write_text(json.dumps(server_inference))
    monkeypatch.setenv("TRIUNE_INFERENCE_CONFIG", str(inference_path))

    spec = _make_spec(harness="claude-sdk", auth=ProviderAuth(name="local-gateway"))

    env = _build_claude_sdk_spawn_env(spec, workdir=None)

    # The user's custom gateway provider must win.
    assert env["HARNESS_CLAUDE_SDK_GATEWAY"] == "true"
    assert env["HARNESS_CLAUDE_SDK_GATEWAY_BASE_URL"] == "https://local.example/messages"
    assert env["HARNESS_CLAUDE_SDK_GATEWAY_AUTH_COMMAND"] == "test-credential print"
    assert env["HARNESS_CLAUDE_SDK_MODEL"] == "claude-custom"


# ── Per-family selection through the spawn path ─────────────────────────────


def test_per_family_defaults_route_independently(config_home: Path) -> None:
    """
    An anthropic default and an openai default coexist and route per-family.

    With BOTH a ``default: true`` anthropic provider and a ``default: true``
    openai provider configured, claude-sdk must get the anthropic base_url
    and codex must get the openai base_url — proving per-family selection
    flows all the way through the spawn path. Failure means the harness→family
    resolution is wrong (e.g. claude-sdk picking the openai default).
    """
    config: dict[str, object] = {
        "providers": {
            "vendor-anthropic": {
                "kind": "key",
                "default": True,
                "anthropic": _key_family(
                    "https://anthropic.example.com/v1", "sk-ant", "claude-model"
                ),
            },
            "vendor-openai": {
                "kind": "key",
                "default": True,
                "openai": _key_family("https://openai.example.com/v1", "sk-oai", "gpt-model"),
            },
        }
    }
    _write_config(config_home, config)

    claude_env = _build_claude_sdk_spawn_env(_make_spec(harness="claude-sdk"), workdir=None)
    codex_env = _build_codex_spawn_env(_make_spec(harness="codex"), workdir=None)

    # claude-sdk resolves the anthropic family's default, not the openai one.
    assert claude_env["HARNESS_CLAUDE_SDK_GATEWAY_BASE_URL"] == "https://anthropic.example.com/v1"
    assert claude_env["HARNESS_CLAUDE_SDK_MODEL"] == "claude-model"
    # codex resolves the openai family's default, not the anthropic one.
    assert codex_env["HARNESS_CODEX_GATEWAY_BASE_URL"] == "https://openai.example.com/v1"
    assert codex_env["HARNESS_CODEX_MODEL"] == "gpt-model"


# ── Spec model overrides the family default ────────────────────────────────


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b494ece762a905"
)
def test_spec_model_beats_family_default(config_home: Path) -> None:
    """
    A spec-level model wins over the provider family's ``models.default``.

    Failure means the provider branch clobbers an explicit ``executor.model``
    with the family default — the spec must always win for the model.
    """
    _write_config(config_home, _anthropic_default_config())
    spec = _make_spec(harness="claude-sdk", model="spec-chosen-model")

    env = _build_claude_sdk_spawn_env(spec, workdir=None)

    # The provider branch fired (gateway base_url is set) — so this is not a
    # vacuous pass where the model is simply the spec's because no provider
    # ran. The base_url proves the provider was selected despite a spec model.
    assert env["HARNESS_CLAUDE_SDK_GATEWAY_BASE_URL"] == "https://anthropic.example.com/v1"
    # Spec model wins; the family default ("claude-default-model") is ignored.
    assert env["HARNESS_CLAUDE_SDK_MODEL"] == "spec-chosen-model"


# ── Catalog default model fallback (no spec model, no provider default) ─────


def _key_family_no_model(base_url: str, api_key: str) -> dict[str, object]:
    """
    Build a provider-family block with NO ``models.default``.

    Mirrors the reported bug: a ``key`` provider with only ``base_url`` +
    credential and no ``models`` block.

    :param base_url: Family endpoint base URL, e.g.
        ``"https://api.anthropic.com"``.
    :param api_key: Inline static key value, e.g. ``"sk-ant-secret"``.
    :returns: A family mapping with no ``models`` key.
    """
    return {"base_url": base_url, "api_key": api_key}


@pytest.mark.parametrize(
    ("provider_name", "catalog_family"),
    [("anthropic", "claude"), ("openai", "openai")],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b2d00ec46d0cd5"
)
def test_catalog_default_fails_clearly_when_discovery_is_unavailable(
    monkeypatch: pytest.MonkeyPatch,
    provider_name: str,
    catalog_family: str,
) -> None:
    """Known-family runtime defaults fail clearly without catalog data."""
    from triune.errors import TriuneError

    monkeypatch.setattr("triune.onboarding.providers.get_chat_models", lambda _provider: [])

    with pytest.raises(
        TriuneError,
        match=r"Set 'executor.model'.*provider 'models.default'.*retry",
    ):
        _resolve_catalog_default_model(
            provider_name,
            catalog_family,
            context=f"provider family {provider_name!r}",
        )


def test_claude_sdk_falls_back_to_catalog_default_model(config_home: Path) -> None:
    """
    An anthropic ``key`` provider with no ``models.default`` resolves a
    catalog default model instead of failing loud.

    This is the reported bug: the spec sets no model and the provider's
    anthropic family declares no ``models.default``. Rather than raising,
    the builder must emit ``HARNESS_CLAUDE_SDK_MODEL`` equal to the bundled
    catalog's default anthropic model — proving the gateway path still gets
    a real model. The base_url assertion proves the provider branch fired
    (not a vacuous pass).
    """
    config: dict[str, object] = {
        "providers": {
            "anthropic": {
                "kind": "key",
                "default": True,
                "anthropic": _key_family_no_model("https://api.anthropic.com", "sk-ant-secret"),
            }
        }
    }
    _write_config(config_home, config)
    spec = _make_spec(harness="claude-sdk")  # no auth, no model, no provider default

    env = _build_claude_sdk_spawn_env(spec, workdir=None)

    catalog_default = _CATALOG_DEFAULTS[("anthropic", "claude")]
    # The provider branch fired (gateway base_url set) AND the model came
    # from the catalog, not from a provider/spec default and not a failure.
    assert env["HARNESS_CLAUDE_SDK_GATEWAY_BASE_URL"] == "https://api.anthropic.com"
    assert env["HARNESS_CLAUDE_SDK_MODEL"] == catalog_default
    assert env["HARNESS_CLAUDE_SDK_GATEWAY"] == "true"
    _assert_static_key(env, "HARNESS_CLAUDE_SDK", "sk-ant-secret")


def test_codex_falls_back_to_catalog_default_model(config_home: Path) -> None:
    """
    An openai ``key`` provider with no ``models.default`` resolves the
    catalog default for the codex harness.

    Proves the openai-family fallback path: codex must emit
    ``HARNESS_CODEX_MODEL`` equal to the catalog's default openai model
    (a ``gpt-*`` flagship, not an audio/realtime specialty variant).
    """
    config: dict[str, object] = {
        "providers": {
            "openai": {
                "kind": "key",
                "default": True,
                "openai": _key_family_no_model("https://api.openai.com/v1", "sk-oai-secret"),
            }
        }
    }
    _write_config(config_home, config)
    spec = _make_spec(harness="codex")

    env = _build_codex_spawn_env(spec, workdir=None)

    catalog_default = _CATALOG_DEFAULTS[("openai", "openai")]
    assert env["HARNESS_CODEX_GATEWAY_BASE_URL"] == "https://api.openai.com/v1"
    assert env["HARNESS_CODEX_MODEL"] == catalog_default


def test_openai_agents_falls_back_to_catalog_default_model(config_home: Path) -> None:
    """
    An openai ``key`` provider with no ``models.default`` resolves the
    catalog default for the openai-agents-sdk harness.

    Proves the analogous fallback in :func:`_apply_provider_to_openai_agents`.
    """
    config: dict[str, object] = {
        "providers": {
            "openai": {
                "kind": "key",
                "default": True,
                "openai": _key_family_no_model("https://api.openai.com/v1", "sk-oai-secret"),
            }
        }
    }
    _write_config(config_home, config)
    spec = _make_spec(harness="openai-agents")

    env = _build_openai_agents_sdk_spawn_env(spec)

    catalog_default = _CATALOG_DEFAULTS[("openai", "openai")]
    assert env["HARNESS_OPENAI_AGENTS_GATEWAY_BASE_URL"] == "https://api.openai.com/v1"
    assert env["HARNESS_OPENAI_AGENTS_MODEL"] == catalog_default


def test_qwen_uses_openai_global_default(config_home: Path) -> None:
    """
    A ``default: true`` openai provider routes the qwen harness.

    Qwen consumes the openai family (OpenAI-compatible wire), so it should
    emit env vars for gateway configuration.
    """
    _write_config(config_home, _openai_default_config())
    spec = _make_spec(harness="qwen")

    env = _build_qwen_spawn_env(spec, workdir=None)

    # qwen uses OpenAI-compatible provider routing via HARNESS_QWEN_GATEWAY
    assert env["HARNESS_QWEN_GATEWAY"] == "true"
    # The base URL host is the origin of the gateway endpoint
    _assert_static_key(env, "HARNESS_QWEN", "sk-oai-secret")
    # Model comes from provider's default_model
    assert env["HARNESS_QWEN_MODEL"] == "gpt-default-model"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d9ed192f3046ca"
)
def test_goose_spawn_env_forwards_model_and_no_gateway(config_home: Path) -> None:
    """The headless goose builder forwards a spec model as ``HARNESS_GOOSE_MODEL``
    and wires NO provider/gateway credential (Goose owns its own auth)."""
    _write_config(config_home, _openai_default_config())
    spec = _make_spec(harness="goose", model="claude-haiku-4-5")

    env = _build_goose_spawn_env(spec, workdir=None)

    assert env["HARNESS_GOOSE_MODEL"] == "claude-haiku-4-5"
    # Unlike qwen, goose emits no gateway/provider env (uses goose configure).
    assert not any(k.startswith("HARNESS_GOOSE_GATEWAY") for k in env)
    assert "OPENAI_API_KEY" not in env and "GOOSE_PROVIDER" not in env


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-cd2300fa3ed159"
)
def test_goose_rejects_retired_route_before_native_login(config_home: Path) -> None:
    _write_config(config_home, _openai_default_config())
    with pytest.raises(TriuneError, match="Unsupported model route"):
        _build_goose_spawn_env(_make_spec(harness="goose", model="databricks-old"))


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d420abd71b75c5"
)
def test_goose_spawn_env_no_model_is_empty(config_home: Path) -> None:
    """With no spec model, goose falls back entirely to its ambient config."""
    _write_config(config_home, _openai_default_config())
    spec = _make_spec(harness="goose")

    env = _build_goose_spawn_env(spec, workdir=None)

    assert "HARNESS_GOOSE_MODEL" not in env


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-331b7a5fcc76cf"
)
def test_qwen_falls_back_to_catalog_default_model(config_home: Path) -> None:
    """
    An openai ``key`` provider with no ``models.default`` resolves the
    catalog default for the qwen harness.

    Proves the analogous fallback in :func:`_build_qwen_spawn_env`.
    """
    config: dict[str, object] = {
        "providers": {
            "openai": {
                "kind": "key",
                "default": True,
                "openai": _key_family_no_model("https://api.openai.com/v1", "sk-oai-secret"),
            }
        }
    }
    _write_config(config_home, config)
    spec = _make_spec(harness="qwen")

    env = _build_qwen_spawn_env(spec, workdir=None)

    catalog_default = _CATALOG_DEFAULTS[("openai", "openai")]
    # qwen uses the single gateway base URL (not JSON object like pi)
    assert env["HARNESS_QWEN_GATEWAY_BASE_URL"] == "https://api.openai.com/v1"
    assert env["HARNESS_QWEN_MODEL"] == catalog_default


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-31df0704738b24"
)
def test_pi_falls_back_to_catalog_default_model(config_home: Path) -> None:
    """
    An anthropic ``key`` provider with no ``models.default`` resolves the
    catalog default for the pi harness (anthropic auth-source family).

    pi prefers the anthropic family for auth, so the model fallback must
    come from the anthropic catalog default.
    """
    config: dict[str, object] = {
        "providers": {
            "anthropic": {
                "kind": "key",
                "default": True,
                "anthropic": _key_family_no_model("https://api.anthropic.com", "sk-ant-secret"),
            }
        }
    }
    _write_config(config_home, config)
    spec = _make_spec(harness="pi")

    env = _build_pi_spawn_env(spec, workdir=None)

    catalog_default = _CATALOG_DEFAULTS[("anthropic", "claude")]
    assert env["HARNESS_PI_MODEL"] == catalog_default


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-613706a46f02cc"
)
def test_provider_default_beats_catalog_default(config_home: Path) -> None:
    """
    A provider's ``models.default`` still wins over the catalog default.

    The catalog fallback is the LAST resort: when the provider declares a
    ``models.default`` it must be used unchanged, never overridden by the
    catalog. Failure means the precedence (provider default > catalog
    default) regressed.
    """
    _write_config(config_home, _anthropic_default_config())  # declares "claude-default-model"
    spec = _make_spec(harness="claude-sdk")

    env = _build_claude_sdk_spawn_env(spec, workdir=None)

    # The provider's explicit default is used, not the catalog's.
    assert env["HARNESS_CLAUDE_SDK_MODEL"] == "claude-default-model"
    assert env["HARNESS_CLAUDE_SDK_MODEL"] != _CATALOG_DEFAULTS[("anthropic", "claude")]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d663d6025550a9"
)
def test_spec_model_beats_catalog_default(config_home: Path) -> None:
    """
    A spec-level model still wins when the provider has no ``models.default``.

    The spec model is the highest-precedence source; the catalog fallback
    must not fire when the spec already named a model.
    """
    config: dict[str, object] = {
        "providers": {
            "anthropic": {
                "kind": "key",
                "default": True,
                "anthropic": _key_family_no_model("https://api.anthropic.com", "sk-ant-secret"),
            }
        }
    }
    _write_config(config_home, config)
    spec = _make_spec(harness="claude-sdk", model="spec-chosen-model")

    env = _build_claude_sdk_spawn_env(spec, workdir=None)

    # Provider branch fired (base_url set) but the spec model wins.
    assert env["HARNESS_CLAUDE_SDK_GATEWAY_BASE_URL"] == "https://api.anthropic.com"
    assert env["HARNESS_CLAUDE_SDK_MODEL"] == "spec-chosen-model"


# ── Backwards-compat: no provider configured ───────────────────────────────


def test_no_provider_api_key_path_unchanged(config_home: Path) -> None:
    """
    With NO provider configured, the existing api_key path is untouched.

    A spec with ``ApiKeyAuth`` and no ``providers:`` block must still emit
    ``HARNESS_CLAUDE_SDK_API_KEY`` and NO provider gateway vars.
    Failure means the provider branch is firing when it shouldn't (and
    swallowing the api_key path), or provider vars leak in.
    """
    _write_config(config_home, {})  # empty config — no providers
    spec = _make_spec(harness="claude-sdk", model=None, auth=ApiKeyAuth(api_key="sk-direct"))

    env = _build_claude_sdk_spawn_env(spec, workdir=None)

    _assert_static_key(env, "HARNESS_CLAUDE_SDK", "sk-direct")
    # No provider gateway vars leak in (the provider branch did not fire).
    assert "HARNESS_CLAUDE_SDK_GATEWAY_BASE_URL" not in env
    assert "HARNESS_CLAUDE_SDK_GATEWAY_AUTH_COMMAND" not in env
    assert "HARNESS_CLAUDE_SDK_GATEWAY" not in env


def test_retired_provider_cannot_fall_back_to_subscription(config_home: Path) -> None:
    _write_config(
        config_home,
        {"providers": {"old": {"kind": "databricks", "profile": "old", "default": True}}},
    )
    with pytest.raises(TriuneError, match="unsupported"):
        _build_codex_spawn_env(_make_spec(harness="codex"))


# ── cli-config kind: model_provider pinning ─────────────────────────────────


def _cli_config_default_config() -> dict[str, object]:
    """A config whose codex default is a config.toml-pinned provider.

    :returns: A config mapping with one ``default: true`` cli-config entry.
    """
    return {
        "providers": {
            "codex-custom": {
                "kind": "cli-config",
                "cli": "codex",
                "model_provider": "Custom",
                "display_name": "Custom Gateway",
                "default": True,
            }
        }
    }


def test_codex_cli_config_default_pins_model_provider(config_home: Path) -> None:
    """A ``default: true`` cli-config provider pins codex's model_provider.

    The entry routes by name only — the provider table + credential live in
    the user's ~/.codex/config.toml, which the executor bridges into the
    session CODEX_HOME — so the spawn env must carry exactly the pin and
    none of the gateway transport vars. Failure on the pin means an adopted
    custom provider launches codex on its built-in (unauthenticated)
    path; a leaked gateway var means the executor would expect a base
    URL/auth command that was never resolved.
    """
    _write_config(config_home, _cli_config_default_config())
    spec = _make_spec(harness="codex")

    env = _build_codex_spawn_env(spec, workdir=None)

    assert env["HARNESS_CODEX_MODEL_PROVIDER"] == "Custom"
    # No gateway transport: the provider's endpoint/auth come from the
    # bridged config.toml, not from spawn-env vars.
    assert "HARNESS_CODEX_GATEWAY" not in env
    assert "HARNESS_CODEX_GATEWAY_BASE_URL" not in env
    assert "HARNESS_CODEX_GATEWAY_AUTH_COMMAND" not in env
    # No model pinned either — codex keeps its own default model against
    # the pinned provider.
    assert "HARNESS_CODEX_MODEL" not in env


def test_codex_subscription_default_pins_builtin_openai(config_home: Path) -> None:
    """A codex ``subscription`` default pins the built-in ``openai`` provider.

    The executor bridges the user's ~/.codex/config.toml, whose custom
    default model_provider would
    otherwise silently hijack a Subscription selection. Failure means
    "Subscription" stops meaning "ChatGPT login" on machines with a custom
    config.toml default.
    """
    _write_config(
        config_home,
        {"providers": {"codex-sub": {"kind": "subscription", "cli": "codex", "default": True}}},
    )
    spec = _make_spec(harness="codex")

    env = _build_codex_spawn_env(spec, workdir=None)

    assert env["HARNESS_CODEX_MODEL_PROVIDER"] == "openai"
    # Subscription still emits no gateway transport (the CLI login is auth).
    assert "HARNESS_CODEX_GATEWAY" not in env


def test_openai_agents_cli_config_default_fails_loud(config_home: Path) -> None:
    """A cli-config default cannot drive the openai-agents-sdk harness.

    The pinned provider exists only inside ~/.codex/config.toml, which only
    the codex CLI reads. Failure (no exception) means openai-agents would
    launch with no credential at all and die opaquely at the first request.
    """
    from triune.errors import TriuneError

    _write_config(config_home, _cli_config_default_config())
    spec = _make_spec(harness="openai-agents")

    with pytest.raises(TriuneError, match=r"cli-config.*codex"):
        _build_openai_agents_sdk_spawn_env(spec)


def test_pi_cannot_use_codex_cli_config(config_home: Path) -> None:
    _write_config(config_home, _cli_config_default_config())
    env = _build_pi_spawn_env(_make_spec(harness="pi"))
    assert "HARNESS_PI_GATEWAY" not in env
    with pytest.raises(TriuneError, match=r"cli-config.*codex"):
        _build_pi_spawn_env(_make_spec(harness="pi", auth=ProviderAuth(name="codex-custom")))


def test_pi_gateway_default_pi_scope_unresolved_credential_names_var(
    config_home: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A ``kind: gateway`` provider with ``default: pi`` names the missing env var on failure.

    When a ``kind: gateway`` provider is the pi default via an explicit
    ``default: pi`` scope and its ``api_key_ref: env:VAR`` cannot resolve
    (the env var is unset in the runner), the error must name the missing
    variable. The original credential-resolution error from ``resolve_secret``
    is surfaced rather than a generic message that omits the variable name.
    """
    from triune.errors import TriuneError

    monkeypatch.delenv("MY_GATEWAY_TOKEN", raising=False)
    monkeypatch.delenv("TRIUNE_MY_GATEWAY_TOKEN", raising=False)
    config: dict[str, object] = {
        "providers": {
            "my-gateway": {
                "kind": "gateway",
                "default": "pi",
                "openai": {
                    "api_key_ref": "env:MY_GATEWAY_TOKEN",
                    "base_url": "https://example.com/v1",
                    "models": {"default": "some-model-id"},
                },
            }
        }
    }
    _write_config(config_home, config)
    spec = _make_spec(harness="pi")

    with pytest.raises(TriuneError, match="MY_GATEWAY_TOKEN"):
        _build_pi_spawn_env(spec, workdir=None)


def test_pi_gateway_default_pi_scope_resolved_credential_succeeds(
    config_home: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A ``kind: gateway`` provider with ``default: pi`` routes pi when the credential resolves.

    When ``MY_GATEWAY_TOKEN`` is exported, ``_build_pi_spawn_env`` must
    populate the openai family's gateway transport vars correctly for a
    provider that only claims the ``pi`` default scope (not ``openai``).
    """
    monkeypatch.setenv("MY_GATEWAY_TOKEN", "sk-gw-secret")
    config: dict[str, object] = {
        "providers": {
            "my-gateway": {
                "kind": "gateway",
                "default": "pi",
                "openai": {
                    "api_key_ref": "env:MY_GATEWAY_TOKEN",
                    "base_url": "https://example.com/v1",
                    "models": {"default": "some-model-id"},
                },
            }
        }
    }
    _write_config(config_home, config)
    spec = _make_spec(harness="pi")

    env = _build_pi_spawn_env(spec, workdir=None)

    assert env["HARNESS_PI_GATEWAY"] == "true"
    assert env["HARNESS_PI_GATEWAY_BASE_URLS"] == '{"openai": "https://example.com/v1"}'
    _assert_static_key(env, "HARNESS_PI", "sk-gw-secret")
    assert env["HARNESS_PI_MODEL"] == "some-model-id"


_DISMISSIBLE_CODEX_CONFIG_TOML = """
model_provider = "Custom"

[model_providers.Custom]
name = "Custom Gateway"
base_url = "https://custom.example/v1"

[model_providers.Custom.auth]
command = "jq"
"""


def _isolate_home_with_codex_config(config_home: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Point ``$HOME`` at the config home and write a custom codex config there.

    :param config_home: The isolated ``TRIUNE_CONFIG_HOME`` directory,
        reused as ``$HOME`` so ambient detection reads a controlled
        ``~/.codex/config.toml`` instead of the developer's real one.
    :param monkeypatch: Pytest monkeypatch fixture.
    """
    monkeypatch.setenv("HOME", str(config_home))
    codex_dir = config_home / ".codex"
    codex_dir.mkdir()
    (codex_dir / "config.toml").write_text(_DISMISSIBLE_CODEX_CONFIG_TOML)


def test_codex_dismissed_config_provider_pins_openai(
    config_home: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """With no provider resolved and the config provider dismissed, pin openai.

    The executor bridges ~/.codex/config.toml into the session CODEX_HOME,
    so an unpinned no-provider launch would still route through the file's
    custom default — the very credential the user Removed (the reported
    "harness codex still says hi" bug). The dismissal must hold at run time
    via an explicit openai pin.
    """
    _isolate_home_with_codex_config(config_home, monkeypatch)
    _write_config(config_home, {"dismissed_detections": ["codex-custom"]})
    spec = _make_spec(harness="codex")

    env = _build_codex_spawn_env(spec, workdir=None)

    assert env["HARNESS_CODEX_MODEL_PROVIDER"] == "openai"
    # Still no gateway transport — this is a neutralizing pin, not a route.
    assert "HARNESS_CODEX_GATEWAY" not in env


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-92cffebd8919a3"
)
def test_codex_undismissed_config_provider_routes_via_detection(
    config_home: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The same config WITHOUT a dismissal routes via the detected provider.

    Ambient CLI configuration applies until explicitly dismissed.
    """
    _isolate_home_with_codex_config(config_home, monkeypatch)
    spec = _make_spec(harness="codex")

    env = _build_codex_spawn_env(spec, workdir=None)

    assert env["HARNESS_CODEX_MODEL_PROVIDER"] == "Custom"


# ── Kimi Code CLI spawn-env ────────────────────────────────────────────────


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-03a2a0ed7010a4"
)
def test_kimi_spawn_env_threads_spec_model_only(config_home: Path) -> None:
    """The kimi builder only emits ``HARNESS_KIMI_MODEL`` (when set) and
    ``HARNESS_KIMI_CWD`` (when workdir given). Upstream kimi has no per-spawn
    provider override, so no HARNESS_KIMI_GATEWAY_*
    env vars are emitted — provider routing lives in ``~/.kimi-code/config.toml``."""
    _write_config(config_home, {"providers": {}})
    spec = _make_spec(harness="kimi", model="kimi-k2-turbo")

    env = _build_kimi_spawn_env(spec, cwd=None)

    assert env == {"HARNESS_KIMI_MODEL": "kimi-k2-turbo"}


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-71d4da613cea5d"
)
def test_kimi_cwd_threads_through_as_subprocess_cwd(config_home: Path, tmp_path: Path) -> None:
    """``cwd`` (the session workspace) lands in ``HARNESS_KIMI_CWD`` so kimi's
    subprocess operates on the user's project — NOT the /tmp agent bundle dir.

    Regression: the builder previously threaded the bundle ``workdir`` here, so
    `triune --harness kimi` / web kimi sessions ran kimi out of the bundle dir and
    it reported only ``kimi.yaml`` instead of the repo. Mirrors pi's cwd."""
    _write_config(config_home, {"providers": {}})
    spec = _make_spec(harness="kimi")

    env = _build_kimi_spawn_env(spec, cwd=tmp_path)

    assert env["HARNESS_KIMI_CWD"] == str(tmp_path)


def test_kimi_no_provider_emits_no_gateway_vars(config_home: Path) -> None:
    """With no provider configured and no spec auth, kimi uses its own
    ``kimi login`` credentials — no HARNESS_KIMI_GATEWAY_* leaks in.

    A regression here would either steal an ambient OPENAI_API_KEY (mis-billing)
    or point at a stale URL the user never configured. Upstream kimi reads its
    provider config from ``~/.kimi-code/config.toml``; Triune never injects."""
    _write_config(config_home, {"providers": {}})
    spec = _make_spec(harness="kimi")

    env = _build_kimi_spawn_env(spec, cwd=None)

    assert "HARNESS_KIMI_MODEL" not in env
    assert "HARNESS_KIMI_GATEWAY_BASE_URL" not in env
    assert "HARNESS_KIMI_GATEWAY_API_KEY" not in env
    assert "HARNESS_KIMI_GATEWAY_PROVIDER" not in env


def test_kimi_ignores_global_default_provider(config_home: Path) -> None:
    """An openai default provider does NOT inject creds into the kimi env.

    Counterpart to the other harnesses: their spawn-env builders adopt the
    global default. For kimi we DO NOT — upstream has no per-spawn provider
    override flag, so silently injecting a key the executor can't pass to the
    subprocess would be misleading (and would mis-bill the user against an
    OpenAI key when their ``~/.kimi-code/config.toml`` actually points at
    Moonshot). The builder emits no gateway vars regardless of what's
    configured."""
    _write_config(config_home, _openai_default_config())
    spec = _make_spec(harness="kimi")

    env = _build_kimi_spawn_env(spec, cwd=None)

    assert "HARNESS_KIMI_GATEWAY_BASE_URL" not in env
    assert "HARNESS_KIMI_GATEWAY_API_KEY" not in env


@pytest.mark.parametrize(
    "auth",
    [
        ApiKeyAuth(api_key="sk-secret"),
        ProviderAuth(name="vendor-named"),
    ],
)
def test_kimi_declared_auth_raises(
    config_home: Path,
    auth: ApiKeyAuth | ProviderAuth,
) -> None:
    """A kimi spec that declares any ``executor.auth`` fails loud.

    Upstream kimi has no per-spawn provider override (no ``--config-file`` /
    ``--mcp-config-file``), so declared auth can't be threaded. Silently
    launching against whatever ambient ``~/.kimi-code/config.toml`` resolves to
    would be a confused-deputy / mis-attribution risk, so the builder raises
    instead. Regression guard for the originally-dead ``TriuneError``."""
    from triune.errors import TriuneError

    _write_config(config_home, {"providers": {}})
    spec = _make_spec(harness="kimi", auth=auth)

    with pytest.raises(TriuneError, match=r"kimi.*does not support"):
        _build_kimi_spawn_env(spec, cwd=None)


def test_kimi_os_env_serialized(config_home: Path) -> None:
    """``spec.os_env`` is serialized into ``HARNESS_KIMI_OS_ENV`` so the wrap
    can rebuild the sandbox spec and confine kimi's in-process Bash/edit/read
    tools — parity with every sibling builder. Without this the executor's
    sandbox launcher never engages and kimi runs unconfined."""
    import json as _json

    from triune.inner.datamodel import OSEnvSandboxSpec, OSEnvSpec

    _write_config(config_home, {"providers": {}})
    os_env = OSEnvSpec(
        type="caller_process",
        cwd=None,
        sandbox=OSEnvSandboxSpec(type="darwin_seatbelt"),
        fork=False,
    )
    spec = _make_spec(harness="kimi", os_env=os_env)

    env = _build_kimi_spawn_env(spec, cwd=None)

    assert "HARNESS_KIMI_OS_ENV" in env
    decoded = _json.loads(env["HARNESS_KIMI_OS_ENV"])
    assert decoded["sandbox"]["type"] == "darwin_seatbelt"


# ── Hermes Agent CLI spawn-env ────────────────────────────────────────────


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d9407554cabd6c"
)
def test_hermes_spawn_env_threads_spec_model_and_skills(config_home: Path) -> None:
    """The hermes builder emits the model plus the skills filter, and no
    gateway vars: Hermes owns its file-based auth (``hermes setup`` /
    ``hermes model``) and has no per-spawn provider override to configure.

    Regression: hermes had no builder at all, so a spec model never reached the
    subprocess and it silently ran on whatever default Hermes had configured."""
    _write_config(config_home, {"providers": {}})
    spec = _make_spec(harness="hermes", model="hermes-4-405b")

    env = _build_hermes_spawn_env(spec, cwd=None, workdir=None)

    assert env == {
        "HARNESS_HERMES_MODEL": "hermes-4-405b",
        "HARNESS_HERMES_SKILLS_FILTER": '"all"',
    }


def test_hermes_ignores_global_default_provider(config_home: Path) -> None:
    """An openai default provider injects no creds into the hermes env.

    Same reasoning as kimi: Hermes reads credentials from its own
    ``auth.json`` / ``.env`` under ``HERMES_HOME``, so injecting an ambient key
    the executor cannot pass through would mis-bill the user against a
    provider their Hermes install never uses."""
    _write_config(config_home, _openai_default_config())
    spec = _make_spec(harness="hermes")

    env = _build_hermes_spawn_env(spec, cwd=None, workdir=None)

    assert "HARNESS_HERMES_GATEWAY_BASE_URL" not in env
    assert "HARNESS_HERMES_GATEWAY_API_KEY" not in env


def test_hermes_os_env_serialized(config_home: Path) -> None:
    """``spec.os_env`` is serialized into ``HARNESS_HERMES_OS_ENV`` so the wrap
    rebuilds the sandbox spec instead of falling back to ``sandbox=none``.

    This is what makes a sandbox picked in the web session dialog actually
    confine hermes — without it the harness ran unconfined while the UI
    reported a sandbox."""
    import json as _json

    from triune.inner.datamodel import OSEnvSandboxSpec, OSEnvSpec

    _write_config(config_home, {"providers": {}})
    os_env = OSEnvSpec(
        type="caller_process",
        cwd=None,
        sandbox=OSEnvSandboxSpec(type="linux_bwrap"),
        fork=False,
    )
    spec = _make_spec(harness="hermes", os_env=os_env)

    env = _build_hermes_spawn_env(spec, cwd=None, workdir=None)

    assert "HARNESS_HERMES_OS_ENV" in env
    decoded = _json.loads(env["HARNESS_HERMES_OS_ENV"])
    assert decoded["sandbox"]["type"] == "linux_bwrap"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-ace85d54d749b0"
)
def test_hermes_omits_reserved_bundle_dir(config_home: Path, tmp_path: Path) -> None:
    """``workdir`` is accepted for signature parity but not threaded.

    ``HARNESS_HERMES_BUNDLE_DIR`` is reserved in the wrap — there is no
    ``hermes chat`` flag for it — so emitting it would set a var the executor
    cannot pass on. Locks the deliberate omission so a future reader doesn't
    "fix" it without wiring the argv side."""
    _write_config(config_home, {"providers": {}})
    spec = _make_spec(harness="hermes")

    env = _build_hermes_spawn_env(spec, cwd=None, workdir=tmp_path)

    assert "HARNESS_HERMES_BUNDLE_DIR" not in env


# ---------------------------------------------------------------------------
# harness.<canonical>.command → TRIUNE_<NAME>_PATH (spawn-env builders)
# ---------------------------------------------------------------------------


def _call_builder(builder: object, spec: AgentSpec) -> dict[str, str]:  # type: ignore[explicit-any]
    """Invoke a spawn-env builder, papering over the ``workdir`` signature split.

    ``_build_kimi_spawn_env`` takes only ``cwd``; the others accept ``workdir``
    too. Pass ``cwd=None`` / ``workdir=None`` as appropriate so the path-override
    tests don't depend on the bundle-dir plumbing.
    """
    import inspect

    params = inspect.signature(builder).parameters  # type: ignore[arg-type]
    kwargs: dict[str, object] = {"cwd": None}
    if "workdir" in params:
        kwargs["workdir"] = None
    return builder(spec, **kwargs)  # type: ignore[operator, return-value]


@pytest.mark.parametrize(
    ("harness", "builder", "env_var"),
    [
        ("codex", _build_codex_spawn_env, "TRIUNE_CODEX_PATH"),
        ("pi", _build_pi_spawn_env, "TRIUNE_PI_PATH"),
        ("kimi", _build_kimi_spawn_env, "TRIUNE_KIMI_PATH"),
        ("goose", _build_goose_spawn_env, "TRIUNE_GOOSE_PATH"),
        ("qwen", _build_qwen_spawn_env, "TRIUNE_QWEN_PATH"),
        ("hermes", _build_hermes_spawn_env, "TRIUNE_HERMES_PATH"),
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-8f11eb2e3195cb"
)
def test_spawn_env_threads_config_command_to_path(
    config_home: Path,
    harness: str,
    builder: object,
    env_var: str,
) -> None:
    """A config ``harness.<canonical>.command`` lands as ``TRIUNE_<NAME>_PATH``."""
    cfg = _openai_default_config()
    cfg["harness"] = {harness: {"command": "/custom/bin"}}
    _write_config(config_home, cfg)
    spec = _make_spec(harness=harness)

    env = _call_builder(builder, spec)

    assert env[env_var] == "/custom/bin"


@pytest.mark.parametrize(
    ("harness", "builder", "env_var"),
    [
        ("codex", _build_codex_spawn_env, "TRIUNE_CODEX_PATH"),
        ("pi", _build_pi_spawn_env, "TRIUNE_PI_PATH"),
        ("kimi", _build_kimi_spawn_env, "TRIUNE_KIMI_PATH"),
        ("goose", _build_goose_spawn_env, "TRIUNE_GOOSE_PATH"),
        ("qwen", _build_qwen_spawn_env, "TRIUNE_QWEN_PATH"),
        ("hermes", _build_hermes_spawn_env, "TRIUNE_HERMES_PATH"),
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-9ec03eaac67464"
)
def test_spawn_env_ambient_env_wins_over_config_command(
    monkeypatch: pytest.MonkeyPatch,
    config_home: Path,
    harness: str,
    builder: object,
    env_var: str,
) -> None:
    """The ambient ``TRIUNE_<NAME>_PATH`` env var wins over config ``command``."""
    cfg = _openai_default_config()
    cfg["harness"] = {harness: {"command": "/config/bin"}}
    _write_config(config_home, cfg)
    monkeypatch.setenv(env_var, "/ambient/bin")
    spec = _make_spec(harness=harness)

    env = _call_builder(builder, spec)

    # The builder does not override the ambient env var; config is skipped.
    assert env_var not in env or env[env_var] != "/config/bin"


@pytest.mark.parametrize(
    ("harness", "builder"),
    [
        ("codex", _build_codex_spawn_env),
        ("pi", _build_pi_spawn_env),
        ("kimi", _build_kimi_spawn_env),
        ("goose", _build_goose_spawn_env),
        ("qwen", _build_qwen_spawn_env),
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-1d4821d6d93c07"
)
def test_spawn_env_no_command_emits_no_path(
    config_home: Path,
    harness: str,
    builder: object,
) -> None:
    """With no config ``command`` and no ambient env var, no ``*_PATH`` is emitted."""
    _write_config(config_home, _openai_default_config())
    spec = _make_spec(harness=harness)

    env = _call_builder(builder, spec)

    suffix = harness.upper()
    # Neither the canonical TRIUNE_* nor the legacy HARNESS_* is emitted.
    assert f"TRIUNE_{suffix}_PATH" not in env
    assert f"HARNESS_{suffix}_PATH" not in env


@pytest.mark.parametrize(
    ("harness", "builder"),
    [
        ("codex", _build_codex_spawn_env),
        ("pi", _build_pi_spawn_env),
        ("kimi", _build_kimi_spawn_env),
        ("goose", _build_goose_spawn_env),
        ("qwen", _build_qwen_spawn_env),
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-f802c717eef92a"
)
def test_spawn_env_legacy_env_wins_over_config_command(
    monkeypatch: pytest.MonkeyPatch,
    config_home: Path,
    harness: str,
    builder: object,
) -> None:
    """A deprecated ``HARNESS_<NAME>_PATH`` env var wins over config ``command``.

    Per ``env > config``, the legacy env var must not be shadowed by config.
    """
    from triune.harness_startup_config import _LEGACY_PATH_WARNED

    legacy_var = f"HARNESS_{harness.upper()}_PATH"
    _LEGACY_PATH_WARNED.discard(legacy_var)
    monkeypatch.delenv(f"TRIUNE_{harness.upper()}_PATH", raising=False)
    monkeypatch.setenv(legacy_var, "/legacy/bin")
    cfg = _openai_default_config()
    cfg["harness"] = {harness: {"command": "/config/bin"}}
    _write_config(config_home, cfg)
    spec = _make_spec(harness=harness)

    env = _call_builder(builder, spec)

    # The builder must not set TRIUNE_* from config when the legacy env wins.
    assert f"TRIUNE_{harness.upper()}_PATH" not in env


# ── Ambient-isolation controls ─────────────────────────────────────────────


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-258df8b5779462"
)
def test_live_ollama_cannot_shadow_codex_fallback(
    config_home: Path,
    monkeypatch: pytest.MonkeyPatch,
    real_ambient_probes: SimpleNamespace,
) -> None:
    """A live Ollama on the probe port must not shadow the configured openai fallback.

    Ambient detection connects to the local Ollama port and synthesizes a
    provider from a successful connect; that provider would outrank the
    configured-but-not-default openai credential the codex head falls back to.
    A real listener is bound and the probe pointed at it, so the calibration
    assertion proves the isolation patch is what suppresses detection rather
    than the port being coincidentally dead on this machine.
    """
    listener = socket.socket()
    try:
        listener.bind(("127.0.0.1", 0))
        listener.listen(8)
        host, port = listener.getsockname()
        # The probe reads these module globals at call time.
        monkeypatch.setattr(ambient, "_OLLAMA_HOST", host)
        monkeypatch.setattr(ambient, "_OLLAMA_PORT", port)

        # Calibration: the unpatched probe sees the live listener.
        assert real_ambient_probes.ollama_reachable() is True
        # Isolation: the autouse patch, not a dead port, suppresses detection.
        assert ambient._ollama_reachable() is False

        monkeypatch.setenv("HOME", str(config_home))
        monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
        config = {
            "providers": {
                "vendor-openai": {  # configured, but NOT marked default
                    "kind": "key",
                    "openai": _key_family(
                        "https://openai.example.com/v1",
                        "sk-oai-secret",
                        "gpt-default-model",
                    ),
                }
            }
        }
        _write_config(config_home, config)
        spec = _make_spec(harness="codex")

        env = _build_codex_spawn_env(spec, workdir=None)

        assert env["HARNESS_CODEX_GATEWAY"] == "true"
        assert env["HARNESS_CODEX_GATEWAY_BASE_URL"] == "https://openai.example.com/v1"
        _assert_static_key(env, "HARNESS_CODEX", "sk-oai-secret")
    finally:
        listener.close()


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-2775b52cf9029a"
)
def test_claude_cli_login_cannot_shadow_claude_sdk_fallback(
    config_home: Path,
    monkeypatch: pytest.MonkeyPatch,
    real_ambient_probes: SimpleNamespace,
) -> None:
    """A Keychain-backed Claude CLI login must not shadow the anthropic fallback.

    On macOS the login detector falls back to ``claude auth status``, which
    reads the Keychain and so reports a login regardless of ``$HOME``; the
    resulting subscription provider would outrank the configured-but-not-default
    anthropic credential the brain head falls back to. ``sys.platform`` is
    pinned to darwin so the macOS-only branch is exercised on every CI OS, and
    the calibration assertion proves the unpatched detector would report the
    simulated login.
    """
    monkeypatch.setattr(sys, "platform", "darwin")
    # ``_claude_login_detected`` imports this name from the module at call
    # time, so the module attribute is the seam.
    monkeypatch.setattr(harness_install, "harness_cli_logged_in", lambda *args, **kwargs: True)
    monkeypatch.setenv("HOME", str(config_home))
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)

    # Calibration: file check misses under the isolated HOME, so the darwin
    # CLI fallback fires and the unpatched detector reports a login.
    assert real_ambient_probes.claude_login_detected() is True
    # Isolation: the patched detector never consults the CLI.
    assert ambient._claude_login_detected() is False

    config = {
        "providers": {
            "vendor-anthropic": {  # configured, but NOT marked default
                "kind": "key",
                "anthropic": _key_family(
                    "https://anthropic.example.com/v1",
                    "sk-ant-secret",
                    "claude-default-model",
                ),
            }
        }
    }
    _write_config(config_home, config)
    spec = _make_spec(harness="claude-sdk")

    env = _build_claude_sdk_spawn_env(spec, workdir=None)

    assert env["HARNESS_CLAUDE_SDK_GATEWAY"] == "true"
    assert env["HARNESS_CLAUDE_SDK_GATEWAY_BASE_URL"] == "https://anthropic.example.com/v1"
    _assert_static_key(env, "HARNESS_CLAUDE_SDK", "sk-ant-secret")


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-53b95708b56d0a"
)
def test_stale_login_cache_cannot_shadow_claude_sdk_fallback(
    config_home: Path,
    monkeypatch: pytest.MonkeyPatch,
    real_ambient_probes: SimpleNamespace,
) -> None:
    """A TTL-cached login verdict from an earlier test must not shadow the fallback.

    An earlier test's ambient sweep can run ``claude auth status`` while a
    vendor key sits in the environment; the CLI reports a login for that key
    and the positive verdict is TTL-cached per ``(key, binary)``, outliving the
    test that produced it. A later test with an isolated ``$HOME`` would then
    consume the stale positive and route through a subscription provider
    instead of its configured anthropic credential. The fixture boundary must
    make that cache unreachable.
    """
    monkeypatch.setattr(sys, "platform", "darwin")
    # Prime the cache under the key production writes: (family, resolved
    # binary path). Binary resolution is stubbed so the cache is hit — and the
    # status subprocess never spawns — on machines with no claude install.
    fake_binary = "/fake/bin/claude"
    monkeypatch.setattr(harness_install, "resolve_cli_binary", lambda _name: fake_binary)
    harness_install._LOGIN_PROBE_CACHE[("anthropic", fake_binary)] = time.monotonic() + 3600.0
    monkeypatch.setenv("HOME", str(config_home))
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)

    # Calibration: the unpatched detector consumes the stale positive.
    assert real_ambient_probes.claude_login_detected() is True
    # Isolation: the patched detector never reaches the cache.
    assert ambient._claude_login_detected() is False

    config = {
        "providers": {
            "vendor-anthropic": {  # configured, but NOT marked default
                "kind": "key",
                "anthropic": _key_family(
                    "https://anthropic.example.com/v1",
                    "sk-ant-secret",
                    "claude-default-model",
                ),
            }
        }
    }
    _write_config(config_home, config)
    spec = _make_spec(harness="claude-sdk")

    env = _build_claude_sdk_spawn_env(spec, workdir=None)

    assert env["HARNESS_CLAUDE_SDK_GATEWAY"] == "true"
    assert env["HARNESS_CLAUDE_SDK_GATEWAY_BASE_URL"] == "https://anthropic.example.com/v1"
    _assert_static_key(env, "HARNESS_CLAUDE_SDK", "sk-ant-secret")
