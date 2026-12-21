# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Bind explicit managed connector accounts to scheduled runs."""

import asyncio
import json
from typing import Annotated, Any

from pydantic import Field, TypeAdapter, ValidationError

from omnigent.entities import Conversation
from omnigent.errors import ErrorCode, OmnigentError
from omnigent.mcp_selection import registry_selection_labels
from omnigent.server.mcp_access import SCHEDULED_GRANT_PREFIX, account_access
from omnigent.server.mcp_compatibility import require_registry_mcp_runtime
from omnigent.server.routes.connections_base import ConnectionError
from omnigent.server.schemas import McpRegistryServiceId

ScheduledAccounts = Annotated[
    dict[McpRegistryServiceId, Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]],
    Field(max_length=8),
]
_ACCOUNTS = TypeAdapter(ScheduledAccounts)
_PREFIX = "mcp:v1:"


def encode_accounts(accounts: ScheduledAccounts) -> str | None:
    return (
        _PREFIX + json.dumps(accounts, separators=(",", ":"), sort_keys=True) if accounts else None
    )


def decode_accounts(reference: str | None) -> ScheduledAccounts | None:
    """Unknown references must never be treated as an empty authorization."""
    if reference is None:
        return {}
    if reference.startswith(_PREFIX):
        try:
            selected = _ACCOUNTS.validate_json(reference[len(_PREFIX) :])
            if selected and encode_accounts(selected) == reference:
                return selected
        except ValidationError:
            return None
    return None


async def account_labels(
    accounts: ScheduledAccounts,
    *,
    state: Any,
    owner: str,
    agent: Any,
    agent_cache: Any,
    host_id: str | None,
    launch: bool,
) -> dict[str, str]:
    if not accounts:
        return {}
    registry = getattr(state, "mcp_registry", None)
    if registry is None or agent_cache is None:
        raise OmnigentError("Managed connectors are unavailable.", code=ErrorCode.INVALID_INPUT)
    require_registry_mcp_runtime(
        list(accounts),
        host_id=host_id,
        runner_id=None,
        host_registry=getattr(state, "host_registry", None),
        tunnel_registry=None,
    )
    try:
        loaded = await asyncio.to_thread(
            agent_cache.load,
            agent.id,
            agent.bundle_location,
            expand_env=agent.operator_authored,
        )
        labels = registry_selection_labels(loaded.spec, list(accounts))
        labels.update({SCHEDULED_GRANT_PREFIX + key: pin for key, pin in accounts.items()})
        # A future session cannot use a grant restricted to an already existing chat.
        target = Conversation(
            id="",
            created_at=0,
            updated_at=0,
            root_conversation_id="",
            agent_id=agent.id,
            host_id=host_id,
            labels=labels,
        )
        for service_id in accounts:
            service = await asyncio.to_thread(registry.service, service_id, owner)
            access = await account_access(registry, service, owner, target)
            if not access or access.session_id:
                raise ConnectionError("A managed account is required.")
            if launch:
                await registry.token(access.bind(service), owner, state)
    except Exception:  # noqa: BLE001 — provider exceptions can include credentials
        raise OmnigentError(
            "Review the selected accounts and permissions in Vault, then reselect them.",
            code=ErrorCode.FORBIDDEN,
        ) from None
    return labels
