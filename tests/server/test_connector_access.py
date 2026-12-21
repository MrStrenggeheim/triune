"""Verify that provider consent and a user's tool grant are independent."""

from types import SimpleNamespace
from unittest.mock import AsyncMock
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest
from fastapi import FastAPI
from mcp.types import CallToolResult, TextContent, Tool

from omnigent.server.mcp_policy_adapter import McpPolicyAdapter
from omnigent.server.mcp_registry import McpRegistry, McpRegistryConfig, McpService
from omnigent.server.registry_gateway import execute_registry_tool
from omnigent.server.routes.connections_base import ConnectionError
from omnigent.server.routes.mcp_registry import create_mcp_registry_router
from omnigent.stores.credential_store.sqlalchemy_store import CredentialStore
from tests.server.test_credential_store import _FakeCipher
from tests.server.test_mcp_registry import TestIdentity


@pytest.mark.asyncio
async def test_user_selects_tools_and_one_target_and_can_revoke_during_renewal(
    db_uri, monkeypatch
):
    monkeypatch.setenv("OMNIGENT_MCP_OAUTH_STATE_SECRET", "test-signing-key-32-characters-long")
    entry = McpService.model_validate(
        {
            "id": "slides",
            "title": "Slides",
            "url": "https://slidesmcp.googleapis.com/mcp/v1self",
            "auth": "oauth",
            "tools": ["read_presentation", "update_presentation"],
            "oauth": {
                "authorize_url": "https://accounts.google.com/o/oauth2/v2/auth",
                "token_url": "https://oauth.example.test/token",
                "client_id": "test-client",
            },
        }
    )
    store = CredentialStore(db_uri, _FakeCipher())
    registry = McpRegistry(McpRegistryConfig(public_url="https://test", services=[entry]), store)
    app = FastAPI()
    app.state.mcp_registry = registry
    app.state.mcp_registry_auth = TestIdentity()
    app.include_router(create_mcp_registry_router(registry, TestIdentity()), prefix="/v1")
    exchange = AsyncMock(
        return_value={
            "access_token": "synthetic-token",
            "refresh_token": "synthetic-refresh",
            "expires_in": 0,
        }
    )
    monkeypatch.setattr(registry, "exchange", exchange)
    backend = AsyncMock()
    backend.call_tool.return_value = CallToolResult(content=[TextContent(type="text", text="ok")])
    backend.list_tools.return_value = [Tool(name=name, inputSchema={}) for name in entry.tools]
    app.state.mcp_gateway_backend = backend
    req = SimpleNamespace(app=app)
    conv = SimpleNamespace(id="chat", agent_id="agent", host_id="sandbox", archived=False)
    config = SimpleNamespace(name="slides", tools=None)
    context = SimpleNamespace(
        config=config, service=entry, conversation=conv, credential_user="alice"
    )
    adapter = McpPolicyAdapter(None, None, None, None)

    async def call(tool, **args):
        return await execute_registry_tool(req, conv, config, f"slides__{tool}", args, "alice")

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="https://test",
        headers={"x-test-user": "alice"},
    ) as client:
        start = await client.get(
            "/v1/connections/mcp-slides/connect?return_to=/settings/connectors"
        )
        query = parse_qs(urlsplit(start.headers["location"]).query)
        assert query["access_type"] == ["offline"]
        assert query["prompt"] == ["consent"]
        callback = await client.get(
            "/v1/connections/mcp-slides/callback",
            params={"code": "test-code", "state": query["state"][0]},
        )
        assert callback.headers["location"] == "/settings/connectors?mcp-slides=connected"
        catalog = await client.get("/v1/mcp-registry/services")
        assert "synthetic" not in catalog.text
        account = catalog.json()["data"][0]
        assert account["renewable"] and account["access"]["tools"] == []
        assert "error" in await call("read_presentation", presentationId="A")
        grant = {"grant_id": account["grant_id"], "access": {"tools": ["read_presentation"]}}
        path = "/v1/mcp-registry/services/slides/access"
        assert (await client.put(path, json=grant)).status_code == 400
        grant["access"].update(
            resource_id="A", session_id="chat", agent_id="agent", host_id="sandbox"
        )
        assert (
            await client.put(path, json=grant, headers={"x-test-user": "bob"})
        ).status_code == 409
        assert (await client.put(path, json=grant)).is_success
        assert [t["name"] for t in await adapter.list_tools(req, context)] == ["read_presentation"]
        for field in ("id", "agent_id", "host_id"):
            original = getattr(conv, field)
            setattr(conv, field, "other")
            assert "error" in await call("read_presentation", presentationId="A")
            setattr(conv, field, original)
        assert "error" in await call("update_presentation", presentationId="A")
        grant["access"]["tools"].append("update_presentation")
        assert (await client.put(path, json=grant)).is_success
        assert "error" in await call("update_presentation", presentationId="B")
        assert "error" in await call(
            "update_presentation", presentationId="A", presentation_id="B"
        )
        assert "error" in await call("update_presentation")
        backend.call_tool.assert_not_awaited()
        assert "result" in await call("update_presentation", presentationId="A", requests=[])
        backend.call_tool.assert_awaited_once()

        async def revoke_during_refresh(_service, data):
            assert data["refresh_token"] == "synthetic-refresh"
            grant["access"]["tools"] = []
            assert (await client.put(path, json=grant)).is_success
            return {"access_token": "renewed", "expires_in": 3600}

        monkeypatch.setattr(registry, "exchange", revoke_during_refresh)
        assert await registry.token(entry, "alice", app.state) == "renewed"
        assert "error" in await call("update_presentation", presentationId="A")
        with pytest.raises(ConnectionError, match="Review"):
            await adapter.list_tools(req, context)
        await client.delete("/v1/mcp-registry/services/slides/connection")
        assert (await client.put(path, json=grant)).status_code == 409
        backend.call_tool.assert_awaited_once()
