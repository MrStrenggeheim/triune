# Modified for Triune.
"""``tool_groups:`` on the runner side: the native relay and the dispatch gate.

Native harnesses see only the relay surface, and every other harness is held
to the spec's registered surface at dispatch, so a disabled group must vanish
from both — not just from ``ToolManager``.
"""

from __future__ import annotations

import json
import os

import httpx
import pytest

from omnigent.runner.tool_dispatch import (
    _ungranted_tool_reason,
    build_native_relay_tool_schemas,
    execute_tool,
)
from omnigent.runtime.claude_questions import CLAUDE_QUESTION_EVENT, CLAUDE_QUESTION_TOOL
from omnigent.spec.types import AgentSpec, ToolGroupsConfig
from omnigent.tools.manager import ToolManager

_ALL_OFF = ToolGroupsConfig(
    browser=False,
    scheduled_tasks=False,
    vault_commands=False,
    comments=False,
    policies=False,
    agent_discovery=False,
)


def _spec(groups: ToolGroupsConfig) -> AgentSpec:
    """A minimal spec with the given tool groups."""
    return AgentSpec(spec_version=1, skills_filter="none", tool_groups=groups)


def _registered(spec: AgentSpec) -> set[str]:
    """Names ``ToolManager`` registers for *spec*."""
    return {s["function"]["name"] for s in ToolManager(spec).get_tool_schemas()}


def _gated() -> frozenset[str]:
    """Grouped tools, derived from registration itself."""
    gated = frozenset(_registered(_spec(ToolGroupsConfig())) - _registered(_spec(_ALL_OFF)))
    assert len(gated) == 17, sorted(gated)
    return gated


def _relay_names(spec: AgentSpec) -> set[str]:
    """Names the native relay advertises for *spec*."""
    return {schema["name"] for schema in build_native_relay_tool_schemas(spec)}


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-0d4c13d0cc243d"
)
def test_native_relay_carries_every_group_by_default() -> None:
    """Without a ``tool_groups:`` block the relay advertises all gated tools."""
    missing = _gated() - _relay_names(_spec(ToolGroupsConfig()))
    assert not missing, f"relay dropped {sorted(missing)} with every group on"


@pytest.mark.parametrize("harness", ["claude-native", "codex-native"])
def test_vault_relay_exposes_only_the_owner_request(harness: str) -> None:
    from omnigent.runtime.prompt import native_connector_instructions

    spec = _spec(ToolGroupsConfig())
    schemas = build_native_relay_tool_schemas(spec, effective_harness=harness)
    (vault,) = [schema for schema in schemas if schema["name"].startswith("sys_vault_")]
    assert vault["name"] == "sys_vault_request"
    assert vault["parameters"]["required"] == ["operation"]
    assert set(vault["parameters"]["properties"]) == {"operation", "item_hint"}
    instructions = native_connector_instructions(spec) or ""
    assert "sys_vault_request" in instructions
    fields = vault["parameters"]["properties"]["operation"]["properties"]["fields"]
    assert '["authenticated"]' in fields["description"]
    assert "operation.fields" in instructions
    assert native_connector_instructions(_spec(_ALL_OFF)) is None


def test_native_relay_drops_disabled_groups() -> None:
    """
    With every group off the relay advertises none of the gated tools but
    keeps the keyless session reads and ``sys_cancel_task``.
    """
    names = _relay_names(_spec(_ALL_OFF))
    assert not (_gated() & names), f"relay still advertises {sorted(_gated() & names)}"
    assert {"sys_session_list", "sys_session_get_info", "sys_cancel_task"} <= names


def test_dispatch_refuses_a_disabled_group_tool() -> None:
    """A model that calls a disabled tool anyway is refused, not executed."""
    default_spec = _spec(ToolGroupsConfig())
    trimmed_spec = _spec(_ALL_OFF)
    for name in sorted(_gated()):
        assert _ungranted_tool_reason(name, default_spec) is None, name
        reason = _ungranted_tool_reason(name, trimmed_spec)
        assert reason is not None and "not enabled for this agent" in reason, name


async def test_claude_question_tool_dispatch_returns_a_pending_card_without_waiting() -> None:
    spec = _spec(ToolGroupsConfig())
    schemas = build_native_relay_tool_schemas(spec, effective_harness="claude-native")
    assert any(schema["name"] == CLAUDE_QUESTION_TOOL for schema in schemas)
    assert CLAUDE_QUESTION_TOOL not in _relay_names(spec)

    def accept(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        assert body["type"] == CLAUDE_QUESTION_EVENT
        assert body["data"]["questions"] == [
            {"title": "Which one?", "options": ["A", "B"], "multi_select": False}
        ]
        assert len(body["data"]["request_id"]) == 32
        return httpx.Response(202, json={"elicitation_id": "saved-question"})

    async with httpx.AsyncClient(
        base_url="http://mock", transport=httpx.MockTransport(accept)
    ) as client:
        output = await execute_tool(
            tool_name=CLAUDE_QUESTION_TOOL,
            arguments='{"questions":[{"title":"Which one?","options":["A","B"]}]}',
            agent_spec=spec,
            conversation_id="conversation",
            effective_harness="claude-native",
            server_client=client,
        )
    assert json.loads(output) == {"status": "pending", "elicitation_id": "saved-question"}
