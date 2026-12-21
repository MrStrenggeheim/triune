# Modified for Triune.
"""Catalog and per-user account management for server-side MCP services."""

from __future__ import annotations

import asyncio
import secrets
from bisect import bisect_right
from typing import Any

from fastapi import APIRouter, HTTPException, Query, Request, Response
from pydantic import BaseModel, Field

from omnigent.server.auth import RESERVED_USER_LOCAL, AuthProvider
from omnigent.server.mcp_access import AccessUpdate, saved_access
from omnigent.server.mcp_registry import McpOAuthHooks, McpRegistry, McpUpstreamError
from omnigent.server.routes._auth_helpers import require_user
from omnigent.server.routes.connections_base import ConnectionError, create_connection_router
from omnigent.stores.credential_store.secret_cipher import SecretTooLargeError


class ConnectMcpToken(BaseModel):
    token: str = Field(min_length=1, max_length=16000, repr=False)


def create_mcp_registry_router(
    registry: McpRegistry, auth_provider: AuthProvider | None
) -> APIRouter:
    router = APIRouter()

    def user(request: Request) -> str:
        return require_user(request, auth_provider) or RESERVED_USER_LOCAL

    async def service(request: Request, service_id: str):
        try:
            return await asyncio.to_thread(registry.service, service_id, user(request))
        except ConnectionError as exc:
            raise HTTPException(404, str(exc)) from exc

    @router.get("/mcp-registry/services")
    async def catalog(
        request: Request,
        response: Response,
        limit: int = Query(default=50, ge=1, le=100),
        after: str = Query(default="", max_length=64),
    ) -> dict[str, Any]:
        response.headers["Cache-Control"] = "no-store"
        user_id = user(request)
        data = []
        personal = await asyncio.to_thread(registry.personal_services, user_id)
        services = {**registry.services, **personal}
        ids = sorted(entry.id for entry in services.values() if entry.permits(user_id))
        start = bisect_right(ids, after)
        page = ids[start : start + limit]
        for service_id in page:
            entry = services[service_id]
            account: dict[str, Any] = {}
            connected = entry.auth == "none"
            if entry.auth in {"github", "databricks"}:
                store = getattr(request.app.state, f"{entry.auth}_store", None)
                connected = (
                    store is not None and await asyncio.to_thread(store.get, user_id) is not None
                )
            elif entry.auth in {"oauth", "bearer"} and registry.store is not None:
                connection = await asyncio.to_thread(
                    registry.store.get, user_id, f"mcp:{entry.id}"
                )
                connected = connection is not None
                if connection:
                    account = {
                        "grant_id": connection.metadata.get("grant_id"),
                        "access": saved_access(connection.metadata, entry).model_dump(),
                        "resource_label": entry.resource_scope.label
                        if entry.resource_scope
                        else None,
                        "renewable": bool(connection.metadata.get("renewable")),
                        "expires_at": connection.metadata.get("expires_at"),
                    }
            data.append(
                {
                    "id": entry.id,
                    "title": entry.title,
                    "description": entry.description,
                    "auth": entry.auth,
                    "connected": connected,
                    "tools": entry.tools,
                    **({"personal_url": entry.url} if service_id in personal else {}),
                    "connect_provider": f"mcp-{entry.id}" if entry.oauth else entry.auth,
                    **account,
                }
            )
        return {
            "data": data,
            "next_cursor": page[-1] if start + len(page) < len(ids) else None,
        }

    @router.put("/mcp-registry/services/{service_id}/connection")
    async def connect_token(
        request: Request, service_id: str, body: ConnectMcpToken
    ) -> dict[str, bool]:
        entry = await service(request, service_id)
        if entry.auth != "bearer" or registry.store is None:
            raise HTTPException(400, "This service does not accept a personal bearer token")
        if any(c.isspace() for c in body.token):
            raise HTTPException(400, "Bearer tokens must not contain whitespace")
        try:
            await asyncio.to_thread(
                registry.store.upsert,
                user(request),
                f"mcp:{entry.id}",
                secret={"access_token": body.token},
                metadata={"grant_id": secrets.token_hex(16)},
            )
        except SecretTooLargeError as exc:
            raise HTTPException(400, str(exc)) from None
        return {"connected": True}

    @router.put("/mcp-registry/services/{service_id}/access")
    async def set_access(request: Request, service_id: str, body: AccessUpdate) -> dict[str, bool]:
        entry = await service(request, service_id)
        if entry.auth not in {"oauth", "bearer"} or registry.store is None:
            raise HTTPException(400, "Manage access through the provider account.")
        try:
            body.access.validate_for(entry)
        except ConnectionError as exc:
            raise HTTPException(400, str(exc)) from exc
        saved = await asyncio.to_thread(
            registry.store.update_access,
            user(request),
            f"mcp:{entry.id}",
            grant_id=body.grant_id,
            access=body.access.model_dump(),
        )
        if not saved:
            raise HTTPException(409, "Account changed. Reload and review access again.")
        return {"saved": True}

    @router.delete("/mcp-registry/services/{service_id}/connection")
    async def disconnect(request: Request, service_id: str) -> dict[str, bool]:
        entry = await service(request, service_id)
        if entry.auth not in {"oauth", "bearer"} or registry.store is None:
            raise HTTPException(
                400, "Manage the shared provider connection in Sandbox Integrations"
            )
        user_id = user(request)
        await asyncio.to_thread(registry.store.delete, user_id, f"mcp:{entry.id}")
        await asyncio.to_thread(registry.store.delete, user_id, f"mcp-pending:{entry.id}")
        return {"disconnected": True}

    @router.post("/mcp-registry/services/{service_id}/test")
    async def test_connection(request: Request, service_id: str) -> dict[str, Any]:
        entry = await service(request, service_id)
        try:
            tools = await registry.execute(entry.id, user(request), request.app.state)
        except McpUpstreamError as exc:
            raise HTTPException(502, str(exc)) from None
        except ConnectionError as exc:
            raise HTTPException(400, str(exc)) from exc
        except Exception as exc:
            raise HTTPException(
                502, "MCP connection failed. Check the account and server configuration."
            ) from exc
        return {"tools": [t.name for t in tools]}

    for entry in registry.services.values():
        if entry.oauth:
            router.include_router(
                create_connection_router(
                    McpOAuthHooks(registry, entry), auth_provider=auth_provider
                )
            )
    return router
