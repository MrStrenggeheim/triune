"""Own where a sent message is until its agent has read it.

A message is in exactly one place: on the shelf, in the chat waiting for the agent, or
in the conversation once the agent read it. Harness adapters only report evidence for a
stable message ID: handed over, read, or proven unread. This module alone stores what
that means and tells clients, so every harness behaves the same.

Missing evidence is not an outcome. The message keeps waiting, across turns, Stop,
reloads and restarts, until its harness names it.

SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import re
import weakref
from collections.abc import AsyncIterator, Awaitable, Callable, Collection, Iterable
from typing import Any
from uuid import uuid4

import httpx

from omnigent.db.workspace_cache import WorkspaceScopedCache
from omnigent.entities import Conversation, ConversationItem, MessageData, NewConversationItem
from omnigent.errors import ErrorCode, OmnigentError
from omnigent.native.input_diagnostics import log_input_event
from omnigent.runtime import pending_elicitations, pending_inputs, session_stream
from omnigent.server.host_transition import host_move_in_progress
from omnigent.server.message_queue_store import MessageQueueStore
from omnigent.server.schemas import SessionEventInput
from omnigent.server.session_command_receipts import DispatchRefused, SessionCommandReceipts
from omnigent.stores.conversation_store import (
    PENDING_INPUT_RESPONSE_ID,
    RETAINED_STARTUP_RESPONSE_ID,
    ConversationStore,
)

_logger = logging.getLogger(__name__)

# Rows saved by older releases can also say "unknown", which means still waiting.
_WAITING = "pending"
_UNREAD = "interrupted"
# An ended agent's last records can take a moment to reach the server.
_STOP_SETTLE_DELAYS_S = (0.0, 0.1, 0.2, 0.4, 0.8, 1.5, 2.0)


def identities(value: object) -> set[str]:
    if not isinstance(value, list):
        return set()
    return {
        entry for entry in value if isinstance(entry, str) and re.fullmatch(r"[a-f0-9]{32}", entry)
    }


def track(
    store: ConversationStore,
    session_id: str,
    stable: str,
    content: list[dict[str, Any]],
    author: str | None,
    observed_turn: str | None,
    saved: bool,
    *,
    mid_turn: bool,
    exact: bool,
    command: bool = False,
    request: dict[str, Any] | None = None,
) -> None:
    """Save a message before handing it over, so no crash can lose it.

    :param mid_turn: The agent was working when the message was sent.
    :param exact: The harness names every message it reads, so text can never settle this one.
    :param command: The harness runs it, so handing it over settles it.
    :param request: What the runner gets besides the content of a message that is part of
        the conversation already. Such a message can never return to the shelf, so a lost
        one is sent again.
    """

    def insert(state: dict[str, Any], _: Any) -> None:
        state.setdefault("followups", {})[stable] = {
            "content": content,
            "author": author,
            "observed": observed_turn,
            "saved": saved,
            "mid_turn": mid_turn,
            "exact": exact,
            "command": command,
            "request": request,
            "state": _WAITING,
        }

    MessageQueueStore(store).mutate(session_id, "track_message", insert)


def unread_messages(
    state: dict[str, Any], session_id: str, author: str | None
) -> list[dict[str, Any]]:
    """Return the shelf rows for messages proven unread."""
    return [
        {
            "queueId": "interrupted_" + stable,
            "stableId": stable,
            "pendingId": pending_inputs.make_pending_id(session_id, stable),
            "author": author,
            "text": "\n".join(b["text"] for b in row["content"] if b.get("type") == "input_text"),
            "event": {
                "type": "message",
                "data": {"role": "user", "stable_id": stable, "content": row["content"]},
            },
            "interrupted": True,
            "requiresRetry": True,
            "dispatching": False,
            "serverState": "accepted",
        }
        for stable, row in state.get("followups", {}).items()
        if row["state"] == _UNREAD and row["author"] == author
    ]


def left_shelf(state: dict[str, Any], message: dict[str, Any]) -> bool:
    """Whether a queued message is in the chat: someone sent it, or the agent was given it."""
    return not (message.get("error") or message.get("command")) and (
        bool(message.get("selected")) or message["stableId"] in state.get("followups", {})
    )


def return_unsent(state: dict[str, Any]) -> None:
    """Put messages back on the shelf that someone sent but the agent was not given yet."""
    for message in state["messages"]:
        if message["stableId"] not in state.get("followups", {}):
            message.pop("selected", None)


async def send_once(
    store: ConversationStore,
    session_id: str,
    actor: str | None,
    stable: str,
    event: SessionEventInput,
    dispatch: Callable[[], Awaitable[dict[str, Any]]],
) -> dict[str, Any]:
    """Hand a message over exactly once, however often its sender asks.

    :param dispatch: Tracks the message, then hands it to the harness.
    :raises DispatchRefused: When it definitely was not handed over.
    """
    receipts = SessionCommandReceipts(store.storage_location)
    attempted = False

    async def attempt() -> dict[str, Any]:
        nonlocal attempted
        attempted = True
        return await dispatch()

    while True:
        try:
            return await receipts.execute(
                session_id, actor, stable, event, attempt, runner_input=True
            )
        except OmnigentError as exc:
            if exc.code != ErrorCode.COMMAND_OUTCOME_UNKNOWN:
                raise
            # An attempt ended without an answer. The saved message tells what became
            # of it, so nobody has to check or resend anything.
            state = await asyncio.to_thread(MessageQueueStore(store).read, session_id)
            row = state.get("followups", {}).get(stable)
            if row is not None or stable in state.get("recalls", {}):
                return {
                    "queued": True,
                    "pending_id": pending_inputs.make_pending_id(session_id, stable),
                    **({"item_id": stable} if row and row.get("request") else {}),
                }
            # It was never handed over, so sending it again cannot repeat it.
            await asyncio.to_thread(receipts.release_input, session_id, stable)
            if attempted:
                raise DispatchRefused(
                    "The message was not sent. Try again.", code=ErrorCode.INTERNAL_ERROR
                ) from exc


def _publish(
    session_id: str, stable: str, response_id: str | None, state: str, author: str | None
) -> None:
    session_stream.publish(
        session_id,
        {
            "_author": author,
            "type": "session.input.resolved",
            "pending_id": pending_inputs.make_pending_id(session_id, stable),
            "input_stable_id": stable,
            "response_id": response_id,
            "delivery_state": state,
        },
    )


async def announce(
    store: ConversationStore, session_id: str, stable: str, publish: Callable[[bool], None]
) -> None:
    """Show a message in the conversation, as waiting unless the agent was quicker."""

    async def apply() -> None:
        state = await asyncio.to_thread(MessageQueueStore(store).read, session_id)
        publish(stable in state.get("followups", {}))

    await _in_order_with_reads(session_id, apply)


async def end_turn(
    store: ConversationStore,
    session_id: str,
    response_id: str,
    *,
    accepted: set[str],
    unread_ids: set[str],
) -> None:
    """Apply what a harness knows about its messages when a turn ends.

    :param accepted: Messages this turn took. Acceptance does not prove reading.
    :param unread_ids: Accepted messages the finished turn proves it never read.
    """

    def accept(state: dict[str, Any], _: Any) -> list[str]:
        rows = state.get("followups", {})
        for stable in accepted & rows.keys():
            if rows[stable].get("turn") is None:
                rows[stable]["turn"] = response_id
        return [stable for stable, row in rows.items() if row.get("observed") == response_id]

    async def apply() -> None:
        observed = await asyncio.to_thread(
            MessageQueueStore(store).mutate, session_id, "end_turn", accept, create=False
        )
        for stable in accepted:
            pending_inputs.mark_lifecycle(
                session_id,
                stable,
                stage="native_turn_accepted",
                lifecycle_response_id=response_id,
            )
        await unread(store, session_id, accepted & unread_ids, response_id)
        # The rest keep waiting, but no longer announce a prompt that is about to start.
        pending_inputs.mark_interrupted(
            session_id,
            [pending_inputs.make_pending_id(session_id, stable) for stable in observed or []],
        )

    await _in_order_with_reads(session_id, apply)


async def _in_order_with_reads(session_id: str, write: Callable[[], Awaitable[None]]) -> None:
    """Never let a message be read and returned to the shelf at the same time."""
    from omnigent.server.routes._sessions.orchestration import _persist_native_mirror

    await _persist_native_mirror(session_id, write)


# One lock per message while it is being sent. Nobody can judge those messages yet.
_sends: WorkspaceScopedCache[str, asyncio.Lock] = WorkspaceScopedCache(weakref.WeakValueDictionary)


@contextlib.asynccontextmanager
async def sending(stable: str | None) -> AsyncIterator[None]:
    """Let a repeated request for the same message wait for the outcome of the first."""
    lock = _sends.setdefault(stable, asyncio.Lock()) if stable else contextlib.nullcontext()
    async with lock:
        yield


def _being_sent(stable: str) -> bool:
    lock = _sends.get(stable)
    return lock is not None and lock.locked()


def _can_replay(conversation: Conversation, state: dict[str, Any]) -> bool:
    """Even an optional question holds automatic replay, which can start a new turn.

    The user can still send a new message or answer the question directly.
    """
    from omnigent.server.routes._sessions.common import _session_status_cache
    from omnigent.server.session_harness_accounts import account_switches

    session_id = conversation.id
    return not (
        host_move_in_progress(session_id)
        or account_switches.get(session_id)
        or (conversation.workspace_transition or {}).get("blocked")
        or conversation.live_status == "waiting"
        or _session_status_cache.get(session_id) == "waiting"
        or conversation.pending_elicitation_count
        or pending_elicitations.count_for(session_id)
        or any(not entry.get("resolved") for entry in state.get("claude_questions", {}).values())
    )


async def reconcile(
    store: ConversationStore,
    session_id: str,
    connect: Callable[[], Awaitable[httpx.AsyncClient | None]],
    *,
    generation: int | None = None,
    runner_id: str | None = None,
) -> None:
    """Ask the session's machine what became of the messages that still wait.

    Covers everything that can settle or lose one without a word: a lost answer to the
    handover, a lost receipt, a restarted runner and an agent process that ended. A machine
    that cannot tell, or runs an older release, names none and they keep waiting.
    """
    if host_move_in_progress(session_id):
        return
    state = await asyncio.to_thread(MessageQueueStore(store).read, session_id)
    if not any(row["state"] != _UNREAD for row in state.get("followups", {}).values()):
        return
    # A connector can itself finish recovery. Never await it under the session lock.
    client = await connect()
    if client is None:
        return
    # Host sweeps and Stop can overlap initialization. A configured chat must
    # wait for proof that its runner accepted the saved provider settings.
    from omnigent.server.runner_session_init import RunnerSessionInitializer

    initializer = RunnerSessionInitializer.for_store(store)
    if generation is None and initializer is not None:
        conversation = await asyncio.to_thread(store.get_conversation, session_id)
        if conversation is None:
            return
        runner_id = conversation.runner_id
        generation = initializer.generation_for(runner_id, client)
        if conversation.inference_snapshot is not None and not initializer.is_initialized(
            conversation, client
        ):
            return
    # Serialize the probe and replay, pinning the generation chosen before waiting.
    async with sending(f"reconcile:{session_id}"):
        await _reconcile(store, session_id, client, generation, runner_id)


async def _reconcile(
    store: ConversationStore,
    session_id: str,
    client: httpx.AsyncClient,
    generation: int | None,
    runner_id: str | None,
) -> None:
    from omnigent.server.runner_session_init import RunnerSessionInitializer

    queue = MessageQueueStore(store)
    state = await asyncio.to_thread(queue.read, session_id)
    rows = state.get("followups", {})
    waiting = [
        stable
        for stable, row in rows.items()
        if row["state"] != _UNREAD and not _being_sent(stable)
    ]
    if not waiting or host_move_in_progress(session_id):
        return
    initializer = RunnerSessionInitializer.for_store(store)
    if generation is not None and initializer is not None:
        if initializer.generation_for(runner_id, client) != generation:
            return
    # A cached runner client follows reconnects. Keep both the evidence and any
    # resulting replay on the tunnel that accepted initialization.
    extensions = {"runner_tunnel_generation": generation} if generation is not None else None
    try:
        response = await client.post(
            f"/v1/sessions/{session_id}/inputs/unread",
            json={
                "input_stable_ids": [s for s in waiting if not rows[s].get("request")],
                "conversation_input_ids": [s for s in waiting if rows[s].get("request")],
            },
            timeout=10.0,
            extensions=extensions,
        )
        if host_move_in_progress(session_id):
            return
        if generation is not None and initializer is not None:
            current = await asyncio.to_thread(store.get_runner_liveness, session_id)
            if current is None or current[0] != runner_id:
                return
            initializer.require_generation(current[0], client, generation)
        answer = response.json() if response.status_code == 200 else None
        if not isinstance(answer, dict):
            return
        lost = identities(answer.get("input_stable_ids")) & set(waiting)
        seen = identities(answer.get("read_input_ids")) & set(waiting)
        for stable in waiting:
            if rows[stable].get("request") and rows[stable]["saved"]:
                await _add_to_conversation(store, session_id, stable)

        async def settle() -> None:
            await read(store, session_id, seen, None)
            await unread(store, session_id, lost)

        if lost or seen:
            await _in_order_with_reads(session_id, settle)
        for stable in waiting:
            if rows[stable].get("command") and stable not in lost:
                await forget(store, session_id, stable)
        missing = identities(answer.get("missing_input_ids"))
        again = [s for s in waiting if s in missing and rows[s].get("request")]
        for stable in again:
            # A question, a late read or a new binding can arrive during any network await.
            conversation = await asyncio.to_thread(store.get_conversation, session_id)
            if conversation is None or (
                runner_id is not None and conversation.runner_id != runner_id
            ):
                return
            latest = await asyncio.to_thread(queue.read, session_id)
            if not _can_replay(conversation, latest):
                return
            remaining = latest.get("followups", {})
            row = remaining.get(stable)
            if not row or not row.get("request") or row["state"] == _UNREAD or _being_sent(stable):
                continue
            if generation is not None and initializer is not None:
                initializer.require_generation(conversation.runner_id, client, generation)
            # The runner drops a repeat it already has, whichever request comes first.
            resent = await client.post(
                f"/v1/sessions/{session_id}/events",
                json={
                    **row["request"],
                    "content": row["content"],
                    "resent_input_ids": [s for s in again if s in remaining],
                },
                timeout=30.0,
                extensions=extensions,
            )
            if resent.status_code >= 400:
                _logger.warning(
                    "The runner refused a waiting message (HTTP %s); it is sent again later",
                    resent.status_code,
                    extra={"session_id": session_id},
                )
                break
    except (httpx.HTTPError, ConnectionError, ValueError):
        _logger.warning(
            "Could not ask the runner about waiting messages",
            exc_info=True,
            extra={"session_id": session_id},
        )


async def settle_stopped(
    store: ConversationStore,
    session_id: str,
    connect: Callable[[], Awaitable[httpx.AsyncClient | None]],
) -> None:
    """Return what a stopped agent never read, while its runner can still tell.

    Stopping a session usually ends the runner too. A message it could not judge in time
    keeps waiting in the chat until the session's next runner answers.
    """
    for delay in _STOP_SETTLE_DELAYS_S:
        await asyncio.sleep(delay)
        state = await asyncio.to_thread(MessageQueueStore(store).read, session_id)
        # A message in the conversation stays there, and the agent's next turn has it.
        if not any(
            row["state"] != _UNREAD and not row.get("request")
            for row in state.get("followups", {}).values()
        ):
            return
        await reconcile(store, session_id, connect)


async def _add_to_conversation(store: ConversationStore, session_id: str, stable: str) -> None:
    """Finish the handover of a startup message that was cut off before it got this far."""
    from omnigent.server.routes._sessions.helpers import _publish_input_consumed

    saved = await asyncio.to_thread(store.get_item, session_id, stable)
    if (
        saved is None
        or saved.response_id not in (PENDING_INPUT_RESPONSE_ID, RETAINED_STARTUP_RESPONSE_ID)
        or not isinstance(saved.data, MessageData)
    ):
        return
    [item] = await asyncio.to_thread(
        store.append,
        session_id,
        [
            NewConversationItem(
                type=saved.type,
                response_id=f"turn_{uuid4().hex}",
                data=saved.data.model_copy(update={"startup_options": None}),
                created_by=saved.created_by,
                stable_id=stable,
                replaces_pending_id=stable,
                exact_startup_receipt=True,
            )
        ],
    )
    _publish_input_consumed(
        session_id,
        item,
        cleared_pending_id=pending_inputs.make_pending_id(session_id, stable),
        awaiting_agent=True,
    )


async def follow_compaction(store: ConversationStore, session_id: str) -> None:
    """Place messages the agent has not read yet behind a new compaction marker.

    A rebuilt chat starts from that marker, which knows nothing of them. Messages outside
    the conversation join it behind the marker anyway, once the agent reads them.
    """
    state = await asyncio.to_thread(MessageQueueStore(store).read, session_id)
    waiting = [stable for stable, row in state.get("followups", {}).items() if row.get("request")]
    if waiting:
        await asyncio.to_thread(store.move_items_to_end, session_id, waiting)


async def unread(
    store: ConversationStore,
    session_id: str,
    stables: set[str],
    response_id: str | None = None,
) -> set[str]:
    """Return messages to the shelf once their harness proved the agent never read them.

    :param response_id: Limit the proof to messages this turn accepted.
    :returns: The messages that moved.
    """
    if not stables:
        return set()

    def update(state: dict[str, Any], _: Any) -> dict[str, dict[str, Any]]:
        moved = {}
        for stable, row in state.get("followups", {}).items():
            if (
                stable not in stables
                or row["state"] == _UNREAD
                or row.get("request")
                or (response_id is not None and row.get("turn") != response_id)
            ):
                continue
            row["state"] = _UNREAD
            moved[stable] = row
            _end_shelf_send(state, stable)
        return moved

    moved = await asyncio.to_thread(
        MessageQueueStore(store).mutate, session_id, "return_messages", update, create=False
    )
    for stable, row in (moved or {}).items():
        entry = pending_inputs.resolve(
            session_id, pending_inputs.make_pending_id(session_id, stable)
        )
        log_input_event(
            _logger,
            "native_input_settled",
            session_id=session_id,
            attributes=pending_inputs.delivery_attributes(entry)
            if entry is not None
            else {"input_stable_id": stable},
            outcome="proven_unread",
        )
        if row["saved"]:
            await discard_saved_input(store, session_id, stable)
        _publish(session_id, stable, response_id, _UNREAD, row["author"])
    return set(moved or {})


def _end_shelf_send(state: dict[str, Any], stable: str) -> None:
    """Free the shelf when the message it was sending has gone elsewhere."""
    if state.get("inflight") == stable:
        state["messages"] = [m for m in state["messages"] if m["stableId"] != stable]
        state["inflight"] = None
        state.pop("selected_turn", None)
        return_unsent(state)


async def discard_saved_input(
    store: ConversationStore, session_id: str, stable: str, *, expected: str = "incomplete"
) -> None:
    """Remove the copy that restarts would otherwise deliver again."""
    if await asyncio.to_thread(
        store.transition_pending_input, session_id, stable, expected=expected, status=None
    ):
        session_stream.publish(
            session_id,
            {"type": "session.startup_inputs.changed", "conversation_id": session_id},
        )


async def restore(store: ConversationStore, session_id: str, named: str | None = None) -> set[str]:
    """Put waiting messages this process forgot back into receipt matching, oldest first.

    :param named: A message its harness just named. It counts as read even if it had been
        returned to the shelf, so its files and author are needed too.
    :returns: Every message still waiting.
    """
    state = await asyncio.to_thread(MessageQueueStore(store).read, session_id)
    rows = {
        stable: row
        for stable, row in state.get("followups", {}).items()
        if (row["state"] != _UNREAD or stable == named) and not row.get("request")
    }
    for stable, row in reversed(rows.items()):
        if pending_inputs.pending_id_for_stable_id(session_id, stable) is not None:
            continue
        pending_inputs.restore(
            session_id,
            pending_inputs.DrainedInput(
                pending_id=pending_inputs.make_pending_id(session_id, stable),
                content=row["content"],
                created_by=row["author"],
                stable_id=stable,
                sent_mid_turn=row.get("mid_turn", True),
                exact_receipt_only=row.get("exact", True),
                # Handed over earlier, so it does not announce a prompt that is about to start.
                interrupted=True,
            ),
        )
    return set(rows)


async def read(
    store: ConversationStore,
    session_id: str,
    stables: Iterable[str],
    response_id: str | None,
    *,
    silent: Collection[str | None] = (),
) -> None:
    """Settle messages the agent read, including one a late receipt finds on the shelf.

    :param silent: Messages whose own conversation item tells clients they were read.
    """
    named = dict.fromkeys(stables)
    if not named:
        return

    def remove(state: dict[str, Any], _: Any) -> dict[str, dict[str, Any]]:
        rows = state.get("followups", {})
        return {stable: rows.pop(stable) for stable in [*rows] if stable in named}

    rows = (
        await asyncio.to_thread(
            MessageQueueStore(store).mutate, session_id, "read_messages", remove, create=False
        )
        or {}
    )
    for stable in {**rows, **named}:
        row = rows.get(stable)
        drained = pending_inputs.resolve(
            session_id, pending_inputs.make_pending_id(session_id, stable)
        )
        if stable not in silent and (row or drained):
            author = row["author"] if row else drained.created_by if drained else None
            # Everyone in the session sees a message that is part of the conversation.
            private = not (row and row.get("request"))
            _publish(session_id, stable, response_id, "consumed", author if private else None)


async def reported_read(store: ConversationStore, session_id: str, stables: set[str]) -> None:
    """Settle messages a harness names on its own, without a conversation item of theirs."""

    async def apply() -> None:
        await read(store, session_id, stables, None)

    await _in_order_with_reads(session_id, apply)


async def follow_agent(
    store: ConversationStore, source: str, target: str, stables: set[str]
) -> None:
    """Take waiting messages along when their agent continues in another session.

    That session's conversation receives them from now on, so it also proves them read.
    """
    if not stables:
        return
    queue = MessageQueueStore(store)
    state = await asyncio.to_thread(queue.read, source)
    rows = {
        stable: row
        for stable, row in state.get("followups", {}).items()
        if stable in stables and row["state"] != _UNREAD
    }

    def adopt(state: dict[str, Any], _: Any) -> None:
        for stable, row in rows.items():
            state.setdefault("followups", {})[stable] = {**row, "saved": False}

    def release(state: dict[str, Any], _: Any) -> None:
        for stable in rows:
            state.get("followups", {}).pop(stable, None)
            _end_shelf_send(state, stable)

    async def apply() -> None:
        # Saved in both for a moment, so an interruption cannot lose one.
        await asyncio.to_thread(queue.mutate, target, "adopt_messages", adopt)
        await asyncio.to_thread(queue.mutate, source, "release_messages", release, create=False)
        for stable, row in rows.items():
            pending_inputs.resolve(source, pending_inputs.make_pending_id(source, stable))
            if row["saved"]:
                await discard_saved_input(store, source, stable)

    if rows:
        await _in_order_with_reads(source, apply)
        await restore(store, target)


async def forget(store: ConversationStore, session_id: str, stable: str) -> bool:
    """Stop tracking a message that its handover settled or its sender still holds.

    :returns: Whether it was still waiting.
    """

    def remove(state: dict[str, Any], _: Any) -> bool:
        row = state.get("followups", {}).get(stable)
        # A late refusal cannot revoke a turn's acceptance or take a row off the shelf.
        if row is None or row["state"] == _UNREAD or row.get("turn"):
            return False
        del state["followups"][stable]
        return True

    return bool(
        await asyncio.to_thread(
            MessageQueueStore(store).mutate, session_id, "forget_message", remove, create=False
        )
    )


def project_waiting(
    session_id: str,
    pending: list[dict[str, Any]],
    state: dict[str, Any],
    viewer: str | None,
    *,
    items: Collection[ConversationItem] = (),
    saved_pending: Collection[str] = (),
) -> list[dict[str, Any]]:
    """Return every waiting message for a snapshot, oldest first."""
    from omnigent.server.routes._auth_helpers import attribution_user

    known = {item["pending_id"]: item for item in pending}
    for message in state.get("messages", []):
        pending_id = pending_inputs.make_pending_id(session_id, message["stableId"])
        author = attribution_user(message["author"])
        if author != viewer and pending_id in saved_pending:
            known.pop(pending_id, None)
        elif author == viewer and left_shelf(state, message) and pending_id not in known:
            known[pending_id] = {
                "pending_id": pending_id,
                "item_id": message["stableId"],
                "content": message["event"]["data"]["content"],
                "sent_mid_turn": True,
                **({"created_by": author} if author else {}),
            }
    forgotten: dict[str, dict[str, Any]] = {}
    for stable, row in state.get("followups", {}).items():
        pending_id = pending_inputs.make_pending_id(session_id, stable)
        mid_turn = row.get("mid_turn", True)
        # A follow-up stays private to its author until the conversation has it.
        in_conversation = bool(row.get("request")) and pending_id not in saved_pending
        hidden = (
            (mid_turn or pending_id in saved_pending)
            and row["author"] != viewer
            and not in_conversation
        )
        if row["state"] == _UNREAD or hidden:
            known.pop(pending_id, None)
        elif pending_id in known and in_conversation:
            known[pending_id] = {**known[pending_id], "in_conversation": True}
        elif pending_id not in known:
            forgotten[pending_id] = {
                "pending_id": pending_id,
                "item_id": stable,
                "content": row["content"],
                **({"in_conversation": True} if in_conversation else {}),
                **({"sent_mid_turn": True} if mid_turn else {}),
                **({"created_by": row["author"]} if row["author"] else {}),
            }
    candidates = [*forgotten.values(), *known.values()]
    if not candidates or not items:
        return candidates
    # A committed echo can precede retirement of its queue row. Only an SDK
    # message still awaiting a read receipt belongs in both places.
    committed = {
        key
        for item in items
        if isinstance(item.data, MessageData) and item.data.role == "user"
        for key in (item.id, item.data.input_stable_id, item.data.settled_input_id)
        if key
    }
    return [
        entry
        for entry in candidates
        if entry.get("in_conversation")
        or (entry.get("item_id") not in committed and entry["pending_id"] not in committed)
    ]
