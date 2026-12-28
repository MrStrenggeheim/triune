"""Durable after-turn FIFO, serialized on the conversation's existing row lock.

SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""

from __future__ import annotations

import json
from collections.abc import Callable
from copy import deepcopy
from typing import Any, TypeVar
from uuid import uuid4

from sqlalchemy import BigInteger, Column, MetaData, Table, Text, insert, or_, select, update
from sqlalchemy.orm import Session

from omnigent.db.db_models import (
    SqlConversation,
    SqlConversationItem,
    SqlConversationMetadata,
    SqlSessionCommandReceipt,
    Uuid16,
    current_workspace_id,
)
from omnigent.db.enum_codecs import encode_item_status
from omnigent.db.utils import (
    get_or_create_engine,
    make_named_managed_session_maker,
    run_write_transaction,
)
from omnigent.entities.conversation import ConversationItem, MessageData
from omnigent.errors import ErrorCode, OmnigentError
from omnigent.runtime.session_stream import mark_items_changed
from omnigent.server.routes._auth_helpers import attribution_user
from omnigent.server.schemas import SessionEventInput
from omnigent.server.session_command_receipts import DispatchRefused, _fingerprint, _input_key
from omnigent.stores.conversation_store import PENDING_INPUT_RESPONSE_ID, ConversationStore

_T = TypeVar("_T")
queue_table = Table(
    "omnigent_message_queues",
    MetaData(),
    Column("workspace_id", BigInteger, primary_key=True),
    Column("conversation_id", Uuid16(), primary_key=True),
    Column("payload", Text, nullable=False),
)


def _queued_fingerprint(message: dict[str, Any]) -> str:
    event = SessionEventInput.model_validate(message["event"])
    if message.get("command"):
        event = event.model_copy(update={"type": message["command"]})
    return _fingerprint(attribution_user(message["author"]), event)


class MessageQueueStore:
    def __init__(self, conversations: ConversationStore) -> None:
        self.conversations = conversations
        storage_location = conversations.storage_location
        self.split_database = conversations.conversation_storage_location not in (
            None,
            storage_location,
        )
        self.session = make_named_managed_session_maker(
            get_or_create_engine(storage_location),
            query_name_prefix="omnigent.message_queue",
            immediate=True,
        )

    def mutate(
        self,
        session_id: str,
        operation: str,
        callback: Callable[[dict[str, Any], Session], _T],
        *,
        create: bool = True,
    ) -> _T | None:
        def write(session: Session) -> _T | None:
            conversation = session.scalar(
                select(SqlConversationMetadata)
                .where(
                    SqlConversationMetadata.workspace_id == current_workspace_id(),
                    SqlConversationMetadata.id == session_id,
                )
                .with_for_update()
            )
            if conversation is None:
                if not create:
                    return None
                raise ValueError("Chat no longer exists")
            condition = (queue_table.c.workspace_id == current_workspace_id()) & (
                queue_table.c.conversation_id == session_id
            )
            raw = session.scalar(select(queue_table.c.payload).where(condition))
            if raw is None and not create:
                return None
            state = (
                json.loads(raw)
                if raw
                else {
                    "messages": [],
                    "turn": None,
                    "ready": False,
                    "inflight": None,
                }
            )
            if "pending_receipt_change" in state:
                self._finish_split_change(session_id, state)
            result = callback(state, session)
            if state.get("suspended") == []:
                del state["suspended"]
            payload = json.dumps(state)
            if raw is None:
                session.execute(
                    insert(queue_table).values(
                        workspace_id=current_workspace_id(),
                        conversation_id=session_id,
                        payload=payload,
                    )
                )
            elif payload != raw:
                session.execute(update(queue_table).where(condition).values(payload=payload))
            return result

        return run_write_transaction(self.session, operation, write)

    def read(self, session_id: str) -> dict[str, Any]:
        with self.session("read") as session:
            raw = session.scalar(
                select(queue_table.c.payload).where(
                    queue_table.c.workspace_id == current_workspace_id(),
                    queue_table.c.conversation_id == session_id,
                )
            )
            state = json.loads(raw) if raw else {"messages": [], "inflight": None}
        if "pending_receipt_change" in state:
            finished = self.mutate(session_id, "finish_receipt_change", lambda current, _: current)
            assert finished is not None
            return finished
        return state

    @staticmethod
    def _lock_transcript(session: Session, session_id: str) -> None:
        # Pending-input writers serialize on the transcript conversation row.
        session.scalar(
            select(SqlConversation.id)
            .where(
                SqlConversation.workspace_id == current_workspace_id(),
                SqlConversation.id == session_id,
            )
            .with_for_update()
        )

    def has_saved_input(self, session: Session, session_id: str, ids: list[str]) -> bool:
        """Check for a competing transcript receipt while holding the queue lock."""
        if self.split_database:
            return any(self.conversations.get_item(session_id, key) is not None for key in ids)
        self._lock_transcript(session, session_id)
        existing = session.scalar(
            select(SqlConversationItem.id)
            .where(
                SqlConversationItem.workspace_id == current_workspace_id(),
                SqlConversationItem.conversation_id == session_id,
                SqlConversationItem.id.in_(ids),
            )
            .limit(1)
        )
        return existing is not None

    @staticmethod
    def confirmed_input(
        session: Session, session_id: str, message: dict[str, Any], *, item_id: str | None = None
    ) -> bool:
        """Share stable input receipts with /events even when a native mirror changes the ID."""
        key = _input_key(message["stableId"])
        receipt = session.get(SqlSessionCommandReceipt, (current_workspace_id(), session_id, key))
        if receipt is None and item_id is None:
            return False
        fingerprint = _queued_fingerprint(message)
        if receipt is not None:
            if item_id is None and (
                receipt.fingerprint != fingerprint or not receipt.acknowledgement
            ):
                raise ValueError("This input id already belongs to another submission")
            return True
        session.add(
            SqlSessionCommandReceipt(
                workspace_id=current_workspace_id(),
                conversation_id=session_id,
                operation_key=key,
                fingerprint=fingerprint,
                acknowledgement=json.dumps({"queued": True, "item_id": item_id}),
            )
        )
        return True

    def replacement_receipt(self, session_id: str, stable: str) -> ConversationItem | None:
        """Native mirrors can replace the pending row under a different item and turn ID."""
        after = None
        while True:
            page = self.conversations.list_items(
                session_id, type="message", order="desc", after=after
            )
            for row in page.data:
                data = row.data
                if (
                    isinstance(data, MessageData)
                    and data.role == "user"
                    and stable in (data.input_stable_id, data.settled_input_id)
                ):
                    return row
            if not page.has_more or not page.last_id:
                return None
            after = page.last_id

    def child_reply_receipt(
        self, session_id: str, stable: str, actor: str | None, event: SessionEventInput
    ) -> str | None:
        """Reconcile a direct retry with the queue before forwarding to the child again."""
        state = self.read(session_id)
        fingerprint = _fingerprint(attribution_user(actor), event)
        with self.session("child_reply_receipt") as db:
            row = db.get(
                SqlSessionCommandReceipt, (current_workspace_id(), session_id, _input_key(stable))
            )
            if row is not None:
                if row.fingerprint == fingerprint and row.acknowledgement:
                    item_id = json.loads(row.acknowledgement).get("item_id")
                    if item_id:
                        return item_id
                raise DispatchRefused("input_stable_id_conflict", code=ErrorCode.CONFLICT)
        drafts = [*state["messages"], *state.get("suspended", [])]
        draft = next((m for m in drafts if m["stableId"] == stable), None)
        if draft is None:
            return None
        if state.get("inflight") == stable and fingerprint == _queued_fingerprint(draft):
            # The mirror can commit before the queue observer records its acknowledgement.
            mirror = self.replacement_receipt(session_id, stable)
            if mirror is not None:
                return mirror.id
        raise DispatchRefused("input_stable_id_conflict", code=ErrorCode.CONFLICT)

    def suspend_author(self, session_id: str, snapshot: dict[str, Any]) -> dict[str, Any] | None:
        """Park only unsent drafts from the denied head's author under the queue lock."""
        author = snapshot["messages"][0]["author"]

        def suspend(state: dict[str, Any], session: Session) -> dict[str, Any] | None:
            if state["inflight"] or state != snapshot:
                return None
            drafts = [m for m in state["messages"] if m["author"] == author]
            ids = [m["stableId"] for m in drafts]
            if any(key in state.get("followups", {}) for key in ids) or self.has_saved_input(
                session, session_id, ids
            ):
                return None
            state["messages"] = [m for m in state["messages"] if m["author"] != author]
            if any(m.get("selected") for m in drafts) and not any(
                m.get("selected") for m in state["messages"]
            ):
                state.pop("selected_turn", None)
            for draft in drafts:
                draft.pop("selected", None)
                draft["error"] = "Send permission was revoked. Review this saved draft."
            state.setdefault("suspended", []).extend(drafts)
            return state

        return self.mutate(session_id, "suspend_author", suspend, create=False)

    def require_empty_for_switch(self, session_id: str) -> None:
        """Check all senders, including messages waiting inside a chat after a restart."""
        state = self.read(session_id)
        if any(state.get(key) for key in ("messages", "inflight", "followups", "control_turn")):
            raise OmnigentError(
                "Wait for pending messages to be read and send or remove any shelf messages "
                "before switching.",
                code=ErrorCode.CONFLICT,
            )

    def change_message(
        self, session_id: str, action: str, change: Callable[[dict[str, Any], Session], str | None]
    ) -> None:
        """Validate and apply a queue edit, including its failed pending receipt."""
        token = uuid4().hex

        def write(state: dict[str, Any], session: Session) -> str | None:
            # Separate databases need a durable intent before removing the remote receipt.
            after = deepcopy(state) if self.split_database and state.get("inflight") else state
            receipt_id = change(after, session)
            if receipt_id is None:
                if after is not state:
                    state.update(after)
                return None
            if self.split_database:
                receipt = self.conversations.get_item(session_id, receipt_id)
                if (
                    receipt is None
                    or receipt.status != "failed"
                    or receipt.response_id != PENDING_INPUT_RESPONSE_ID
                ):
                    raise OmnigentError(
                        "Wait for the delivery receipt before changing this message",
                        code=ErrorCode.CONFLICT,
                    )
                state["pending_receipt_change"] = {
                    "id": receipt_id,
                    "after": after,
                    "token": token,
                }
            else:
                self._lock_transcript(session, session_id)
                row = session.scalar(
                    select(SqlConversationItem).where(
                        SqlConversationItem.workspace_id == current_workspace_id(),
                        SqlConversationItem.conversation_id == session_id,
                        SqlConversationItem.id == receipt_id,
                        SqlConversationItem.response_id == PENDING_INPUT_RESPONSE_ID,
                        SqlConversationItem.status == encode_item_status("failed"),
                    )
                )
                if row is None:
                    raise OmnigentError(
                        "Wait for the delivery receipt before changing this message",
                        code=ErrorCode.CONFLICT,
                    )
                if action == "send":
                    row.status = encode_item_status("in_progress")
                else:
                    session.delete(row)
            return receipt_id

        if self.mutate(session_id, action, write) is None:
            return
        if self.split_database:
            if self.read(session_id).get("completed_receipt_change") != token:
                raise OmnigentError(
                    "Delivery receipt changed concurrently", code=ErrorCode.CONFLICT
                )
        else:
            mark_items_changed(session_id, reset=True)

    def _finish_split_change(self, session_id: str, state: dict[str, Any]) -> None:
        """Finish a prepared mutation under the queue lock, including after process loss."""
        intent = state.pop("pending_receipt_change")
        removed = self.conversations.transition_pending_input(
            session_id, intent["id"], expected="failed", status=None
        )
        if not removed and self.conversations.get_item(session_id, intent["id"]) is not None:
            return
        state.clear()
        state.update(intent["after"])
        state["completed_receipt_change"] = intent["token"]

    def host_session_ids(self, host_id: str) -> list[str]:
        """Sessions on *host_id* with messages on the shelf or waiting for the agent.

        A sub-agent's session names no host; it uses the runner of one that does.
        """
        runners = select(SqlConversationMetadata.runner_id).where(
            SqlConversationMetadata.workspace_id == current_workspace_id(),
            SqlConversationMetadata.host_id == host_id,
            SqlConversationMetadata.runner_id.is_not(None),
        )
        with self.session("list_host_queues") as session:
            return list(
                session.scalars(
                    select(queue_table.c.conversation_id)
                    .join(
                        SqlConversationMetadata,
                        (SqlConversationMetadata.workspace_id == queue_table.c.workspace_id)
                        & (SqlConversationMetadata.id == queue_table.c.conversation_id),
                    )
                    .where(
                        queue_table.c.workspace_id == current_workspace_id(),
                        or_(
                            SqlConversationMetadata.host_id == host_id,
                            SqlConversationMetadata.runner_id.in_(runners),
                        ),
                        # Suspended drafts and drained queues need no host sweep.
                        or_(
                            queue_table.c.payload.contains('"messages": [{'),
                            queue_table.c.payload.contains('"followups": {"'),
                        ),
                    )
                )
            )

    def session_ids(self) -> list[tuple[int, str]]:
        with self.session("recover_queues") as session:
            return [
                (row[0], row[1])
                for row in session.execute(
                    select(queue_table.c.workspace_id, queue_table.c.conversation_id).join(
                        SqlConversationMetadata,
                        (SqlConversationMetadata.workspace_id == queue_table.c.workspace_id)
                        & (SqlConversationMetadata.id == queue_table.c.conversation_id),
                    )
                )
            ]
