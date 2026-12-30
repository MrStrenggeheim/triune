# Modified for Triune.
"""Composition of explicit routing and the local policy judge."""

from __future__ import annotations

from contextlib import contextmanager
from typing import Any
from unittest.mock import MagicMock, patch

from triune.cli import _build_routing_backends
from triune.server.smart_routing import (
    ExternalRoutingClient,
    LLMRoutingClient,
    RoutingSettings,
)

_LLM_BLOCK: dict[str, Any] = {"model": "openai/gpt-4o-mini"}


def _server_llm() -> Any:
    from triune.spec import parse_server_llm

    return parse_server_llm(_LLM_BLOCK)


@contextmanager
def _policy_client() -> Any:
    """Stub the policy-LLM plumbing so no real credential is resolved."""
    with (
        patch(
            "triune.runtime.policies.builder._resolve_server_llm_connection",
            return_value=None,
        ),
        patch(
            "triune.runtime.policies.builder._build_policy_llm_client",
            return_value=MagicMock(),
        ),
    ):
        yield


def test_an_explicit_external_provider_plus_an_llm_block_gets_both() -> None:
    cfg = {
        "routing": {
            "provider": "external",
            "base_url": "https://host/router/v1",
            "router_name": "task_v1",
        }
    }
    with _policy_client():
        backends = _build_routing_backends(cfg, _server_llm(), RoutingSettings())
    assert isinstance(backends.external, ExternalRoutingClient)
    assert isinstance(backends.local, LLMRoutingClient)
    assert backends.any() is backends.external


def test_provider_none_configures_neither_backend() -> None:
    cfg = {"routing": {"provider": "none"}}
    with _policy_client():
        backends = _build_routing_backends(cfg, _server_llm(), RoutingSettings())
    assert (backends.external, backends.local) == (None, None)
    assert backends.any() is None


def test_an_llm_block_alone_configures_only_the_built_in_judge() -> None:
    with _policy_client():
        backends = _build_routing_backends({}, _server_llm(), RoutingSettings())
    assert backends.external is None
    assert isinstance(backends.local, LLMRoutingClient)
    assert backends.any() is backends.local


def test_external_router_without_a_local_judge() -> None:
    routing = {"provider": "external", "router_name": "router", "base_url": "https://host/v1"}
    cfg = {"routing": routing}
    backends = _build_routing_backends(cfg, None, RoutingSettings())
    assert isinstance(backends.external, ExternalRoutingClient)
    assert backends.local is None


def test_an_unusable_config_leaves_routing_off() -> None:
    backends = _build_routing_backends({"routing": {"provider": "judge"}}, None, RoutingSettings())
    assert (backends.external, backends.local) == (None, None)
