# Modified for Triune.
"""Proof that the mock router is honest to the ``task_v1`` contract.

The five CUJs assert exact arms and exact rationales, which is only meaningful
if the mock's rule table is itself pinned. This module pins it two ways:

* the rule table directly (:func:`~tests.e2e.routing._mock_router.decide`), and
* the real client against the real HTTP surface — the request
  :class:`~triune.server.smart_routing.ExternalRoutingClient` builds is
  answered by the running mock, so the wire shape, the menu injection and the
  menu rejection are exercised end to end without a gateway.

These use loopback HTTP without launching the host or a terminal.
"""

from __future__ import annotations

import os
from pathlib import Path

import httpx
import pytest

from tests.e2e.conftest import reset_mock_llm
from tests.e2e.routing._mock_router import (
    CLAUDE_ARMS,
    CODEX_ARMS,
    MENUS,
    MockRouter,
    decide,
    missing_arms,
    scenario_for,
    select_route,
)
from tests.e2e.routing.conftest import MODEL_PREFIXES, _routing_process_env, prompts
from triune.host.identity_env import HOST_TOKEN_ENV_VAR
from triune.server.smart_routing import ExternalRoutingClient

pytestmark = pytest.mark.smart_routing


def test_routing_process_env_isolates_managed_credentials(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    ambient = {
        HOST_TOKEN_ENV_VAR,
        "TRIUNE_HOST_ID",
        "TRIUNE_HOST_NAME",
        "TRIUNE_PROXY_BEARER_FILE",
        "TRIUNE_RUNNER_INITIAL_AUTH_TOKEN",
        "TRIUNE_RUNNER_TUNNEL_BINDING_TOKEN",
        "TRIUNE_ACCOUNTS_COOKIE_SECRET",
        "TRIUNE_ACCOUNTS_INIT_ADMIN_PASSWORD",
        "TRIUNE_AUTH_PROVIDER",
        "OPENAI_API_KEY",
        "ANTHROPIC_API_KEY",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "CODEX_API_KEY",
    }
    for name in ambient:
        monkeypatch.setenv(name, "synthetic")
    monkeypatch.setenv("SHELL", "/bin/sh")
    monkeypatch.setenv("TRIUNE_HARNESS_TMP_PARENT", str(tmp_path / "harnesses"))
    config = tmp_path / "config"
    env = _routing_process_env(tmp_path, config)
    assert ambient.isdisjoint(env)
    assert os.environ[HOST_TOKEN_ENV_VAR] == "synthetic"
    assert env["SHELL"] == "/bin/sh"
    assert env["HOME"] == str(tmp_path)
    assert env["TRIUNE_CONFIG_HOME"] == str(config)
    assert env["TRIUNE_HARNESS_TMP_PARENT"] == str(tmp_path / "harnesses")
    assert env["TRIUNE_AUTH_ENABLED"] == "0"
    assert env["TRIUNE_LOCAL_SINGLE_USER"] == "1"


def test_routing_models_are_independent_of_general_mock_resets(
    routing_model_url: str,
    mock_llm_server_url: str,
) -> None:
    def catalog(endpoint: str) -> list[str]:
        response = httpx.get(f"{endpoint}/v1/models", trust_env=False)
        response.raise_for_status()
        return [row["id"] for row in response.json()["data"]]

    assert routing_model_url != mock_llm_server_url
    expected = [*CLAUDE_ARMS, *CODEX_ARMS]
    assert catalog(routing_model_url) == expected
    reset_mock_llm(mock_llm_server_url)
    assert catalog(mock_llm_server_url) == []
    assert catalog(routing_model_url) == expected


def _client(mock_router: MockRouter) -> ExternalRoutingClient:
    """Build the production routing client pointed at the mock.

    :param mock_router: The running mock.
    :returns: A client configured exactly as the server's would be.
    """
    return ExternalRoutingClient(
        base_url=mock_router.base_url,
        router_name="task_v1",
        model_prefixes=list(MODEL_PREFIXES),
        menus=MENUS,
    )


def test_scenario_is_inferred_from_the_arms_not_the_tags() -> None:
    assert scenario_for(CLAUDE_ARMS) == "cc"
    assert scenario_for(CODEX_ARMS) == "codex"
    assert scenario_for([*CLAUDE_ARMS, *CODEX_ARMS]) == "both"
    assert scenario_for(["gpt-5-5", "kimi-k2"]) is None


@pytest.mark.parametrize(
    ("scenario", "prompt_key", "expected_model", "expected_trace"),
    [
        ("cc", "trivial", "claude-sonnet-5", "cheapest arm claude-sonnet-5; never escalate."),
        ("codex", "trivial", "gpt-5-6-luna", "cheapest arm gpt-5-6-luna; never escalate."),
        ("both", "trivial", "gpt-5-6-luna", "cheapest arm gpt-5-6-luna; never escalate."),
        ("codex", "delegate", "glm-5-2", "all hold -> delegate down to glm-5-2."),
        ("cc", "escalate", "claude-opus-4-8", "all hold -> escalate up to claude-opus-4-8."),
        ("both", "escalate", "claude-opus-4-8", "all hold -> escalate up to claude-opus-4-8."),
        ("cc", "crosscutting", "claude-sonnet-5", "not all hold -> default claude-sonnet-5."),
        ("codex", "crosscutting", "gpt-5-6-sol", "not all hold -> default gpt-5-6-sol."),
        ("both", "crosscutting", "gpt-5-6-sol", "not all hold -> default gpt-5-6-sol."),
    ],
)
def test_rule_table(
    scenario: str, prompt_key: str, expected_model: str, expected_trace: str
) -> None:
    verdict = decide(prompts()[prompt_key], scenario)
    assert verdict.model == expected_model
    assert verdict.rationale.startswith(f"Routed to {expected_model} because ")
    assert verdict.rationale.endswith(expected_trace)


def test_a_narrowed_menu_is_rejected_with_the_routers_own_message() -> None:
    assert missing_arms("codex", ["glm-5-2", "gpt-5-6-sol"]) == ["gpt-5-6-luna"]
    with pytest.raises(Exception) as caught:
        select_route(
            {
                "route_options": [{"model": "glm-5-2"}, {"model": "gpt-5-6-sol"}],
                "task": {"prompt": "hi"},
            }
        )
    assert "scenario 'codex' requires its full menu; missing [gpt-5-6-luna]" in str(caught.value)


def test_extra_non_arm_models_are_tolerated() -> None:
    payload = select_route(
        {
            "route_options": [
                *({"model": arm} for arm in CODEX_ARMS),
                {"model": "gpt-5-5"},
                {"model": "kimi-k2"},
            ],
            "task": {"prompt": "hi"},
        }
    )
    assert payload["route_selection"][0]["route_option"]["model"] == "gpt-5-6-luna"


def test_the_harness_tag_is_echoed_verbatim_never_read() -> None:
    """A nonsensical tag changes neither the pick nor the status."""
    payload = select_route(
        {
            # Claude arms tagged codex and vice versa: the real router echoes the
            # tag it was given and picks on the model alone.
            "route_options": [{"model": arm, "harness": "codex"} for arm in CLAUDE_ARMS],
            "task": {"prompt": "hi"},
        }
    )
    selection = payload["route_selection"][0]["route_option"]
    assert selection["model"] == "claude-sonnet-5"
    assert selection["harness"] == "codex"


@pytest.mark.parametrize(
    ("catalog", "expected"),
    [
        ({"claude-native": ["catalog/claude-sonnet-5"]}, "catalog/claude-sonnet-5"),
        ({"codex-native": ["catalog/gpt-5-6-luna"]}, "catalog/gpt-5-6-luna"),
    ],
)
async def test_real_client_round_trips_the_mock(
    mock_router: MockRouter,
    catalog: dict[str, list[str]],
    expected: str,
) -> None:
    """The production client's own request is answered and resolved.

    Proves the mock's wire shape against the code under test rather than
    against a hand-written body: the client injects the scenario menu, sends
    snake_case protos, and resolves the pick back onto a servable catalog id.
    """
    result = await _client(mock_router).route("hi", catalog)
    assert result is not None
    assert result.model == expected
    assert "cheapest arm" in result.rationale
    served = mock_router.snapshot()[-1]
    assert served.router_name == "task_v1"
    # The client must have injected the full menu, not just the catalog row.
    for arm in CLAUDE_ARMS if "claude-native" in catalog else CODEX_ARMS:
        assert arm in served.offered


async def test_real_client_surfaces_a_menu_rejection(mock_router: MockRouter) -> None:
    """A client without explicit menus sends only the narrow catalog."""
    client = ExternalRoutingClient(
        base_url=mock_router.base_url,
        router_name="task_v2",
        model_prefixes=list(MODEL_PREFIXES),
    )
    result = await client.route("hi", {"codex-native": ["catalog/gpt-5-6-luna"]})
    assert result is None
    assert "requires its full menu" in (client.last_error or "")
    assert mock_router.snapshot()[-1].status == 400
