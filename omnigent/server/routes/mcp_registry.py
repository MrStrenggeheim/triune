# Modified for Triune.
"""Catalog and per-user account management for server-side MCP services."""

from __future__ import annotations

import asyncio
import secrets
from bisect import bisect_right
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from omnigent.server.auth import RESERVED_USER_LOCAL, AuthProvider
from omnigent.server.mcp_access import AccessUpdate, automation_grant, saved_access
from omnigent.server.mcp_registry import (
    McpOAuthHooks,
    McpRegistry,
    McpUpstreamError,
    save_mcp_credential,
)
from omnigent.server.personal_mcp import PersonalMcpService
from omnigent.server.preference_requests import read_preference_payload
from omnigent.server.routes._auth_helpers import require_user
from omnigent.server.routes._content_type import require_json_content_type
from omnigent.server.routes._origin import require_trusted_origin
from omnigent.server.routes.connections_base import ConnectionError, create_connection_router
from omnigent.stores.credential_store.secret_cipher import SecretTooLargeError


class ConnectMcpToken(BaseModel):
    model_config = ConfigDict(extra="forbid")
    token: str = Field(min_length=1, max_length=16000, repr=False)
    grant_id: str | None = Field(default=None, pattern=r"^[a-f0-9]{32}$")
    confirmed_url: str | None = Field(default=None, max_length=2048)


class AccountName(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    label: str = Field(min_length=1, max_length=48, pattern=r"^[^\p{C}]+$")


class UsageRecord(BaseModel):
    sequence: int
    at: int
    tool: str
    succeeded: bool


def create_mcp_registry_router(
    registry: McpRegistry, auth_provider: AuthProvider | None
) -> APIRouter:
    router = APIRouter()
    mutations = [Depends(require_trusted_origin), Depends(require_json_content_type)]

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
        named = await asyncio.to_thread(registry.named_services, user_id)
        services = {**registry.services, **personal, **named}
        ids = sorted(entry.id for entry in services.values() if entry.permits(user_id))
        start = bisect_right(ids, after)
        page = ids[start : start + limit]
        for service_id in page:
            entry = services[service_id]
            account: dict[str, Any] = {}
            if isinstance(entry, PersonalMcpService) and registry.store and not entry.account_id:
                account["bearer_preset"] = entry.preset_name
            connected = entry.auth == "none"
            if entry.auth in {"github", "databricks"}:
                store = getattr(request.app.state, f"{entry.auth}_store", None)
                connected = (
                    store is not None and await asyncio.to_thread(store.get, user_id) is not None
                )
            elif entry.auth in {"oauth", "bearer"} and registry.store is not None:
                connection = await asyncio.to_thread(
                    registry.store.get, user_id, entry.provider, account_id=entry.account_id
                )
                connected = connection is not None and connection.metadata.get("connected", True)
                if connection:
                    account = {
                        **(
                            {"account_url": entry.url}
                            if isinstance(entry, PersonalMcpService)
                            else {}
                        ),
                        "grant_id": connection.metadata.get("grant_id"),
                        "automation_grant": automation_grant(entry, user_id, connection.metadata)
                        if connected
                        else None,
                        "connected_at": connection.metadata.get(
                            "connected_at", connection.created_at
                        )
                        if connected
                        else None,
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
                    "connect_provider": f"mcp-{entry.service_id}" if entry.oauth else entry.auth,
                    **({"parent_id": entry.service_id} if entry.account_id else {}),
                    **account,
                }
            )
        return {
            "data": data,
            "next_cursor": page[-1] if start + len(page) < len(ids) else None,
        }

    @router.post("/mcp-registry/services/{service_id}/accounts", dependencies=mutations)
    async def add_account(request: Request, service_id: str, body: AccountName) -> dict[str, str]:
        entry = await service(request, service_id)
        if (
            entry.account_id
            or registry.store is None
            or (
                entry.auth not in {"bearer", "oauth"} and not isinstance(entry, PersonalMcpService)
            )
        ):
            raise HTTPException(400, "Choose a managed OAuth or bearer connector.")
        user_id = user(request)
        existing = await asyncio.to_thread(registry.store.named_mcp_accounts, user_id)
        if any(
            provider == entry.provider and label.casefold() == body.label.casefold()
            for provider, _, label, _ in existing
        ):
            raise HTTPException(409, "That account name is already in use.")
        identity = f"a-{secrets.token_hex(12)}"
        await asyncio.to_thread(
            registry.store.upsert,
            user_id,
            entry.provider,
            account_id=identity,
            secret={},
            metadata={"label": body.label, "connected": False, "grant_id": secrets.token_hex(16)},
        )
        return {"id": identity}

    @router.get("/mcp-registry/services/{service_id}/usage")
    async def account_usage(
        request: Request, response: Response, service_id: str
    ) -> list[UsageRecord]:
        response.headers["Cache-Control"] = "no-store"
        entry = await service(request, service_id)
        if entry.auth not in {"bearer", "oauth"} or registry.store is None:
            raise HTTPException(404, "Account unavailable")
        connection = await asyncio.to_thread(
            registry.store.get,
            user(request),
            entry.provider,
            account_id=entry.account_id,
        )
        if not connection:
            raise HTTPException(404, "Account unavailable")
        return [
            UsageRecord.model_validate(event) for event in connection.metadata.get("usage", [])
        ]

    @router.put("/mcp-registry/services/{service_id}/connection", dependencies=mutations)
    async def connect_token(request: Request, service_id: str) -> dict[str, bool]:
        entry = await service(request, service_id)
        if entry.auth != "bearer" or registry.store is None:
            raise HTTPException(400, "This service does not accept a personal bearer token")
        try:
            body = ConnectMcpToken.model_validate_json(
                await read_preference_payload(request, 100000)
            )
        except ValidationError:
            raise HTTPException(422, "Invalid connector credential or destination.") from None
        if any(c.isspace() for c in body.token):
            raise HTTPException(400, "Bearer tokens must not contain whitespace")
        inventory = None
        if isinstance(entry, PersonalMcpService):
            if not entry.account_id or body.confirmed_url != entry.url:
                raise HTTPException(400, "Confirm the exact saved HTTPS address first.")
            if not body.token.isascii() or not body.token.isprintable():
                raise HTTPException(400, "A bearer token needs printable ASCII characters.")
            slot = await asyncio.to_thread(
                registry.store.get, user(request), entry.provider, account_id=entry.account_id
            )
            if not slot or not body.grant_id or body.grant_id != slot.metadata.get("grant_id"):
                raise HTTPException(409, "Account changed. Reload and confirm the address again.")
            try:
                inventory = await registry.discover_personal(entry, body.token)
            except ConnectionError as exc:
                raise HTTPException(400, str(exc)) from None
        elif body.confirmed_url is not None:
            raise HTTPException(400, "Choose an account for the saved address.")
        try:
            await save_mcp_credential(
                registry.store,
                user(request),
                entry.provider,
                entry.account_id,
                {"access_token": body.token},
                body.grant_id,
                inventory,
            )
        except ConnectionError as exc:
            raise HTTPException(409, str(exc)) from exc
        except SecretTooLargeError as exc:
            raise HTTPException(400, str(exc)) from None
        return {"connected": True}

    @router.put("/mcp-registry/services/{service_id}/access", dependencies=mutations)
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
            entry.provider,
            account_id=entry.account_id,
            grant_id=body.grant_id,
            access=body.access.model_dump(),
        )
        if not saved:
            raise HTTPException(409, "Account changed. Reload and review access again.")
        return {"saved": True}

    @router.delete(
        "/mcp-registry/services/{service_id}/connection",
        dependencies=[Depends(require_trusted_origin)],
    )
    async def disconnect(
        request: Request, service_id: str, grant_id: str | None = None
    ) -> dict[str, bool]:
        entry = await service(request, service_id)
        if entry.auth not in {"oauth", "bearer"} or registry.store is None:
            raise HTTPException(
                400, "Manage the shared provider connection in Sandbox Integrations"
            )
        user_id = user(request)
        removed = await asyncio.to_thread(
            registry.store.delete,
            user_id,
            entry.provider,
            account_id=entry.account_id,
            expected_grant=grant_id,
        )
        if not removed and grant_id:
            raise HTTPException(409, "Account changed. Reload and review it again.")
        await asyncio.to_thread(
            registry.store.delete,
            user_id,
            f"mcp-pending:{entry.service_id}",
            account_id=entry.account_id,
        )
        return {"disconnected": True}

    @router.post(
        "/mcp-registry/services/{service_id}/test", dependencies=[Depends(require_trusted_origin)]
    )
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
