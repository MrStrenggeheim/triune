"""Track human Codex steers separately from the dispatchable FIFO.

SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""

from __future__ import annotations

import asyncio
import re
from typing import Any

from omnigent.runtime import pending_inputs, session_stream
from omnigent.server.message_queue_store import MessageQueueStore
from omnigent.stores.conversation_store import ConversationStore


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
) -> None:
    """Save before forwarding. The observed turn can establish uncertainty only."""

    def insert(state: dict[str, Any], _: Any) -> None:
        state.setdefault("followups", {})[stable] = {
            "content": content,
            "author": author,
            "observed": observed_turn,
            "saved": saved,
            "state": "pending",
        }

    MessageQueueStore(store).mutate(session_id, "track_steer", insert)


def recovered_messages(
    state: dict[str, Any], session_id: str, author: str | None
) -> list[dict[str, Any]]:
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
        if row["state"] == "interrupted" and row["author"] == author
    ]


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


async def settle(
    store: ConversationStore,
    session_id: str,
    response_id: str,
    *,
    accepted: set[str],
    unconsumed: set[str],
    candidates: set[str] | None = None,
) -> None:
    """Serialize terminal evidence and Stop with exact mirror commits."""
    from omnigent.server.routes._sessions.orchestration import _persist_native_mirror

    queue = MessageQueueStore(store)

    def update(state: dict[str, Any], _: Any) -> dict[str, dict[str, Any]]:
        changed = {}
        for stable, row in state.get("followups", {}).items():
            if candidates is not None and stable not in candidates:
                continue
            if row.get("turn") not in (None, response_id):
                continue
            if stable in accepted:
                row["turn"] = response_id
            elif row["observed"] != response_id:
                continue
            if row["state"] == "interrupted":
                continue
            outcome = "interrupted" if stable in accepted and stable in unconsumed else "unknown"
            if row["state"] == outcome:
                continue
            row["state"] = outcome
            changed[stable] = row
            if state.get("inflight") == stable:
                state["messages"] = [m for m in state["messages"] if m["stableId"] != stable]
                state["inflight"] = None
                state.pop("selected_turn", None)
        return changed

    async def resolve() -> None:
        changed = await asyncio.to_thread(
            queue.mutate, session_id, "settle_steers", update, create=False
        )
        for stable, row in (changed or {}).items():
            pending_id = pending_inputs.make_pending_id(session_id, stable)
            if stable in accepted:
                pending_inputs.mark_lifecycle(
                    session_id,
                    stable,
                    stage="native_turn_accepted",
                    lifecycle_response_id=response_id,
                )
            if row["state"] == "interrupted":
                for entry in pending_inputs.hold_interrupted_followups(
                    session_id,
                    lifecycle_response_id=response_id,
                    stable_ids=[stable],
                ):
                    pending_inputs.release(session_id, entry)
            elif stable in accepted:
                pending_inputs.mark_delivery_unconfirmed(
                    session_id, stable, lifecycle_response_id=response_id
                )
            else:
                pending_inputs.mark_interrupted(session_id, [pending_id])
            if row["saved"]:
                await asyncio.to_thread(
                    store.transition_pending_input,
                    session_id,
                    stable,
                    expected="incomplete",
                    status=None,
                )
            _publish(session_id, stable, response_id, row["state"], row["author"])

    await _persist_native_mirror(session_id, resolve)


async def restore_exact(
    store: ConversationStore, session_id: str, stable: str
) -> pending_inputs.MatchedDrain:
    """Reattach original files and attribution after a restart or a late exact echo."""
    state = await asyncio.to_thread(MessageQueueStore(store).read, session_id)
    row = state.get("followups", {}).get(stable)
    if row:
        pending_inputs.record(
            session_id,
            row["content"],
            created_by=row["author"],
            stable_id=stable,
            sent_mid_turn=True,
            exact_receipt_only=True,
        )
        pending_inputs.mark_interrupted(
            session_id, [pending_inputs.make_pending_id(session_id, stable)]
        )
    return pending_inputs.hold_matching_submission(session_id, stable)


async def forget(
    store: ConversationStore, session_id: str, stable: str, *, consumed_turn: str | None = None
) -> None:
    def remove(state: dict[str, Any], _: Any) -> dict[str, Any] | None:
        # A late proxy failure cannot revoke the native turn's explicit acceptance.
        if not consumed_turn and state.get("followups", {}).get(stable, {}).get("turn"):
            return None
        return state.get("followups", {}).pop(stable, None)

    row = await asyncio.to_thread(
        MessageQueueStore(store).mutate, session_id, "forget_steer", remove, create=False
    )
    if row and consumed_turn:
        pending_inputs.resolve(session_id, pending_inputs.make_pending_id(session_id, stable))
        _publish(session_id, stable, consumed_turn, "consumed", row["author"])


def project_pending(
    session_id: str,
    pending: list[dict[str, Any]],
    state: dict[str, Any],
    active: str | None,
    viewer: str | None,
) -> list[dict[str, Any]]:
    known = {item["pending_id"]: item for item in pending}
    for stable, row in state.get("followups", {}).items():
        pending_id = pending_inputs.make_pending_id(session_id, stable)
        if row["state"] == "interrupted" or row["author"] != viewer:
            known.pop(pending_id, None)
            continue
        item = known.setdefault(
            pending_id,
            {
                "pending_id": pending_id,
                "item_id": stable,
                "content": row["content"],
                **({"created_by": row["author"]} if row["author"] else {}),
            },
        )
        if (
            row["state"] != "pending"
            or not active
            or active != row["observed"]
            or not item.get("sent_mid_turn")
        ):
            item.pop("sent_mid_turn", None)
            item["delivery_state"] = "unknown"
        else:
            item.pop("delivery_state", None)
    return list(known.values())
