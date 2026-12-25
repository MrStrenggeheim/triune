# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Private execution settings, separate from agent configuration and exports."""

import asyncio
from typing import Any

from fastapi import APIRouter, Request

from omnigent.server.auth import RESERVED_USER_LOCAL
from omnigent.server.execution_defaults import (
    SaveDefaults,
    agent_harness,
    check_permission,
    concrete,
    invalid,
    require_fixed_harness,
    validate_choices,
)
from omnigent.server.routes._auth_helpers import require_user
from omnigent.server.routes._session_create_validation import validate_session_agent


def execution_defaults_router(
    *,
    auth_provider: Any,
    agent_store: Any,
    agent_cache: Any,
    conversation_store: Any,
    permission_store: Any,
) -> APIRouter:
    router = APIRouter()

    def response(state: Any) -> dict[str, Any]:
        return {"new_chats": state.new_chats, "agents": state.agents}

    @router.get("/execution-defaults")
    async def read_defaults(request: Request) -> dict[str, Any]:
        owner = require_user(request, auth_provider) or RESERVED_USER_LOCAL
        store = request.app.state.host_store.harness_identities
        return response(await asyncio.to_thread(store.read, owner))

    @router.put("/execution-defaults")
    async def save_defaults(request: Request, body: SaveDefaults) -> dict[str, Any]:
        user = require_user(request, auth_provider)
        owner = user or RESERVED_USER_LOCAL
        store = request.app.state.host_store.harness_identities
        state = await asyncio.to_thread(store.read, owner)
        values = body.defaults.sparse(general=body.agent_id is None)
        selected = concrete(values)
        previous = state.new_chats
        harness = selected.get("harness")
        if body.agent_id:
            previous = state.agents.get(body.agent_id, {})
            if values:
                agent = await validate_session_agent(
                    user_id=user,
                    agent_id=body.agent_id,
                    agent_store=agent_store,
                    conversation_store=conversation_store,
                    permission_store=permission_store,
                )
                native = await agent_harness(agent, agent_cache, None)
                harness = await agent_harness(agent, agent_cache, harness)
                require_fixed_harness(agent, native, harness)
        elif selected.get("model") and not harness:
            raise invalid("Choose a harness before choosing a model for new chats.")
        validate_choices(selected, state, harness)
        old = concrete(previous)
        check_permission(
            [old.get(key) for key in ("harness", "account", "approval")],
            [selected.get(key) for key in ("harness", "account", "approval")],
            body.confirm_broader_permissions,
        )
        saved = await asyncio.to_thread(
            store.save_defaults, owner, body.agent_id, values, expected_revision=state.revision
        )
        return response(saved)

    return router
