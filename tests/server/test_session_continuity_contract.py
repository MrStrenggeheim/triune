# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Exercise the server side of the shared client continuity cases."""

import json
from pathlib import Path
from unittest.mock import AsyncMock

import pytest

from omnigent.entities.conversation import MessageData, NewConversationItem
from omnigent.errors import ErrorCode, OmnigentError
from omnigent.server.schemas import SessionEventInput
from omnigent.server.session_command_receipts import SessionCommandReceipts
from omnigent.server.session_recovery import SessionRecovery
from omnigent.stores.conversation_store.sqlalchemy_store import SqlAlchemyConversationStore

CASES = json.loads(
    (Path(__file__).parents[2] / "shared/session-continuity.cases.json").read_text()
)
ITEMS = {row["id"]: row for row in CASES["items"]}


def message(row):
    return NewConversationItem(
        type="message",
        response_id=row["response_id"],
        data=MessageData(
            role=row["role"],
            agent=row.get("model"),
            content=row["content"],
            input_stable_id=row.get("input_stable_id"),
        ),
    )


async def test_replay_after_epoch_change_preserves_distinct_input_identities(db_uri):
    store = SqlAlchemyConversationStore(db_uri)
    sid = store.create_conversation().id
    saved = store.append(sid, [message(row) for row in CASES["items"]])
    recovery = SessionRecovery(
        store,
        sid,
        AsyncMock(),
        enabled=True,
        after_position=CASES["sync"]["last_position"],
        after_revision=0,
        stream_epoch="old",
    )
    start, *frames, complete = [event async for event in recovery.events()]
    assert start["phase"] == "start"
    assert complete == {**start, "phase": "complete"}
    sync = CASES["sync"]
    assert start["reset"] == sync["reset"]
    assert start["item_count"] == sync["item_count"]
    assert start["last_position"] == sync["last_position"]
    assert start["last_item_id"] == saved[-1].id
    assert start["stream_epoch"] != "old"
    assert [frame["item"]["id"] for frame in frames] == [row.id for row in saved]
    for frame, expected in zip(frames, CASES["items"], strict=True):
        assert frame["type"] == "response.output_item.done"
        for key, value in expected.items():
            if key != "id":
                assert frame["item"][key] == value


async def test_identified_retries_survive_receipt_store_reopen(db_uri):
    sid = SqlAlchemyConversationStore(db_uri).create_conversation().id
    dispatched = []
    for name in CASES["delivery"]["attempts"]:
        row = ITEMS[name]
        key = row["input_stable_id"]
        event = SessionEventInput(
            type="message", data={"role": "user", "content": row["content"], "stable_id": key}
        )

        async def dispatch(item_id=name):
            dispatched.append(item_id)
            return {"queued": True, "item_id": item_id}

        receipt = await SessionCommandReceipts(db_uri).execute(sid, None, key, event, dispatch)
        assert receipt == {"queued": True, "item_id": name}
    assert dispatched == CASES["delivery"]["dispatches"]


async def test_lost_ack_requires_matching_input_confirmation(db_uri):
    store = SqlAlchemyConversationStore(db_uri)
    sid = store.create_conversation().id
    first, other = CASES["delivery"]["dispatches"]
    key = ITEMS[first]["input_stable_id"]
    event = SessionEventInput(
        type="message", data={"role": "user", "content": ITEMS[first]["content"], "stable_id": key}
    )
    dispatch = AsyncMock(side_effect=TimeoutError())
    receipts = SessionCommandReceipts(db_uri)

    async def submit():
        return await receipts.execute(sid, None, key, event, dispatch, runner_input=True)

    with pytest.raises(OmnigentError) as lost:
        await submit()
    assert lost.value.code == ErrorCode.COMMAND_OUTCOME_UNKNOWN
    receipts.confirm_input(sid, ITEMS[other]["input_stable_id"], other)
    with pytest.raises(OmnigentError) as unresolved:
        await submit()
    assert unresolved.value.code == ErrorCode.COMMAND_OUTCOME_UNKNOWN
    receipts.confirm_input(sid, key, first)
    assert await submit() == {"queued": True, "item_id": first}
    dispatch.assert_awaited_once()


@pytest.mark.parametrize("cutoff", ["item", "response", "empty"])
def test_branch_excludes_later_parent_input_and_keeps_child_writes_local(db_uri, cutoff):
    store = SqlAlchemyConversationStore(db_uri)
    sid = store.create_conversation().id
    branch = CASES["branch"]
    saved = store.append(sid, [message(row) for row in CASES["items"]])
    by_name = dict(zip(ITEMS, saved, strict=True))
    boundary = by_name[branch["cutoff"]]
    child = store.fork_conversation(
        sid,
        up_to_item_id=boundary.id if cutoff == "item" else None,
        up_to_response_id=boundary.response_id if cutoff == "response" else None,
        empty_history=cutoff == "empty",
    )
    inherited = store.list_items(child.id, order="asc").data
    expected = CASES["emptyBranch"]["inherited"] if cutoff == "empty" else branch["inherited"]
    assert [row.data.content for row in inherited] == [ITEMS[name]["content"] for name in expected]
    assert {row.id for row in inherited}.isdisjoint(row.id for row in saved)
    store.append(child.id, [message(ITEMS["u2"])])
    assert store.list_items(sid, order="asc").data == saved
