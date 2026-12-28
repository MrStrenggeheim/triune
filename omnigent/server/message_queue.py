"""After-turn admission using the existing durable startup-input dispatcher.

SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Callable
from typing import Any, Literal
from uuid import uuid4

import httpx
from fastapi import HTTPException
from sqlalchemy.orm import Session
from starlette.datastructures import Headers

from omnigent.db.db_models import current_workspace_id, workspace_scope
from omnigent.entities.conversation import Conversation, ConversationItem
from omnigent.errors import ErrorCode, OmnigentError
from omnigent.release_admission import defer_during_update
from omnigent.runtime import pending_elicitations, pending_inputs, session_stream
from omnigent.server.executors import run_background
from omnigent.server.host_transition import host_move_in_progress, require_host_ready
from omnigent.server.managed_hosts import REQUESTED_HOST_ID_LABEL_KEY
from omnigent.server.message_delivery import discard_saved_input, return_unsent
from omnigent.server.message_queue_store import MessageQueueStore
from omnigent.server.schemas import SessionEventInput
from omnigent.server.session_harness_accounts import (
    require_harness_account_idle_transition,
    selected_harness_account,
)
from omnigent.server.startup_inputs import (
    ManagedStartupInputs,
    StartupDispatch,
    StartupInputContext,
    input_content,
)
from omnigent.stores.conversation_store import (
    PENDING_INPUT_RESPONSE_ID,
    RETAINED_STARTUP_RESPONSE_ID,
)

_logger = logging.getLogger(__name__)
_REVOKED = "Send permission was revoked. Review this message."
_HEARTBEAT_SECONDS = 15


def execution_scope(conv: Conversation) -> dict[str, Any]:
    account = selected_harness_account(conv.labels)
    requested = conv.labels.get(REQUESTED_HOST_ID_LABEL_KEY) if not conv.host_id else None
    return {
        "host_id": conv.host_id,
        **({"requested_host_id": requested} if requested else {}),
        **({"sub_agent_name": conv.sub_agent_name} if conv.sub_agent_name else {}),
        **({"harness_account_id": account} if account else {}),
        "agent_id": conv.agent_id,
        "workspace": conv.workspace,
        "workspace_revision": (conv.workspace_transition or {}).get("id"),
        "reasoning_effort": conv.reasoning_effort,
        **({"codex_service_tier": conv.codex_service_tier} if conv.codex_service_tier else {}),
        "model_override": conv.model_override,
        "harness_override": conv.harness_override,
    }


class DurableMessageQueue:
    def __init__(self, startup: ManagedStartupInputs) -> None:
        self.startup = startup
        self.store = MessageQueueStore(startup.conversations)
        self.authorize: Any = None
        self._observers: dict[tuple[int, str], asyncio.Task[None]] = {}
        self._status_generations: dict[tuple[int, str], object] = {}
        self._closing = False

    def begin_status(self, session_id: str) -> object:
        """Capture publication order before lifecycle forwarding can await another request."""
        generation = object()
        self._status_generations[(current_workspace_id(), session_id)] = generation
        return generation

    @staticmethod
    def has_blocking_elicitation(conv: Conversation, *, exclude: str | None = None) -> bool:
        events = pending_elicitations.snapshot_for(conv.id)
        if (conv.pending_elicitation_count or 0) > len(events):
            return True
        for event in events:
            if event.get("elicitation_id") == exclude:
                continue
            questions = event.get("params", {}).get("ask_user_question")
            if not isinstance(questions, dict) or questions.get("isBlocking") is not False:
                return True
        return False

    async def enqueue(
        self,
        app: Any,
        session_id: str,
        entry: dict[str, Any] | Callable[[Session, Conversation], dict[str, Any] | None],
        *,
        start_if_unreported: bool = False,
    ) -> None:
        from omnigent.server.routes._sessions.common import (
            _session_active_response_cache,
            _session_status_cache,
        )

        conv = await asyncio.to_thread(self.startup.conversations.get_conversation, session_id)
        if conv is None:
            raise ValueError("Chat no longer exists")

        def accept(state: dict[str, Any], session: Session) -> bool:
            require_host_ready(session_id)
            require_harness_account_idle_transition(session_id)
            message = entry(session, conv) if callable(entry) else entry
            if message is None:
                return False
            stable = message["stableId"]
            suspended = [m for m in state.get("suspended", []) if m["author"] == message["author"]]
            drafts = [*suspended, *state["messages"]]
            existing = next((m for m in drafts if m["stableId"] == stable), None)
            if existing:
                if any(
                    existing.get(k) != message.get(k)
                    for k in ("event", "author", "scope", "command")
                ):
                    raise ValueError("This input id already belongs to a different queued message")
                return False
            if self.store.confirmed_input(session, session_id, message):
                return False
            if (
                stable in state.get("followups", {})
                or stable in state.get("recalls", {})
                or any(m["queueId"] == message["queueId"] for m in drafts)
                or self.store.has_saved_input(session, session_id, [stable])
            ):
                raise ValueError("This input has already been submitted")
            if len(state["messages"]) >= 100:
                raise ValueError("Queue has reached its 100-message limit")
            if not state["messages"] and not state["inflight"]:
                # Sample under the queue lock. A status update before the first
                # insert has no queue row to update and will not be replayed.
                status = _session_status_cache.get(session_id, conv.live_status)
                turn = _session_active_response_cache.get(session_id)
                if turn and turn != state.get("turn"):
                    state["turn"] = turn
                    state["ended"] = False
                ready = status == "idle" or (status is None and start_if_unreported)
                state["ready"] = ready and not turn
            state["messages"].append(message)
            return True

        if await asyncio.to_thread(self.store.mutate, session_id, "enqueue", accept):
            session_stream.publish(
                session_id,
                {"type": "session.startup_inputs.changed", "conversation_id": session_id},
            )
        self.watch(app, session_id)
        if _session_active_response_cache.get(session_id):
            state = await asyncio.to_thread(self.store.read, session_id)
            await self._check_native_completion(app, conv, state)
        await self.recover(app, session_id)

    async def _check_native_completion(
        self, app: Any, conv: Conversation, state: dict[str, Any]
    ) -> bool:
        """Recover only a confirmed completion for the durable queue's current turn."""
        from omnigent.server.routes._sessions.common import (
            _session_active_response_cache,
            _session_status_cache,
        )
        from omnigent.server.routes._sessions.helpers import (
            _get_runner_client,
            _publish_status,
            _session_turn_retry,
        )
        from omnigent.server.routes._sessions.orchestration import _is_codex_turn_response

        turn = state.get("turn")
        if not _is_codex_turn_response(turn) or not conv.runner_id or conv.kind != "default":
            return False
        key = (current_workspace_id(), conv.id)
        active = _session_active_response_cache.get(conv.id)

        def eligible(row: dict[str, Any]) -> bool:
            return bool(
                not self._closing
                and key not in self._status_generations
                and row.get("turn") == turn
                and row["messages"]
                and not row["messages"][0].get("error")
                and not row.get("ended")
                and not row.get("ready")
                and not row.get("inflight")
                and not row.get("selected_turn")
                and not row.get("control_turn")
                and active in (None, turn)
                and _session_active_response_cache.get(conv.id) == active
                and _session_status_cache.get(conv.id, conv.live_status)
                in (None, "running", "idle")
                and _session_turn_retry(conv.id) is None
            )

        if not eligible(state) or self.has_blocking_elicitation(conv):
            return False

        try:
            async with asyncio.timeout(2):
                client = await _get_runner_client(
                    conv.id, app.state.runner_router, conversation=conv
                )
                if client is None:
                    return False
                response = await client.get(
                    f"/v1/sessions/{conv.id}/codex/interrupt-status",
                    params={"response_id": turn},
                    timeout=2.0,
                )
                if response.status_code != 200:
                    return False
                data = response.json()
                if (
                    not isinstance(data, dict)
                    or data.get("response_id") != turn
                    or data.get("turn_status") != "completed"
                ):
                    return False
                latest = await asyncio.to_thread(
                    self.startup.conversations.get_conversation, conv.id
                )
        except (httpx.HTTPError, ConnectionError, TimeoutError, ValueError):
            _logger.warning("Queued turn status unavailable for %s", conv.id, exc_info=True)
            return False
        if (
            latest is None
            or latest.runner_id != conv.runner_id
            or self.has_blocking_elicitation(latest)
            or _session_status_cache.get(conv.id, latest.live_status) in ("waiting", "failed")
        ):
            return False

        def complete(row: dict[str, Any], _: Session) -> bool:
            if not eligible(row):
                return False
            row["ended"] = row["ready"] = True
            return True

        applied = await asyncio.to_thread(
            self.store.mutate, conv.id, "native_completion", complete, create=False
        )
        if applied and active == turn and eligible(state):
            _publish_status(conv.id, "idle", response_id=turn)
        return bool(applied)

    async def _settle_receipt(
        self, session_id: str, state: dict[str, Any]
    ) -> tuple[dict[str, Any], ConversationItem | None]:
        from omnigent.server.routes._sessions.orchestration import _is_codex_turn_response

        stable = state.get("inflight")
        if not stable:
            return state, None
        item = await asyncio.to_thread(self.startup.conversations.get_item, session_id, stable)
        if item is None:
            item = await asyncio.to_thread(self.store.replacement_receipt, session_id, stable)
        if item is None or item.response_id in (
            PENDING_INPUT_RESPONSE_ID,
            RETAINED_STARTUP_RESPONSE_ID,
        ):
            return state, item
        turn = item.response_id

        def settle(row: dict[str, Any], session: Session) -> None:
            if row["inflight"] == stable:
                message = next(m for m in row["messages"] if m["stableId"] == stable)
                self.store.confirmed_input(session, session_id, message, item_id=item.id)
                row["messages"] = [m for m in row["messages"] if m["stableId"] != stable]
                row["inflight"] = None
                # Only a same-turn Codex receipt proves the selected input steered this turn.
                if _is_codex_turn_response(turn) and turn == row.get("selected_turn"):
                    row.pop("selected_turn", None)

        await asyncio.to_thread(self.store.mutate, session_id, "receipt", settle)
        return await asyncio.to_thread(self.store.read, session_id), None

    async def status(
        self,
        app: Any,
        session_id: str,
        status: str,
        response_id: str | None,
        *,
        generation: object | None = None,
    ) -> None:
        key = (current_workspace_id(), session_id)
        generation = generation if generation is not None else self.begin_status(session_id)

        def observe(state: dict[str, Any], _: Any) -> bool:
            if self._closing or self._status_generations.get(key) is not generation:
                return False
            if status == "running":
                if response_id and response_id == state.get("turn") and state.get("ended"):
                    return False
                turn = (
                    response_id
                    or (uuid4().hex if state.get("ended") else state.get("turn"))
                    or uuid4().hex
                )
                if turn != state.get("turn") or state.get("ended"):
                    state["turn"] = turn
                    state["ended"] = False
                    state["ready"] = False
                    if response_id != state.get("selected_turn"):
                        state.pop("selected_turn", None)
            elif status == "idle":
                if state.get("selected_turn") and response_id == state["selected_turn"]:
                    return False
                # Duplicate/stale completion and transcript inactivity cannot mint admission.
                control = response_id is not None and response_id == state.get("control_turn")
                if (state.get("ended") and not control) or (
                    response_id and state.get("turn") not in (None, response_id) and not control
                ):
                    return False
                state["turn"] = response_id or state.get("turn")
                state["ended"] = True
                state["ready"] = True
                if control:
                    state.pop("control_turn", None)
            elif status == "failed":
                if (state.get("selected_turn") and response_id == state["selected_turn"]) or (
                    response_id
                    and state.get("turn") not in (None, response_id)
                    and response_id != state.get("control_turn")
                ):
                    return False
                state["ready"] = False
                state["ended"] = True
                if response_id == state.get("control_turn"):
                    state.pop("control_turn", None)
                for message in state["messages"]:
                    if message["stableId"] != state["inflight"]:
                        message["error"] = "Previous turn failed. Review and retry this message."

            return True

        try:
            if status in ("idle", "failed") and response_id and response_id.startswith("codex_"):
                state = await asyncio.to_thread(self.store.read, session_id)
                if state.get("selected_turn") == response_id:
                    await self._settle_receipt(session_id, state)
            applied = await asyncio.to_thread(
                self.store.mutate, session_id, "turn_status", observe, create=False
            )
        finally:
            if self._status_generations.get(key) is generation:
                self._status_generations.pop(key, None)
        if applied and status == "idle":
            await self.recover(app, session_id)

    def watch(self, app: Any, session_id: str) -> None:
        key = (current_workspace_id(), session_id)
        if self._closing or key in self._observers:
            return

        async def observe() -> None:
            try:
                async for event in session_stream.subscribe(
                    session_id, internal=True, heartbeat_interval_s=_HEARTBEAT_SECONDS
                ):
                    kind = event.get("type")
                    if not isinstance(kind, str):
                        continue
                    compaction = kind.startswith("response.compaction.")
                    if not compaction and kind not in {
                        "response.created",
                        "response.in_progress",
                        "response.cancelled",
                        "response.incomplete",
                        "response.completed",
                        "response.failed",
                        "session.status",
                        "session.heartbeat",
                    }:
                        continue
                    state = await asyncio.to_thread(self.store.read, session_id)
                    if not state["messages"] and not state.get("control_turn"):
                        return
                    if kind == "session.heartbeat":
                        # A receipt or approval can settle after the last completion edge.
                        if (
                            state.get("ready")
                            or state.get("inflight")
                            or any(m.get("selected") for m in state["messages"])
                        ):
                            await self.recover(app, session_id)
                            state = await asyncio.to_thread(self.store.read, session_id)
                            if not state["messages"] and not state.get("control_turn"):
                                return
                        if not (state.get("turn") or "").startswith("codex_"):
                            continue
                        conv = await asyncio.to_thread(
                            self.startup.conversations.get_conversation, session_id
                        )
                        if conv and await self._check_native_completion(app, conv, state):
                            await self.recover(app, session_id)
                        continue
                    if compaction:
                        await self.compaction_status(app, session_id, kind.rsplit(".", 1)[-1])
                        state = await asyncio.to_thread(self.store.read, session_id)
                        if not state["messages"] and not state.get("control_turn"):
                            return
                        continue
                    # Native terminal completion is admitted by routes_events, not PTY idle.
                    conv = await asyncio.to_thread(
                        self.startup.conversations.get_conversation, session_id
                    )
                    if conv is None:
                        continue
                    from omnigent.server.routes._sessions.orchestration import (
                        _is_native_terminal_session,
                    )

                    if _is_native_terminal_session(conv):
                        continue
                    response = event.get("response") or {}
                    response_id = response.get("id") or event.get("response_id")
                    if kind in {"response.created", "response.in_progress"}:
                        await self.status(app, session_id, "running", response_id)
                    elif kind == "response.completed":
                        await self.status(app, session_id, "idle", response_id)
                    elif kind in {
                        "response.failed",
                        "response.cancelled",
                        "response.incomplete",
                    } or (kind == "session.status" and event.get("status") == "failed"):
                        await self.status(app, session_id, "failed", response_id)
                    state = await asyncio.to_thread(self.store.read, session_id)
                    if not state["messages"] and not state.get("control_turn"):
                        return
            except asyncio.CancelledError:
                raise
            except Exception:
                _logger.exception("Unable to observe queued turns for %s", session_id)
            finally:
                if self._observers.get(key) is asyncio.current_task():
                    self._observers.pop(key, None)

        self._observers[key] = asyncio.create_task(observe(), name=f"queued-turn-{session_id}")

    async def retire_if_empty(self, app: Any, session_id: str) -> None:
        """Detach an empty queue, retaining observation if enqueue races cancellation."""
        state = await asyncio.to_thread(self.store.read, session_id)
        if state["messages"] or state.get("control_turn"):
            return
        key = (current_workspace_id(), session_id)
        task = self._observers.get(key)
        if task is None or task is asyncio.current_task():
            return
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        if self._observers.get(key) is task:
            self._observers.pop(key, None)
        state = await asyncio.to_thread(self.store.read, session_id)
        if state["messages"] or state.get("control_turn"):
            self.watch(app, session_id)

    async def author_access(
        self, session_id: str, message: dict[str, Any]
    ) -> Literal["allowed", "revoked", "unavailable"]:
        if self.authorize is None:
            return "unavailable"
        try:
            await self.authorize(message["author"], session_id)
        except (OmnigentError, HTTPException) as exc:
            # The session ACL hides a missing grant behind 404 and reports a downgrade as 403.
            if (
                isinstance(exc, OmnigentError)
                and exc.code in (ErrorCode.FORBIDDEN, ErrorCode.NOT_FOUND)
            ) or (isinstance(exc, HTTPException) and exc.status_code in (403, 404)):
                return "revoked"
            _logger.warning("Queue authorization unavailable for %s", session_id, exc_info=True)
            return "unavailable"
        except Exception:
            _logger.exception("Could not check queue authorization for %s", session_id)
            return "unavailable"
        return "allowed"

    @staticmethod
    def scope_error(conv: Conversation | None, message: dict[str, Any]) -> str | None:
        try:
            scope = execution_scope(conv) if conv else None
        except OmnigentError as exc:
            if exc.code != ErrorCode.CONFLICT:
                raise
            scope = None
        if conv is None or scope != message["scope"]:
            return "Execution scope changed. Edit and review this queued message."
        if conv.workspace_transition and (
            conv.workspace_transition.get("blocked")
            or conv.workspace_transition.get("kind") == "native_switch"
        ):
            return "Workspace change is pending. Review this queued message."
        return None

    @staticmethod
    def waiting_for_input(state: dict[str, Any], session_id: str, stable: str) -> bool:
        """A previous handover can outlive its turn and the process that sent it."""
        return pending_inputs.has_pending(
            session_id, except_id=pending_inputs.make_pending_id(session_id, stable)
        ) or any(
            other != stable and row["state"] != "interrupted"
            for other, row in state.get("followups", {}).items()
        )

    async def validate_claim(self, session_id: str, input_id: str) -> bool:
        """Check the accepted target again after runner initialization and policy waits."""
        state = await asyncio.to_thread(self.store.read, session_id)
        message = next((m for m in state["messages"] if m["stableId"] == input_id), None)
        if message is None:
            return True
        access = await self.author_access(session_id, message)
        if access == "unavailable":
            return False
        conv = await asyncio.to_thread(self.startup.conversations.get_conversation, session_id)
        error = _REVOKED if access == "revoked" else self.scope_error(conv, message)
        if error or message.get("error"):
            raise OmnigentError(error or message["error"], code=ErrorCode.CONFLICT)
        return (
            state["inflight"] == input_id
            and conv is not None
            and not self.has_blocking_elicitation(conv)
            and not self.waiting_for_input(state, session_id, input_id)
        )

    async def hold(self, session_id: str, stable_id: str, error: str) -> None:
        def change(state: dict[str, Any], _: Any) -> None:
            for message in state["messages"]:
                if message["stableId"] == stable_id:
                    message["error"] = error
            # Nothing passes a message that failed, so those sent after it wait here too.
            return_unsent(state)

        await asyncio.to_thread(self.store.mutate, session_id, "hold", change)

    async def _return_stopped(self, session_id: str, saved: ConversationItem) -> None:
        """Keep a message only on the shelf when Stop came before the agent got it."""

        def change(state: dict[str, Any], _: Any) -> None:
            if state.get("inflight") == saved.id:
                state["inflight"] = None
                state.pop("selected_turn", None)

        await self.hold(session_id, saved.id, "Stopped before it was sent.")
        await asyncio.to_thread(self.store.mutate, session_id, "stopped", change)
        await discard_saved_input(
            self.startup.conversations, session_id, saved.id, expected=saved.status
        )

    @defer_during_update()
    async def recover(
        self, app: Any, session_id: str, *, attempted_input: str | None = None
    ) -> None:
        if self._closing or host_move_in_progress(session_id):
            return
        state = await asyncio.to_thread(self.store.read, session_id)
        if not state["messages"]:
            await self.retire_if_empty(app, session_id)
            return
        self.watch(app, session_id)
        state, pending = await self._settle_receipt(session_id, state)
        inflight = state.get("inflight")
        if inflight and pending is not None:
            if pending.response_id == RETAINED_STARTUP_RESPONSE_ID:
                # Reconciliation finds out what became of a message the agent was given.
                if inflight not in state.get("followups", {}):
                    await self._return_stopped(session_id, pending)
                return
            if pending.status in {"incomplete", "failed"}:
                if pending.status == "failed":
                    await self.hold(
                        session_id, inflight, "Delivery failed. Review and retry this message."
                    )
                return
            if attempted_input == inflight:
                # An unclaimed input waits for a new signal instead of scheduling itself forever.
                return
        while state["messages"]:
            message = next(
                (m for m in state["messages"] if not inflight or m["stableId"] == inflight), None
            )
            if message is None:
                return
            access = await self.author_access(session_id, message)
            if access == "allowed":
                break
            if access == "unavailable":
                return
            if inflight:
                # The input may already have reached the agent. Keep its receipt in order.
                await self.hold(session_id, inflight, _REVOKED)
                return
            # Rejoining must not auto-send this author's later drafts either.
            updated = await asyncio.to_thread(self.store.suspend_author, session_id, state)
            if updated is None:
                return
            state = updated
        else:
            await self.retire_if_empty(app, session_id)
            return
        if message.get("error"):
            return
        conv = await asyncio.to_thread(self.startup.conversations.get_conversation, session_id)
        error = self.scope_error(conv, message)
        if error:
            await self.hold(session_id, message["stableId"], error)
            return
        if conv is None or self.has_blocking_elicitation(conv):
            return
        if conv.host_id and self.startup.hosts.get(conv.host_id) is None:
            return
        if not inflight:
            if not (state.get("ready") or message.get("selected")):
                return
            earlier = await asyncio.to_thread(
                self.startup.conversations.list_pending_inputs, session_id
            )
            first = next((row for row in earlier if row.status != "failed"), None)
            if first is not None and first.id != message["stableId"]:
                return

        def claim(state: dict[str, Any], _: Any) -> bool:
            if self.waiting_for_input(state, session_id, message["stableId"]):
                return False
            if state.get("inflight"):
                return state["inflight"] == inflight == message["stableId"]
            head = next(iter(state["messages"]), None)
            if (
                head is None
                or head != message
                or head.get("error")
                or not (state.get("ready") or head.get("selected"))
            ):
                return False
            state["inflight"] = message["stableId"]
            state["ready"] = False
            if message.get("command") == "compact":
                state["control_turn"] = f"compact:{message['stableId']}"
                state["turn"] = state["control_turn"]
                state["ended"] = False
            return True

        if not await asyncio.to_thread(self.store.mutate, session_id, "claim", claim):
            return
        try:
            item = await asyncio.to_thread(
                self.startup.conversations.get_item, session_id, message["stableId"]
            )
            if item is None and pending is not None:
                # The pending row disappeared during preflight. Reconcile its native echo.
                await self.recover(app, session_id)
                return
            if item is None:
                try:
                    item = await self.startup.enqueue(
                        session_id,
                        SessionEventInput.model_validate(message["event"]),
                        user_id=message["author"],
                        headers=Headers(message.get("headers", {})),
                        first=False,
                    )
                except OmnigentError:
                    # Another replica may have submitted and committed the same input.
                    item = await asyncio.to_thread(
                        self.startup.conversations.get_item, session_id, message["stableId"]
                    )
                    if item is None:
                        raise
            expected_author = None if message["author"] == "local" else message["author"]
            item_author = None if item.created_by == "local" else item.created_by
            if (
                item_author != expected_author
                or input_content(item) != message["event"]["data"]["content"]
            ):
                raise ValueError("Input identity belongs to a different message")
            if item.response_id != PENDING_INPUT_RESPONSE_ID:
                await self.recover(app, session_id)
            elif item.status == "in_progress":
                self.startup.schedule_delivery(app, session_id, item)
        except Exception as exc:
            await self.hold(session_id, message["stableId"], f"Delivery failed: {str(exc)[:300]}")
            _logger.exception("Unable to admit queued message for %s", session_id)

    async def compaction_status(self, app: Any, session_id: str, status: str) -> None:
        state = await asyncio.to_thread(self.store.read, session_id)
        token = state.get("control_turn")
        if token:
            await self.status(
                app,
                session_id,
                {"in_progress": "running", "completed": "idle", "failed": "failed"}[status],
                token,
            )

    async def recover_all(self, app: Any) -> None:
        """One startup scan; host recovery continues through ManagedStartupInputs."""
        from omnigent.server.claude_questions import persist_claude_question_receipt

        for workspace_id, session_id in await run_background(self.store.session_ids):
            with workspace_scope(workspace_id):
                pending = await asyncio.to_thread(self.store.read, session_id)
                for elicitation_id, entry in pending.get("claude_questions", {}).items():
                    if not entry.get("resolved"):
                        pending_elicitations.record_publish(session_id, entry["event"])
                    elif receipt := entry.get("receipt"):
                        await persist_claude_question_receipt(
                            self, session_id, elicitation_id, receipt
                        )
                await self.recover(app, session_id)

    async def shutdown(self) -> None:
        self._closing = True
        tasks = list(self._observers.values())
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        self._observers.clear()
        self._status_generations.clear()


class _QueuedInputContext(StartupInputContext):
    async def claim(self, store: Any, session_id: str) -> bool:
        queue = self.app.state.startup_inputs.message_queue
        if not await queue.validate_claim(session_id, self.input_id):
            return False
        return await super().claim(store, session_id)


class QueuedStartupInputs(ManagedStartupInputs):
    """Use the existing host-reconnect/startup recovery worker for queued inputs too."""

    def __init__(self, conversations: Any, hosts: Any) -> None:
        super().__init__(conversations, hosts)
        self.message_queue = DurableMessageQueue(self)

    def register_dispatch(self, dispatch: StartupDispatch) -> None:
        async def guarded(
            context: StartupInputContext, session_id: str, event: SessionEventInput
        ) -> dict[str, bool | str]:
            if context.peer_item is not None or context.native_child_wake or context.submitted:
                return await dispatch(context, session_id, event)
            checked = _QueuedInputContext(**vars(context))
            try:
                return await dispatch(checked, session_id, event)
            finally:
                # The startup worker uses this bit to distinguish refusal from uncertain delivery.
                context.submitted = checked.submitted

        self.dispatch = guarded

    def _host_work_ids(self, host_id: str) -> list[str]:
        queued = self.message_queue.store.host_session_ids(host_id)
        return sorted({*super()._host_work_ids(host_id), *queued})

    @defer_during_update(False)
    async def _recover_session(self, app: Any, session_id: str, connection: Any) -> bool:
        if host_move_in_progress(session_id):
            return False
        await self.message_queue.recover(app, session_id)
        await self._reconcile_waiting(app, session_id)
        return await super()._recover_session(app, session_id, connection)

    async def cancel(self, session_id: str, reason: Literal["stop", "interrupt"]) -> None:
        await asyncio.to_thread(
            self.message_queue.store.mutate,
            session_id,
            "stop",
            lambda state, _: return_unsent(state),
            create=False,
        )
        await super().cancel(session_id, reason)

    async def _reconcile_waiting(self, app: Any, session_id: str) -> None:
        from omnigent.server import message_delivery
        from omnigent.server.routes._sessions.helpers import _get_runner_client

        async def connect() -> httpx.AsyncClient | None:
            conv = await asyncio.to_thread(self.conversations.get_conversation, session_id)
            if conv is None:
                return None
            return await _get_runner_client(session_id, app.state.runner_router, conversation=conv)

        await message_delivery.reconcile(self.conversations, session_id, connect)

    @defer_during_update()
    async def _deliver(self, app: Any, session_id: str, item: Any) -> Any:
        if self._closing:
            return None
        state = await asyncio.to_thread(self.message_queue.store.read, session_id)
        queued = next((m for m in state["messages"] if m["stableId"] == item.id), None)
        if queued:
            access = await self.message_queue.author_access(session_id, queued)
            conv = await asyncio.to_thread(self.conversations.get_conversation, session_id)
            error = _REVOKED if access == "revoked" else queued.get("error")
            if access == "allowed" and not error:
                error = self.message_queue.scope_error(conv, queued)
            if (
                error
                or access == "unavailable"
                or conv is None
                or self.message_queue.has_blocking_elicitation(conv)
                or self.message_queue.waiting_for_input(state, session_id, item.id)
            ):
                key = (current_workspace_id(), session_id)
                if self._deliveries.get(key) is asyncio.current_task():
                    self._deliveries.pop(key, None)
                if error:
                    await self.message_queue.hold(session_id, item.id, error)
                    await self._fail_input(session_id, item)
                return None
        if queued and queued.get("command") == "compact":
            return await self._deliver_compact(app, session_id, item, queued)
        result = await self._deliver_input(
            app, session_id, item, selected=bool(queued and queued.get("selected"))
        )
        # A deferred head waits for the next lifecycle event or host sweep.
        if queued and result is not None:
            await self.message_queue.recover(app, session_id, attempted_input=item.id)
        return result

    async def _deliver_compact(
        self, app: Any, session_id: str, item: Any, queued: dict[str, Any]
    ) -> Any:
        """Control admission shares the native input CAS; uncertain controls are never replayed."""
        from omnigent.server.routes._sessions.helpers import (
            _build_new_item,
            _publish_input_consumed,
        )

        key = (current_workspace_id(), session_id)
        task = asyncio.current_task()
        assert task is not None
        if key in self._deliveries and self._deliveries[key] is not task:
            return None
        self._deliveries[key] = task
        context = StartupInputContext(
            app, Headers(queued.get("headers", {})), item.created_by, item.id
        )
        try:
            if self.dispatch is None or not await context.claim(self.conversations, session_id):
                return None
            result = await self.dispatch(
                context, session_id, SessionEventInput(type="compact", data={})
            )
            event = SessionEventInput(
                type="slash_command",
                data={"kind": "command", "agent": "pending", "name": "compact", "arguments": ""},
            )
            receipt = _build_new_item(
                event, f"queue_control_{item.id}", created_by=item.created_by
            ).model_copy(update={"stable_id": item.id, "replaces_pending_id": item.id})
            [saved] = await asyncio.to_thread(self.conversations.append, session_id, [receipt])
            _publish_input_consumed(
                session_id,
                saved,
                cleared_pending_id=pending_inputs.make_pending_id(session_id, item.id),
            )
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            await self.message_queue.hold(
                session_id,
                item.id,
                "The connection dropped before the agent confirmed the compaction. "
                "You can send it again.",
            )
            _logger.exception("Unable to deliver queued compact for %s: %s", session_id, exc)
            return None
        finally:
            if self._deliveries.get(key) is task:
                self._deliveries.pop(key, None)
        await self.message_queue.recover(app, session_id)
        return result

    async def shutdown(self) -> None:
        self._closing = True
        await self.message_queue.shutdown()
        await super().shutdown()
