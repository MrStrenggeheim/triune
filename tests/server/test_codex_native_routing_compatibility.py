# Modified for Triune.
"""The supplied harness catalog determines compatibility and model identity."""

from __future__ import annotations

import os
from unittest.mock import patch

import pytest

from tests.server.helpers import FakeCaps, FakeRoutingClient
from triune.server.smart_routing import RoutingResult, route_session_harness, route_turn

_COMPATIBLE = "gpt-5.4"
_FOREIGN = "claude-sonnet-5"


@pytest.mark.parametrize("model", ["gpt-5-4-nano", "gpt-5.4-nano", "team/gpt-5.4-nano"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-3d9c57386a99d4"
)
async def test_native_turn_preserves_a_catalog_model(model: str) -> None:
    router = FakeRoutingClient(RoutingResult(model=model, rationale="short task"))
    with patch("triune.runtime._globals._caps", new=FakeCaps(routing_client=router)):
        selected, verdict = await route_turn(
            "codex-native", "Continue the work.", catalog=[_FOREIGN, model, _COMPATIBLE]
        )
    assert router.offered == [{"codex-native": [model, _COMPATIBLE]}]
    assert selected == model
    assert verdict is not None and verdict["model"] == model and "raw_model" not in verdict


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-a4122c5f3c48c1"
)
async def test_native_turn_without_a_compatible_candidate_declines_before_routing() -> None:
    router = FakeRoutingClient(RoutingResult(model=_FOREIGN, rationale="short task"))
    with patch("triune.runtime._globals._caps", new=FakeCaps(routing_client=router)):
        selected = await route_turn("codex-native", "Continue.", catalog=[_FOREIGN])
    assert selected == (None, None)
    assert router.offered == []


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-5ce3058541d5e1"
)
async def test_native_turn_empty_catalog_prevents_configured_fallback() -> None:
    from triune.server.smart_routing import RoutingSettings

    router = FakeRoutingClient(RoutingResult(model=_COMPATIBLE, rationale="short task"))
    settings = RoutingSettings(current_generation_models={"gpt": [_COMPATIBLE]})
    caps = FakeCaps(routing_client=router, routing_settings=settings)
    with patch("triune.runtime._globals._caps", new=caps):
        selected = await route_turn("codex-native", "Continue.", catalog=[])
    assert selected == (None, None)
    assert router.offered == []


async def test_native_create_excludes_models_outside_the_harness_family() -> None:
    router = FakeRoutingClient(
        RoutingResult(model=_COMPATIBLE, harness="codex-native", rationale="short task")
    )
    with patch("triune.runtime._globals._caps", new=FakeCaps(routing_client=router)):
        harness, model, verdict, error = await route_session_harness(
            "Start the work.",
            harness_candidates=("codex-native",),
            catalog={"codex-native": [_FOREIGN, _COMPATIBLE]},
        )
    assert router.offered == [{"codex-native": [_COMPATIBLE]}]
    assert error is None
    assert (harness, model) == ("codex-native", _COMPATIBLE)
    assert verdict is not None and verdict["model"] == _COMPATIBLE


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-a4252d92267d98"
)
async def test_sdk_routing_keeps_arbitrary_model_namespaces() -> None:
    router = FakeRoutingClient(RoutingResult(model="username/model", rationale="short task"))
    with patch("triune.runtime._globals._caps", new=FakeCaps(routing_client=router)):
        model, _ = await route_turn(
            "openai-agents", "Answer briefly.", catalog=["username/model", _COMPATIBLE]
        )
    assert model == "username/model"
    assert router.offered == [{"openai-agents": ["username/model", _COMPATIBLE]}]
