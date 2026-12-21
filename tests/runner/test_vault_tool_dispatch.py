# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Bound runner requests and consumes one owner decision."""

import json
import time

import httpx
import pytest

from omnigent.runner.identity import RUNNER_TUNNEL_TOKEN_HEADER
from omnigent.runner.tool_dispatch import execute_tool
from omnigent.spec.types import AgentSpec

PROPOSAL = {
    "operation": {"kind": "https_get", "target": "https://example.com/profile"},
    "item_hint": "Work",
}


@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", [{"status": 204}, {"error": "Denied"}, None])
async def test_vault_request_polls_without_resubmitting(outcome):
    pending = {"requires_approval": True, "request_id": "a" * 32, "expires_at": time.time() + 300}
    calls = []

    def handle(request):
        assert request.url.path == "/v1/sessions/chat/vault-requests"
        assert request.method == "POST"
        assert request.headers[RUNNER_TUNNEL_TOKEN_HEADER] == "test-binding"
        calls.append(json.loads(request.content))
        if len(calls) < 3:
            return httpx.Response(200, json=pending)
        if outcome is None:
            return httpx.Response(403, text="private diagnostics")
        return httpx.Response(200, json=outcome)

    async with httpx.AsyncClient(
        base_url="http://runner.test",
        headers={RUNNER_TUNNEL_TOKEN_HEADER: "test-binding"},
        transport=httpx.MockTransport(handle),
    ) as client:
        result = await execute_tool(
            tool_name="sys_vault_request",
            arguments=json.dumps(PROPOSAL),
            server_client=client,
            conversation_id="chat",
            agent_spec=AgentSpec(spec_version=1),
        )
    assert calls == [PROPOSAL, {"request_id": "a" * 32}, {"request_id": "a" * 32}]
    if outcome is None:
        assert "error" in json.loads(result) and "private diagnostics" not in result
    else:
        assert json.loads(result) == outcome


@pytest.mark.asyncio
async def test_vault_request_rejects_replay_and_expiry():
    calls = []

    def handle(request):
        calls.append(json.loads(request.content))
        return httpx.Response(
            200, json={"requires_approval": True, "request_id": "a" * 32, "expires_at": 1}
        )

    async with httpx.AsyncClient(
        base_url="http://runner.test", transport=httpx.MockTransport(handle)
    ) as client:
        for args in (
            {"request_id": "a" * 32},
            PROPOSAL | {"approved": True},
            {"operation": {"kind": "cli", "target": "example"}},
            {"operation": {**PROPOSAL["operation"], "parameters": {}}},
            PROPOSAL,
        ):
            result = await execute_tool(
                tool_name="sys_vault_request",
                arguments=json.dumps(args),
                server_client=client,
                conversation_id="chat",
                agent_spec=AgentSpec(spec_version=1),
            )
            assert "error" in json.loads(result)
    assert calls == [PROPOSAL]
    assert "expired" in result
