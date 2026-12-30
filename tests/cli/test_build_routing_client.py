# Modified for Triune.
"""Tests for the server's routing-client builders.

Covers :func:`_build_external_routing_client` (the external
``routes:select`` provider) and :func:`_build_local_llm_routing_client`
(the built-in judge), including invalid configuration.
"""

from __future__ import annotations

from typing import Any
from unittest.mock import MagicMock, patch

import click
import pytest

from triune.cli import _build_external_routing_client, _build_local_llm_routing_client
from triune.server.smart_routing import ExternalRoutingClient, LLMRoutingClient


def test_external_builds_client() -> None:
    cfg = {
        "provider": "external",
        "base_url": "https://host/team/routing/v1/",
        "router_name": "task_v0",
    }
    client = _build_external_routing_client(cfg)
    assert isinstance(client, ExternalRoutingClient)
    assert client._url == "https://host/team/routing/v1/routes:select"
    assert client._router_name == "task_v0"
    assert client._auth is None
    # No prefix configured -> the module's shared catalog-prefix list, so the
    # client and the server-side seam can't disagree about a catalog id.
    from triune.server.smart_routing import MODEL_ID_PREFIXES

    assert client._model_prefixes == list(MODEL_ID_PREFIXES)


def test_external_threads_model_prefix_scalar() -> None:
    """A single ``model_prefix`` string is wrapped into a one-element list."""
    cfg = {
        "provider": "external",
        "base_url": "https://host/v1",
        "router_name": "task_v0",
        "model_prefix": "catalog-",
    }
    client = _build_external_routing_client(cfg)
    assert isinstance(client, ExternalRoutingClient)
    assert client._model_prefixes == ["catalog-"]


def test_external_threads_model_prefix_list() -> None:
    """A list of prefixes threads through verbatim (blanks dropped)."""
    cfg = {
        "provider": "external",
        "base_url": "https://host/v1",
        "router_name": "task_v0",
        "model_prefix": ["catalog-", "team.", ""],
    }
    client = _build_external_routing_client(cfg)
    assert isinstance(client, ExternalRoutingClient)
    assert client._model_prefixes == ["catalog-", "team."]


@pytest.mark.parametrize("key", [None, "explicit"])
def test_profile_is_rejected_even_with_an_api_key(key: str | None) -> None:
    cfg = {
        "provider": "external",
        "router_name": "router",
        "base_url": "https://host/v1",
        "profile": "retired",
        "api_key": key,
    }
    with pytest.raises(click.ClickException, match=r"routing\.profile"):
        _build_external_routing_client(cfg)


def test_external_api_key_expands_env(monkeypatch: Any) -> None:
    """api_key is provider-agnostic and ${ENV}-expanded into a bearer header."""
    import httpx

    monkeypatch.setenv("TRIUNE_TEST_ROUTING_KEY", "sekret")
    cfg = {
        "provider": "external",
        "base_url": "https://host/v1",
        "router_name": "task_v0",
        "api_key": "${TRIUNE_TEST_ROUTING_KEY}",
    }
    client = _build_external_routing_client(cfg)
    assert isinstance(client, ExternalRoutingClient)
    # The bearer auth carries the expanded token.
    request = httpx.Request("POST", "https://host/v1/routes:select")
    flow = client._auth.auth_flow(request)
    assert next(flow).headers["Authorization"] == "Bearer sekret"


@pytest.mark.parametrize(
    "field,value",
    [
        ("api_key", ""),
        ("api_key", "${EMPTY_KEY}"),
        ("api_key", "${MISSING_KEY}"),
        ("router_name", ""),
        ("base_url", None),
        ("base_url", "https://user:secret@invalid.test"),
        ("base_url", "https://host/foo?token=secret"),
    ],
)
def test_invalid_external_configuration_fails_early(
    monkeypatch: pytest.MonkeyPatch, field: str, value: str | None
) -> None:
    monkeypatch.setenv("EMPTY_KEY", "")
    monkeypatch.delenv("MISSING_KEY", raising=False)
    cfg = {"provider": "external", "base_url": "https://host/v1", "router_name": "router"}
    with pytest.raises(click.ClickException, match=field) as error:
        _build_external_routing_client({**cfg, field: value})
    assert "secret" not in str(error.value)


def test_external_rejects_non_string_config_value() -> None:
    with pytest.raises(click.ClickException, match=r"routing\.base_url must be a string"):
        _build_external_routing_client(
            {
                "provider": "external",
                "base_url": 123,
                "router_name": "task_v0",
            }
        )


def test_llm_without_server_llm_disables() -> None:
    assert _build_local_llm_routing_client(None) is None


def test_llm_builds_client() -> None:
    server_llm = object()
    with (
        patch(
            "triune.runtime.policies.builder._resolve_server_llm_connection",
            return_value={"base_url": "b", "api_key": "k"},
        ),
        patch(
            "triune.runtime.policies.builder._build_policy_llm_client",
            return_value=MagicMock(),
        ),
    ):
        client = _build_local_llm_routing_client(server_llm)
    assert isinstance(client, LLMRoutingClient)
