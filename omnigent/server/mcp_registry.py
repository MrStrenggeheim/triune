# Modified for Triune.
"""Administrator-configured MCP services using the shared per-user credential store."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import logging
import math
import os
import secrets
import time
from builtins import ExceptionGroup
from pathlib import Path
from typing import Any, Literal
from urllib.parse import urlencode, urlsplit
from weakref import WeakValueDictionary

import httpx
import yaml
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client
from pydantic import BaseModel, ConfigDict, Field, PrivateAttr, model_validator

from omnigent.entities import ProviderConnection
from omnigent.server.routes.connections_base import ConnectionError, ConnectStart
from omnigent.stores.credential_store.secret_cipher import SecretTooLargeError
from omnigent.stores.credential_store.sqlalchemy_store import CredentialStore, GrantConflictError
from omnigent.stores.preference_store import McpPresetStore

_logger = logging.getLogger(__name__)


class McpUpstreamError(ConnectionError):
    """Credential-safe diagnosis of an upstream request failure."""

    def __init__(self, message: str, *, kind: str, status_code: int | None = None) -> None:
        super().__init__(message + " The operation was not retried.")
        self.kind = kind
        self.status_code = status_code


def _upstream_error(exc: Exception) -> McpUpstreamError:
    # MCP's task groups wrap HTTP failures, sometimes alongside closed-stream errors.
    errors = [exc]
    for error in errors:
        if isinstance(error, ExceptionGroup):
            errors.extend(error.exceptions)
    for error in errors:
        if isinstance(error, httpx.HTTPStatusError):
            status = error.response.status_code
            detail = {
                401: "MCP service rejected the credential (HTTP 401). Reconnect the account.",
                403: (
                    "MCP service denied access (HTTP 403). Check the account's scopes, app "
                    "permissions, and organization access; reconnect if the grant changes."
                ),
                429: "MCP service rate limit reached (HTTP 429). Wait before trying again.",
            }.get(
                status,
                f"MCP service returned HTTP {status}. "
                "Check service configuration and availability.",
            )
            return McpUpstreamError(detail, kind="http", status_code=status)
    if any(isinstance(error, (TimeoutError, httpx.TimeoutException)) for error in errors):
        return McpUpstreamError("MCP request timed out; completion is unknown.", kind="timeout")
    if any(isinstance(error, httpx.RequestError) for error in errors):
        return McpUpstreamError(
            "MCP transport failed; completion is unknown. Check service connectivity.",
            kind="transport",
        )
    return McpUpstreamError(
        "MCP request failed. Ask the server operator to check diagnostics.", kind="unexpected"
    )


class OAuthConfig(BaseModel):
    """Explicit OAuth configuration for an approved MCP resource."""

    model_config = ConfigDict(extra="forbid")
    authorize_url: str
    token_url: str
    client_id: str
    client_secret_env: str | None = None
    scopes: list[str] = Field(default_factory=list)
    resource: str | None = None


class ResourceScope(BaseModel):
    """A trusted, top-level target identifier shared by all allowed tools."""

    model_config = ConfigDict(extra="forbid")
    argument: str = Field(pattern=r"^[a-zA-Z][a-zA-Z0-9_]{0,63}$")
    label: str = Field(min_length=1, max_length=80)


class McpService(BaseModel):
    """A catalog entry. Only the server operator can choose upstream destinations."""

    model_config = ConfigDict(extra="forbid")
    id: str = Field(pattern=r"^[a-z][a-z0-9_-]{0,39}$")
    title: str
    description: str = ""
    url: str
    auth: Literal["none", "bearer", "oauth", "github", "databricks"] = "bearer"
    oauth: OAuthConfig | None = None
    allowed_users: list[str] | None = None
    tools: list[str] = Field(min_length=1)
    allow_http: bool = False
    timeout: int = Field(default=60, ge=1, le=300)
    resource_scope: ResourceScope | None = None
    _parent_id: str | None = PrivateAttr(default=None)
    _grant_id: str | None = PrivateAttr(default=None)

    def for_grant(self, grant_id: str) -> McpService:
        selected = self.model_copy()
        selected._grant_id = grant_id
        return selected

    @property
    def grant_id(self) -> str | None:
        return self._grant_id

    @property
    def service_id(self) -> str:
        """Configured upstream, shared by all its account slots."""
        return self._parent_id or self.id

    @property
    def account_id(self) -> str:
        return self.id if self._parent_id else ""

    @property
    def provider(self) -> str:
        return f"mcp:{self.service_id}"

    def named_account(self, account_id: str, label: str) -> McpService:
        entry = self.model_copy(update={"id": account_id, "title": f"{self.title} · {label}"})
        entry._parent_id = self.id
        return entry

    @model_validator(mode="after")
    def validate_service(self) -> McpService:
        if "__" in self.id:
            raise ValueError("MCP service ids cannot contain the tool namespace separator '__'")
        if (self.auth == "oauth") != (self.oauth is not None):
            raise ValueError("oauth configuration is required only for auth=oauth")
        if urlsplit(self.url).hostname == "slidesmcp.googleapis.com":
            if self.resource_scope and self.resource_scope.argument != "presentationId":
                raise ValueError("Slides requires presentationId as the resource argument")
            self.resource_scope = ResourceScope(argument="presentationId", label="Presentation ID")
        if self.resource_scope and self.auth not in {"bearer", "oauth"}:
            raise ValueError("Resource scoping requires an OAuth or bearer account")
        urls = [self.url]
        if self.oauth:
            urls += [self.oauth.authorize_url, self.oauth.token_url]
        for url in urls:
            parsed = urlsplit(url)
            if (
                parsed.scheme not in ({"http", "https"} if self.allow_http else {"https"})
                or not parsed.hostname
                or parsed.username
                or parsed.password
                or parsed.fragment
            ):
                raise ValueError(
                    "MCP/OAuth URLs require HTTPS (allow_http is for local development)"
                )
        return self

    def permits(self, user_id: str) -> bool:
        return self.allowed_users is None or user_id in self.allowed_users

    def permits_tool(self, name: str) -> bool:
        return name in self.tools


class McpRegistryConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")
    public_url: str | None = None
    services: list[McpService]

    @model_validator(mode="after")
    def validate_catalog(self) -> McpRegistryConfig:
        if len({s.id for s in self.services}) != len(self.services):
            raise ValueError("MCP service ids must be unique")
        if any(s.oauth for s in self.services) and not self.public_url:
            raise ValueError("public_url is required for OAuth callbacks")
        if self.public_url:
            parsed = urlsplit(self.public_url)
            if (
                parsed.scheme not in {"http", "https"}
                or not parsed.hostname
                or parsed.username
                or parsed.password
                or parsed.query
                or parsed.fragment
                or (parsed.scheme == "http" and parsed.hostname not in {"localhost", "127.0.0.1"})
            ):
                raise ValueError("public_url must be an HTTPS base URL (HTTP only on localhost)")
        return self

    @classmethod
    def from_env(cls) -> McpRegistryConfig | None:
        path = os.environ.get("OMNIGENT_MCP_REGISTRY")
        return cls.model_validate(yaml.safe_load(Path(path).read_text())) if path else None


class McpConnectionStore:
    """Typed facade sharing the existing encrypted connections table."""

    def __init__(self, store: CredentialStore, service_id: str) -> None:
        self._store = store
        self.provider = f"mcp:{service_id}"

    def get(self, user_id: str, *, with_tokens: bool = False) -> ProviderConnection | None:
        return self._store.get(user_id, self.provider, with_secret=with_tokens)

    def delete(self, user_id: str) -> bool:
        return self._store.delete(user_id, self.provider)


class McpRegistry:
    """Resolve credentials and execute approved catalog tools on the server."""

    def __init__(
        self,
        config: McpRegistryConfig,
        store: CredentialStore | None,
        *,
        presets: McpPresetStore | None = None,
    ) -> None:
        self.presets = presets
        self.config = config
        self.services = {service.id: service for service in config.services}
        self.store = store
        self._locks: WeakValueDictionary[tuple[int, str, str], asyncio.Lock] = (
            WeakValueDictionary()
        )
        if any(s.auth in {"oauth", "bearer"} for s in config.services) and store is None:
            raise ValueError("MCP account connections require configured credential encryption")
        self.state_secret = os.environ.get("OMNIGENT_MCP_OAUTH_STATE_SECRET", "")
        if any(s.oauth for s in config.services) and len(self.state_secret) < 32:
            raise ValueError(
                "Set OMNIGENT_MCP_OAUTH_STATE_SECRET to at least 32 random characters"
            )

    def personal_services(self, user_id: str) -> dict[str, McpService]:
        from omnigent.server.personal_mcp import PersonalMcpService

        if self.presets is None:
            return {}
        saved = self.presets.read_mcp_presets(user_id=user_id)
        services = (
            PersonalMcpService.from_preset(p, user_id, saved.generations.get(p.name))
            for p in saved.presets
            if urlsplit(p.url).hostname
            not in {
                "slidesmcp.googleapis.com",
                "api.githubcopilot.com",
                "mcp.linear.app",
                "mcp.notion.com",
            }
        )
        return {s.id: s for s in services if s.id not in self.services}

    def named_services(self, user_id: str, account_id: str | None = None) -> dict[str, McpService]:
        if self.store is None:
            return {}
        named = {}
        personal = None
        for provider, key, label, tools in self.store.named_mcp_accounts(user_id, account_id):
            if provider.startswith("personal:"):
                if personal is None:
                    personal = self.personal_services(user_id)
                entry = personal.get(provider.removeprefix("personal:"))
                if entry:
                    entry = entry.model_copy(update={"auth": "bearer", "tools": tools})
            else:
                entry = self.services.get(provider.removeprefix("mcp:"))
            if (
                entry
                and entry.permits(user_id)
                and entry.auth in {"oauth", "bearer"}
                and key.startswith("a-")
                and key not in self.services
            ):
                named[key] = entry.named_account(key, label)
        return named

    def service(self, service_id: str, user_id: str) -> McpService:
        service = self.services.get(service_id)
        if service is None and service_id.startswith("a-"):
            service = self.named_services(user_id, service_id).get(service_id)
        if service is None and service_id.startswith("p-"):
            service = self.personal_services(user_id).get(service_id)
        if service is None or not service.permits(user_id):
            raise ConnectionError("MCP service is unavailable for this user")
        return service

    async def token(self, service: McpService, user_id: str, app_state: Any) -> str | None:
        if service.auth == "none":
            return None
        if service.auth in {"github", "databricks"}:
            from omnigent.server.connections_registry import connection_providers

            provider = next(p for p in connection_providers() if p.name == service.auth)
            store = getattr(app_state, f"{provider.name}_store", None)
            client = getattr(app_state, f"{provider.name}_client", None)
            if store is None or provider.credential_resolver is None:
                raise ConnectionError(f"Connect {provider.name} in Sandbox Integrations")
            payload = await provider.credential_resolver(user_id, store=store, client=client)
            if not payload or not isinstance(payload.get("token"), str):
                raise ConnectionError(f"Reconnect {provider.name} in Sandbox Integrations")
            return payload["token"]
        from omnigent.db.db_models import current_workspace_id

        assert self.store is not None
        key = (current_workspace_id(), user_id, service.id)
        lock = self._locks.setdefault(key, asyncio.Lock())
        async with lock:
            conn = await asyncio.to_thread(
                self.store.get,
                user_id,
                service.provider,
                account_id=service.account_id,
                with_secret=True,
            )
            if conn is None or not conn.secret or not conn.secret.get("access_token"):
                raise ConnectionError("Connect this account in Settings > Vault")
            if service.grant_id and service.grant_id != conn.metadata.get("grant_id"):
                raise ConnectionError("Account changed. Review access in Settings > Vault.")
            expiry = conn.metadata.get("expires_at")
            if service.oauth and expiry is not None and float(expiry) <= time.time() + 30:
                refresh = conn.secret.get("refresh_token")
                if not refresh:
                    raise ConnectionError("Reconnect this account in Settings > Vault")
                tokens = await self.exchange(
                    service, {"grant_type": "refresh_token", "refresh_token": refresh}
                )
                if tokens.get("refresh_token") is None:
                    tokens["refresh_token"] = refresh
                try:
                    updated = await asyncio.to_thread(
                        self.store.update_secret,
                        user_id,
                        service.provider,
                        account_id=service.account_id,
                        secret=tokens,
                        metadata=self.metadata(tokens),
                        expected_grant=conn.metadata.get("grant_id"),
                    )
                except SecretTooLargeError as exc:
                    raise ConnectionError(str(exc)) from None
                if not updated:
                    raise ConnectionError("MCP account disconnected")
                return str(tokens["access_token"])
            return str(conn.secret["access_token"])

    @staticmethod
    def metadata(tokens: dict[str, Any]) -> dict[str, Any]:
        expiry = tokens.get("expires_in")
        if expiry is None:
            return {"expires_at": None}
        try:
            seconds = float(expiry)
            if isinstance(expiry, bool) or not math.isfinite(seconds) or seconds < 0:
                raise ValueError
        except (TypeError, ValueError, OverflowError):
            raise ConnectionError("MCP provider returned an invalid token expiry") from None
        return {"expires_at": time.time() + seconds}

    async def exchange(self, service: McpService, data: dict[str, Any]) -> dict[str, Any]:
        oauth = service.oauth
        assert oauth is not None
        data = {**data, "client_id": oauth.client_id}
        if oauth.client_secret_env:
            secret = os.environ.get(oauth.client_secret_env)
            if not secret:
                raise ConnectionError("MCP OAuth client secret is not configured")
            data["client_secret"] = secret
        if oauth.resource:
            data["resource"] = oauth.resource
        try:
            async with httpx.AsyncClient(follow_redirects=False, timeout=20) as client:
                response = await client.post(
                    oauth.token_url, data=data, headers={"Accept": "application/json"}
                )
        except httpx.RequestError:
            raise ConnectionError(
                "MCP authorization could not reach the provider; try again"
            ) from None
        if response.status_code != 200:
            raise ConnectionError("MCP authorization failed; reconnect the account")
        try:
            tokens = response.json()
        except ValueError:
            raise ConnectionError("MCP provider returned an invalid token response") from None
        if not isinstance(tokens, dict):
            raise ConnectionError("MCP provider returned an invalid token response")
        access_token = tokens.get("access_token")
        token_type = tokens.get("token_type", "Bearer")
        refresh_token = tokens.get("refresh_token")
        if (
            not isinstance(access_token, str)
            or not access_token
            or any(c.isspace() for c in access_token)
            or not isinstance(token_type, str)
            or token_type.lower() != "bearer"
            or (
                refresh_token is not None
                and (not isinstance(refresh_token, str) or not refresh_token)
            )
        ):
            raise ConnectionError("MCP provider did not return a valid bearer grant")
        self.metadata(tokens)
        return tokens

    async def execute(
        self,
        service_id: str,
        user_id: str,
        app_state: Any,
        *,
        tool: str | None = None,
        arguments: dict[str, Any] | None = None,
        grant_id: str | None = None,
    ) -> Any:
        service = await asyncio.to_thread(self.service, service_id, user_id)
        if grant_id:
            service = service.for_grant(grant_id)
        if tool is not None and (
            not service.permits_tool(tool)
            or (service.auth == "bearer" and tool not in service.tools)
        ):
            raise ConnectionError("Tool is not allowed by the MCP registry")
        token = await self.token(service, user_id, app_state)
        return await self._request(service, token, tool, arguments)

    async def discover_personal(self, service: McpService, token: str) -> list[str]:
        from omnigent.server.personal_mcp import PersonalMcpService

        if not isinstance(service, PersonalMcpService) or not service.account_id:
            raise ConnectionError("Choose a saved connector account")
        tools = await self._request(service, token, None, None)
        names = sorted({t.name for t in tools if token not in t.name})
        if not names or len(names) > 500:
            raise ConnectionError("Choose an endpoint with 1 to 500 eligible tools.")
        return names

    async def _request(
        self,
        service: McpService,
        token: str | None,
        tool: str | None,
        arguments: dict[str, Any] | None,
    ) -> Any:
        from omnigent.server.personal_mcp import PersonalMcpService, PublicEndpointTransport

        transport = PublicEndpointTransport() if isinstance(service, PersonalMcpService) else None
        if transport and token:
            transport.authorize(service.url, token)
        headers = {"Authorization": f"Bearer {token}"} if token else {}
        try:
            async with asyncio.timeout(service.timeout):
                client = (
                    httpx.AsyncClient(
                        trust_env=False,
                        transport=transport,
                        follow_redirects=False,
                        timeout=service.timeout,
                    )
                    if transport
                    else httpx.AsyncClient(
                        headers=headers, follow_redirects=False, timeout=service.timeout
                    )
                )
                async with (
                    client,
                    streamable_http_client(service.url, http_client=client) as (
                        read,
                        write,
                        _,
                    ),
                    ClientSession(read, write) as session,
                ):
                    await session.initialize()
                    if tool is not None:
                        return await session.call_tool(tool, arguments or {})
                    tools = []
                    cursor = None
                    for _ in range(100):
                        result = await session.list_tools(cursor=cursor)
                        tools.extend(t for t in result.tools if service.permits_tool(t.name))
                        cursor = result.nextCursor
                        if not cursor:
                            return tools
                    raise ConnectionError("MCP tool catalog exceeded the pagination limit")
        except ConnectionError:
            raise
        except Exception as exc:  # noqa: BLE001 — transport errors may contain credentials
            failure = _upstream_error(exc)
            _logger.warning(
                "Registry MCP request failed service=%s tool=%s failure=%s http_status=%s",
                service.id,
                tool or "tools/list",
                failure.kind,
                failure.status_code,
            )
            raise failure from None


class McpOAuthHooks:
    """Reuse the existing user-bound OAuth connect/callback/disconnect routes."""

    def __init__(self, registry: McpRegistry, service: McpService) -> None:
        assert registry.store is not None
        self.registry = registry
        self.service = service
        self.provider = f"mcp-{service.id}"
        self.store = McpConnectionStore(registry.store, service.id)

    def signing_key(self) -> str:
        return self.registry.state_secret

    def status_fields(self, connection: ProviderConnection | None) -> dict[str, Any]:  # noqa: ARG002
        return {}

    def begin(self, request: Any, build_state: Any) -> ConnectStart:
        oauth = self.service.oauth
        assert oauth is not None
        from omnigent.server.auth import RESERVED_USER_LOCAL
        from omnigent.server.routes._auth_helpers import require_user

        user_id = require_user(request, request.app.state.mcp_registry_auth) or RESERVED_USER_LOCAL
        self.registry.service(self.service.id, user_id)
        selected_id = request.query_params.get("account") or self.service.id
        selected = self.registry.service(selected_id, user_id)
        if selected.service_id != self.service.id:
            raise ConnectionError("This account belongs to another connector")
        account = (
            self.registry.store.get(user_id, selected.provider, account_id=selected.account_id)
            if self.registry.store
            else None
        )
        verifier = secrets.token_urlsafe(48)
        nonce = secrets.token_urlsafe(32)
        assert self.registry.store is not None
        try:
            self.registry.store.upsert(
                user_id,
                f"mcp-pending:{self.service.id}",
                account_id=selected.account_id,
                secret={
                    "verifier": verifier,
                    "nonce": nonce,
                    "account_id": selected.account_id,
                    "previous": account.metadata.get("grant_id") if account else None,
                },
                metadata={"grant_id": nonce},
            )
        except SecretTooLargeError as exc:
            raise ConnectionError(str(exc)) from None
        params = {
            "client_id": oauth.client_id,
            "response_type": "code",
            "redirect_uri": self.redirect_uri(),
            "scope": " ".join(oauth.scopes),
            "state": build_state(
                {"nonce": nonce, "service": self.service.id, "account_id": selected.account_id}
            ),
            "code_challenge": base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest())
            .rstrip(b"=")
            .decode(),
            "code_challenge_method": "S256",
        }
        if oauth.resource:
            params["resource"] = oauth.resource
        if urlsplit(oauth.authorize_url).hostname == "accounts.google.com":
            params["access_type"] = "offline"
            params["prompt"] = "consent"
        separator = "&" if "?" in oauth.authorize_url else "?"
        return ConnectStart(authorize_url=oauth.authorize_url + separator + urlencode(params))

    def redirect_uri(self) -> str:
        base = str(self.registry.config.public_url).rstrip("/")
        return f"{base}/v1/connections/{self.provider}/callback"

    async def complete(self, user_id: str, code: str, claims: dict[str, Any]) -> None:
        self.registry.service(self.service.id, user_id)
        store = self.registry.store
        assert store is not None
        account_id = claims.get("account_id", "")
        pending = await asyncio.to_thread(
            store.get,
            user_id,
            f"mcp-pending:{self.service.id}",
            account_id=account_id,
            with_secret=True,
        )
        if (
            not pending
            or not pending.secret
            or claims.get("service") != self.service.id
            or account_id != pending.secret.get("account_id", "")
            or not secrets.compare_digest(
                str(pending.secret.get("nonce", "")), str(claims.get("nonce", ""))
            )
        ):
            raise ConnectionError("MCP authorization expired; try connecting again")
        if not await asyncio.to_thread(
            store.delete,
            user_id,
            f"mcp-pending:{self.service.id}",
            account_id=account_id,
            expected_grant=pending.metadata.get("grant_id"),
        ):
            raise ConnectionError("MCP authorization expired; try connecting again")
        tokens = await self.registry.exchange(
            self.service,
            {
                "grant_type": "authorization_code",
                "code": code,
                "redirect_uri": self.redirect_uri(),
                "code_verifier": pending.secret["verifier"],
            },
        )
        try:
            await save_mcp_credential(
                store,
                user_id,
                self.service.provider,
                pending.secret.get("account_id", ""),
                tokens,
                pending.secret.get("previous"),
            )
        except SecretTooLargeError as exc:
            raise ConnectionError(str(exc)) from None


async def save_mcp_credential(
    store: CredentialStore,
    user_id: str,
    provider: str,
    account_id: str,
    tokens: dict[str, Any],
    previous: str | None,
    inventory: list[str] | None = None,
) -> None:
    """A replacement requires fresh tool grants and cannot revive a deleted slot."""
    metadata = {
        **McpRegistry.metadata(tokens),
        "grant_id": secrets.token_hex(16),
        "renewable": bool(tokens.get("refresh_token")),
        "connected": True,
        "access": None,
        "usage": [],
        "connected_at": int(time.time()),
        "inventory": inventory or [],
    }
    if account_id or previous:
        if not previous or not await asyncio.to_thread(
            store.update_secret,
            user_id,
            provider,
            account_id=account_id,
            secret=tokens,
            metadata=metadata,
            expected_grant=previous,
        ):
            raise ConnectionError("Account changed during sign-in. Please try again.")
    else:
        try:
            await asyncio.to_thread(
                store.upsert,
                user_id,
                provider,
                secret=tokens,
                metadata=metadata,
                require_unclaimed=True,
            )
        except GrantConflictError as exc:
            raise ConnectionError("Account changed during sign-in. Please try again.") from exc
