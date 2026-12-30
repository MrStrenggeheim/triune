# Modified for Triune.
"""Regression tests for endpoint selection and exact model names on generic proxies."""

from __future__ import annotations

import os

import pytest

from triune.harnesses.pi_native import credentials as creds

# A Claude-family model id the gateway serves only on its Anthropic surface.
_CLAUDE_MODEL = "claude-fable-5-1"
# The same id addressed by its custom endpoint name.
_GATEWAY_CLAUDE_MODEL = "region-west-claude"


def _openai_only_gateway_config() -> dict[str, object]:
    """A kind:gateway provider (default for pi) with ONLY an openai family.

    ``wire_api: chat`` + the gateway's OpenAI base URL; its default model is a
    Claude-family id the gateway serves only on its Anthropic surface.
    """
    return {
        "providers": {
            "messages-proxy": {
                "kind": "gateway",
                "default": ["pi"],
                "openai": {
                    "base_url": "http://127.0.0.1:9099/openai/v1",
                    "api_key": "test-gateway-key",
                    "wire_api": "chat",
                    "models": {"default": _CLAUDE_MODEL},
                },
            }
        }
    }


def _anthropic_gateway_config() -> dict[str, object]:
    """A Messages proxy with a region-specific deployment name."""
    return {
        "providers": {
            "messages-proxy": {
                "kind": "gateway",
                "default": ["pi"],
                "anthropic": {
                    "base_url": "http://127.0.0.1:9099/anthropic",
                    "api_key": "test-gateway-key",
                    "models": {"default": _GATEWAY_CLAUDE_MODEL},
                },
            }
        }
    }


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b42f0fd7ce43ec"
)
def test_gateway_openai_only_claude_default_is_not_silently_misrouted() -> None:
    """Warn when a Claude default uses an OpenAI-only endpoint."""
    provider = creds.resolve_pi_native_provider(config_loader=_openai_only_gateway_config)
    assert provider is not None
    assert provider.api == "openai-completions"
    assert provider.credential_warning


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-0d05d3b6f7e82d"
)
def test_gateway_openai_only_claude_override_is_not_silently_misrouted() -> None:
    """Warn when a Claude override uses an OpenAI-only endpoint."""
    provider = creds.resolve_pi_native_provider(
        model=_CLAUDE_MODEL,
        config_loader=_openai_only_gateway_config,
    )
    assert provider is not None
    assert provider.api == "openai-completions"
    assert provider.credential_warning


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b1a89c4620885e"
)
def test_unmanaged_provider_prefix_override_not_registered_verbatim() -> None:
    """Strip the configured provider name before registering the endpoint ID."""
    provider = creds.resolve_pi_native_provider(
        model="messages-proxy/region-west-claude",
        config_loader=_openai_only_gateway_config,
    )
    assert provider is not None
    rendered = provider.to_models_config()
    assert [row["id"] for row in rendered["providers"]["triune"]["models"]] == [
        _GATEWAY_CLAUDE_MODEL
    ]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-0d9b9de5e93e51"
)
def test_gateway_anthropic_override_keeps_deployment_prefix_verbatim() -> None:
    """Preserve the exact deployment name supplied as a model override."""
    override = creds.resolve_pi_native_provider(
        model=_GATEWAY_CLAUDE_MODEL,
        config_loader=_anthropic_gateway_config,
    )
    assert override is not None
    assert override.model == _GATEWAY_CLAUDE_MODEL


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-635ae8abe03ab2"
)
def test_gateway_anthropic_default_keeps_deployment_prefix_verbatim() -> None:
    """Keep the exact deployment name when launching the default."""
    default = creds.resolve_pi_native_provider(config_loader=_anthropic_gateway_config)
    assert default is not None
    assert default.model == _GATEWAY_CLAUDE_MODEL
