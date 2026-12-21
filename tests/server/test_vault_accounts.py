"""Managed connections keep each login, scope and history independent."""

from types import SimpleNamespace
from unittest.mock import AsyncMock
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest
from fastapi import FastAPI
from mcp.types import CallToolResult, TextContent

from omnigent.server.mcp_registry import McpRegistry, McpRegistryConfig
from omnigent.server.registry_gateway import execute_registry_tool
from omnigent.server.routes.connections_base import ConnectionError
from omnigent.server.routes.mcp_registry import create_mcp_registry_router
from omnigent.stores.credential_store.sqlalchemy_store import CredentialStore
from tests.server.test_credential_store import _FakeCipher
from tests.server.test_mcp_registry import TestIdentity, service


@pytest.mark.asyncio
@pytest.mark.parametrize("auth", ["oauth", "bearer"])
async def test_named_accounts_do_not_fall_back_to_another_credential(db_uri, monkeypatch, auth):
    monkeypatch.setenv("OMNIGENT_MCP_OAUTH_STATE_SECRET", "synthetic-state-secret-for-testing")
    oauth = {
        "authorize_url": "https://login.example.test/auth",
        "token_url": "https://login.example.test/token",
        "client_id": "test-client",
    }
    entry = service(auth=auth, oauth=oauth if auth == "oauth" else None)
    store = CredentialStore(db_uri, _FakeCipher())
    registry = McpRegistry(McpRegistryConfig(public_url="https://test", services=[entry]), store)
    app = FastAPI()
    app.state.mcp_registry = registry
    app.state.mcp_registry_auth = TestIdentity()
    app.include_router(create_mcp_registry_router(registry, TestIdentity()), prefix="/v1")
    base = "/v1/mcp-registry/services"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="https://test",
        headers={"x-test-user": "alice"},
    ) as client:

        async def catalog():
            response = await client.get(base)
            assert "synthetic-token" not in response.text
            return {row["id"]: row for row in response.json()["data"]}

        async def add(label):
            result = await client.post(f"{base}/tracker/accounts", json={"label": label})
            assert result.is_success, result.text
            return result.json()["id"]

        async def connect(identity, token):
            if auth == "oauth":
                exchange = AsyncMock(
                    return_value={
                        "access_token": token,
                        "expires_in": 3600,
                        "refresh_token": "private",
                    }
                )
                monkeypatch.setattr(registry, "exchange", exchange)
                route = "/v1/connections/mcp-tracker"
                start = await client.get(f"{route}/connect", params={"account": identity})
                state = parse_qs(urlsplit(start.headers["location"]).query)["state"][0]
                result = await client.get(
                    f"{route}/callback", params={"state": state, "code": "code"}
                )
                assert "mcp-tracker=connected" in result.headers["location"]
            else:
                body = {"token": token, "grant_id": (await catalog())[identity].get("grant_id")}
                result = await client.put(f"{base}/{identity}/connection", json=body)
                assert result.is_success, result.text

        personal = await add("Personal")
        school = await add("University")
        assert personal != school and not (await catalog())[school]["connected"]
        await connect(personal, "synthetic-token-p")
        await connect(school, "synthetic-token-u")
        assert (await catalog())[personal]["title"] == "Tracker · Personal"
        assert not (await catalog())["tracker"]["connected"]
        with pytest.raises(ConnectionError):
            registry.service(personal, "bob")
        assert (
            await client.get(f"{base}/{school}/usage", headers={"x-test-user": "bob"})
        ).status_code == 404
        account = (await catalog())[school]
        body = {"grant_id": account["grant_id"], "access": {"tools": ["read_ticket"]}}
        assert (await client.put(f"{base}/{school}/access", json=body)).is_success
        seen = []

        async def upstream(selected, user, _tool, _args):
            seen.append(await registry.token(selected, user, app.state))
            return CallToolResult(content=[TextContent(type="text", text="private-result")])

        app.state.mcp_gateway_backend = SimpleNamespace(call_tool=upstream)

        async def call(identity):
            return await execute_registry_tool(
                SimpleNamespace(app=app),
                SimpleNamespace(id="chat", archived=False),
                SimpleNamespace(name=identity, tools=None),
                f"{identity}__read_ticket",
                {"query": "private-argument"},
                "alice",
            )

        assert "error" in await call(personal)
        assert "result" in await call(school)
        assert seen == ["synthetic-token-u"]
        activity = await client.get(f"{base}/{school}/usage")
        assert "private" not in activity.text and "synthetic-token" not in activity.text
        assert activity.json() == [
            {
                "sequence": 1,
                "at": activity.json()[0]["at"],
                "tool": "read_ticket",
                "succeeded": True,
            }
        ]
        assert (await client.get(f"{base}/{personal}/usage")).json() == []
        await connect(school, "synthetic-token-u2")
        assert "error" in await call(school)
        assert (await client.get(f"{base}/{school}/usage")).json() == []
        stale = await client.delete(
            f"{base}/{school}/connection", params={"grant_id": account["grant_id"]}
        )
        assert stale.status_code == 409
        assert (await client.delete(f"{base}/{school}/connection")).is_success
        assert school not in await catalog()
        assert await add("University") != school
        assert "error" in await call(school)
        assert (
            await registry.token(registry.service(personal, "alice"), "alice", app.state)
            == "synthetic-token-p"
        )
        assert seen == ["synthetic-token-u"]

        if auth == "bearer":
            await connect("tracker", "synthetic-token-main")
            overwritten = await client.put(
                f"{base}/tracker/connection", json={"token": "synthetic-token-other"}
            )
            assert overwritten.status_code == 409
            assert await registry.token(entry, "alice", app.state) == "synthetic-token-main"
            return

        async def start(identity):
            redirect = await client.get(
                "/v1/connections/mcp-tracker/connect", params={"account": identity}
            )
            return parse_qs(urlsplit(redirect.headers["location"]).query)["state"][0]

        async def finish(state):
            callback = await client.get(
                "/v1/connections/mcp-tracker/callback",
                params={"state": state, "code": "synthetic-code"},
            )
            return "mcp-tracker=connected" in callback.headers["location"]

        one = await start(personal)
        two = await start("tracker")
        monkeypatch.setattr(
            registry,
            "exchange",
            AsyncMock(
                side_effect=[
                    {"access_token": "synthetic-main"},
                    {"access_token": "synthetic-personal"},
                    {"access_token": "new-main"},
                ]
            ),
        )
        assert await finish(two)
        assert await finish(one)
        assert not await finish(one)
        assert await registry.token(entry, "alice", app.state) == "synthetic-main"
        assert (
            await registry.token(registry.service(personal, "alice"), "alice", app.state)
            == "synthetic-personal"
        )
        one = await start(personal)
        two = await start("tracker")
        assert (await client.delete(f"{base}/{personal}/connection")).is_success
        assert not await finish(one)
        assert await finish(two)
        assert await registry.token(entry, "alice", app.state) == "new-main"
