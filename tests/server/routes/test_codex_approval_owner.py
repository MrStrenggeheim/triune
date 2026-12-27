# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Codex hook and verdict routes with isolated SQLite and fake native RPCs."""

from __future__ import annotations

import asyncio
import json
from dataclasses import replace
from unittest.mock import AsyncMock, Mock

import httpx
import pytest

from omnigent.entities import NewConversationItem, ResourceEventData
from omnigent.harnesses.codex_native import forwarder
from omnigent.harnesses.codex_native.elicitation import codex_elicitation_id
from omnigent.runtime import pending_elicitations
from omnigent.server import _elicitation_registry, session_live_state
from omnigent.server.routes import sessions
from omnigent.server.routes._sessions import orchestration
from omnigent.server.routes.sessions import routes_elicitations, routes_events, routes_hooks
from omnigent.stores.conversation_store.sqlalchemy_store import SqlAlchemyConversationStore
from tests.harnesses.codex_native.session._support import _FakeCodexAppServerClient
from tests.server.helpers import start_session_stream_collector

pytestmark = pytest.mark.asyncio

_COMMAND = {
    "id": 0,
    "method": "item/commandExecution/requestApproval",
    "params": {"threadId": "thread", "turnId": "turn", "itemId": "item", "command": "fixture"},
}


@pytest.fixture
async def hook(app, db_uri, monkeypatch):
    store = SqlAlchemyConversationStore(db_uri)
    sid = store.create_conversation().id
    stream = await start_session_stream_collector(sid)
    tracker = forwarder._CodexElicitationTaskTracker()
    forward = AsyncMock()
    interrupt = AsyncMock()
    monkeypatch.setattr(routes_hooks, "_forward_session_change_to_runner", interrupt)
    writes = AsyncMock()
    monkeypatch.setattr(orchestration, "_forward_approval_to_runner", forward)
    for route in (routes_events, routes_elicitations):
        monkeypatch.setattr(route, "_apply_pending_policy_ask_writes", writes)
    monkeypatch.setattr(sessions, "_HARNESS_ELICITATION_REPARK_GRACE_S", 0)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        try:
            yield client, sid, stream, tracker, store, writes
        finally:
            await tracker.close()
            await asyncio.gather(*sessions._deferred_elicitation_clear_tasks)
            await stream.stop()
            pending_elicitations.set_count_persist_hook(None)
            session_live_state.configure(None)
    forward.assert_not_awaited()
    interrupt.assert_not_awaited()


async def _submit(client, sid, eid, result, *, url=False):
    if url:
        return await client.post(f"/v1/sessions/{sid}/elicitations/{eid}/resolve", json=result)
    return await client.post(
        f"/v1/sessions/{sid}/events",
        json={"type": "approval", "data": {"elicitation_id": eid, **result}},
    )


def _unavailable(response):
    assert response.status_code == 409, response.text
    assert response.json()["error"]["code"] == "elicitation_unavailable"
    assert response.json()["error"]["message"]
    assert "queued" not in response.json()


@pytest.mark.parametrize("action", ["accept", "decline"])
async def test_reopened_link_reports_only_a_current_scoped_verdict(hook, monkeypatch, action):
    client, sid, stream, tracker, store, writes = hook
    native = _FakeCodexAppServerClient()
    tracker.start(client, native, session_id=sid, event=_COMMAND)
    eid = (await stream.next_event())["elicitation_id"]
    path = f"/v1/sessions/{sid}/elicitations/{eid}"
    assert (await client.get(path)).json()["status"] == "pending"
    assert (await _submit(client, sid, eid, {"action": action}, url=True)).status_code == 202
    await asyncio.wait_for(tracker.drain(), 5)

    verdicts = sessions._harness_pre_resolved_elicitations
    verdict = verdicts[eid]
    assert (await client.get(path)).json() == {"status": "resolved", "resolution": "confirmed"}
    assert verdicts[eid] is verdict
    assert writes.await_count == 1

    other = store.create_conversation().id
    assert (await client.get(f"/v1/sessions/{other}/elicitations/{eid}")).json() == {
        "status": "resolved"
    }
    for incomplete in (
        replace(verdict, result=None),
        replace(verdict, request_fingerprint=None),
        replace(verdict, created_at=0),
    ):
        monkeypatch.setitem(verdicts, eid, incomplete)
        assert (await client.get(path)).json() == {"status": "resolved"}


async def test_repost_uses_same_card_and_replacement_owner_cannot_collect_its_answer(
    hook, monkeypatch
):
    client, sid, stream, tracker, store, writes = hook
    first, replacement = _FakeCodexAppServerClient(), _FakeCodexAppServerClient()
    posted = []
    monkeypatch.setattr(forwarder, "_elicitation_retry_sleep", AsyncMock())

    async def lose_first_hook_reply(request):
        envelope = json.loads(request.content)
        posted.append(envelope)
        response = await client.post(request.url.path, json=envelope)
        if len(posted) == 1:
            raise httpx.ReadError("lost hook reply", request=request)
        return response

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(lose_first_hook_reply), base_url="http://test"
    ) as bridge:
        tracker.start(bridge, first, session_id=sid, event=_COMMAND)
        card = await stream.next_event()
        eid = card["elicitation_id"]
        assert eid == codex_elicitation_id(sid, _COMMAND["method"], posted[0]["id"])
        other = store.create_conversation().id
        _unavailable(await _submit(client, other, eid, {"action": "accept"}))
        writes.assert_not_awaited()
        result = {"action": "accept"}
        assert (await _submit(client, sid, eid, result)).status_code == 202
        await asyncio.wait_for(tracker.drain(), 5)
        assert posted == [posted[0], posted[0]]
        assert first.responses == [(0, {"decision": "accept"})]
        tracker.start(bridge, replacement, session_id=sid, event=_COMMAND)
        while (item := await stream.next_event())["type"] != "response.elicitation_request":
            pass
        current = item["elicitation_id"]
        assert current != eid
        assert (await _submit(client, sid, eid, result, url=True)).status_code == 202
        _unavailable(await _submit(client, sid, eid, {"action": "decline"}))
        assert writes.await_count == 1
        assert not replacement.responses
        assert (await _submit(client, sid, current, {"action": "decline"})).status_code == 202
        await asyncio.wait_for(tracker.drain(), 5)
        assert replacement.responses == [(0, {"decision": "decline"})]


async def test_expired_hook_refuses_both_routes_while_replacement_waits(hook, monkeypatch):
    client, sid, stream, tracker, _, writes = hook
    with monkeypatch.context() as patch:
        patch.setattr(sessions, "_CODEX_NATIVE_ELICITATION_HOOK_TIMEOUT_S", 0)
        expired = await client.post(
            f"/v1/sessions/{sid}/hooks/codex-elicitation-request", json=_COMMAND
        )
    assert expired.status_code == 200 and not expired.content
    eid = (await stream.next_event())["elicitation_id"]
    assert eid == codex_elicitation_id(sid, _COMMAND["method"], 0)
    assert (await stream.next_event())["reason"] == "unanswered"
    assert (await client.get(f"/v1/sessions/{sid}/elicitations/{eid}")).json() == {
        "status": "resolved"
    }
    native = _FakeCodexAppServerClient()
    tracker.start(client, native, session_id=sid, event=_COMMAND)
    current = (await stream.next_event())["elicitation_id"]
    assert current != eid
    for url in (False, True):
        _unavailable(
            await _submit(
                client, sid, eid, {"action": "accept", "_meta": {"persist": "always"}}, url=url
            )
        )
    writes.assert_not_awaited()
    assert eid not in sessions._harness_pre_resolved_elicitations
    assert pending_elicitations.count_for(sid) == 1
    assert not native.responses
    assert (await _submit(client, sid, current, {"action": "accept"}, url=True)).status_code == 202
    await asyncio.wait_for(tracker.drain(), 5)
    assert native.responses == [(0, {"decision": "accept"})]


async def test_standalone_link_loses_question_expiry_evidence_on_restart(hook, monkeypatch):
    client, sid, stream, _, _, _ = hook
    monkeypatch.setattr(sessions, "_CODEX_NATIVE_ELICITATION_HOOK_TIMEOUT_S", 0)
    expired = await client.post(
        f"/v1/sessions/{sid}/hooks/codex-elicitation-request",
        json={
            "id": 7,
            "method": "item/tool/requestUserInput",
            "params": {"questions": [{"id": "q", "question": "Pick"}]},
        },
    )
    assert expired.status_code == 200 and not expired.content
    eid = (await stream.next_event())["elicitation_id"]
    assert (await stream.next_event())["reason"] == "unanswered"
    _elicitation_registry.reset_for_tests()
    pending_elicitations.reset_for_tests()
    assert (await client.get(f"/v1/sessions/{sid}/elicitations/{eid}")).json() == {
        "status": "resolved"
    }


async def test_disconnect_during_answer_persistence_rejoins_same_hook(hook, monkeypatch):
    from omnigent.server.routes import _question_receipts

    client, sid, stream, _, store, writes = hook
    path = f"/v1/sessions/{sid}/hooks/codex-elicitation-request"
    event = {
        "id": 7,
        "method": "item/tool/requestUserInput",
        "params": {"questions": [{"id": "q", "question": "Pick"}]},
    }
    original = asyncio.create_task(client.post(path, json=event))
    persist = _question_receipts.record_question_receipt

    async def sever(*args):
        original.cancel()
        with pytest.raises(asyncio.CancelledError):
            await original
        return await persist(*args)

    monkeypatch.setattr(_question_receipts, "record_question_receipt", sever)
    eid = (await stream.next_event())["elicitation_id"]
    reply = {"action": "accept", "content": {"q": "blue"}}
    assert (await _submit(client, sid, eid, reply)).status_code == 202
    rejoined = await asyncio.wait_for(client.post(path, json=event), 3)
    assert rejoined.json() == {"answers": {"q": {"answers": ["blue"]}}}
    assert (await _submit(client, sid, eid, reply)).status_code == 202
    assert writes.await_count == 1
    assert len(store.list_items(sid, type="resource_event").data) == 1


@pytest.mark.parametrize("secret", [False, True])
async def test_nonblocking_question_retries_require_exact_answer_after_restart(hook, secret):
    client, sid, stream, tracker, store, writes = hook
    native = _FakeCodexAppServerClient()
    event = {
        "id": 0,
        "method": "item/tool/requestUserInput",
        "params": {
            "threadId": "thread",
            "turnId": "turn",
            "itemId": "item",
            "isBlocking": False,
            "questions": [{"id": "q", "question": "Pick", "isSecret": secret}],
        },
    }
    tracker.start(client, native, session_id=sid, event=event)
    eid = (await stream.next_event())["elicitation_id"]
    await tracker.resolve_by_terminal_turn_event(
        client,
        codex_client=native,
        session_id=sid,
        params={"threadId": "thread", "turnId": "turn"},
    )
    reply = {"action": "accept", "content": {"q": "blue"}}
    responses = await asyncio.gather(
        *(_submit(client, sid, eid, reply, url=url) for url in (True, False))
    )
    assert [r.status_code for r in responses] == [202, 202]
    await asyncio.wait_for(tracker.drain(), 5)
    assert native.responses == [(0, {"answers": {"q": {"answers": ["blue"]}}})]
    _elicitation_registry.reset_for_tests()
    pending_elicitations.reset_for_tests()
    # A bare link cannot verify the receipt that a retry with the exact answer can.
    assert (await client.get(f"/v1/sessions/{sid}/elicitations/{eid}")).json() == {
        "status": "resolved"
    }
    retry = await _submit(client, sid, eid, reply)
    if secret:
        _unavailable(retry)
    else:
        assert retry.status_code == 202, retry.text
    for changed in (
        {"content": {"q": "green"}},
        {"content": {"q": "blue", "extra": True}},
        {"action": "decline"},
        {"_meta": {"persist": "always"}},
    ):
        _unavailable(await _submit(client, sid, eid, {**reply, **changed}, url=True))
    assert writes.await_count == 1
    assert pending_elicitations.count_for(sid) == 0
    [receipt] = store.list_items(sid, type="resource_event").data
    source = receipt.data.resource["source"]
    assert source["item_id"] == "item"
    # A cold re-park knows the original request but must never recreate
    # the prompt or give the hook a decision based on transcript history.
    repost = await asyncio.wait_for(
        client.post(
            f"/v1/sessions/{sid}/hooks/codex-elicitation-request",
            json={**event, "id": source["codex_request_id"]},
        ),
        3,
    )
    assert repost.status_code == 200 and not repost.content
    assert pending_elicitations.count_for(sid) == 0
    if secret:
        assert "blue" not in receipt.model_dump_json()


async def test_async_item_keeps_its_identity_and_receipt_across_loss_of_waiters(hook, monkeypatch):
    from omnigent.harnesses.codex_native.async_questions import async_question_answer_client_id

    client, sid, stream, tracker, store, writes = hook
    native = _FakeCodexAppServerClient(response={"result": {"thread": {"turns": []}}})
    event = {
        "id": "item",
        "method": "item/completed",
        "params": {
            "threadId": "thread",
            "turnId": "turn",
            "item": {
                "id": "item",
                "type": "agentMessage",
                "delivery": "async",
                "questions": [{"title": "Pick", "options": ["Blue", "Green"]}],
            },
        },
    }
    tracker.start(client, native, session_id=sid, event=event)
    eid = (await stream.next_event())["elicitation_id"]
    assert eid == codex_elicitation_id(sid, "item/completed", "item")
    reply = {"action": "accept", "content": {"question_0": "Blue"}}
    assert (await _submit(client, sid, eid, reply)).status_code == 202
    await asyncio.wait_for(tracker.drain(), 5)
    _elicitation_registry.reset_for_tests()
    pending_elicitations.reset_for_tests()
    assert (await _submit(client, sid, eid, reply, url=True)).status_code == 202
    assert writes.await_count == 1
    [receipt] = store.list_items(sid, type="resource_event").data
    source = receipt.data.resource["source"]
    assert source["codex_request_id"] == source["item_id"] == "item"
    assert source["native_client_id"] == async_question_answer_client_id("thread", "item")
    assert not native.responses
    assert [name for name, _ in native.requests] == ["thread/read", "turn/start"]
    assert native.requests[-1][1]["clientUserMessageId"] == source["native_client_id"]

    # Once outside the bounded read, this answer cannot prove a retry.
    store.append(
        sid,
        [
            NewConversationItem(
                type="resource_event",
                response_id="other",
                data=ResourceEventData(
                    resource_type="file", event_type="session.resource.created", resource_id=str(i)
                ),
            )
            for i in range(100)
        ],
    )
    read = Mock(wraps=store.list_items)
    monkeypatch.setattr(SqlAlchemyConversationStore, "list_items", read)
    _unavailable(await _submit(client, sid, eid, reply))
    read.assert_called_once_with(sid, type="resource_event", order="desc", limit=100)
    assert writes.await_count == 1
