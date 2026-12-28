"""Authorized durable follow-up queue operations.

SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""

from __future__ import annotations

import asyncio
from typing import Any, Literal

from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import BaseModel, ConfigDict, Field

from omnigent.cli_auth import OMNIGENT_SLICE_KEY_HEADER
from omnigent.runtime import pending_inputs, session_stream
from omnigent.server.auth import LEVEL_EDIT, LEVEL_READ
from omnigent.server.host_transition import require_host_ready
from omnigent.server.managed_hosts import REQUESTED_HOST_ID_LABEL_KEY
from omnigent.server.message_delivery import left_shelf, unread_messages
from omnigent.server.message_queue import DurableMessageQueue, execution_scope
from omnigent.server.queue_attachments import require_queue_file_visible
from omnigent.server.routes._auth_helpers import (
    _require_access_and_level_sync,
    attribution_user,
    require_access_and_level,
    require_user,
)
from omnigent.server.schemas import SessionEventInput
from omnigent.server.session_harness_accounts import require_harness_account_idle_transition


class QueuedInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    command: Literal["compact"] | None = None
    queueId: str = Field(min_length=1, max_length=128)
    stableId: str = Field(pattern=r"^[0-9a-f]{32}$")
    text: str = Field(max_length=1_000_000)
    replyDraft: dict[str, Any] | None = None
    fileMetadata: list[dict[str, Any]] | None = None
    event: SessionEventInput
    hostId: str | None = None
    workspaceRoot: str | None = None
    workspaceRevision: str | None = None
    agentId: str | None = None
    requiresRetry: bool = False


class MoveInput(BaseModel):
    beforeQueueId: str | None = None


def create_message_queue_router(
    queue: DurableMessageQueue,
    *,
    auth_provider: Any,
    permission_store: Any,
    file_store: Any,
) -> APIRouter:
    router = APIRouter(prefix="/sessions/{session_id}/queued-messages")
    conversations = queue.startup.conversations

    async def authorize(user: str | None, session_id: str, level: int = LEVEL_EDIT) -> Any:
        return await require_access_and_level(
            user, session_id, level, permission_store, conversations, use_cache=level == LEVEL_READ
        )

    queue.authorize = authorize

    async def actor(request: Request, session_id: str, level: int = LEVEL_EDIT) -> str | None:
        user = require_user(request, auth_provider)
        await authorize(user, session_id, level)
        return user

    async def response(session_id: str, user: str | None) -> dict[str, Any]:
        state = await asyncio.to_thread(queue.store.read, session_id)
        return {
            "recovered": unread_messages(state, session_id, attribution_user(user)),
            "data": [
                {
                    **{k: v for k, v in item.items() if k not in {"headers", "scope", "selected"}},
                    "serverState": "accepted",
                    "deliveryError": item.get("error"),
                    "requiresRetry": bool(item.get("error")),
                    # Clients show these in the chat instead of on the shelf.
                    "dispatching": left_shelf(state, item),
                    "pendingId": pending_inputs.make_pending_id(session_id, item["stableId"]),
                }
                for item in [*state.get("suspended", []), *state["messages"]]
                if item["author"] == user
            ],
        }

    @router.get("")
    async def list_queue(request: Request, session_id: str) -> dict[str, Any]:
        user = await actor(request, session_id, LEVEL_READ)
        await queue.recover(request.app, session_id)
        return await response(session_id, user)

    async def entry(
        request: Request, session_id: str, body: QueuedInput, author: str | None
    ) -> dict[str, Any]:
        from omnigent.server.routes._sessions.orchestration import _require_queue_binding
        from omnigent.server.workspace_transition import require_workspace_ready

        event = body.event
        bindings = request.headers.getlist("X-Triune-Expected-Queue-Binding")
        hosts = request.headers.getlist("X-Triune-Expected-Host-Id")
        if (
            len(bindings) > 1
            or len(hosts) > 1
            or event.data.keys()
            & {"agent_id", "harness", "harness_override", "harness_account_id"}
        ):
            raise HTTPException(409, "Chat target changed. Review before sending.")
        conv = await asyncio.to_thread(conversations.get_conversation, session_id)
        if conv is None:
            raise HTTPException(404, "Chat no longer exists")
        _require_queue_binding(conv, author, bindings[0] if bindings else None)
        require_workspace_ready(session_id, conv)
        if not hosts and conv.host_id and not conv.parent_conversation_id:
            hosts = request.headers.getlist(OMNIGENT_SLICE_KEY_HEADER)
            hosts.extend(request.headers.getlist("X-Databricks-Triune-Slice-Key"))
        bound_host = conv.host_id or conv.labels.get(REQUESTED_HOST_ID_LABEL_KEY)
        scope = execution_scope(conv)
        if (
            any(host != bound_host for host in hosts)
            or event.data.get("expected_host_id", conv.host_id) != conv.host_id
            or event.data.get("expected_runner_id", conv.runner_id) != conv.runner_id
            or (body.hostId is not None and body.hostId != bound_host)
            or (body.workspaceRoot is not None and body.workspaceRoot != scope["workspace"])
            or (
                body.workspaceRevision is not None
                and body.workspaceRevision != scope["workspace_revision"]
            )
            or (body.agentId is not None and body.agentId != scope["agent_id"])
        ):
            raise HTTPException(409, "Chat binding changed. Refresh before sending.")
        if body.queueId.startswith("interrupted_"):
            raise HTTPException(409, "Reserved recovery identity")
        if (
            event.type != "message"
            or event.data.get("role") != "user"
            or event.created_by is not None
        ):
            raise HTTPException(400, "Only user messages can be queued")
        if any(
            event.data.get(key) is not None
            for key in ("communication", "origin", "input_stable_id", "settled_input_id")
        ):
            raise HTTPException(400, "Queue messages cannot claim another input origin")
        if event.data.get("stable_id") != body.stableId:
            raise HTTPException(400, "Queue identity must match the input identity")
        content = event.data.get("content")
        if not isinstance(content, list) or not content:
            raise HTTPException(400, "Queue a message or attachment")
        text: list[str] = []
        for block in content:
            if not isinstance(block, dict) or block.get("type") not in {
                "input_text",
                "input_file",
                "input_image",
            }:
                raise HTTPException(400, "Unsupported queued content")
            if block["type"] == "input_text":
                if not isinstance(block.get("text"), str):
                    raise HTTPException(400, "Invalid queued text")
                text.append(block["text"])
            else:
                file_id = block.get("file_id")
                stored = (
                    await asyncio.to_thread(file_store.get, file_id, session_id)
                    if isinstance(file_id, str)
                    else None
                )
                if stored is not None:
                    require_queue_file_visible(stored, author)
                if stored is None or stored.session_id != session_id:
                    raise HTTPException(
                        400, "Upload every attachment to this chat before queueing"
                    )
        if body.command and (
            body.text.strip() != "/compact"
            or any(block["type"] != "input_text" for block in content)
        ):
            raise HTTPException(400, "Queued compact must contain only /compact")
        if "\n".join(text) != body.text:
            raise HTTPException(400, "Queue preview must match the full message text")
        error = "Review and retry this saved draft." if body.requiresRetry else None
        return {
            **body.model_dump(exclude={"event", "requiresRetry"}),
            "event": event.model_dump(),
            "author": author,
            "scope": scope,
            "headers": {
                "x-omnigent-background-session-titles": request.headers.get(
                    "x-omnigent-background-session-titles", "off"
                )
            },
            "error": error,
        }

    @router.post("", status_code=201)
    async def enqueue(request: Request, session_id: str, body: QueuedInput) -> dict[str, Any]:
        from omnigent.server.routes._sessions.orchestration import _mark_dispatch_in_flight

        require_host_ready(session_id)
        with _mark_dispatch_in_flight(session_id):
            user = await actor(request, session_id)
            saved = await entry(request, session_id, body, user)

            def accept(_session: Any, _conv: Any) -> dict[str, Any]:
                # Another replica can switch the target while file or permission checks run.
                from omnigent.server.workspace_transition import require_workspace_ready

                access = _require_access_and_level_sync(
                    user, session_id, LEVEL_EDIT, permission_store, conversations, use_cache=False
                )
                current = access.conversation or conversations.get_conversation(session_id)
                require_workspace_ready(session_id, current)
                if current is None or execution_scope(current) != saved["scope"]:
                    raise HTTPException(409, "Chat target changed. Review before sending.")
                return saved

            try:
                await queue.enqueue(request.app, session_id, accept)
            except ValueError as exc:
                raise HTTPException(409, str(exc)) from exc
        return await response(session_id, user)

    async def mutate(
        request: Request,
        session_id: str,
        queue_id: str,
        action: str,
        before: str | None = None,
        replacement: dict[str, Any] | None = None,
        recall_id: str | None = None,
    ) -> dict[str, Any]:
        user = await actor(request, session_id)
        current = (
            await asyncio.to_thread(conversations.get_conversation, session_id)
            if action == "send"
            else None
        )

        def change(state: dict[str, Any], session: Any) -> str | None:
            if queue_id.startswith("interrupted_"):
                stable = queue_id.removeprefix("interrupted_")
                row = state.get("followups", {}).get(stable)
                receipt = [attribution_user(user), recall_id]
                if (
                    recall_id
                    and action == "delete"
                    and row is None
                    and state.get("recalls", {}).get(stable) == receipt
                ):
                    return None
                if action != "delete" or not row or row["state"] != "interrupted":
                    raise HTTPException(409, "Interrupted message unavailable")
                if row["author"] != attribution_user(user):
                    raise HTTPException(403, "Only the original author can remove this message")
                state.setdefault("recalls", {})[stable] = receipt
                del state["followups"][stable]
                return None
            suspended = state.get("suspended", [])
            item = next(
                (m for m in suspended if m["author"] == user and m["queueId"] == queue_id),
                None,
            )
            if item is not None:
                if action == "delete":
                    suspended.remove(item)
                    return None
                if action not in ("send", "edit"):
                    raise HTTPException(409, "Review this saved draft before reordering it")
                require_harness_account_idle_transition(session_id)
                if action == "send" and (
                    current is None or item["scope"] != execution_scope(current)
                ):
                    raise HTTPException(
                        409, "Execution scope changed. Edit and review this saved draft."
                    )
                if len(state["messages"]) >= 100:
                    raise HTTPException(409, "Queue has reached its 100-message limit")
                stable = item["stableId"]
                if (
                    stable == state.get("inflight")
                    or stable in state.get("followups", {})
                    or stable in state.get("recalls", {})
                    or any(m["stableId"] == stable for m in state["messages"])
                    or queue.store.has_saved_input(session, session_id, [stable])
                ):
                    raise HTTPException(409, "This input has already been submitted")
                suspended.remove(item)
                state["messages"].append(item)
            else:
                item = next((m for m in state["messages"] if m["queueId"] == queue_id), None)
            if item is None:
                if action == "delete":
                    return None
                raise HTTPException(409, "Queued message already left the queue")
            if item["author"] != user:
                raise HTTPException(403, "Only the original author can change a queued message")
            receipt_id = item["stableId"] if state.get("inflight") == item["stableId"] else None
            if action == "send":
                if receipt_id is None and any(
                    m.get("error") and m["stableId"] == state.get("inflight")
                    for m in state["messages"]
                ):
                    raise HTTPException(409, "Send or discard the message that failed first")
                item["error"] = None
                item["selected"] = True
                state["messages"].remove(item)
                # The agent gets it after the messages that were sent before it.
                earlier = [
                    m
                    for m in state["messages"]
                    if receipt_id is None
                    and (m["stableId"] == state.get("inflight") or m.get("selected"))
                ]
                state["messages"].insert(len(earlier), item)
                state["selected_turn"] = state.get("turn")
            elif action == "edit":
                assert replacement is not None
                if (
                    replacement["stableId"] != item["stableId"]
                    or replacement["queueId"] != queue_id
                ):
                    raise HTTPException(409, "An edit must retain the input identity")
                item.update(replacement)
            elif action == "delete":
                state["messages"].remove(item)
            elif action == "move":
                target = next((m for m in state["messages"] if m["queueId"] == before), None)
                if before is not None and (target is None or target["author"] != user):
                    raise HTTPException(409, "Reorder target no longer exists")
                if target is item:
                    return None
                own = [
                    message
                    for message in state["messages"]
                    if message["author"] == user and message is not item
                ]
                own.insert(own.index(target) if target else len(own), item)
                ordered = iter(own)
                state["messages"] = [
                    next(ordered) if message["author"] == user else message
                    for message in state["messages"]
                ]

            if receipt_id is not None:
                state["inflight"] = None
                if action == "delete":
                    state.pop("selected_turn", None)
            return receipt_id

        if queue_id.startswith("interrupted_"):
            from omnigent.server.routes._sessions.orchestration import _persist_native_mirror

            await _persist_native_mirror(
                session_id,
                lambda: asyncio.to_thread(queue.store.change_message, session_id, action, change),
            )
        else:
            await asyncio.to_thread(queue.store.change_message, session_id, action, change)
        if action == "send":
            await queue.recover(request.app, session_id)
        elif action == "edit":
            queue.watch(request.app, session_id)
        elif action == "delete":
            await queue.retire_if_empty(request.app, session_id)
        # The author's other clients show the same shelf.
        session_stream.publish(
            session_id,
            {"type": "session.startup_inputs.changed", "conversation_id": session_id},
        )
        return await response(session_id, user)

    @router.delete("/{queue_id}")
    async def remove(
        request: Request,
        session_id: str,
        queue_id: str,
        recall_id: str | None = Query(None, pattern=r"^[a-f0-9]{32}$"),
    ) -> dict[str, Any]:
        return await mutate(request, session_id, queue_id, "delete", recall_id=recall_id)

    @router.patch("/{queue_id}")
    async def edit(
        request: Request, session_id: str, queue_id: str, body: QueuedInput
    ) -> dict[str, Any]:
        user = await actor(request, session_id)
        return await mutate(
            request,
            session_id,
            queue_id,
            "edit",
            replacement=await entry(request, session_id, body, user),
        )

    @router.post("/{queue_id}/move")
    async def move(
        request: Request, session_id: str, queue_id: str, body: MoveInput
    ) -> dict[str, Any]:
        return await mutate(request, session_id, queue_id, "move", body.beforeQueueId)

    @router.post("/{queue_id}/send")
    async def send(request: Request, session_id: str, queue_id: str) -> dict[str, Any]:
        return await mutate(request, session_id, queue_id, "send")

    return router
