# Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Live client tool calls and saved transcript items share the session stream."""

from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest

from omnigent.entities.conversation import FunctionCallData, MessageData, NewConversationItem
from omnigent.runtime import session_stream
from omnigent.server.routes.sessions import routes_events
from omnigent.server.session_recovery import SessionRecovery
from omnigent.stores.conversation_store.sqlalchemy_store import SqlAlchemyConversationStore
from tests.server.routes.test_session_event_batches import _make_client


@pytest.mark.parametrize("versioned", [False, True])
async def test_transient_tool_keeps_wire_identity_without_storage_reads(versioned):
    store = Mock()
    journal = Mock() if versioned else None
    recovery = SessionRecovery(store, uuid4().hex, AsyncMock(), enabled=True, journal=journal)
    item = {
        "id": "fc_123456789abc",
        "call_id": "call_compute",
        "type": "function_call",
        "name": "compute",
        "arguments": "{}",
        "status": "action_required",
    }
    event = {"type": "response.output_item.done", "item": item.copy()}
    assert await recovery.prepare(event) is event
    assert event["item"] == item

    # A missing positioned row must still be suppressed after a reset.
    assert await recovery.prepare({**event, "item": {**item, "position": 1}}) is None
    with pytest.raises(session_stream.SubscriberEventTooLargeError):
        await recovery.prepare({**event, "_requires_saved_item": True})
    store.get_item.assert_not_called()
    if journal is not None:
        journal.item_version.assert_not_called()


async def test_legacy_tool_uuid_resolves_saved_identity_and_deduplicates_replay(db_uri):
    store = SqlAlchemyConversationStore(db_uri)
    sid = store.create_conversation().id
    journal = store.transcript_journal
    assert journal is not None
    recovery = SessionRecovery(store, sid, AsyncMock(), enabled=True, journal=journal)
    call = FunctionCallData(agent="model", name="compute", arguments="{}", call_id="call_saved")
    [saved] = store.append(
        sid, [NewConversationItem(type="function_call", response_id="turn", data=call)]
    )
    event = {"type": "response.output_item.done", "item": {"id": f"fc_{saved.id}"}}
    live = await recovery.prepare(event)
    assert live is not None
    assert live["item"] == saved.to_api_dict()
    assert live["_change_revision"] == journal.revision(sid)

    frames = [frame async for frame in recovery.events()]
    pages = [frame["items"] for frame in frames if frame["type"] == "session.snapshot_page"]
    assert pages == [[live["item"]]]
    assert await recovery.prepare(event) is None


def test_tool_ack_preserves_call_id_and_only_saved_message_gets_position(db_uri, monkeypatch):
    store = SqlAlchemyConversationStore(db_uri)
    sid = store.create_conversation(title="Tool acknowledgements").id
    content = [{"type": "input_text", "text": "compute"}]
    message = MessageData(role="user", content=content)
    [saved] = store.append(
        sid, [NewConversationItem(type="message", response_id="turn", data=message)]
    )
    runner = AsyncMock()
    monkeypatch.setattr(routes_events, "_get_runner_client", AsyncMock(return_value=runner))
    monkeypatch.setattr(
        routes_events,
        "_dispatch_session_event_to_runner",
        AsyncMock(return_value=Mock(item_id=saved.id, pending_id=None)),
    )

    def output(call_id):
        return {"type": "function_call_output", "data": {"call_id": call_id, "output": "42"}}

    with _make_client(store) as client:
        path = f"/sessions/{sid}/events"
        single = client.post(path, json=output("call_compute"))
        assert single.status_code == 202, single.text
        assert single.json() == {"queued": True, "item_id": "call_compute"}

        # A call ID can even coincide with an unrelated saved message ID.
        batch = client.post(
            path,
            json=[output(saved.id), {"type": "message", "data": message.model_dump()}],
        )
        assert batch.status_code == 202, batch.text
        tool_ack, message_ack = batch.json()
        assert tool_ack == {"queued": True, "item_id": saved.id}
        assert message_ack["item_id"] == saved.id
        assert message_ack["position"] == saved.position == 0
        assert message_ack["created_at"] == saved.created_at
