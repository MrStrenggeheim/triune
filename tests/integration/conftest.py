# Modified for Triune.
"""Fixtures for the per-harness journey suite.

Run ``pytest tests/integration/`` with the local mock model by default.
Live journeys require ``--integration``, ``--llm-api-key`` and a provider model.
Select one harness per invocation with ``--harness``.

The live-server stack is reused from ``tests/e2e/conftest.py`` by
importing its fixture functions; pytest treats them as local fixtures
of this package.
"""

from __future__ import annotations

import uuid
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path

import httpx
import pytest
import yaml
from triune_client._http import is_loopback_url

from tests import _model_pools
from tests._helpers.session import bind_session_runner, bundle_files, post_session_bundle
from tests.e2e._harness_probes import skip_if_harness_cli_missing
from tests.e2e.conftest import (  # noqa: F401  (re-exported pytest fixtures)
    _enforce_min_runner_version,
    _enforce_min_server_version,
    http_client,
    live_runner_id,
    live_server,
    llm_api_key,
    mock_llm_server_url,
    reset_mock_llm,
    server_version,
    using_mock_llm,
)
from tests.integration.model_selection import resolve_default_model

_SUPPORTED_HARNESSES = frozenset({"claude-sdk", "codex", "openai-agents"})
_JOURNEYS = Path(__file__).resolve().parent


def _is_mock_mode(config: pytest.Config) -> bool:
    """Return True when no real ``--llm-api-key`` was provided.

    :param config: Pytest config object.
    :returns: Whether mock LLM mode is active.
    """
    return config.getoption("--llm-api-key") is None


def pytest_collection_modifyitems(config: pytest.Config, items: list[pytest.Item]) -> None:
    """Require opt-in before this directory's server fixtures receive a supplied key."""
    if not config.getoption("--integration") and not _is_mock_mode(config):
        marker = pytest.mark.skip(
            reason="Integration tests require --integration flag or mock mode (omit --llm-api-key)"
        )
        for item in items:
            if item.path.is_relative_to(_JOURNEYS):
                item.add_marker(marker)


@pytest.fixture(autouse=True, scope="function")
def _reset_mock_llm_between_tests(
    mock_llm_server_url: str,  # noqa: F811
) -> Iterator[None]:
    """Clear the shared mock-LLM queues before and after every test.

    The ``mock_llm_server_url`` fixture is session-scoped: the mock
    server's keyed response queues, captured requests, and gates
    persist across every test in a shard. ``_ResponseQueue.next()``
    silently returns a default ``"Mock LLM response"`` when exhausted
    and ``resolve_queue`` falls back to the ``"default"`` queue on a key
    miss, so a queue left non-empty (or keyed for another agent) by one
    test leaks scripted responses into its siblings — the recurring
    cause of ``test_smoke`` / ``test_multi_turn`` / ``test_sharing``
    breaking when run alongside the scripted round-trip tests.

    Resetting before *and* after each test makes every integration test
    start from a clean queue without a per-file opt-in fixture.
    Scripted scenarios share a loopback mock even during live runs.
    """
    if not is_loopback_url(mock_llm_server_url):
        raise pytest.UsageError("Integration mock endpoints must be loopback URLs")
    reset_mock_llm(mock_llm_server_url)
    try:
        yield
    finally:
        reset_mock_llm(mock_llm_server_url)


@pytest.fixture
def harness_name(request: pytest.FixtureRequest) -> str:
    """Fixed tool scripts use the OpenAI Responses harness in every invocation."""
    if request.node.get_closest_marker("mock_only"):
        return "openai-agents"
    harness: str = request.config.getoption("--harness")
    if harness not in _SUPPORTED_HARNESSES:
        raise pytest.UsageError(
            f"tests/integration/ requires --harness from "
            f"{sorted(_SUPPORTED_HARNESSES)}; got {harness!r}."
        )
    return harness


@pytest.fixture
def journey_mock_url(
    request: pytest.FixtureRequest,
    mock_llm_server_url: str,  # noqa: F811
) -> str | None:
    """Keep scripted cases on loopback and let opted-in journeys use their provider."""
    if _is_mock_mode(request.config) or request.node.get_closest_marker("mock_only"):
        return mock_llm_server_url
    return None


@pytest.fixture
def model_name(
    request: pytest.FixtureRequest, harness_name: str, journey_mock_url: str | None
) -> str:
    """Resolve the model: param > ``model`` marker > ``--model``.

    In mock mode, defaults to ``"mock-model"``. Mirrors
    ``tests/inner/conftest.py``: explicit choices skip
    :mod:`tests._model_pools` spreading but still rotate on
    ``llm_flaky`` reruns. Codex keeps the selected default model
    on the first attempt even when ``TRIUNE_TEST_MODEL_SPREAD`` is on.

    :param request: Pytest fixture request.
    :param harness_name: Harness under test, e.g. ``"codex"``.
    :param journey_mock_url: The loopback URL in mock mode.
    :returns: e.g. ``"claude-sonnet-4-6"``.
    """
    if journey_mock_url is not None:
        return "mock-model"
    if hasattr(request, "param") and request.param is not None:
        return _model_pools.resolve_model(request.param, spread=False)
    marker = request.node.get_closest_marker("model")
    if marker and marker.args:
        return _model_pools.resolve_model(marker.args[0], spread=False)
    model = request.config.getoption("--model")
    if not model.strip() or model == "mock-model":
        raise pytest.UsageError("Live integration tests require a provider model via --model")
    return resolve_default_model(model, harness_name)


@pytest.fixture(autouse=True)
def _skip_when_cli_missing(journey_mock_url: str | None, harness_name: str) -> None:
    """Skip when the harness's CLI binary isn't installed locally.

    In mock mode, the harness CLI is not needed — the mock server
    handles all LLM calls directly, so this check is skipped.
    nightly.yml installs claude/codex; local machines may not have both.

    :param journey_mock_url: The loopback URL in mock mode.
    :param harness_name: The harness under test.
    """
    if journey_mock_url is not None:
        return
    skip_if_harness_cli_missing(harness_name)


@dataclass
class JourneySession:
    """A per-test runner-bound session on the harness under test.

    :param agent_name: Registered inline agent name.
    :param session_id: Runner-bound session id, e.g. ``"conv_abc"``.
    :param mock_url: Loopback queue URL, or ``None`` for a provider journey.
    """

    agent_name: str
    session_id: str
    mock_url: str | None


@pytest.fixture
def journey_session(
    http_client: httpx.Client,  # noqa: F811  (pytest fixture, not the import)
    live_runner_id: str,  # noqa: F811  (pytest fixture, not the import)
    harness_name: str,
    model_name: str,
    journey_mock_url: str | None,
) -> JourneySession:
    """Upload the selected model verbatim and bind the resulting session to the runner."""
    name = f"journey-{harness_name}-{uuid.uuid4().hex[:8]}"
    executor: dict[str, object] = {"harness": harness_name, "model": model_name}
    if journey_mock_url is not None:
        # live_server installs this loopback provider even when it isn't the default.
        executor["auth"] = {"type": "provider", "name": "e2e-mock"}
    spec = {
        "name": name,
        "executor": executor,
        "prompt": (
            "You are a terse test assistant. Follow instructions "
            "exactly and literally. When asked to reply with a token, "
            "reply with the token text only."
        ),
    }
    bundle = bundle_files({f"{name}.yaml": yaml.safe_dump(spec).encode()})
    response = post_session_bundle(http_client.post, "/v1/sessions", bundle)
    response.raise_for_status()
    session_id = response.json()["session_id"]
    bind_session_runner(http_client.patch, "", session_id, live_runner_id)
    return JourneySession(name, session_id, journey_mock_url)
