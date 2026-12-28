# Modified for Triune.

"""Accept startup messages into conversation history and recover them on the host's replica."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import re
import weakref
from collections.abc import Callable, Coroutine
from dataclasses import dataclass
from typing import Any, Literal
from uuid import NAMESPACE_URL, uuid4, uuid5

from starlette.datastructures import Headers

from omnigent.db.db_models import current_workspace_id
from omnigent.entities.conversation import (
    Conversation,
    ConversationItem,
    ErrorData,
    MessageData,
    NewConversationItem,
    SlashCommandData,
    StartupInputOptions,
)
from omnigent.errors import ErrorCode, OmnigentError
from omnigent.native.child_controls import native_child_provider
from omnigent.release_admission import start_admitted_task
from omnigent.runtime import pending_inputs
from omnigent.server.executors import run_background
from omnigent.server.host_registry import HostConnection, HostRegistry
from omnigent.server.schemas import SessionEventInput, SessionStartupInput
from omnigent.server.session_command_receipts import DispatchRefused
from omnigent.server.session_orchestration import (
    publish_peer_delivery_change,
    require_exact_peer_retry,
)
from omnigent.stores.conversation_store import (
    PENDING_INPUT_RESPONSE_ID,
    STARTUP_LABEL,
    ConversationNotFoundError,
    ConversationStore,
)
from omnigent.stores.host_store import host_is_live

_logger = logging.getLogger(__name__)

# A host sweep repeats at the minimum while deliveries are in flight, then doubles to the maximum.
_SWEEP_MIN_DELAY_S = 0.25
_SWEEP_MAX_DELAY_S = 30.0


def initial_input_id(session_id: str) -> str:
    """Stable identity for a create request's first input."""
    return uuid5(NAMESPACE_URL, f"initial-input:{session_id}").hex


def input_content(item: ConversationItem) -> list[dict[str, Any]]:
    """Render a saved message or skill invocation as a pending bubble."""
    data = item.data.model_dump()
    if item.type == "slash_command":
        return [
            {"type": "input_text", "text": f"/{data['name']} {data.get('arguments', '')}".strip()}
        ]
    return data.get("content", [])


def _is_peer_input(item: ConversationItem) -> bool:
    return (
        isinstance(item.data, MessageData)
        and item.data.communication is not None
        and item.data.communication.kind == "peer"
    )


def _is_native_child_wake(item: ConversationItem) -> bool:
    return (
        isinstance(item.data, MessageData)
        and item.data.communication is not None
        and item.data.communication.kind == "system"
        and item.data.communication.task_id == "native_child_completion"
    )


def _ordinary_wake_successor(conv: Conversation, item: ConversationItem) -> bool:
    return (
        "omnigent.codex_native.child_completion_wake" in conv.labels
        and isinstance(item.data, MessageData)
        and item.data.role == "user"
        and item.data.communication is None
    )


def native_wake_must_wait(parent: Conversation, *, own_pending_id: str | None = None) -> bool:
    from omnigent.server.routes._sessions.helpers import _read_session_live_status

    return (
        parent.archived
        or pending_inputs.has_pending(parent.id, except_id=own_pending_id)
        or _read_session_live_status(parent.id, parent.live_status) in {"running", "waiting"}
    )


def is_failed_peer_input(item: ConversationItem) -> bool:
    return item.status == "failed" and _is_peer_input(item)


def _transition_delivery(
    store: ConversationStore,
    session_id: str,
    input_id: str,
    status: Literal["failed", "incomplete"],
    item: ConversationItem | None,
    expected: str = "in_progress",
) -> bool:
    if not store.transition_pending_input(session_id, input_id, expected=expected, status=status):
        return False
    if item is not None:
        publish_peer_delivery_change(item, "failed" if status == "failed" else "unknown")
    return True


async def restore_pending_inputs(store: ConversationStore, session_id: str) -> None:
    """Restore native receipt matching after an AP restart, without submitting again."""
    from omnigent.server.message_queue_store import MessageQueueStore

    followups = None
    for item in await asyncio.to_thread(store.list_pending_inputs, session_id):
        if (
            item.status == "incomplete"
            and pending_inputs.pending_id_for_stable_id(session_id, item.id) is None
        ):
            options = (
                item.data.startup_options
                if isinstance(item.data, (MessageData, SlashCommandData))
                else None
            )
            if followups is None:
                state = await asyncio.to_thread(MessageQueueStore(store).read, session_id)
                followups = state.get("followups", {})
            if item.id in followups:
                # Only a structured mirror can restore and consume a tracked steer.
                continue
            conv = await asyncio.to_thread(store.get_conversation, session_id)
            pending_id = pending_inputs.record(
                session_id,
                input_content(item),
                stable_id=item.id,
                created_by=item.created_by,
                background_titles_enabled=bool(options and options.background_titles_enabled),
                exact_receipt_only=bool(
                    conv and native_child_provider(conv.kind, conv.labels) == "codex"
                ),
            )
            if conv is not None and conv.labels.get(STARTUP_LABEL) == "cancelled":
                pending_inputs.mark_interrupted(session_id, [pending_id])


class PeerInputRefused(Exception):
    """The native runner explicitly rejected a claimed peer input."""


class NativeChildWakeDeferred(Exception):
    """The sender or runner established that the child wake never reached the native RPC."""


@dataclass
class StartupInputContext:
    """The accepted sender's identity, independent of the browser's lifetime."""

    app: Any
    headers: Headers
    user_id: str | None
    input_id: str
    submitted: bool = False
    peer_item: ConversationItem | None = None
    native_child_wake: bool = False
    wait_for_idle: bool = False

    async def is_disconnected(self) -> bool:
        return False

    def must_wait(self, parent: Conversation) -> bool:
        if self.wait_for_idle:
            from omnigent.server.message_queue import DurableMessageQueue

            if DurableMessageQueue.has_blocking_elicitation(parent):
                return True
        return (self.native_child_wake or self.wait_for_idle) and native_wake_must_wait(parent)

    async def claim(self, store: ConversationStore, session_id: str) -> bool:
        if self.native_child_wake or self.wait_for_idle:
            parent = await asyncio.to_thread(store.get_conversation, session_id)
            if parent is None or self.must_wait(parent):
                return False
        # Leave the row queued throughout launch, authorization and policy checks.
        # A submitted native input is never replayed without its transcript receipt.
        claim = asyncio.create_task(
            asyncio.to_thread(
                _transition_delivery,
                store,
                session_id,
                self.input_id,
                "incomplete",
                self.peer_item,
            )
        )
        try:
            self.submitted = await asyncio.shield(claim)
        except asyncio.CancelledError:
            # The worker thread can commit after cancellation. Only undo our own
            # successful claim while the caller still cannot have sent anything.
            if await claim:
                restored = await asyncio.to_thread(
                    store.transition_pending_input,
                    session_id,
                    self.input_id,
                    expected="incomplete",
                    status="in_progress",
                )
                if restored and self.peer_item is not None:
                    publish_peer_delivery_change(self.peer_item, "queued")
            raise
        return self.submitted


StartupDispatch = Callable[
    [StartupInputContext, str, SessionEventInput], Coroutine[Any, Any, dict[str, bool | str]]
]


_services: weakref.WeakSet[ManagedStartupInputs] = weakref.WeakSet()


def wake_startup_worker(host_id: str | None) -> None:
    """Prompt a running host worker, or every one, to look for the next saved input now."""
    workspace_id = current_workspace_id()
    for service in _services:
        for (workspace, host), (_, _, wake) in service._workers.items():
            if workspace == workspace_id and host_id in (None, host):
                wake.set()


class ManagedStartupInputs:
    """Recover pending conversation items on the replica connected to their host."""

    def __init__(self, conversations: ConversationStore, hosts: HostRegistry) -> None:
        self.conversations = conversations
        self.hosts = hosts
        _services.add(self)
        self.dispatch: StartupDispatch | None = None
        self._workers: dict[
            tuple[int, str], tuple[HostConnection, asyncio.Task[None], asyncio.Event]
        ] = {}
        self._deliveries: dict[tuple[int, str], asyncio.Task[Any]] = {}
        self._native_wake_idle_edges: dict[tuple[int, str], bool] = {}
        self._closing = False

    async def enqueue(
        self,
        session_id: str,
        event: SessionEventInput,
        *,
        user_id: str | None,
        headers: Headers,
        first: bool = True,
        peer_outbox: tuple[str, NewConversationItem] | None = None,
    ) -> ConversationItem:
        from omnigent.server.background_session_titles import background_session_titles_enabled
        from omnigent.server.routes._sessions.helpers import (
            _build_new_item,
            _publish_external_conversation_item,
            _stable_id_reuse_is_exact_retry,
        )

        try:
            SessionStartupInput.model_validate(event.model_dump())
        except ValueError as exc:
            raise OmnigentError(str(exc), code=ErrorCode.INVALID_INPUT) from exc
        raw_id = event.data.get("stable_id")
        input_id = (
            initial_input_id(session_id)
            if first
            else (
                raw_id
                if isinstance(raw_id, str) and re.fullmatch(r"[0-9a-f]{32}", raw_id)
                else uuid4().hex
            )
        )
        if event.type == "slash_command":
            event = event.model_copy(
                update={"data": {"agent": "pending", "arguments": "", **event.data}}
            )
        item = _build_new_item(event, PENDING_INPUT_RESPONSE_ID, created_by=user_id).model_copy(
            update={"stable_id": input_id, "status": "in_progress"}
        )
        item.data = item.data.model_copy(
            update={
                "startup_options": StartupInputOptions(
                    model_override=event.model_override,
                    tools=event.tools,
                    background_titles_enabled=background_session_titles_enabled(headers),
                )
            }
        )
        if peer_outbox is None:
            [saved] = await asyncio.to_thread(self.conversations.append, session_id, [item])
        else:
            source_id, outgoing = peer_outbox
            sender_item, saved = await asyncio.to_thread(
                self.conversations.append_peer_input, source_id, outgoing, session_id, item
            )
            if sender_item is not None and not sender_item.deduplicated:
                _publish_external_conversation_item(source_id, sender_item)
        if saved.deduplicated:
            if (
                isinstance(item.data, MessageData)
                and item.data.communication is not None
                and item.data.communication.kind == "peer"
            ):
                require_exact_peer_retry(saved, event, user_id)
            elif not _stable_id_reuse_is_exact_retry(saved, item):
                raise OmnigentError(
                    "This input id already belongs to a different message", code=ErrorCode.CONFLICT
                )
            return saved
        if first:
            await asyncio.to_thread(
                self.conversations.set_labels, session_id, {STARTUP_LABEL: "pending"}
            )
        else:
            conv = await asyncio.to_thread(self.conversations.get_conversation, session_id)
            if conv is not None and STARTUP_LABEL not in conv.labels:
                # The startup finished as this was saved; keep later messages behind it.
                await asyncio.to_thread(
                    self.conversations.set_labels, session_id, {STARTUP_LABEL: "ready"}
                )
        return saved

    async def record_launch_failure(self, session_id: str, reason: str) -> None:
        """
        Mark a failed create launch on the session, for replicas without its tracker.

        No sandbox is left to deliver the saved inputs, so they are failed and
        the transcript says why.
        """
        if await asyncio.to_thread(self.conversations.get_conversation, session_id) is None:
            return
        with contextlib.suppress(ConversationNotFoundError):
            await asyncio.to_thread(
                self.conversations.set_labels, session_id, {STARTUP_LABEL: "failed"}
            )
        undelivered = False
        for item in await asyncio.to_thread(self.conversations.list_pending_inputs, session_id):
            if item.status == "in_progress":
                undelivered |= await self._fail_input(session_id, item)
        if undelivered:
            await self._report_failure(
                session_id,
                "launch_failed",
                f"The message could not be delivered: {reason[:1000]}",
                sandbox_failure=True,
            )

    async def accepts(self, conv: Conversation, app: Any) -> bool:
        """Whether a new message must wait behind the session's startup."""
        state = conv.labels.get(STARTUP_LABEL)
        if state not in ("pending", "ready"):
            return False
        # A failed launch can't deliver anything; the message path reports why.
        # The tracker knows on the launching replica, the label everywhere.
        tracker = getattr(app.state, "managed_launches", None)
        launch = tracker.get(conv.id) if tracker is not None else None
        if launch is not None and launch.error is not None:
            return False
        if any(
            item.status in ("in_progress", "incomplete")
            # Child results share durable storage but do not provision the parent.
            and (state == "pending" or not _is_native_child_wake(item))
            for item in await asyncio.to_thread(self.conversations.list_pending_inputs, conv.id)
        ):
            return True
        if state != "pending":
            return False
        # Nothing is saved yet: hold the message only while the launch can
        # still deliver it. A bound host that is gone needs the message path's
        # relaunch instead.
        if launch is not None or conv.host_id is None:
            return True
        host_store = getattr(app.state, "host_store", None)
        host = (
            await asyncio.to_thread(host_store.get_host, conv.host_id)
            if host_store is not None
            else None
        )
        return host is not None and host_is_live(host)

    async def pending_snapshot(self, session_id: str) -> list[dict[str, Any]]:
        from omnigent.server.session_orchestration import peer_acknowledgement

        conv = await asyncio.to_thread(self.conversations.get_conversation, session_id)
        if conv is None or conv.labels.get(STARTUP_LABEL) == "cancelled":
            return []
        return [
            {
                "pending_id": pending_inputs.make_pending_id(session_id, item.id),
                "position": item.position,
                "item_id": item.id,
                "delivery_state": {"incomplete": "submitted", "failed": "failed"}.get(
                    item.status or "", "queued"
                ),
                "created_at": item.created_at,
                "content": input_content(item),
                **(
                    {
                        "communication": {
                            **item.data.communication.model_dump(exclude_none=True),
                            "delivery_state": peer_acknowledgement(item)["delivery_state"],
                        }
                    }
                    if isinstance(item.data, MessageData) and item.data.communication
                    else {}
                ),
                **({"created_by": item.created_by} if item.created_by else {}),
            }
            for item in await asyncio.to_thread(self.conversations.list_pending_inputs, session_id)
            if item.status != "failed" or _is_peer_input(item)
        ]

    def host_changed(self, app: Any, host_id: str) -> None:
        if self._closing:
            return
        key = (current_workspace_id(), host_id)
        connection = self.hosts.get(host_id)
        existing = self._workers.get(key)
        if existing is not None:
            previous, worker, wake = existing
            if connection is previous and not worker.done():
                wake.set()
                return
            worker.cancel()
        if connection is None:
            return
        wake = asyncio.Event()

        async def serve() -> None:
            delay = _SWEEP_MIN_DELAY_S
            while not self._closing and self.hosts.get(host_id) is connection:
                busy = False
                try:
                    for session_id in await run_background(self._host_work_ids, host_id):
                        if self.hosts.get(host_id) is not connection:
                            return
                        busy |= await self._recover_session(app, session_id, connection)
                except Exception:
                    _logger.exception("Unable to recover startup messages on host %s", host_id)
                # Enqueue, receipts and host connects set ``wake``; back-off adds no latency.
                delay = _SWEEP_MIN_DELAY_S if busy else min(delay * 2, _SWEEP_MAX_DELAY_S)
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(wake.wait(), timeout=delay)
                    # What woke it can take a few more looks to settle.
                    delay = _SWEEP_MIN_DELAY_S
                wake.clear()

        task = asyncio.create_task(serve(), name=f"startup-inputs-{host_id}")
        self._workers[key] = (connection, task, wake)

        def remove_worker(done: asyncio.Task[None]) -> None:
            if self._workers.get(key, (None, None, None))[1] is done:
                self._workers.pop(key, None)

        task.add_done_callback(remove_worker)

    def _host_work_ids(self, host_id: str) -> list[str]:
        """Read the host's sessions that hold startup work; runs on the background pool."""
        ids: list[str] = []
        after: str | None = None
        while True:
            page, after = self.conversations.list_host_startup_work_ids(host_id, after=after)
            ids.extend(page)
            if after is None:
                return ids

    async def _recover_session(
        self, app: Any, session_id: str, connection: HostConnection
    ) -> bool:
        """Advance one session's startup here; return whether work is in flight."""
        if self._closing:
            return False
        conv = await asyncio.to_thread(self.conversations.get_conversation, session_id)
        if conv is None or conv.host_id != connection.host_id:
            return False
        state = conv.labels.get(STARTUP_LABEL)
        if state == "failed":
            return False
        items = await asyncio.to_thread(self.conversations.list_pending_inputs, session_id)
        if state == "cancelled":
            if not items:
                await self._finish(session_id)
            return False
        # A refused input waits for an explicit retry without holding back the
        # ones behind it. One submitted to a native harness and awaiting its
        # transcript receipt still does: it may already have run.
        head = next((item for item in items if item.status != "failed"), None)
        if head is not None:
            # Delivered even without the label: a message saved while the label
            # was being cleared still belongs to this session's startup.
            key = (current_workspace_id(), session_id)
            if head.status == "in_progress" and key not in self._deliveries:
                self.schedule_delivery(app, session_id, head)
            return head.status == "in_progress"
        if not self._closing and state == "pending" and conv.runner_id is None:
            # The launch bound this host on a replica without its tunnel, so it
            # could not start the runner; start it here.
            from omnigent.server.routes.sessions import _launch_runner_on_host

            attempt = await _launch_runner_on_host(
                conv, self.conversations, self.hosts, connection
            )
            if attempt.error or attempt.error_code:
                reason = attempt.error or attempt.error_code or "the host refused the launch"
                await self._report_failure(
                    session_id,
                    f"launch_{attempt.runner_id}",
                    f"The agent could not start on the sandbox: {reason[:1000]}",
                    sandbox_failure=True,
                )
            return True
        if state is not None and not items:
            # A runner is bound and nothing is left to deliver.
            await self._finish(session_id)
        return False

    async def _finish(self, session_id: str) -> None:
        """Clear a drained session's startup state so later reads skip it."""
        await asyncio.to_thread(self.conversations.delete_label, session_id, STARTUP_LABEL)
        # An input saved while the label was being cleared must still be delivered.
        if await asyncio.to_thread(self.conversations.list_pending_inputs, session_id):
            await asyncio.to_thread(
                self.conversations.set_labels, session_id, {STARTUP_LABEL: "ready"}
            )

    def schedule_delivery(self, app: Any, session_id: str, item: ConversationItem) -> None:
        """Keep durable acceptance independent of the HTTP sender and policy wait."""
        key = (current_workspace_id(), session_id)
        if not self._closing and self.dispatch is not None and key not in self._deliveries:
            task = start_admitted_task(
                self._deliver(app, session_id, item), name=f"startup-input-{session_id}"
            )
            if task is not None:
                self._deliveries[key] = task

    async def resume_framework_head(
        self, app: Any, conv: Conversation, *, idle_edge: bool = False
    ) -> None:
        """Resume a pending wake or its unsent successor on a runner without a host sweep."""
        key = (current_workspace_id(), conv.id)
        if idle_edge and key in self._native_wake_idle_edges:
            self._native_wake_idle_edges[key] = True
        if (
            self._closing
            or conv.archived
            or conv.labels.get(STARTUP_LABEL)
            in {
                "pending",
                "cancelled",
                "failed",
            }
        ):
            return
        pending = await asyncio.to_thread(self.conversations.list_pending_inputs, conv.id)
        head = next((row for row in pending if row.status != "failed"), None)
        if (
            head is not None
            and head.status == "in_progress"
            and isinstance(head.data, MessageData)
            and (
                (head.data.communication is not None and head.data.communication.kind == "system")
                or (idle_edge and _ordinary_wake_successor(conv, head))
            )
        ):
            self.schedule_delivery(app, conv.id, head)

    async def _fail_input(self, session_id: str, item: ConversationItem) -> bool:
        return await asyncio.to_thread(
            _transition_delivery, self.conversations, session_id, item.id, "failed", item
        )

    async def _deliver(
        self, app: Any, session_id: str, item: ConversationItem
    ) -> dict[str, Any] | None:
        return await self._deliver_input(app, session_id, item, selected=False)

    async def _deliver_input(
        self, app: Any, session_id: str, item: ConversationItem, *, selected: bool
    ) -> dict[str, Any] | None:
        if self._closing or self.dispatch is None:
            return None
        key = (current_workspace_id(), session_id)
        task = asyncio.current_task()
        assert task is not None
        if key in self._deliveries and self._deliveries[key] is not task:
            return None
        self._deliveries[key] = task
        context: StartupInputContext | None = None
        deferred = False
        peer_delivery = _is_peer_input(item)
        native_wake = _is_native_child_wake(item)
        if native_wake:
            self._native_wake_idle_edges[key] = False
        try:
            conv = await asyncio.to_thread(self.conversations.get_conversation, session_id)
            # A stale scheduled delivery must not pass a still-unconfirmed input.
            rows = await asyncio.to_thread(self.conversations.list_pending_inputs, session_id)
            current = next((row for row in rows if row.status != "failed"), None)
            if (
                conv is None
                or conv.labels.get(STARTUP_LABEL) == "cancelled"
                or current is None
                or current.id != item.id
                or current.status != "in_progress"
            ):
                return None
            options = (
                item.data.startup_options
                if isinstance(item.data, (MessageData, SlashCommandData))
                else None
            )
            context = StartupInputContext(
                app,
                Headers(
                    {
                        "x-omnigent-background-session-titles": "on"
                        if options and options.background_titles_enabled
                        else "off",
                    }
                ),
                item.created_by,
                item.id,
                peer_item=item if peer_delivery else None,
                native_child_wake=native_wake,
                # A child wake can start a turn between queue admission and delivery.
                wait_for_idle=not selected and _ordinary_wake_successor(conv, item),
            )
            if context.must_wait(conv):
                return None
            event = SessionEventInput(
                type=item.type,
                data={**item.data.model_dump(exclude={"startup_options"}), "stable_id": item.id},
                model_override=options.model_override if options else None,
                tools=options.tools if options else None,
            )
            if isinstance(item.data, MessageData) and item.data.communication is not None:
                event.data["communication"]["delivery_state"] = "unknown"
            response = await self.dispatch(context, session_id, event)
            if response.get("denied"):
                changed = await self._fail_input(session_id, item)
                if peer_delivery:
                    return response if changed else None
                await self._report_failure(
                    session_id,
                    item.id,
                    "The message is saved but could not be delivered. "
                    + str(response.get("reason", "Input denied by policy")),
                )
                return response
            if context.submitted:
                if not response.get("pending_id") and not response.get("item_id"):
                    # Native overlays such as /btw have no transcript echo.
                    from omnigent.server.routes.sessions import (
                        _build_new_item,
                        _publish_input_consumed,
                    )

                    receipt = _build_new_item(
                        event, "startup_command", created_by=item.created_by
                    ).model_copy(
                        update={
                            "stable_id": item.id,
                            "replaces_pending_id": item.id,
                            "exact_startup_receipt": True,
                        }
                    )
                    [saved] = await asyncio.to_thread(
                        self.conversations.append, session_id, [receipt]
                    )
                    _publish_input_consumed(
                        session_id,
                        saved,
                        cleared_pending_id=pending_inputs.make_pending_id(session_id, item.id),
                    )
                await asyncio.to_thread(
                    self.conversations.set_labels, session_id, {STARTUP_LABEL: "ready"}
                )
            return response
        except asyncio.CancelledError:
            raise
        except NativeChildWakeDeferred:
            if not native_wake or context is None or not context.submitted:
                raise
            deferred = await asyncio.to_thread(
                self.conversations.transition_pending_input,
                session_id,
                item.id,
                expected="incomplete",
                status="in_progress",
            )
            return None
        except Exception as exc:
            _logger.exception("Unable to deliver saved message for session %s", session_id)
            claimed = bool(context and context.submitted)
            uncertain = claimed and not isinstance(exc, (DispatchRefused, PeerInputRefused))
            if not uncertain:
                changed = await asyncio.to_thread(
                    _transition_delivery,
                    self.conversations,
                    session_id,
                    item.id,
                    "failed",
                    item,
                    "incomplete" if claimed else "in_progress",
                )
                if not changed:
                    return None
            if peer_delivery:
                return {"error": str(exc), "delivery_state": "unknown" if uncertain else "failed"}
            await self._report_failure(
                session_id,
                item.id,
                (
                    "The connection dropped while this message was being delivered, so "
                    "later messages wait behind it. Press Stop to get them back. "
                    if uncertain
                    else "The message is saved but could not be delivered. "
                )
                + str(exc)[:1000],
            )
            return {"error": str(exc), "delivery_state": "unknown" if uncertain else "failed"}
        finally:
            if self._deliveries.get(key) is task:
                self._deliveries.pop(key, None)
            idle_during_dispatch = self._native_wake_idle_edges.pop(key, False)
            if native_wake and context is not None and not context.submitted:
                deferred = True
            if (
                not self._closing
                and isinstance(item.data, MessageData)
                and item.data.communication is not None
                and item.data.communication.kind == "system"
            ):
                items = await asyncio.to_thread(self.conversations.list_pending_inputs, session_id)
                head = next((row for row in items if row.status != "failed"), None)
                if (
                    head is not None
                    and head.status == "in_progress"
                    and (head.id != item.id or (deferred and idle_during_dispatch))
                ):
                    if not native_wake or (
                        isinstance(head.data, MessageData)
                        and head.data.communication is not None
                        and head.data.communication.kind == "system"
                    ):
                        self.schedule_delivery(app, session_id, head)

    async def retry(self, session_id: str) -> bool:
        return await asyncio.to_thread(self.conversations.retry_failed_startup_inputs, session_id)

    async def retry_peer(self, app: Any, session: Conversation, receipt: ConversationItem) -> bool:
        if not await asyncio.to_thread(
            self.conversations.retry_failed_peer_input, session.id, receipt.id
        ):
            return False
        publish_peer_delivery_change(receipt, "queued")
        if session.host_id:
            self.host_changed(app, session.host_id)
        else:
            rows = await asyncio.to_thread(self.conversations.list_pending_inputs, session.id)
            head = next((row for row in rows if row.status != "failed"), None)
            if head is not None and head.status == "in_progress":
                self.schedule_delivery(app, session.id, head)
        return True

    async def cancel(self, session_id: str, reason: Literal["stop", "interrupt"]) -> None:
        from omnigent.runtime import session_stream

        retained = await asyncio.to_thread(
            self.conversations.cancel_startup_inputs, session_id, reason=reason
        )
        for input_id in retained:
            pending_inputs.resolve(
                session_id, pending_inputs.make_pending_id(session_id, input_id)
            )
        if retained:
            session_stream.publish(
                session_id,
                {"type": "session.startup_inputs.changed", "conversation_id": session_id},
            )
        task = self._deliveries.get((current_workspace_id(), session_id))
        if task is not None:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    async def _report_failure(
        self, session_id: str, failure_id: str, message: str, *, sandbox_failure: bool = False
    ) -> None:
        """Record a startup failure in the transcript and the session's status."""
        from omnigent.server.routes.sessions import _publish_sandbox_status, _publish_status

        if await asyncio.to_thread(self.conversations.get_conversation, session_id) is None:
            return

        await asyncio.to_thread(
            self.conversations.append,
            session_id,
            [
                NewConversationItem(
                    type="error",
                    response_id=f"startup_{failure_id}",
                    stable_id=uuid5(
                        NAMESPACE_URL, f"startup-failure:{session_id}:{failure_id}"
                    ).hex,
                    data=ErrorData(
                        source="execution", code="startup_input_failed", message=message
                    ),
                )
            ],
        )
        if sandbox_failure:
            _publish_sandbox_status(session_id, "failed", message)
        _publish_status(session_id, "failed", failure_origin="startup_input_failed")

    async def shutdown(self) -> None:
        self._closing = True
        tasks = [task for _, task, _ in self._workers.values()] + list(self._deliveries.values())
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        self._workers.clear()
        self._deliveries.clear()
