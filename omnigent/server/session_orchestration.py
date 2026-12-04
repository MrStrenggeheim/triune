"""Owner-authorized orchestration from private sessions using existing delivery."""

# Modified for Triune.

import asyncio
import re
from collections.abc import Awaitable, Callable
from typing import Any, Literal
from uuid import NAMESPACE_URL, uuid5

from fastapi import Request

from omnigent.db.db_models import normalize_uuid
from omnigent.entities import Conversation, ConversationItem, MessageData, NewConversationItem
from omnigent.errors import ErrorCode, OmnigentError
from omnigent.runner.identity import (
    ORCHESTRATION_SOURCE_HEADER,
    RUNNER_TUNNEL_TOKEN_HEADER,
    token_bound_runner_id,
)
from omnigent.runtime import session_stream
from omnigent.server.auth import LEVEL_OWNER
from omnigent.server.feature_flags import Feature
from omnigent.server.schemas import (
    SessionEventInput,
    SessionPeerDeliveryChangedEvent,
    SessionStartupInput,
)
from omnigent.stores.conversation_store import (
    MAX_ACTIVE_PEER_INPUTS,
    PENDING_INPUT_RESPONSE_ID,
    RETAINED_PEER_FAILURE_RESPONSE_ID,
    SCHEDULED_TASK_ORIGIN_LABEL_KEY,
    SIDE_CHAT_LABEL_KEY,
    SIDE_CHAT_SOURCE_LABEL_KEY,
    ConversationStore,
)
from omnigent.stores.orchestration_preference_store import OrchestrationPreferenceStore
from omnigent.stores.permission_store import PermissionStore
from omnigent.util.session_lifecycle import is_session_closed


def require_owned_session(
    identifier: str,
    user_id: str,
    conversations: ConversationStore,
    permissions: PermissionStore,
    *,
    private: bool = False,
) -> Conversation:
    """Resolve actual ownership and inherited sharing, without administrator bypass."""
    session_id = normalize_uuid(identifier)
    session = conversations.get_conversation(session_id) if session_id else None
    current, seen = session, set()
    while current is not None:
        if current.id in seen or len(seen) >= 32 or current.archived:
            break
        if is_session_closed(current.labels, current.title):
            break
        if private and SCHEDULED_TASK_ORIGIN_LABEL_KEY in (current.labels or {}):
            raise OmnigentError(
                "Scheduled sessions cannot send messages or launch independent sessions",
                code=ErrorCode.FORBIDDEN,
            )
        seen.add(current.id)
        if current.parent_conversation_id is not None:
            current = conversations.get_conversation(current.parent_conversation_id)
            continue
        grant = permissions.get(user_id, current.id)
        if grant is None or grant.level != LEVEL_OWNER:
            break
        if private:
            # Child access comes from the root, including public/read-only grants.
            grants, cursor = permissions.list_for_session(current.id, limit=2)
            if cursor is not None or any(g.user_id != user_id for g in grants):
                raise OmnigentError(
                    "Shared sessions cannot send messages or launch independent sessions",
                    code=ErrorCode.FORBIDDEN,
                )
            if current.labels.get(SIDE_CHAT_LABEL_KEY) == "1":
                # Side chats keep their own grants but inherit source restrictions.
                source_id = current.labels.get(SIDE_CHAT_SOURCE_LABEL_KEY)
                current = conversations.get_conversation(source_id) if source_id else None
                continue
        assert session is not None
        return session
    raise OmnigentError("Session is not owned or available", code=ErrorCode.FORBIDDEN)


def require_orchestration_source(
    request: Request,
    user_id: str | None,
    conversations: ConversationStore,
    permissions: PermissionStore | None,
    *,
    target_id: str | None = None,
) -> Conversation:
    """Check the bound runner, private sender and optional same-owner destination."""
    if not request.app.state.feature_flags.enabled(Feature.SESSION_ORCHESTRATION):
        raise OmnigentError("Session orchestration is disabled", code=ErrorCode.FORBIDDEN)
    if not user_id or permissions is None:
        raise OmnigentError("Session orchestration requires ownership", code=ErrorCode.FORBIDDEN)
    preference_store: OrchestrationPreferenceStore | None = getattr(
        request.app.state, "orchestration_preference_store", None
    )
    if preference_store is not None and not preference_store.get_enabled(user_id=user_id):
        raise OmnigentError(
            "Session orchestration is disabled for this user", code=ErrorCode.FORBIDDEN
        )
    source = require_owned_session(
        request.headers.get(ORCHESTRATION_SOURCE_HEADER, ""),
        user_id,
        conversations,
        permissions,
        private=True,
    )
    token = (request.headers.get(RUNNER_TUNNEL_TOKEN_HEADER) or "").strip()
    if not token or not source.runner_id or token_bound_runner_id(token) != source.runner_id:
        raise OmnigentError(
            "Session orchestration requires the sender's bound runner", code=ErrorCode.FORBIDDEN
        )
    if target_id is not None:
        target = require_owned_session(target_id, user_id, conversations, permissions)
        if source.id == target.id:
            raise OmnigentError("Choose another session", code=ErrorCode.INVALID_INPUT)
    return source


PEER_STOP_LABEL = "omnigent.peer_messages.stopped"


def require_peer_replay(
    source_id: str,
    target_id: str,
    user_id: str | None,
    conversations: ConversationStore,
    permissions: PermissionStore | None,
) -> Conversation:
    """Recheck saved sender and destination authority before delayed delivery."""
    if not user_id or permissions is None:
        raise OmnigentError("Peer delivery requires ownership", code=ErrorCode.FORBIDDEN)
    source = require_owned_session(source_id, user_id, conversations, permissions, private=True)
    target = require_owned_session(target_id, user_id, conversations, permissions)
    if source.labels.get(PEER_STOP_LABEL) == "1" or target.labels.get(PEER_STOP_LABEL) == "1":
        raise OmnigentError(
            "Peer delivery is stopped; human input must resume the session",
            code=ErrorCode.CONFLICT,
        )
    return source


def _peer_message_input(
    source: Conversation,
    destination_id: str,
    data: dict[str, Any],
    conversations: ConversationStore,
) -> SessionStartupInput:
    """Build provenance exclusively from the authenticated source and saved reply."""
    import time
    from uuid import uuid4

    from omnigent.entities.communication import MessageCommunication
    from omnigent.entities.conversation import MessageData

    message = data.get("message")
    if not isinstance(message, str) or not message.strip() or len(message) > 8000:
        raise OmnigentError("Provide a message of 1–8000 characters", code=ErrorCode.INVALID_INPUT)
    identifier = data.get("message_id", uuid4().hex)
    message_id = normalize_uuid(identifier) if isinstance(identifier, str) else None
    if not message_id:
        raise OmnigentError("message_id must be a UUID", code=ErrorCode.INVALID_INPUT)
    reply_id = data.get("reply_to_message_id")
    task_id = data.get("task_id")
    for value in (reply_id, task_id):
        if value is not None and (not isinstance(value, str) or not value or len(value) > 256):
            raise OmnigentError("Invalid reply/task correlation", code=ErrorCode.INVALID_INPUT)
    hop_count = 0
    if reply_id is not None:
        reply = conversations.get_item(source.id, reply_id)
        origin = (
            reply.data.communication if reply and isinstance(reply.data, MessageData) else None
        )
        if origin is None or origin.source_conversation_id != destination_id:
            raise OmnigentError(
                "Reply must address the source of a received message", code=ErrorCode.INVALID_INPUT
            )
        hop_count = origin.hop_count + 1
        if hop_count > 16:
            raise OmnigentError("Peer reply hop limit reached", code=ErrorCode.CONFLICT)
    metadata = MessageCommunication(
        kind="peer",
        message_id=message_id,
        source_conversation_id=source.id,
        source_agent_id=source.agent_id,
        source_title=None,
        destination_conversation_id=destination_id,
        sent_at=int(time.time()),
        reply_to_message_id=reply_id,
        task_id=task_id,
        delivery_state="queued",
        receipt="accepted",
        hop_count=hop_count,
    )
    return SessionStartupInput(
        type="message",
        data={
            "role": "user",
            "content": [{"type": "input_text", "text": message}],
            "stable_id": message_id,
            "communication": metadata.model_dump(),
        },
    )


def peer_acknowledgement(item: ConversationItem) -> dict[str, bool | str]:
    """Distinguish durable acceptance from a proven native transcript receipt."""
    from omnigent.stores.conversation_store import (
        PENDING_INPUT_RESPONSE_ID,
        RETAINED_STARTUP_RESPONSE_ID,
    )

    assert isinstance(item.data, MessageData) and item.data.communication is not None
    origin = item.data.communication
    state = "unknown"
    if item.response_id == RETAINED_STARTUP_RESPONSE_ID:
        assert (
            isinstance(item.data, MessageData)
            and item.data.startup_options
            and item.data.startup_options.receipt
        )
        record = item.data.startup_options.receipt
        return {
            "queued": False,
            "message_id": origin.message_id,
            "item_id": item.id,
            "delivery_state": "unknown" if record.state == "delivery_unknown" else "failed",
            "receipt": record.state,
        }
    if item.response_id == PENDING_INPUT_RESPONSE_ID:
        state = {"in_progress": "queued", "incomplete": "unknown", "failed": "failed"}.get(
            item.status, "failed"
        )
    elif item.response_id == RETAINED_PEER_FAILURE_RESPONSE_ID:
        state = "failed"
    elif origin.delivery_state == "confirmed":
        state = "confirmed"
    return {
        "queued": state in {"queued", "unknown", "confirmed"},
        "message_id": origin.message_id,
        "item_id": item.id,
        "delivery_state": state,
        "receipt": origin.receipt or "accepted",
    }


def peer_outgoing_item_id(source_id: str, message_id: str) -> str:
    return uuid5(NAMESPACE_URL, f"peer-outgoing:{source_id}:{message_id}").hex


def publish_peer_delivery_change(
    item: ConversationItem, delivery_state: Literal["failed", "unknown", "queued"]
) -> None:
    """Tell each conversation about a committed delivery change."""
    origin = item.data.communication if isinstance(item.data, MessageData) else None
    if origin is None or origin.kind != "peer" or origin.source_conversation_id is None:
        return
    for session_id in (origin.source_conversation_id, origin.destination_conversation_id):
        event = SessionPeerDeliveryChangedEvent(
            type="session.peer_delivery.changed",
            conversation_id=session_id,
            message_id=origin.message_id,
            delivery_state=delivery_state,
        )
        session_stream.publish(session_id, event.model_dump())


async def can_stream_peer_delivery_change(
    event: SessionPeerDeliveryChangedEvent,
    session_id: str,
    conversations: ConversationStore,
    can_read_destination: Callable[[str], Awaitable[bool]],
) -> bool:
    """Match the current receipt and enforce the outbox's destination read rule."""
    if event.conversation_id != session_id:
        return False
    receipt = await asyncio.to_thread(conversations.get_item, session_id, event.message_id)
    if receipt is None:
        outgoing = await asyncio.to_thread(
            conversations.get_item, session_id, peer_outgoing_item_id(session_id, event.message_id)
        )
        origin = (
            outgoing.data.communication
            if outgoing and isinstance(outgoing.data, MessageData)
            else None
        )
        if (
            origin is None
            or origin.kind != "peer"
            or origin.source_conversation_id != session_id
            or origin.message_id != event.message_id
            or not await can_read_destination(origin.destination_conversation_id)
        ):
            return False
        receipt = await asyncio.to_thread(
            conversations.get_item, origin.destination_conversation_id, event.message_id
        )
        destination_id = origin.destination_conversation_id
        source_id = session_id
    else:
        destination_id = session_id
        source_id = None
    origin = (
        receipt.data.communication if receipt and isinstance(receipt.data, MessageData) else None
    )
    if not (
        receipt is not None
        and origin is not None
        and origin.kind == "peer"
        and origin.message_id == event.message_id
        and origin.destination_conversation_id == destination_id
        and (source_id is None or origin.source_conversation_id == source_id)
    ):
        return False
    current = peer_acknowledgement(receipt)["delivery_state"]
    # A retry notification also invalidates a receipt that already progressed.
    # A newer failure has its own refresh, so discard a superseded queued edge.
    return current == event.delivery_state or (
        event.delivery_state == "queued" and current in {"unknown", "confirmed"}
    )


def correlate_native_peer_input(
    conversations: ConversationStore,
    session_id: str,
    item: NewConversationItem,
    input_id: object,
) -> NewConversationItem:
    """Resolve a bound runner's structured input identity against durable provenance."""
    import re

    from omnigent.native.communication import matches_native_child_wake_echo, peer_model_content
    from omnigent.stores.conversation_store import (
        NON_TRANSCRIPT_RESPONSE_IDS,
        PENDING_INPUT_RESPONSE_ID,
        RETAINED_STARTUP_RESPONSE_ID,
    )

    if not isinstance(input_id, str) or re.fullmatch(r"[0-9a-f]{32}", input_id) is None:
        raise OmnigentError("Invalid native input identity", code=ErrorCode.INVALID_INPUT)
    saved = conversations.get_item(session_id, input_id)
    if saved is not None and saved.response_id == RETAINED_PEER_FAILURE_RESPONSE_ID:
        raise OmnigentError("Peer input failed before submission", code=ErrorCode.CONFLICT)
    # A stopped startup no longer supplies a text/FIFO match. Only the bound
    # runner's exact input identity can confirm its previously submitted row.
    from omnigent.entities.conversation import SlashCommandData
    from omnigent.server.startup_inputs import input_content

    options = (
        saved.data.startup_options
        if saved is not None and isinstance(saved.data, (MessageData, SlashCommandData))
        else None
    )
    receipt = (
        options.receipt
        if options and saved is not None and saved.response_id == RETAINED_STARTUP_RESPONSE_ID
        else None
    )
    origin = saved.data.communication if saved and isinstance(saved.data, MessageData) else None
    if receipt is not None:
        assert saved is not None
        if receipt.state != "delivery_unknown":
            raise OmnigentError("Input was cancelled before submission", code=ErrorCode.CONFLICT)
        if origin is None:
            original_content = input_content(saved)
            if isinstance(item.data, MessageData):
                expected = [
                    block.get("text")
                    for block in original_content
                    if block.get("type") == "input_text"
                ]
                actual = [
                    block.get("text")
                    for block in item.data.content
                    if block.get("type") == "input_text"
                ]
                if (
                    item.data.role != "user"
                    or item.data.is_meta
                    or item.data.communication is not None
                    or actual != expected
                ):
                    raise OmnigentError(
                        "Startup receipt does not match its input", code=ErrorCode.CONFLICT
                    )
                data = item.data.model_copy(
                    update={
                        "content": original_content,
                        "user_authored": True,
                        "input_stable_id": input_id,
                    }
                )
            elif (
                isinstance(item.data, SlashCommandData)
                and isinstance(saved.data, SlashCommandData)
                and (item.data.name, item.data.arguments)
                == (saved.data.name, saved.data.arguments)
            ):
                data = item.data
            else:
                raise OmnigentError(
                    "Startup receipt does not match its input", code=ErrorCode.CONFLICT
                )
            return item.model_copy(
                update={
                    "stable_id": item.stable_id or saved.id,
                    "replaces_pending_id": saved.id,
                    "exact_startup_receipt": True,
                    "created_by": saved.created_by,
                    "data": data,
                }
            )
    if origin is None or origin.kind not in {"peer", "system"}:
        return item
    assert saved is not None and isinstance(saved.data, MessageData)
    text_parts = [block["text"] for block in peer_model_content(saved.data.content, origin)]
    # Codex versions may combine the input blocks before emitting the user item.
    expected_content = [
        [{"type": "input_text", "text": separator.join(text_parts)}]
        for separator in ("\n", "\n\n")
    ]
    if (
        origin.message_id != input_id
        or origin.destination_conversation_id != session_id
        or saved.data.role != "user"
        or item.type != "message"
        or not isinstance(item.data, MessageData)
        or item.data.role != "user"
        or item.data.communication is not None
        or item.data.is_meta
        or (
            item.data.content not in expected_content
            and not matches_native_child_wake_echo(saved.data.content, origin, item.data.content)
        )
        or (
            saved.response_id == PENDING_INPUT_RESPONSE_ID
            and saved.status != "incomplete"
            and receipt is None
        )
        or (
            saved.response_id not in NON_TRANSCRIPT_RESPONSE_IDS
            and origin.kind != "system"
            and (
                saved.response_id != item.response_id
                or origin.receipt != "transcript"
                or origin.delivery_state != "confirmed"
            )
        )
    ):
        raise OmnigentError(
            "Native input does not match its saved origin", code=ErrorCode.CONFLICT
        )
    return item.model_copy(
        update={
            "stable_id": saved.id,
            "replaces_pending_id": (
                saved.id if saved.response_id in NON_TRANSCRIPT_RESPONSE_IDS else None
            ),
            "exact_startup_receipt": True,
            "created_by": None,
            "data": item.data.model_copy(
                update={
                    "content": saved.data.content,
                    "communication": origin.model_copy(
                        update={"delivery_state": "confirmed", "receipt": "transcript"}
                    ),
                    "user_authored": False,
                }
            ),
        }
    )


def require_exact_peer_retry(
    existing: ConversationItem, event: SessionEventInput, user_id: str | None
) -> None:
    data = existing.data
    expected = event.data["communication"]
    if (
        not isinstance(data, MessageData)
        or (origin := data.communication) is None
        or origin.kind != "peer"
        or origin.message_id != expected["message_id"]
        or (
            existing.created_by != user_id
            and not (
                existing.created_by is None
                and origin.delivery_state == "confirmed"
                and origin.receipt == "transcript"
            )
        )
        or data.content != event.data["content"]
        or any(
            getattr(origin, key) != expected[key]
            for key in (
                "source_conversation_id",
                "destination_conversation_id",
                "reply_to_message_id",
                "task_id",
            )
        )
    ):
        raise OmnigentError(
            "message_id already names a different message", code=ErrorCode.CONFLICT
        )


async def accept_peer_message(
    request: Request,
    source: Conversation,
    target: Conversation,
    data: dict[str, Any],
    user_id: str | None,
    conversations: ConversationStore,
    permissions: PermissionStore | None,
) -> dict[str, bool | str]:
    """Use durable startup inputs as the peer outbox, with at-most-once handoff."""
    from omnigent.entities.conversation import MessageData

    await asyncio.to_thread(
        require_peer_replay, source.id, target.id, user_id, conversations, permissions
    )
    event = await asyncio.to_thread(_peer_message_input, source, target.id, data, conversations)
    agent_store = getattr(request.app.state, "agent_store", None)
    if agent_store is not None and source.agent_id:
        agent = await asyncio.to_thread(agent_store.get, source.agent_id)
        if agent is not None and agent.name:
            event.data["communication"]["source_agent_name"] = agent.name
    message_id = event.data["stable_id"]
    existing = await asyncio.to_thread(conversations.get_item, target.id, message_id)
    if existing is not None:
        require_exact_peer_retry(existing, event, user_id)
        return peer_acknowledgement(existing)
    startup = getattr(request.app.state, "startup_inputs", None)
    if startup is None:
        raise OmnigentError("Durable peer delivery unavailable", code=ErrorCode.RUNNER_UNAVAILABLE)
    # Refuse a full queue before recording the outbox; append checks under lock.
    pending = await asyncio.to_thread(conversations.list_pending_inputs, target.id)
    if sum(item.status != "failed" for item in pending) >= MAX_ACTIVE_PEER_INPUTS:
        existing = await asyncio.to_thread(conversations.get_item, target.id, message_id)
        if existing is not None:
            require_exact_peer_retry(existing, event, user_id)
            return peer_acknowledgement(existing)
        raise OmnigentError("Recipient peer queue is full", code=ErrorCode.CONFLICT)
    waiting = await startup.accepts(target, request.app)
    await asyncio.to_thread(
        require_peer_replay, source.id, target.id, user_id, conversations, permissions
    )
    from omnigent.entities.conversation import NewConversationItem

    outgoing = NewConversationItem(
        type="message",
        response_id=f"peer_{message_id}",
        stable_id=peer_outgoing_item_id(source.id, message_id),
        data=MessageData(
            role="assistant",
            agent=source.agent_id or "agent",
            content=[{"type": "output_text", "text": data["message"]}],
            communication={
                **event.data["communication"],
                "delivery_state": "unknown",
                "receipt": None,
            },
        ),
    )
    saved = await startup.enqueue(
        target.id,
        event,
        user_id=user_id,
        headers=request.headers,
        first=False,
        peer_outbox=(source.id, outgoing),
    )
    result = None
    if not saved.deduplicated and not waiting:
        result = await startup._deliver(request.app, target.id, saved)
    if target.host_id:
        startup.host_changed(request.app, target.host_id)
    current = await asyncio.to_thread(conversations.get_item, target.id, message_id)
    ack = peer_acknowledgement(current or saved)
    if result and result.get("denied") and ack["delivery_state"] == "failed":
        ack.update(result)
    if result and result.get("error") and result.get("delivery_state") == ack["delivery_state"]:
        ack["error"] = result["error"]
        ack["detail"] = result["error"]
    if ack["delivery_state"] == "failed":
        ack.setdefault("error", "Peer message could not be delivered")
    return ack


async def retry_peer_receipt(
    request: Request,
    target: Conversation,
    data: dict[str, Any],
    user_id: str | None,
    conversations: ConversationStore,
    permissions: PermissionStore | None,
) -> dict[str, bool | str]:
    """Requeue the selected receipt under its original sender's authority."""
    if not request.app.state.feature_flags.enabled(Feature.SESSION_ORCHESTRATION):
        raise OmnigentError("Session orchestration is disabled", code=ErrorCode.FORBIDDEN)
    raw_id = data.get("item_id")
    item_id = normalize_uuid(raw_id) if isinstance(raw_id, str) else None
    if item_id is None or re.fullmatch(r"[0-9a-f]{32}", item_id) is None:
        raise OmnigentError("Provide a valid peer receipt item_id", code=ErrorCode.INVALID_INPUT)
    saved = await asyncio.to_thread(conversations.get_item, target.id, item_id)
    origin = saved.data.communication if saved and isinstance(saved.data, MessageData) else None
    if (
        saved is None
        or origin is None
        or origin.kind != "peer"
        or origin.message_id != item_id
        or origin.destination_conversation_id != target.id
        or origin.source_conversation_id is None
    ):
        raise OmnigentError("Peer receipt not found", code=ErrorCode.NOT_FOUND)
    if not user_id or saved.created_by != user_id:
        raise OmnigentError(
            "Only the original sender can retry this receipt", code=ErrorCode.FORBIDDEN
        )
    await asyncio.to_thread(
        require_peer_replay,
        origin.source_conversation_id,
        target.id,
        user_id,
        conversations,
        permissions,
    )
    if saved.status != "failed" or saved.response_id not in (
        PENDING_INPUT_RESPONSE_ID,
        RETAINED_PEER_FAILURE_RESPONSE_ID,
    ):
        raise OmnigentError("Peer receipt cannot be retried", code=ErrorCode.CONFLICT)
    startup = getattr(request.app.state, "startup_inputs", None)
    if startup is None:
        raise OmnigentError("Durable peer delivery unavailable", code=ErrorCode.RUNNER_UNAVAILABLE)
    if not await startup.retry_peer(request.app, target, saved):
        raise OmnigentError(
            "Peer receipt changed, delivery was stopped, or the queue is full",
            code=ErrorCode.CONFLICT,
        )
    return {"queued": True, "item_id": item_id, "message_id": item_id, "delivery_state": "queued"}


def orchestration_message(source_id: str, message: object) -> SessionStartupInput:
    """Retain the independent-session creation input contract."""
    if not isinstance(message, str) or not message.strip() or len(message) > 8000:
        raise OmnigentError("Provide a message of 1–8000 characters", code=ErrorCode.INVALID_INPUT)
    return SessionStartupInput(
        type="message",
        data={
            "role": "user",
            "content": [
                {"type": "input_text", "text": f"[Message from session {source_id}]\n{message}"}
            ],
        },
    )


async def resolve_codex_child_turn_parent(
    child: Conversation, data: dict[str, Any], conversations: ConversationStore
) -> Conversation:
    """Validate the terminal observation and its runner binding before publishing it."""
    from omnigent.harnesses.codex_native.side_chat import is_side_chat_child
    from omnigent.server.routes._sessions.helpers import _is_codex_native_subagent

    observation = data["native_child_completion"]
    if not isinstance(observation, dict):
        raise OmnigentError("Invalid native child completion", code=ErrorCode.INVALID_INPUT)
    thread, turn = observation.get("thread_id"), observation.get("turn_id")
    active = observation.get("parent_was_active")
    parent_turn = observation.get("parent_turn_id")
    waited = observation.get("parent_waited_for_child", False)
    if (
        not isinstance(thread, str)
        or not thread
        or not isinstance(turn, str)
        or not turn.strip()
        or re.fullmatch(r"[a-zA-Z0-9_.-]{1,256}", turn) is None
        or not isinstance(active, bool)
        or not isinstance(waited, bool)
        or (
            parent_turn is not None
            and (
                not isinstance(parent_turn, str)
                or re.fullmatch(r"[a-zA-Z0-9_.-]{1,256}", parent_turn) is None
            )
        )
        or data.get("response_id") != f"codex_{turn}"
        or data.get("status") not in {"idle", "failed"}
    ):
        raise OmnigentError("Invalid native child turn identity", code=ErrorCode.INVALID_INPUT)
    if (
        not _is_codex_native_subagent(child)
        or is_side_chat_child(child.labels)
        or not child.parent_conversation_id
        or not child.runner_id
        or child.labels.get("omnigent.codex_native.subagent_thread_id") != thread
    ):
        raise OmnigentError("Native child binding mismatch", code=ErrorCode.FORBIDDEN)
    parent = await asyncio.to_thread(conversations.get_conversation, child.parent_conversation_id)
    if parent is None or parent.runner_id != child.runner_id:
        raise OmnigentError("Native parent runner binding changed", code=ErrorCode.FORBIDDEN)
    return parent


async def admit_codex_child_turn(
    app: Any,
    parent: Conversation,
    child: Conversation,
    data: dict[str, Any],
    conversations: ConversationStore,
) -> None:
    """Admit a validated completion to the parent's FIFO independently of child status."""
    import hashlib

    from omnigent.entities import ResourceEventData
    from omnigent.entities.communication import MessageCommunication, NativeChildResult
    from omnigent.native.child_metadata import child_metadata
    from omnigent.server.routes._sessions.common import _session_status_cache

    observation = data["native_child_completion"]
    thread, turn = observation["thread_id"], observation["turn_id"]
    parent_turn = observation.get("parent_turn_id")
    if parent.archived or is_session_closed(parent.labels, parent.title):
        return
    key = f"triune:codex-child-turn:{parent.id}:{child.id}:{turn}"
    occurrence = uuid5(NAMESPACE_URL, key).hex
    wake_id = uuid5(NAMESPACE_URL, key + ":wake").hex
    outcome: Literal["completed", "failed", "cancelled"] = "completed"
    if data.get("turn_outcome") == "cancelled":
        outcome = "cancelled"
    elif data["status"] == "failed" or data.get("turn_outcome") == "failed":
        outcome = "failed"
    result = data.get("failure_detail") if outcome == "failed" else None
    if not isinstance(result, str) or not result.strip():
        result = data.get("output")
    if outcome == "completed" and (not isinstance(result, str) or not result.strip()):
        from omnigent.server.routes._sessions.helpers import _latest_assistant_text_from_store

        result = await asyncio.to_thread(
            _latest_assistant_text_from_store,
            conversations,
            child.id,
            response_id=data["response_id"],
            completed_reply_only=True,
        )
    name = child_metadata(child)["agent_name"]
    text = f"{name} {outcome}."
    lookup = f"Read session {child.id}, turn {turn}, with sys_session_get_history."
    digest = None
    if isinstance(result, str) and result.strip():
        digest = hashlib.sha256(result.encode("utf-8")).hexdigest()
        if len(result) <= 2000:
            text += f"\n{result}"
        else:
            text += f"\nResult excerpt (truncated):\n{result[-2000:]}\n{lookup}"
    else:
        text += f" No result text was available. {lookup}"
    marker = NewConversationItem(
        type="resource_event",
        stable_id=occurrence,
        response_id=f"subagent_{occurrence}",
        data=ResourceEventData(
            event_type="session.subagent.completion-observed",
            resource_type="subagent_completion",
            resource_id=child.id,
            resource={"thread_id": thread, "turn_id": turn},
        ),
    )
    wake = NewConversationItem(
        type="message",
        stable_id=wake_id,
        status="in_progress",
        response_id=PENDING_INPUT_RESPONSE_ID,
        data=MessageData(
            role="user",
            content=[
                {
                    "type": "input_text",
                    "text": text,
                }
            ],
            communication=MessageCommunication(
                kind="system",
                message_id=wake_id,
                source_agent_name="System",
                source_title="Native child results available",
                source_conversation_id=child.id,
                destination_conversation_id=parent.id,
                task_id="native_child_completion",
                child_results=[
                    NativeChildResult(
                        child_id=child.id,
                        thread_id=thread,
                        turn_id=turn,
                        outcome=outcome,
                        result_sha256=digest,
                    )
                ],
                receipt="accepted",
                delivery_state="queued",
            ),
        ),
    )
    parent_response_id = f"codex_{parent_turn}" if parent_turn else None
    await asyncio.to_thread(
        conversations.admit_native_child_completion,
        parent.id,
        marker,
        wake,
        active=observation["parent_was_active"],
        parent_response_id=parent_response_id,
        waited=observation.get("parent_waited_for_child", False),
    )
    if _session_status_cache.get(parent.id, parent.live_status) not in {
        "running",
        "waiting",
    }:
        await app.state.startup_inputs.resume_framework_head(app, parent)


async def accept_framework_input(
    app: Any,
    target: Conversation,
    data: dict[str, Any],
    conversations: ConversationStore,
) -> dict[str, bool | str]:
    """Server-authorized System delivery through the existing durable input queue."""
    import asyncio
    import re

    from starlette.datastructures import Headers

    from omnigent.entities.communication import MessageCommunication

    occurrence_id = data.get("occurrence_id")
    text, label = data.get("message"), data.get("label")
    child_id = data.get("child_id")
    kind = data.get("kind")
    if (
        not isinstance(occurrence_id, str)
        or re.fullmatch(r"[0-9a-f]{32}", occurrence_id) is None
        or not isinstance(text, str)
        or not text.strip()
        or len(text) > 16000
        or not isinstance(label, str)
        or not label.strip()
        or len(label) > 256
        or not isinstance(child_id, str)
        or kind not in {"completed", "blocked", "resolved", "recovery"}
    ):
        raise OmnigentError("Invalid framework occurrence", code=ErrorCode.INVALID_INPUT)
    child = await asyncio.to_thread(conversations.get_conversation, child_id)
    if child is None or child.parent_conversation_id != target.id:
        raise OmnigentError(
            "Framework input requires the destination's child", code=ErrorCode.FORBIDDEN
        )
    origin = MessageCommunication(
        kind="system",
        message_id=occurrence_id,
        source_agent_name="System",
        source_title=label,
        destination_conversation_id=target.id,
        source_conversation_id=child.id,
        task_id=kind,
        delivery_state="queued",
        receipt="accepted",
    )
    content = [{"type": "input_text", "text": text}]
    existing = await asyncio.to_thread(conversations.get_item, target.id, occurrence_id)
    if existing is not None:
        saved_origin = (
            existing.data.communication if isinstance(existing.data, MessageData) else None
        )
        if (
            saved_origin is None
            or not isinstance(existing.data, MessageData)
            or saved_origin.kind != "system"
            or saved_origin.source_title != label
            or saved_origin.task_id != kind
            or saved_origin.source_conversation_id != child.id
            or saved_origin.destination_conversation_id != target.id
            or existing.data.content != content
        ):
            raise OmnigentError("Framework occurrence identity conflict", code=ErrorCode.CONFLICT)
        if existing.response_id == PENDING_INPUT_RESPONSE_ID and existing.status == "in_progress":
            startup = getattr(app.state, "startup_inputs", None)
            if startup is not None:
                await startup.resume_framework_head(app, target)
        return peer_acknowledgement(existing)
    startup = getattr(app.state, "startup_inputs", None)
    if startup is None:
        raise OmnigentError(
            "Durable framework delivery unavailable", code=ErrorCode.RUNNER_UNAVAILABLE
        )
    pending = await asyncio.to_thread(conversations.list_pending_inputs, target.id)
    if len(pending) >= 64:
        raise OmnigentError("Framework input queue is full", code=ErrorCode.CONFLICT)
    waiting = any(row.status != "failed" for row in pending) or await startup.accepts(target, app)
    event = SessionStartupInput(
        type="message",
        data={
            "role": "user",
            "content": content,
            "stable_id": occurrence_id,
            "communication": origin.model_dump(),
        },
    )
    saved = await startup.enqueue(target.id, event, user_id=None, headers=Headers(), first=False)
    if not waiting:
        startup.schedule_delivery(app, target.id, saved)
    if target.host_id:
        startup.host_changed(app, target.host_id)
    current = await asyncio.to_thread(conversations.get_item, target.id, occurrence_id)
    return peer_acknowledgement(current or saved)


async def confirm_framework_sdk_receipts(
    conversations: ConversationStore, session_id: str, response_id: str, input_ids: list[str]
) -> None:
    """A successful SDK turn confirms its exact, runner-correlated System inputs."""
    import asyncio

    from omnigent.server.routes._sessions.helpers import _publish_external_conversation_item

    for item_id in dict.fromkeys(input_ids[:64]):
        item = await asyncio.to_thread(conversations.get_item, session_id, item_id)
        origin = item.data.communication if item and isinstance(item.data, MessageData) else None
        if (
            origin is not None
            and origin.kind == "system"
            and origin.destination_conversation_id == session_id
        ):
            confirmed = await asyncio.to_thread(
                conversations.confirm_framework_input,
                session_id,
                item_id,
                response_id,
                receipt="model_consumed",
            )
            if confirmed is not None:
                _publish_external_conversation_item(session_id, confirmed)
