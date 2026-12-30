# Modified for Triune.
"""Tests for triune.models.pi_model_compatibility (Pi ``models.json`` entries)."""

from __future__ import annotations

import os

import pytest

from triune.models.model_catalog import ModelEntry
from triune.models.model_metadata import (
    ModelCapability,
    ModelMetadata,
    ModelWireAPI,
)
from triune.models.pi_model_compatibility import pi_generic_model_json_entry, pi_model_json_entry
from triune.onboarding.providers import ModelInfo

_REASONING = frozenset({ModelCapability.REASONING})


def _entry(model_id: str, *, reasoning: bool | None, wire: ModelWireAPI) -> ModelEntry:
    """A catalog entry whose reasoning capability is known-true, known-false, or unknown."""
    return ModelEntry(
        id=model_id,
        family="other",
        metadata=ModelMetadata(
            supported_capabilities=_REASONING if reasoning else frozenset(),
            unsupported_capabilities=_REASONING if reasoning is False else frozenset(),
            wire_apis=frozenset({wire}),
        ),
    )


@pytest.mark.parametrize(
    ("model_id", "wire"),
    [
        ("gpt-6-luna", ModelWireAPI.OPENAI_RESPONSES),
        ("gemini-3-8-flash", ModelWireAPI.OPENAI_CHAT),
        ("glm-5-3", ModelWireAPI.OPENAI_RESPONSES),
        ("kimi-k3", ModelWireAPI.OPENAI_RESPONSES),
        ("qwen3-next", ModelWireAPI.OPENAI_RESPONSES),
        ("grok-5", ModelWireAPI.OPENAI_CHAT),
    ],
)
def test_catalog_reasoning_capability_sets_pi_reasoning_flag(
    model_id: str, wire: ModelWireAPI
) -> None:
    """A reasoning-capable catalog entry carries ``reasoning: true`` whatever its vendor."""
    entry = pi_model_json_entry(_entry(model_id, reasoning=True, wire=wire))

    assert entry.get("reasoning") is True


def test_unknown_capability_keeps_vendor_fallbacks() -> None:
    """Without catalog capability data, only DeepSeek and Claude get the flag."""
    deepseek = pi_model_json_entry(
        _entry("deepseek-v4", reasoning=None, wire=ModelWireAPI.OPENAI_CHAT)
    )
    claude = pi_model_json_entry(
        _entry("claude-fable-5-1", reasoning=None, wire=ModelWireAPI.ANTHROPIC_MESSAGES)
    )
    llama = pi_model_json_entry(
        _entry("llama-4-maverick", reasoning=None, wire=ModelWireAPI.OPENAI_CHAT)
    )

    assert deepseek.get("reasoning") is True
    assert claude.get("reasoning") is True
    assert "reasoning" not in llama


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-6779a170db0546"
)
def test_catalog_unsupported_reasoning_leaves_flag_unset() -> None:
    """A model the catalog marks non-reasoning is written without the flag."""
    entry = pi_model_json_entry(
        _entry("llama-4-maverick", reasoning=False, wire=ModelWireAPI.OPENAI_CHAT)
    )

    assert "reasoning" not in entry


@pytest.mark.parametrize(
    ("model_id", "wire"),
    [
        ("deepseek-v4", ModelWireAPI.OPENAI_CHAT),
        ("claude-fable-5-1", ModelWireAPI.ANTHROPIC_MESSAGES),
    ],
)
def test_vendor_floor_keeps_reasoning_flag_despite_catalog(
    model_id: str, wire: ModelWireAPI
) -> None:
    """DeepSeek and Claude keep ``reasoning: true`` even when the catalog denies it.

    DeepSeek reads its chain of thought off ``reasoning_content`` and Claude
    enables extended thinking; the id floor preserves both whatever the catalog
    reports.
    """
    entry = pi_model_json_entry(_entry(model_id, reasoning=False, wire=wire))

    assert entry.get("reasoning") is True


@pytest.mark.parametrize(
    ("family", "wire", "provider", "expected_api"),
    [
        ("claude", None, "triune", "anthropic-messages"),
        ("openai", "chat", "triune-completions", "openai-completions"),
        ("openai", "responses", "triune-openai", "openai-responses"),
    ],
)
def test_sdk_uses_only_the_configured_endpoint(
    monkeypatch, family, wire, provider, expected_api
) -> None:
    from triune.inner.pi_executor import _build_models_json

    model = "team/Claude-Sonnet-4-6"
    endpoint = "https://models.example.test/v1"
    monkeypatch.setattr("triune.onboarding.providers.find_catalog_models", lambda _: [])
    config = _build_models_json(
        token="synthetic", base_urls={family: endpoint}, model=model, openai_wire_api=wire
    )
    assert list(config["providers"]) == [provider]
    selected = config["providers"][provider]
    assert selected["api"] == expected_api
    assert selected["baseUrl"] == endpoint
    assert [entry["id"] for entry in selected["models"]] == [model]
    assert "thinkingLevelMap" not in selected["models"][0]


@pytest.mark.parametrize("reasoning", [True, False, None])
@pytest.mark.parametrize("configured_limits", [False, True])
def test_generic_model_metadata_preserves_capability_and_limit_precedence(
    monkeypatch: pytest.MonkeyPatch, reasoning: bool | None, configured_limits: bool
) -> None:
    catalog = ModelInfo(
        name="custom-reasoning-model",
        provider="openai",
        supports_reasoning=reasoning,
        max_input_tokens=200_000,
        max_output_tokens=16_000,
    )
    monkeypatch.setattr("triune.onboarding.providers.find_catalog_models", lambda _: [catalog])
    entry = pi_generic_model_json_entry(
        catalog.name,
        configured_context_window=123_000 if configured_limits else None,
        configured_max_output_tokens=8_000 if configured_limits else None,
    )
    assert (entry.get("reasoning") is True) is (reasoning is True)
    assert entry["contextWindow"] == (123_000 if configured_limits else 200_000)
    assert entry["maxTokens"] == (8_000 if configured_limits else 16_000)


@pytest.mark.parametrize("model", ["unknown-model", "deepseek-test", "claude-test"])
def test_generic_model_catalog_outage_keeps_existing_fallbacks(
    monkeypatch: pytest.MonkeyPatch, model: str
) -> None:
    def unavailable(_):
        raise OSError("catalog unavailable")

    monkeypatch.setattr("triune.onboarding.providers.find_catalog_models", unavailable)
    entry = pi_generic_model_json_entry(model)
    assert entry["id"] == model
    assert (entry.get("reasoning") is True) is (model != "unknown-model")
    assert "contextWindow" not in entry and "maxTokens" not in entry


def test_generic_catalog_programming_errors_surface(monkeypatch):
    def invalid(_):
        raise TypeError("invalid catalog implementation")

    monkeypatch.setattr("triune.onboarding.providers.find_catalog_models", invalid)
    with pytest.raises(TypeError, match="invalid catalog implementation"):
        pi_generic_model_json_entry("custom-model")


@pytest.mark.parametrize("other_reasoning", [False, None])
def test_generic_model_ambiguous_catalog_does_not_guess_capability(monkeypatch, other_reasoning):
    monkeypatch.setattr(
        "triune.onboarding.providers.find_catalog_models",
        lambda _: [
            ModelInfo(
                name="custom-a",
                provider="openai",
                supports_reasoning=True,
                max_input_tokens=100_000,
            ),
            ModelInfo(
                name="custom-b",
                provider="openai",
                supports_reasoning=other_reasoning,
                max_input_tokens=200_000,
            ),
        ],
    )
    entry = pi_generic_model_json_entry("custom-model")
    assert "reasoning" not in entry and "contextWindow" not in entry


@pytest.mark.parametrize(
    ("model", "adaptive"),
    [
        ("claude-opus-5-5", True),
        ("claude-sonnet-5-5", True),
        ("claude-fable-5-1", True),
        ("anthropic/claude-opus-5-5", True),
        ("claude-opus-5-5[1m]", True),
        ("anthropic/Claude-Sonnet-5-5[1M]", True),
        ("claude-opus-5-5-20261001", True),
        ("us.anthropic.claude-opus-5-5", True),
        ("us.anthropic.claude-opus-5-5-20261001-v1:0", True),
        ("claude-sonnet-4-6", True),
        ("claude-opus-5", True),
        ("claude-haiku-4-5", False),
        ("us.anthropic.claude-haiku-4-5-20251001-v1:0", False),
        ("claude-opus-4-5", False),
        ("claude-sonnet-4-5[1m]", False),
        ("claude-haiku-5-5", None),
        ("claude-opus-5-50", None),
        ("claude-opus-5-5-custom", None),
    ],
)
@pytest.mark.parametrize("catalog_available", [False, True])
def test_native_and_sdk_agree_on_anthropic_thinking(
    monkeypatch, model, adaptive, catalog_available
):
    from triune.harnesses.pi_native.credentials import PiProviderConfig
    from triune.inner.pi_executor import _build_models_json

    catalog = ModelInfo(name=model, provider="anthropic", max_input_tokens=1_000_000)
    monkeypatch.setattr(
        "triune.onboarding.providers.find_catalog_models",
        lambda _: [catalog] if catalog_available else [],
    )
    native = PiProviderConfig(
        provider_id="triune",
        api="anthropic-messages",
        base_url="https://gateway.example/anthropic",
        api_key="synthetic",
        auth_header=True,
        model=model,
        extra_models=[pi_generic_model_json_entry(model)],
    ).to_models_config()["providers"]["triune"]
    sdk = _build_models_json(
        token="synthetic",
        base_urls={"claude": "https://gateway.example/anthropic"},
        model=model,
    )["providers"]["triune"]
    assert native["compat"]["forceAdaptiveThinking"] is True
    assert "forceAdaptiveThinking" not in sdk.get("compat", {})
    for provider in (native, sdk):
        entry = next(row for row in provider["models"] if row["id"] == model)
        assert entry.get("compat", {}).get("forceAdaptiveThinking") is adaptive
        assert "thinkingLevelMap" not in entry
        assert entry["reasoning"] is True
        assert entry.get("contextWindow") == (1_000_000 if catalog_available else None)


@pytest.mark.parametrize(
    ("wire_api", "provider_name"),
    [("chat", "triune-completions"), ("responses", "triune-openai")],
)
def test_openai_compatible_claude_keeps_off_available(monkeypatch, wire_api, provider_name):
    from triune.harnesses.pi_native.credentials import PiProviderConfig
    from triune.inner.pi_executor import _build_models_json

    monkeypatch.setattr("triune.onboarding.providers.find_catalog_models", lambda _: [])

    model = "claude-opus-5-5"
    native = PiProviderConfig(
        provider_id="triune",
        api="openai-completions",
        base_url="https://gateway.example/v1",
        api_key="synthetic",
        auth_header=True,
        model=model,
        extra_models=[pi_generic_model_json_entry(model)],
    ).to_models_config()["providers"]["triune"]
    sdk = _build_models_json(
        token="synthetic",
        base_urls={"openai": "https://gateway.example/v1"},
        model=model,
        openai_wire_api=wire_api,
    )["providers"][provider_name]
    for provider in (native, sdk):
        assert "thinkingLevelMap" not in provider["models"][0]
        assert "compat" not in provider["models"][0]
    assert sdk["models"] == native["models"] == [pi_generic_model_json_entry(model)]


@pytest.mark.parametrize(
    ("model", "compat"),
    [
        ("claude-opus-5-5", {}),
        ("claude-opus-5-5[1m]", {"forceAdaptiveThinking": False}),
        ("claude-haiku-4-5", {"forceAdaptiveThinking": True}),
    ],
)
def test_explicit_thinking_settings_win_over_fallback(model, compat) -> None:
    from triune.models.pi_model_compatibility import pi_model_with_thinking_defaults

    entry = {
        "id": model,
        "thinkingLevelMap": {"off": "low"},
        "compat": {"supportsEagerToolInputStreaming": False, **compat},
    }
    result = pi_model_with_thinking_defaults(entry)
    assert result["thinkingLevelMap"] is entry["thinkingLevelMap"]
    assert result["compat"] == {"forceAdaptiveThinking": True, **entry["compat"]}
    assert entry["compat"] == {"supportsEagerToolInputStreaming": False, **compat}


def test_unknown_thinking_defaults_leave_entry_unchanged() -> None:
    from triune.models.pi_model_compatibility import pi_model_with_thinking_defaults

    entry = {"id": "anthropic-compatible-model"}
    assert pi_model_with_thinking_defaults(entry) is entry
