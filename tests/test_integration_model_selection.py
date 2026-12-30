# Modified for Triune.
"""Tests for integration journey-suite model selection."""

from __future__ import annotations

import io
import tarfile
from collections.abc import Iterator
from inspect import unwrap
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import httpx
import pytest
import yaml

from tests import _model_pools
from tests.integration import conftest as journeys
from tests.integration.model_selection import resolve_default_model

_SPREAD_ENV = "TRIUNE_TEST_MODEL_SPREAD"
_GPT_POOL_ENV = "TRIUNE_TEST_MODEL_POOL_GPT"


@pytest.fixture(autouse=True)
def _restore_model_pool_context() -> Iterator[None]:
    """Clear synthetic model-pool context after each test."""
    yield
    _model_pools.set_current_test(None)


def _key_that_rebalances(model: str) -> str:
    """Find a deterministic context key where hash-spread changes *model*.

    :param model: Pooled model to resolve, e.g. ``"gpt-5.5"``.
    :returns: A pytest-like nodeid key that resolves to a different pool member.
    :raises AssertionError: If the default pool no longer has a second member.
    """
    for index in range(64):
        key = f"tests/integration/test_model_selection.py::case_{index}"
        if _model_pools.resolve_model(model, key=key) != model:
            return key
    raise AssertionError(f"could not find a spreading key for {model}")


def test_codex_default_model_stays_workflow_pinned_under_spread(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Codex keeps the workflow's GPT pin even when integration spreading is on."""
    model = "gpt-5.5"
    monkeypatch.setenv(_SPREAD_ENV, "1")
    monkeypatch.delenv(_GPT_POOL_ENV, raising=False)

    key = _key_that_rebalances(model)
    _model_pools.set_current_test(key)

    assert resolve_default_model(model, "openai-agents") != model
    assert resolve_default_model(model, "codex") == model


@pytest.mark.parametrize(
    ("opted_in", "key_supplied", "blocked"),
    [(False, False, False), (False, True, True), (True, True, False)],
)
def test_live_gate_only_marks_journeys(opted_in, key_supplied, blocked) -> None:
    options = {"--integration": opted_in, "--llm-api-key": "synthetic" if key_supplied else None}
    root = Path(__file__).resolve().parent
    journey = Mock(path=root / "integration" / "test_smoke.py")
    unrelated = Mock(path=root / "server" / "integration" / "test_other.py")
    journeys.pytest_collection_modifyitems(
        SimpleNamespace(getoption=options.__getitem__), [unrelated, journey]
    )
    unrelated.add_marker.assert_not_called()
    assert journey.add_marker.called is blocked


def _uploaded_executor(request, *, attempt: int = 0):
    """Run the actual selection and registration fixtures up to the HTTP boundary."""
    _model_pools.set_current_test(
        "tests/integration/test_smoke.py::test_single_turn_marker_echo", attempt=attempt
    )
    harness = unwrap(journeys.harness_name)(request)
    mock_url = unwrap(journeys.journey_mock_url)(request, "http://127.0.0.1:8001")
    model = unwrap(journeys.model_name)(request, harness, mock_url)
    client = Mock(spec=httpx.Client)
    client.post.return_value = httpx.Response(
        201, json={"session_id": "session"}, request=httpx.Request("POST", "/v1/sessions")
    )
    client.patch.return_value = httpx.Response(
        200, request=httpx.Request("PATCH", "/v1/sessions/session")
    )
    session = unwrap(journeys.journey_session)(client, "runner", harness, model, mock_url)
    assert session.mock_url == mock_url
    client.patch.assert_called_once_with("/v1/sessions/session", json={"runner_id": "runner"})
    bundle = client.post.call_args.kwargs["files"]["bundle"][1]
    with tarfile.open(fileobj=io.BytesIO(bundle)) as archive:
        member = archive.extractfile(f"{session.agent_name}.yaml")
        assert member is not None
        return yaml.safe_load(member)["executor"]


@pytest.mark.parametrize(
    ("harness", "selection", "expected"),
    [
        ("codex", "default", ["gpt-5.4", "gpt-5.5", "gpt-5.4-mini"]),
        ("openai-agents", "marker", ["gpt-5.4", "gpt-5.5", "gpt-5.4-mini"]),
        ("openai-agents", "param", ["gpt-5.4", "gpt-5.5", "gpt-5.4-mini"]),
        ("openai-agents", "default", ["gpt-5.5", "gpt-5.4-mini", "gpt-5-mini"]),
    ],
)
def test_uploaded_model_rotates_once_per_attempt(monkeypatch, harness, selection, expected):
    monkeypatch.setenv(_SPREAD_ENV, "1")
    monkeypatch.delenv(_GPT_POOL_ENV, raising=False)
    monkeypatch.delenv("TRIUNE_TEST_MODEL_POOL_GPT_MINI", raising=False)
    options = {
        "--integration": True,
        "--llm-api-key": "synthetic",
        "--harness": harness,
        "--model": "gpt-5.4" if selection == "default" else "gpt-5-mini",
    }
    markers = {"model": pytest.mark.model("gpt-5.4")} if selection == "marker" else {}
    request = SimpleNamespace(
        config=SimpleNamespace(getoption=options.__getitem__),
        node=SimpleNamespace(get_closest_marker=markers.get),
        param="gpt-5.4" if selection == "param" else None,
    )
    for attempt, model in enumerate(expected):
        assert _uploaded_executor(request, attempt=attempt) == {"harness": harness, "model": model}


@pytest.mark.parametrize("live", [False, True])
def test_scripted_journeys_keep_the_mock_provider(live):
    from tests.integration import test_d6_async_cancel_round_trip, test_sharing

    options = {
        "--integration": live,
        "--llm-api-key": "synthetic" if live else None,
        "--harness": "openai-agents",
        "--model": "unpooled-model",
    }
    for module in (test_d6_async_cancel_round_trip, test_sharing):
        marker = getattr(module, "pytestmark", None)
        markers = {marker.name: marker} if marker is not None else {}
        request = SimpleNamespace(
            config=SimpleNamespace(getoption=options.__getitem__),
            node=SimpleNamespace(get_closest_marker=markers.get),
        )
        executor = _uploaded_executor(request)
        if live and module is test_sharing:
            assert executor == {"harness": "openai-agents", "model": "unpooled-model"}
        else:
            assert executor == {
                "harness": "openai-agents",
                "model": "mock-model",
                "auth": {"type": "provider", "name": "e2e-mock"},
            }
