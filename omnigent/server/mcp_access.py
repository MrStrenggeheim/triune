"""User-selected limits for a managed account, checked at discovery and dispatch."""

from __future__ import annotations

import asyncio
import hashlib
import json
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, PrivateAttr, ValidationError

from omnigent.entities import Conversation
from omnigent.server.mcp_registry import McpRegistry, McpService
from omnigent.server.routes.connections_base import ConnectionError
from omnigent.stores.conversation_store import SCHEDULED_TASK_ORIGIN_LABEL_KEY

SCHEDULED_GRANT_PREFIX = "omnigent.scheduled_grant."


def automation_grant(service: McpService, user_id: str, metadata: dict[str, Any]) -> str | None:
    """Pin one owner, account, endpoint, resource and set of tools without copying tokens."""
    access = saved_access(metadata, service)
    if not metadata.get("grant_id") or not access.tools or access.session_id:
        return None
    data = [
        service.id,
        service.provider,
        service.url,
        service.auth,
        user_id,
        metadata["grant_id"],
        access.model_dump(),
        service.resource_scope.model_dump() if service.resource_scope else None,
    ]
    return hashlib.sha256(json.dumps(data, sort_keys=True).encode()).hexdigest()


class AccountAccess(BaseModel):
    model_config = ConfigDict(extra="forbid")
    _grant_id: str = PrivateAttr(default="")

    def bind(self, service: McpService) -> McpService:
        return service.for_grant(self._grant_id)

    tools: list[str] = Field(max_length=500)
    session_id: str | None = Field(default=None, pattern=r"^[a-zA-Z0-9_-]{1,128}$")
    agent_id: str | None = Field(default=None, pattern=r"^[a-zA-Z0-9_.:-]{1,256}$")
    host_id: str | None = Field(default=None, pattern=r"^[a-zA-Z0-9_.:-]{1,256}$")
    resource_id: str | None = Field(default=None, pattern=r"^[a-zA-Z0-9_-]{1,256}$")

    def validate_for(self, service: McpService) -> None:
        if not set(self.tools).issubset(service.tools):
            raise ConnectionError("Choose only tools offered by this connector.")
        if self.tools and service.resource_scope and not self.resource_id:
            raise ConnectionError(f"Enter a {service.resource_scope.label} to allow tools.")
        if self.resource_id and not service.resource_scope:
            raise ConnectionError("This connector does not support resource limits.")

    def check_target(self, service: McpService, arguments: dict[str, Any]) -> None:
        if not service.resource_scope:
            return
        key = service.resource_scope.argument
        # Reject alternate spellings that a provider could interpret as the same field.
        matches = [
            k for k in arguments if k.replace("_", "").lower() == key.replace("_", "").lower()
        ]
        if not self.resource_id or matches != [key] or arguments[key] != self.resource_id:
            raise ConnectionError(
                f"This call is outside the permitted {service.resource_scope.label}."
            )


class AccessUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    grant_id: str = Field(pattern=r"^[a-f0-9]{32}$")
    access: AccountAccess


def saved_access(metadata: dict[str, Any], service: McpService) -> AccountAccess:
    try:
        access = AccountAccess.model_validate(metadata.get("access"))
        access.validate_for(service)
    except (ValidationError, ConnectionError):
        return AccountAccess(tools=[])
    return access


async def account_access(
    registry: McpRegistry, service: McpService, user_id: str, conversation: Conversation
) -> AccountAccess | None:
    labels = getattr(conversation, "labels", {})
    pin = labels.get(SCHEDULED_GRANT_PREFIX + service.id)
    if SCHEDULED_TASK_ORIGIN_LABEL_KEY in labels and not pin and service.auth != "none":
        raise ConnectionError("Select this account explicitly in the automation.")
    if service.auth not in {"bearer", "oauth"}:
        if pin:
            raise ConnectionError("The scheduled connector has changed.")
        return None
    if not registry.store:
        raise ConnectionError("No account store is configured.")
    account = await asyncio.to_thread(
        registry.store.get, user_id, service.provider, account_id=service.account_id
    )
    if (
        not account
        or not account.metadata.get("grant_id")
        or not account.metadata.get("connected", True)
    ):
        raise ConnectionError("Reconnect this account in Settings > Connectors.")
    access = saved_access(account.metadata, service)
    if pin and pin != automation_grant(service, user_id, account.metadata):
        raise ConnectionError("Review this automation's connector access in Vault.")
    access._grant_id = account.metadata["grant_id"]
    if (
        not access.tools
        or (access.session_id and conversation.id != access.session_id)
        or (access.agent_id and conversation.agent_id != access.agent_id)
        or (access.host_id and conversation.host_id != access.host_id)
    ):
        raise ConnectionError("Review this chat's access in Settings > Connectors.")
    return access


async def record_usage(
    registry: McpRegistry,
    service: McpService,
    user_id: str,
    access: AccountAccess,
    tool: str,
    succeeded: bool,
) -> None:
    if registry.store:
        await asyncio.to_thread(
            registry.store.record_tool_usage,
            user_id,
            service.provider,
            account_id=service.account_id,
            grant_id=access._grant_id,
            tool=tool,
            succeeded=succeeded,
        )
