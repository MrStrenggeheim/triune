"""Queued admission is durable, FIFO and independent of browser subscriptions.

SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""

from __future__ import annotations

import asyncio
import contextlib
import json
from typing import Any
from unittest.mock import AsyncMock
from uuid import uuid4

import httpx
import pytest
import pytest_asyncio
from fastapi import HTTPException

from omnigent.entities import MessageData, NewConversationItem
from omnigent.errors import ErrorCode, OmnigentError
from omnigent.runtime import pending_elicitations, pending_inputs, session_stream
from omnigent.runtime.claude_questions import CLAUDE_QUESTION_EVENT
from omnigent.server.claude_questions import pending_claude_questions
from omnigent.server.message_queue import QueuedStartupInputs
from omnigent.server.routes._sessions.common import _session_status_cache
from omnigent.server.session_orchestration import PEER_STOP_LABEL
from omnigent.stores.conversation_store import STARTUP_LABEL
from omnigent.stores.file_store.sqlalchemy_store import SqlAlchemyFileStore
from tests._helpers.polling import poll_until_async
from tests.server.helpers import create_test_agent
from tests.server.integration.test_managed_launch_failure_teardown import _Env
from tests.server.integration.test_managed_launch_failure_teardown import (
    teardown_env as teardown_env,
)
from tests.server.integration.test_managed_startup_inputs import auth_app as auth_app
from tests.server.integration.test_managed_startup_inputs import (
    startup_permissions as startup_permissions,
)
from tests.server.integration.test_sessions_attribution import _bind_runner
from tests.server.integration.test_sessions_web_send_stable_id import _stub_runner

pytestmark = pytest.mark.asyncio


@pytest_asyncio.fixture
async def queue_env(teardown_env: _Env, monkeypatch):
    env = teardown_env

    async def relay_ready(*args, **kwargs):
        pass

    monkeypatch.setattr("omnigent.server.routes.sessions._ensure_runner_relay_ready", relay_ready)
    startup = env.app.state.startup_inputs
    try:
        yield env
    finally:
        await startup.shutdown()
        pending_inputs.reset_for_tests()


def message(text: str, *, stable_id: str | None = None) -> dict[str, Any]:
    stable_id = stable_id or uuid4().hex
    return {
        "queueId": f"q_{stable_id}",
        "stableId": stable_id,
        "text": text,
        "event": {
            "type": "message",
            "data": {
                "role": "user",
                "stable_id": stable_id,
                "content": [{"type": "input_text", "text": text}],
            },
        },
    }


async def session(env: _Env) -> str:
    agent = await create_test_agent(env.client)
    created = await env.client.post("/v1/sessions", json={"agent_id": agent["id"]})
    assert created.status_code == 201, created.text
    session_id = created.json()["id"]
    env.conv_store.set_runner_id(session_id, uuid4().hex)
    _session_status_cache[session_id] = "running"
    return session_id


@pytest.mark.parametrize("latest", ["idle", "running"])
async def test_enqueue_observes_turn_change_before_insert(queue_env, monkeypatch, latest):
    from omnigent.server.routes._sessions.common import _session_active_response_cache

    env = queue_env
    session_id = await session(env)
    queue = env.app.state.startup_inputs.message_queue
    _session_status_cache[session_id] = "running" if latest == "idle" else "idle"
    if latest == "idle":
        _session_active_response_cache[session_id] = "current"
    original = asyncio.to_thread

    async def change_turn_before_write(func, *args, **kwargs):
        if func == queue.store.mutate and args[1] == "enqueue":
            _session_status_cache[session_id] = latest
            if latest == "idle":
                _session_active_response_cache.pop(session_id, None)
            else:
                _session_active_response_cache[session_id] = "current"
            await queue.status(env.app, session_id, latest, "current")
        return await original(func, *args, **kwargs)

    monkeypatch.setattr(asyncio, "to_thread", change_turn_before_write)
    forwarded = []
    runner = _stub_runner(monkeypatch, forwarded)
    try:
        path = f"/v1/sessions/{session_id}/queued-messages"
        result = await env.client.post(path, json=message("after this turn"))
        assert result.status_code == 201, result.text
        if latest == "idle":
            await poll_until_async(lambda: bool(forwarded), timeout_s=5)
            assert "after this turn" in json.dumps(forwarded)
        else:
            assert queue.store.read(session_id)["turn"] == "current"
            assert not forwarded
    finally:
        _session_active_response_cache.pop(session_id, None)
        await runner.aclose()


@pytest.mark.parametrize(
    "reported", ["completed", "inProgress", "failed", "unknown", "newer", "retry", "approval"]
)
async def test_queue_rechecks_only_matching_completed_native_turn(
    queue_env, monkeypatch, reported
):
    from omnigent._wrapper_labels import CODEX_NATIVE_WRAPPER_VALUE, WRAPPER_LABEL_KEY
    from omnigent.server.routes._sessions.common import _session_active_response_cache
    from omnigent.server.routes._sessions.helpers import _publish_turn_retry

    env = queue_env
    session_id = await session(env)
    env.conv_store.set_labels(session_id, {WRAPPER_LABEL_KEY: CODEX_NATIVE_WRAPPER_VALUE})
    _session_active_response_cache[session_id] = "codex_current"
    forwarded = []
    runner = _stub_runner(monkeypatch, forwarded)

    async def probe(*args, **kwargs):
        data = {"response_id": "codex_current", "interrupt_outcome": "already_ended"}
        if reported == "newer":
            _session_active_response_cache[session_id] = "codex_next"
            data["turn_status"] = "completed"
        elif reported == "retry":
            _publish_turn_retry(session_id, "codex_current", "rate_limit")
            data["turn_status"] = "completed"
        elif reported == "approval":
            _session_status_cache[session_id] = "waiting"
            data["turn_status"] = "completed"
        elif reported != "unknown":
            data["turn_status"] = reported
        return httpx.Response(503 if reported == "inProgress" else 200, json=data)

    read = AsyncMock(side_effect=probe)
    monkeypatch.setattr(runner, "get", read)
    try:
        path = f"/v1/sessions/{session_id}/queued-messages"
        result = await env.client.post(path, json=message("after native turn"))
        assert result.status_code == 201, result.text
        read.assert_awaited_once_with(
            f"/v1/sessions/{session_id}/codex/interrupt-status",
            params={"response_id": "codex_current"},
            timeout=2.0,
        )
        if reported == "completed":
            await poll_until_async(
                lambda: "after native turn" in json.dumps(forwarded), timeout_s=5
            )
            assert session_id not in _session_active_response_cache
        else:
            expected = "waiting" if reported == "approval" else "running"
            assert _session_status_cache[session_id] == expected
            assert not env.app.state.startup_inputs.message_queue.store.read(session_id)["ready"]
            assert not forwarded
    finally:
        if reported == "retry":
            _publish_turn_retry(session_id, "codex_current", None)
        _session_active_response_cache.pop(session_id, None)
        await runner.aclose()


@pytest.mark.parametrize("restart", [False, True])
async def test_missing_native_completion_after_enqueue(queue_env, monkeypatch, restart):
    from omnigent.server.routes._sessions.common import _session_active_response_cache

    env = queue_env
    sid = await session(env)
    startup = env.app.state.startup_inputs
    monkeypatch.setattr("omnigent.server.message_queue._HEARTBEAT_SECONDS", 0.1)
    turn = "codex_current"
    monkeypatch.setitem(_session_active_response_cache, sid, turn)
    forwarded = []
    runner = _stub_runner(monkeypatch, forwarded)
    completed = httpx.Response(
        200,
        json={
            "response_id": turn,
            "turn_status": "completed",
            "interrupt_outcome": "already_ended",
        },
    )
    read = AsyncMock(return_value=httpx.Response(503))
    monkeypatch.setattr(runner, "get", read)
    try:
        path = f"/v1/sessions/{sid}/queued-messages"
        assert (await env.client.post(path, json=message("after lost edge"))).status_code == 201
        await env.client.aclose()
        assert not forwarded
        if restart:
            await startup.shutdown()
            _session_active_response_cache.pop(sid)
            _session_status_cache.pop(sid)
            resumed = QueuedStartupInputs(env.conv_store, env.app.state.host_registry)
            resumed.message_queue.authorize = startup.message_queue.authorize
            resumed.dispatch = startup.dispatch
            startup = resumed
            env.app.state.startup_inputs = startup
            await startup.message_queue.recover_all(env.app)
            probes = read.await_count
            await poll_until_async(lambda: read.await_count > probes, timeout_s=2)
            assert not forwarded
        read.return_value = completed
        await poll_until_async(lambda: bool(forwarded), timeout_s=2)
        await startup.message_queue.status(env.app, sid, "idle", turn)
        assert len(forwarded) == 1
    finally:
        if restart:
            await startup.shutdown()
        await runner.aclose()


async def test_fifo_survives_client_close_and_repeated_completion(queue_env: _Env, monkeypatch):
    env = queue_env
    session_id = await session(env)
    path = f"/v1/sessions/{session_id}/queued-messages"
    first, second = message("first queued"), message("second queued")
    async with contextlib.aclosing(
        session_stream.subscribe(session_id, ready_event={"type": "ready"})
    ) as subscribed:
        assert await anext(subscribed) == {"type": "ready"}
        for body in (first, second):
            result = await env.client.post(path, json=body)
            assert result.status_code == 201, result.text
            changed = await asyncio.wait_for(anext(subscribed), timeout=2)
            assert changed["type"] == "session.startup_inputs.changed"
        assert (await env.client.post(path, json=first)).status_code == 201
    queue = env.app.state.startup_inputs.message_queue
    assert len(queue.store.read(session_id)["messages"]) == 2
    forwarded: list[dict[str, Any]] = []
    runner = _stub_runner(monkeypatch, forwarded)
    try:
        await queue.status(env.app, session_id, "running", "turn-one")
        await asyncio.gather(
            *[queue.status(env.app, session_id, "idle", "turn-one") for _ in range(3)]
        )
        await poll_until_async(
            lambda: len([e for e in forwarded if e.get("type") == "message"]) == 1, timeout_s=5
        )
        assert "first queued" in json.dumps(forwarded)
        assert "second queued" not in json.dumps(forwarded)
        await queue.status(env.app, session_id, "idle", "turn-one")
        assert len([e for e in forwarded if e.get("type") == "message"]) == 1
        await queue.status(env.app, session_id, "running", "turn-two")
        await queue.status(env.app, session_id, "idle", "turn-two")
        await poll_until_async(
            lambda: len([e for e in forwarded if e.get("type") == "message"]) == 2, timeout_s=5
        )
        assert "second queued" in json.dumps(forwarded)
        await poll_until_async(lambda: not queue.store.read(session_id)["messages"], timeout_s=5)
        for body in (first, second):
            repeated = await env.client.post(path, json=body)
            assert repeated.status_code == 201 and repeated.json()["data"] == []
            legacy = await env.client.post(
                f"/v1/sessions/{session_id}/events",
                json=body["event"],
                headers={"Idempotency-Key": body["stableId"]},
            )
            assert legacy.status_code == 202 and legacy.json()["item_id"] == body["stableId"]
        assert len([e for e in forwarded if e.get("type") == "message"]) == 2
    finally:
        await runner.aclose()


@pytest.mark.parametrize("hold", ["approval", "unconfirmed", "startup"])
async def test_ready_queue_waits_for_hold_after_restart(queue_env, monkeypatch, hold):
    from starlette.datastructures import Headers

    from omnigent.server import message_delivery
    from omnigent.server.schemas import SessionEventInput

    env = queue_env
    sid = await session(env)
    startup = env.app.state.startup_inputs
    body = message("after the hold")
    path = f"/v1/sessions/{sid}/queued-messages"
    prior = message("earlier input")
    if hold == "approval":
        env.conv_store.set_pending_elicitation_count(sid, 1)
    elif hold == "startup":
        await startup.enqueue(
            sid,
            SessionEventInput.model_validate(prior["event"]),
            user_id=None,
            headers=Headers(),
            first=False,
        )
    else:
        message_delivery.track(
            env.conv_store,
            sid,
            prior["stableId"],
            prior["event"]["data"]["content"],
            None,
            "previous",
            False,
            mid_turn=True,
            exact=True,
        )
    assert (await env.client.post(path, json=body)).status_code == 201
    await env.client.aclose()
    await startup.message_queue.status(env.app, sid, "idle", "previous")
    assert startup.message_queue.store.read(sid)["inflight"] is None
    await startup.shutdown()
    _session_status_cache.pop(sid)
    resumed = QueuedStartupInputs(env.conv_store, startup.hosts)
    resumed.message_queue.authorize = startup.message_queue.authorize
    resumed.dispatch = startup.dispatch
    env.app.state.startup_inputs = resumed
    monkeypatch.setattr("omnigent.server.message_queue._HEARTBEAT_SECONDS", 0.1)
    forwarded = []
    runner = _stub_runner(monkeypatch, forwarded)
    try:
        await resumed.message_queue.recover_all(env.app)
        assert not forwarded and resumed.message_queue.store.read(sid)["inflight"] is None
        if hold == "approval":
            env.conv_store.set_pending_elicitation_count(sid, 0)
        elif hold == "startup":
            assert env.conv_store.transition_pending_input(
                sid, prior["stableId"], expected="in_progress", status=None
            )
        else:
            await message_delivery.read(env.conv_store, sid, [prior["stableId"]], "previous")
        await poll_until_async(lambda: forwarded and not resumed._deliveries, timeout_s=5)
        assert [event["stable_id"] for event in forwarded if event.get("type") == "message"] == [
            body["stableId"]
        ]
    finally:
        await resumed.shutdown()
        await runner.aclose()


@pytest.mark.parametrize("decline", [False, True])
async def test_claude_async_question_reappears_after_restart_and_answers_once(
    queue_env: _Env, db_uri, monkeypatch, decline: bool
):
    env = queue_env
    session_id = await session(env)
    env.conv_store.update_conversation(session_id, harness_override="claude-native")
    env.conv_store.clear_runner_id(session_id)
    runner_headers = _bind_runner(db_uri, session_id)
    request = {
        "request_id": uuid4().hex,
        "questions": [{"title": "Which design?", "options": ["A", "B"]}],
    }
    event_path = f"/v1/sessions/{session_id}/events"
    event = {"type": CLAUDE_QUESTION_EVENT, "data": request}
    assert (await env.client.post(event_path, json=event)).status_code == 403
    posted = await env.client.post(event_path, json=event, headers=runner_headers)
    assert posted.status_code == 202, posted.text
    elicitation_id = posted.json()["elicitation_id"]
    duplicate = await env.client.post(event_path, json=event, headers=runner_headers)
    assert duplicate.status_code == 202, duplicate.text
    assert duplicate.json()["elicitation_id"] == elicitation_id
    pending_elicitations.resolve(session_id, elicitation_id)
    [pending] = pending_claude_questions(env.conv_store, session_id)
    assert pending["params"]["ask_user_question"]["isBlocking"] is False
    queue = env.app.state.startup_inputs.message_queue
    await queue.recover_all(env.app)
    assert pending_elicitations.lookup(elicitation_id, conversation_id=session_id)

    url = f"/v1/sessions/{session_id}/elicitations/{elicitation_id}/resolve"
    answer = (
        {"action": "decline"} if decline else {"action": "accept", "content": {"question_0": "B"}}
    )
    for _ in range(2):
        result = await env.client.post(url, json=answer)
        assert result.status_code == 202, result.text
    assert not pending_claude_questions(env.conv_store, session_id)
    assert not pending_elicitations.lookup(elicitation_id, conversation_id=session_id)
    [message] = queue.store.read(session_id)["messages"]
    answers = [] if decline else [{"question": "Which design?", "answer": "B"}]
    assert json.loads(message["text"]) == {
        "event": "question_submission",
        "request_id": elicitation_id,
        "action": answer["action"],
        "answers": answers,
    }

    forwarded: list[dict[str, Any]] = []
    runner = _stub_runner(monkeypatch, forwarded)
    try:
        await queue.status(env.app, session_id, "idle", "turn-one")
        await poll_until_async(
            lambda: len([e for e in forwarded if e.get("type") == "message"]) == 1, timeout_s=5
        )
        [sent] = [event for event in forwarded if event.get("type") == "message"]
        if decline:
            origin = sent["communication"]
            assert origin["kind"] == "system" and origin["message_id"] == message["stableId"]
            assert origin["destination_conversation_id"] == session_id
            [header, control] = sent["content"]
            assert f"event_id={message['stableId']}" in header["text"]
            assert control["text"] == message["text"]
        else:
            assert "Which design?" in json.dumps(forwarded)
    finally:
        await runner.aclose()


async def test_edit_reorder_delete_preserve_identity_and_author(queue_env: _Env):
    env = queue_env
    session_id = await session(env)
    path = f"/v1/sessions/{session_id}/queued-messages"
    first, second = message("first"), message("second")
    for body in (first, second):
        assert (await env.client.post(path, json=body)).status_code == 201
    edited = message("edited\nfull text", stable_id=first["stableId"])
    result = await env.client.patch(f"{path}/{first['queueId']}", json=edited)
    assert result.status_code == 200, result.text
    result = await env.client.post(
        f"{path}/{second['queueId']}/move", json={"beforeQueueId": first["queueId"]}
    )
    assert [m["text"] for m in result.json()["data"]] == ["second", "edited\nfull text"]
    result = await env.client.delete(f"{path}/{second['queueId']}")
    assert [m["stableId"] for m in result.json()["data"]] == [first["stableId"]]
    changed = message("different", stable_id=first["stableId"])
    assert (await env.client.post(path, json=changed)).status_code == 409
    for claims in ({"communication": {"kind": "system"}}, {"input_stable_id": uuid4().hex}):
        bad = message("fake origin")
        bad["event"]["data"].update(claims)
        assert (await env.client.post(path, json=bad)).status_code == 400


@pytest.mark.parametrize("change", ["host", "account"])
async def test_scope_failure_and_uncertain_receipt_hold_remaining_queue(
    queue_env: _Env, monkeypatch, change: str
):
    env = queue_env
    session_id = await session(env)
    path = f"/v1/sessions/{session_id}/queued-messages"
    first, second = message("first"), message("second")
    for body in (first, second):
        assert (await env.client.post(path, json=body)).status_code == 201
    queue = env.app.state.startup_inputs.message_queue
    if change == "host":
        env.conv_store.set_host_id(session_id, uuid4().hex, "/changed")
    else:
        env.conv_store.set_labels(session_id, {"omnigent.harness_account_id": uuid4().hex})
    await queue.status(env.app, session_id, "idle", "first-turn")
    rows = (await env.client.get(path)).json()["data"]
    assert rows[0]["requiresRetry"] and "scope" in rows[0]["deliveryError"]
    assert not env.conv_store.list_pending_inputs(session_id)
    assert (await env.client.post(f"{path}/{first['queueId']}/send")).status_code == 200
    assert "scope" in (await env.client.get(path)).json()["data"][0]["deliveryError"]


@pytest.mark.parametrize("binding", [True, False])
async def test_scope_changes_during_queue_admission(queue_env, monkeypatch, binding):
    env = queue_env
    sid = await session(env)
    path = f"/v1/sessions/{sid}"
    original = (await env.client.get(path)).json()["queue_binding"]
    headers = {"X-Triune-Expected-Queue-Binding": original} if binding else {}
    queue = env.app.state.startup_inputs.message_queue
    mutate = queue.store.mutate

    def switch_before_admission(session_id, operation, *args, **kwargs):
        if operation == "enqueue":
            env.conv_store.update_conversation(sid, harness_override="codex-native")
        return mutate(session_id, operation, *args, **kwargs)

    monkeypatch.setattr(queue.store, "mutate", switch_before_admission)
    response = await env.client.post(
        path + "/queued-messages", json=message("original target"), headers=headers
    )
    assert response.status_code == 409, response.text
    assert queue.store.read(sid)["messages"] == []
    assert not env.conv_store.list_pending_inputs(sid)


async def test_legacy_queue_requires_consistent_target_and_waits_for_status(queue_env):
    env = queue_env
    sid = await session(env)
    _session_status_cache.pop(sid)
    path = f"/v1/sessions/{sid}/queued-messages"
    startup = env.app.state.startup_inputs
    body = message("no binding or known turn")
    for fields, headers in (
        ({"workspaceRoot": "/different"}, {}),
        ({"workspaceRevision": "different"}, {}),
        ({"agentId": uuid4().hex}, {}),
        ({"hostId": uuid4().hex}, {}),
        ({}, {"X-Triune-Expected-Host-Id": uuid4().hex}),
    ):
        refused = await env.client.post(path, json={**body, **fields}, headers=headers)
        assert refused.status_code == 409, refused.text
    assert startup.message_queue.store.read(sid)["messages"] == []
    assert (await env.client.post(path, json=body)).status_code == 201
    await env.client.aclose()
    await startup.message_queue.recover_all(env.app)
    state = startup.message_queue.store.read(sid)
    assert not state["ready"] and state["inflight"] is None
    assert [row["stableId"] for row in state["messages"]] == [body["stableId"]]
    assert not env.conv_store.list_pending_inputs(sid)


@pytest.mark.parametrize("change", ["account", "permission"])
async def test_queue_rechecks_sender_after_runner_setup(
    auth_app, auth_client, startup_permissions, monkeypatch, change
):
    from omnigent.server.auth import LEVEL_READ
    from omnigent.server.session_harness_accounts import HARNESS_ACCOUNT_LABEL

    auth_client.headers["X-Forwarded-Email"] = "alice"
    agent = await create_test_agent(auth_client)
    created = await auth_client.post("/v1/sessions", json={"agent_id": agent["id"]})
    sid = created.json()["id"]
    startup = auth_app.state.startup_inputs
    startup.conversations.set_runner_id(sid, uuid4().hex)
    _session_status_cache[sid] = "running"
    path = f"/v1/sessions/{sid}/queued-messages"
    body = message("before runner setup")
    headers = {"X-Triune-Expected-Queue-Binding": created.json()["queue_binding"]}
    accepted = await auth_client.post(path, json=body, headers=headers)
    assert accepted.status_code == 201, accepted.text

    async def change_owner(*args, **kwargs):
        if change == "permission":
            startup_permissions.grant("alice", sid, LEVEL_READ)
        else:
            startup.conversations.set_labels(sid, {HARNESS_ACCOUNT_LABEL: uuid4().hex})

    monkeypatch.setattr("omnigent.server.routes.sessions._ensure_runner_relay_ready", change_owner)
    forwarded = []
    try:
        async with _stub_runner(monkeypatch, forwarded):
            await startup.message_queue.status(auth_app, sid, "idle", "prior-turn")
            # The worker releases its delivery slot before committing the shelf error.
            await poll_until_async(
                lambda: startup.message_queue.store.read(sid)["messages"][0]["error"],
                timeout_s=5,
            )
        assert not forwarded
        [held] = startup.message_queue.store.read(sid)["messages"]
        assert held["author"] == "alice" and held["error"]
        assert startup.conversations.get_item(sid, body["stableId"]).status == "failed"
    finally:
        await startup.shutdown()


async def test_recovery_reuses_native_claim_without_replaying_an_uncertain_input(queue_env: _Env):
    env = queue_env
    session_id = await session(env)
    body = message("uncertain native input")
    path = f"/v1/sessions/{session_id}/queued-messages"
    assert (await env.client.post(path, json=body)).status_code == 201
    startup = env.app.state.startup_inputs
    submitted = asyncio.Event()
    calls = []

    async def uncertain(context, session_id, event):
        if await context.claim(env.conv_store, session_id):
            calls.append(event.data["stable_id"])
            submitted.set()
            raise RuntimeError("transport lost after native submit")
        return {"queued": True}

    startup.dispatch = uncertain
    await startup.message_queue.status(env.app, session_id, "idle", "prior-turn")
    await asyncio.wait_for(submitted.wait(), 5)
    await poll_until_async(lambda: not startup._deliveries, timeout_s=5)
    restarted = QueuedStartupInputs(env.conv_store, startup.hosts)
    restarted.dispatch = uncertain
    restarted.message_queue.authorize = startup.message_queue.authorize
    try:
        await restarted.message_queue.recover(env.app, session_id)
        assert calls == [body["stableId"]]
        row = restarted.message_queue.store.read(session_id)
        assert row["inflight"] == body["stableId"]
        assert (await env.client.post(f"{path}/{body['queueId']}/send")).status_code == 409
    finally:
        await restarted.shutdown()


async def test_unclaimed_input_waits_for_another_signal(queue_env, monkeypatch):
    env = queue_env
    sid = await session(env)
    startup = env.app.state.startup_inputs
    scheduled = []
    monkeypatch.setattr(
        startup, "schedule_delivery", lambda app, sid, item: scheduled.append(item)
    )
    path = f"/v1/sessions/{sid}/queued-messages"
    body = message("a pending ID is not a receipt")
    assert (await env.client.post(path, json=body)).status_code == 201
    await startup.message_queue.status(env.app, sid, "idle", "earlier")
    [item] = scheduled
    startup.dispatch = AsyncMock(return_value={"queued": True, "item_id": item.id})
    await startup._deliver(env.app, sid, item)
    assert scheduled == [item]
    assert env.conv_store.get_item(sid, item.id).status == "in_progress"
    await startup.message_queue.recover(env.app, sid)
    assert [row.id for row in scheduled] == [item.id, item.id]


async def test_failed_delivery_can_retry_after_rejected_reorder(queue_env: _Env, monkeypatch):
    env = queue_env
    sid = await session(env)
    path = f"/v1/sessions/{sid}/queued-messages"
    first, second = message("retry me"), message("removed destination")
    for body in (first, second):
        assert (await env.client.post(path, json=body)).status_code == 201
    startup = env.app.state.startup_inputs
    # Keep the admitted item pending so the test controls both receipt transitions.
    with monkeypatch.context() as paused:
        paused.setattr(startup, "schedule_delivery", lambda *args: None)
        await startup.message_queue.status(env.app, sid, "idle", "prior-turn")
    item_id = first["stableId"]
    assert env.conv_store.transition_pending_input(
        sid, item_id, expected="in_progress", status="failed"
    )
    await startup.message_queue.recover(env.app, sid)
    assert (await env.client.delete(f"{path}/{second['queueId']}")).status_code == 200
    response = await env.client.post(
        f"{path}/{first['queueId']}/move", json={"beforeQueueId": second["queueId"]}
    )
    assert response.status_code == 409
    wrong_identity = await env.client.patch(
        f"{path}/{first['queueId']}", json=message("replacement")
    )
    assert wrong_identity.status_code == 409
    assert "identity" in wrong_identity.text
    assert env.conv_store.get_item(sid, item_id).status == "failed"
    assert startup.message_queue.store.read(sid)["inflight"] == item_id
    forwarded = []
    async with _stub_runner(monkeypatch, forwarded):
        assert (await env.client.post(f"{path}/{first['queueId']}/send")).status_code == 200
        await poll_until_async(
            lambda: not startup.message_queue.store.read(sid)["messages"], timeout_s=5
        )
        sent = [event["stable_id"] for event in forwarded if event.get("type") == "message"]
        assert sent == [item_id]
        assert not env.conv_store.list_pending_inputs(sid)


async def test_comment_delivery_survives_closed_client(queue_env: _Env, monkeypatch):
    env = queue_env
    sid = await session(env)
    path = f"/v1/sessions/{sid}/comments"
    created = await env.client.post(
        path, json={"body": "fix the typo", "path": "notes.txt", "start_index": 0, "end_index": 1}
    )
    created.raise_for_status()
    payload = {"comment_ids": [created.json()["id"]]}
    accepted = await env.client.post(f"{path}/deliver", json=payload)
    accepted.raise_for_status()
    queue = env.app.state.startup_inputs.message_queue
    [queued] = queue.store.read(sid)["messages"]
    forwarded = []
    runner = _stub_runner(monkeypatch, forwarded)
    try:
        await queue.status(env.app, sid, "idle", "prior-turn")
        await poll_until_async(
            lambda: any(e.get("type") == "message" for e in forwarded), timeout_s=5
        )
        assert "fix the typo" in json.dumps(forwarded)
        assert env.conv_store.get_item(sid, queued["stableId"]) is not None
        retry = await env.client.post(f"{path}/deliver", json=payload)
        assert retry.json()["sent_comment_ids"] == []
        assert len([e for e in forwarded if e.get("type") == "message"]) == 1
    finally:
        await runner.aclose()


async def test_shelf_message_stopped_before_its_handover_is_only_on_the_shelf(queue_env: _Env):
    env = queue_env
    sid = await session(env)
    body = message("keep until explicit resend")
    path = f"/v1/sessions/{sid}/queued-messages"
    assert (await env.client.post(path, json=body)).status_code == 201
    startup = env.app.state.startup_inputs
    entered = asyncio.Event()
    calls = []

    async def hang(context, session_id, event):
        assert await context.claim(env.conv_store, session_id)
        calls.append(event.data["stable_id"])
        entered.set()
        await asyncio.Future()

    startup.dispatch = hang
    await startup.message_queue.status(env.app, sid, "idle", "prior")
    await asyncio.wait_for(entered.wait(), 5)
    await startup.cancel(sid, "interrupt")
    for _ in range(2):
        await startup.message_queue.recover(env.app, sid)
        [held] = (await env.client.get(path)).json()["data"]
        assert held["requiresRetry"] and not held["dispatching"]
    assert len(calls) == 1
    assert env.conv_store.list_startup_receipts(sid, before=None, limit=1) == []
    assert env.conv_store.list_pending_inputs(sid) == []

    entered.clear()
    env.conv_store.delete_label(sid, STARTUP_LABEL)  # as the next host sweep does
    assert (await env.client.post(f"{path}/{body['queueId']}/send")).status_code == 200
    await asyncio.wait_for(entered.wait(), 5)
    assert calls == [body["stableId"]] * 2


async def test_messages_sent_from_the_shelf_wait_in_the_chat_one_behind_the_other(
    queue_env: _Env,
):
    """Sending several mid-turn never waits for the turn to end, and Stop returns the unsent."""
    env = queue_env
    sid = await session(env)
    path = f"/v1/sessions/{sid}/queued-messages"
    startup = env.app.state.startup_inputs
    given = asyncio.Queue()

    async def hand_over(context, session_id, event):
        assert await context.claim(env.conv_store, session_id)
        await given.put(event.data["stable_id"])
        return {"queued": True, "pending_id": event.data["stable_id"]}

    async def places() -> tuple[list[str], list[str]]:
        rows = (await env.client.get(path)).json()["data"]
        shelf = [row["text"] for row in rows if not row["dispatching"]]
        chat = (await env.client.get(f"/v1/sessions/{sid}")).json()["pending_inputs"]
        return shelf, sorted(row["content"][0]["text"] for row in chat)

    startup.dispatch = hand_over
    bodies = [message(text) for text in ("one", "two", "three", "four")]
    await startup.message_queue.status(env.app, sid, "running", "turn")
    for body in bodies:
        assert (await env.client.post(path, json=body)).status_code == 201
    assert await places() == (["one", "two", "three", "four"], [])

    for body in bodies[1:]:
        assert (await env.client.post(f"{path}/{body['queueId']}/send")).status_code == 200
    assert await asyncio.wait_for(given.get(), 5) == bodies[1]["stableId"]
    assert await places() == (["one"], ["four", "three", "two"])

    # The agent reads the first one inside the running turn.
    env.conv_store.append(
        sid,
        [
            NewConversationItem(
                type="message",
                response_id="turn",
                data=MessageData(role="user", content=bodies[1]["event"]["data"]["content"]),
                stable_id=bodies[1]["stableId"],
                replaces_pending_id=bodies[1]["stableId"],
            )
        ],
    )
    await startup.message_queue.recover(env.app, sid)
    assert await asyncio.wait_for(given.get(), 5) == bodies[2]["stableId"]
    assert await places() == (["one"], ["four", "three"])

    await startup.cancel(sid, "interrupt")
    shelf, _ = await places()
    assert "four" in shelf and "one" in shelf
    assert given.empty()


@pytest.mark.parametrize("mid_turn", [False, True])
async def test_server_stream_completion_drives_queue_without_an_http_subscriber(
    queue_env: _Env, monkeypatch, mid_turn
):
    from omnigent.server.routes._sessions.common import _session_active_response_cache

    env = queue_env
    session_id = await session(env)
    body = message("server stream follow-up")
    path = f"/v1/sessions/{session_id}/queued-messages"
    if mid_turn:
        # An empty queue detaches its observer and misses the next turn start.
        prior = message("removed")
        assert (await env.client.post(path, json=prior)).status_code == 201
        assert (await env.client.delete(f"{path}/{prior['queueId']}")).status_code == 200
        queue = env.app.state.startup_inputs.message_queue
        await queue.status(env.app, session_id, "idle", "previous-turn")
        _session_active_response_cache[session_id] = "provider-turn"
    assert (await env.client.post(path, json=body)).status_code == 201
    forwarded: list[dict[str, Any]] = []
    runner = _stub_runner(monkeypatch, forwarded)
    try:
        if not mid_turn:
            session_stream.publish(
                session_id, {"type": "response.created", "response": {"id": "stream-turn"}}
            )
            session_stream.publish(
                session_id, {"type": "response.in_progress", "response": {"id": "provider-turn"}}
            )
        session_stream.publish(
            session_id, {"type": "response.completed", "response": {"id": "provider-turn"}}
        )
        await poll_until_async(
            lambda: any(e.get("type") == "message" for e in forwarded), timeout_s=5
        )
        assert "server stream follow-up" in json.dumps(forwarded)
    finally:
        _session_active_response_cache.pop(session_id, None)
        await runner.aclose()


async def test_queued_compact_uses_control_dispatch_and_waits_for_compaction_completion(
    queue_env: _Env,
):
    env = queue_env
    session_id = await session(env)
    path = f"/v1/sessions/{session_id}/queued-messages"
    compact, following = message("/compact"), message("after compaction")
    compact["command"] = "compact"
    for body in (compact, following):
        result = await env.client.post(path, json=body)
        assert result.status_code == 201, result.text
    startup = env.app.state.startup_inputs
    controls = []

    async def dispatch(context, session_id, event):
        if event.type == "compact" or await context.claim(env.conv_store, session_id):
            controls.append(event.type)
        return {"queued": False}

    startup.dispatch = dispatch
    await startup.message_queue.status(env.app, session_id, "idle", "before-compact")
    await poll_until_async(lambda: len(controls) == 1 and not startup._deliveries, timeout_s=5)
    assert controls == ["compact"]
    await startup.message_queue.status(env.app, session_id, "idle", "before-compact")
    assert controls == ["compact"]
    saved = env.conv_store.get_item(session_id, compact["stableId"])
    assert saved is not None and saved.type == "slash_command"
    assert saved.data.kind == "command" and saved.data.name == "compact"
    await startup.message_queue.compaction_status(env.app, session_id, "completed")
    await poll_until_async(lambda: controls == ["compact", "message"], timeout_s=5)


async def test_revoked_access_and_failed_turn_require_explicit_review(queue_env: _Env):
    env = queue_env
    session_id = await session(env)
    path = f"/v1/sessions/{session_id}/queued-messages"
    body = message("retained payload")
    assert (await env.client.post(path, json=body)).status_code == 201
    queue = env.app.state.startup_inputs.message_queue

    queue.authorize = AsyncMock(side_effect=HTTPException(403, "Revoked"))
    await queue.status(env.app, session_id, "idle", "completed-turn")
    row = queue.store.read(session_id)["suspended"][0]
    assert "permission" in row["error"]
    assert not env.conv_store.list_pending_inputs(session_id)
    queue.authorize = AsyncMock()
    later = message("after rejoining")
    assert (await env.client.post(path, json=later)).status_code == 201
    await queue.status(env.app, session_id, "failed", "completed-turn")
    state = queue.store.read(session_id)
    assert "Previous turn failed" in state["messages"][0]["error"]
    assert state["suspended"] == [row]


@pytest.mark.parametrize(
    "failure",
    [
        HTTPException(503),
        OmnigentError("Unavailable", code=ErrorCode.INTERNAL_ERROR),
        OmnigentError("Upstream", code=ErrorCode.UPSTREAM_PERMISSION_DENIED),
        ValueError(),
    ],
)
async def test_permission_lookup_failure_retains_fifo(queue_env, monkeypatch, failure):
    env = queue_env
    sid = await session(env)
    startup = env.app.state.startup_inputs
    queue = startup.message_queue
    path = f"/v1/sessions/{sid}/queued-messages"
    first, second = message("first"), message("second")
    for body in (first, second):
        assert (await env.client.post(path, json=body)).status_code == 201
    monkeypatch.setattr(startup, "schedule_delivery", lambda *args: None)
    authorize = queue.authorize
    queue.authorize = AsyncMock(side_effect=failure)
    await queue.status(env.app, sid, "idle", "prior-turn")
    assert not env.conv_store.list_pending_inputs(sid)
    with pytest.raises(OmnigentError, match="before switching"):
        queue.store.require_empty_for_switch(sid)
    queue.authorize = authorize
    await queue.recover(env.app, sid)
    assert [row.id for row in env.conv_store.list_pending_inputs(sid)] == [first["stableId"]]
    [receipt] = env.conv_store.list_pending_inputs(sid)
    queue.authorize = AsyncMock(side_effect=failure)
    await startup._deliver(env.app, sid, receipt)
    assert env.conv_store.get_item(sid, receipt.id).status == "in_progress"
    queue.authorize = AsyncMock(side_effect=HTTPException(403))
    await queue.recover(env.app, sid)
    await startup._deliver(env.app, sid, receipt)
    assert env.conv_store.get_item(sid, receipt.id).status == "failed"
    state = queue.store.read(sid)
    assert state["inflight"] == first["stableId"]
    assert [row["text"] for row in state["messages"]] == ["first", "second"]
    with pytest.raises(OmnigentError, match="before switching"):
        queue.store.require_empty_for_switch(sid)


async def test_offline_queue_recovers_on_competing_replicas_with_one_input_claim(
    queue_env: _Env, monkeypatch
):
    from types import SimpleNamespace

    env = queue_env
    session_id = await session(env)
    host_id = uuid4().hex
    env.conv_store.set_host_id(session_id, host_id, "/original-workspace")
    startup = env.app.state.startup_inputs
    monkeypatch.setattr(startup.hosts, "get", lambda host: None)
    body = message("reconnect once")
    assert (
        await env.client.post(f"/v1/sessions/{session_id}/queued-messages", json=body)
    ).status_code == 201
    await startup.message_queue.status(env.app, session_id, "idle", "finished-before-reconnect")
    assert not env.conv_store.list_pending_inputs(session_id)
    state = startup.message_queue.store.read(session_id)
    assert state["ready"] and state["inflight"] is None
    assert state["messages"][0]["scope"]["workspace"] == "/original-workspace"
    forwarded = []

    async def dispatch(context, target_id, event):
        if await context.claim(env.conv_store, target_id):
            forwarded.append((context.user_id, event.data["stable_id"], event.data["content"]))
        return {"queued": False}

    monkeypatch.setattr(startup.hosts, "get", lambda host: SimpleNamespace(host_id=host_id))
    replica = QueuedStartupInputs(env.conv_store, startup.hosts)
    startup.dispatch = replica.dispatch = dispatch
    replica.message_queue.authorize = startup.message_queue.authorize
    # Only the queued message makes this chat work for its host's sweep.
    assert env.conv_store.list_host_startup_work_ids(host_id) == ([], None)
    assert replica._host_work_ids(host_id) == [session_id]
    try:
        await asyncio.gather(
            startup.message_queue.recover(env.app, session_id),
            replica.message_queue.recover(env.app, session_id),
        )
        await poll_until_async(
            lambda: len(forwarded) == 1 and not startup._deliveries and not replica._deliveries,
            timeout_s=5,
        )
        assert forwarded == [(None, body["stableId"], body["event"]["data"]["content"])]
        assert env.conv_store.get_item(session_id, body["stableId"]).response_id != "pending_input"
        await poll_until_async(
            lambda: replica.message_queue.store.host_session_ids(host_id) == [], timeout_s=5
        )
    finally:
        await replica.shutdown()


async def test_two_users_keep_queued_drafts_private_and_cannot_mutate_each_others_queue(
    auth_app,
    auth_client,
    startup_permissions,
    monkeypatch,
):
    from omnigent.server.auth import LEVEL_EDIT, LEVEL_READ

    auth_client.headers["X-Forwarded-Email"] = "alice"
    info = (await auth_client.get("/v1/info")).json()
    assert info["durable_message_queue"] is True
    agent = await create_test_agent(auth_client)
    created = await auth_client.post("/v1/sessions", json={"agent_id": agent["id"]})
    assert created.status_code == 201, created.text
    session_id = created.json()["id"]
    _session_status_cache[session_id] = "running"
    startup_permissions.grant("bob", session_id, LEVEL_READ)
    path = f"/v1/sessions/{session_id}/queued-messages"
    alice = message("alice private queued text")
    accepted = await auth_client.post(path, json=alice)
    assert accepted.status_code == 201, accepted.text
    assert accepted.json()["data"][0]["author"] == "alice"
    assert (await auth_client.get(path, headers={"X-Forwarded-Email": "bob"})).json()["data"] == []
    startup_permissions.grant("bob", session_id, LEVEL_EDIT)
    bob = message("bob private queued text")
    accepted = await auth_client.post(path, json=bob, headers={"X-Forwarded-Email": "bob"})
    assert accepted.status_code == 201, accepted.text
    assert [row["text"] for row in accepted.json()["data"]] == [bob["text"]]
    assert [row["text"] for row in (await auth_client.get(path)).json()["data"]] == [alice["text"]]
    for method, suffix, payload in [
        ("DELETE", "", None),
        ("PATCH", "", alice),
        ("POST", "/send", None),
        ("POST", "/move", {"beforeQueueId": None}),
    ]:
        denied = await auth_client.request(
            method,
            f"{path}/{alice['queueId']}{suffix}",
            json=payload,
            headers={"X-Forwarded-Email": "bob"},
        )
        assert denied.status_code == 403, denied.text
    denied = await auth_client.post(
        f"{path}/{bob['queueId']}/move",
        json={"beforeQueueId": alice["queueId"]},
        headers={"X-Forwarded-Email": "bob"},
    )
    assert denied.status_code == 409, denied.text
    startup = auth_app.state.startup_inputs
    queue = startup.message_queue
    monkeypatch.setattr(startup, "schedule_delivery", lambda *args: None)
    later = message("bob later")
    assert (
        await auth_client.post(path, headers={"X-Forwarded-Email": "bob"}, json=later)
    ).status_code == 201
    startup_permissions.revoke("alice", session_id)
    await queue.status(auth_app, session_id, "idle", "finished-turn")
    saved = queue.store.read(session_id)
    assert saved["inflight"] == bob["stableId"]
    assert [row["stableId"] for row in saved["messages"]] == [bob["stableId"], later["stableId"]]
    assert "permission" in saved["suspended"][0]["error"]
    assert [row.id for row in startup.conversations.list_pending_inputs(session_id)] == [
        bob["stableId"]
    ]
    await startup.shutdown()


@pytest.mark.parametrize("changed_scope", [False, True])
async def test_suspended_drafts_require_author_review_after_restart(
    auth_app, auth_client, startup_permissions, monkeypatch, changed_scope
):
    from omnigent.server.auth import LEVEL_EDIT, LEVEL_READ
    from omnigent.server.session_harness_accounts import account_switches

    auth_client.headers["X-Forwarded-Email"] = "owner"
    editor = {"X-Forwarded-Email": "editor"}
    agent = await create_test_agent(auth_client)
    created = await auth_client.post("/v1/sessions", json={"agent_id": agent["id"]})
    sid = created.json()["id"]
    path = f"/v1/sessions/{sid}/queued-messages"
    startup = auth_app.state.startup_inputs
    queue = startup.message_queue
    _session_status_cache[sid] = "running"
    startup_permissions.grant("editor", sid, LEVEL_EDIT)
    first, second = message("private one"), message("private two")
    first["requiresRetry"] = True
    for body in (first, second):
        assert (await auth_client.post(path, headers=editor, json=body)).status_code == 201
    startup_permissions.grant("editor", sid, LEVEL_READ)
    await queue.status(auth_app, sid, "idle", "done")
    queue.store.require_empty_for_switch(sid)
    assert (await auth_client.get(path)).json() == {"data": [], "recovered": []}
    url = f"{path}/{first['queueId']}"
    for method, suffix, payload in [
        ("DELETE", "", None),
        ("PATCH", "", first),
        ("POST", "/send", None),
        ("POST", "/move", {}),
    ]:
        hidden = await auth_client.request(method, url + suffix, json=payload)
        absent = await auth_client.request(method, path + "/absent" + suffix, json=payload)
        assert (hidden.status_code, hidden.json()) == (absent.status_code, absent.json())
    assert (await auth_client.post(url + "/send", headers=editor)).status_code == 403
    startup_permissions.grant("editor", sid, LEVEL_EDIT)
    if changed_scope:
        startup.conversations.set_labels(sid, {"omnigent.harness_account_id": uuid4().hex})
    replica = QueuedStartupInputs(startup.conversations, startup.hosts)
    replica.message_queue.authorize = queue.authorize
    try:
        await replica.message_queue.recover_all(auth_app)
    finally:
        await replica.shutdown()
    rows = (await auth_client.get(path, headers=editor)).json()["data"]
    assert [row["text"] for row in rows] == ["private one", "private two"]
    assert all(row["requiresRetry"] and not row["dispatching"] for row in rows)
    if not changed_scope:
        from starlette.datastructures import Headers

        from omnigent.server.schemas import SessionEventInput

        repeated = await auth_client.post(path, headers=editor, json=second)
        assert repeated.json()["data"] == rows
        # A guessed ID must neither expose a draft nor let it take over another input.
        owner = message("owner input", stable_id=first["stableId"])
        accepted = await auth_client.post(path, json=owner)
        assert accepted.status_code == 201 and "private one" not in accepted.text
        assert (await auth_client.post(url + "/send", headers=editor)).status_code == 409
        assert (await auth_client.delete(url)).status_code == 200
        receipt = await startup.enqueue(
            sid,
            SessionEventInput.model_validate(owner["event"]),
            user_id="owner",
            headers=Headers(),
            first=False,
        )
        assert (await auth_client.patch(url, headers=editor, json=first)).status_code == 409
        assert (await auth_client.post(url + "/send", headers=editor)).status_code == 409
        assert startup.conversations.get_item(sid, receipt.id).created_by == "owner"
        assert startup.conversations.transition_pending_input(
            sid, receipt.id, expected="in_progress", status=None
        )
    assert (await auth_client.post(url + "/move", headers=editor, json={})).status_code == 409
    assert not startup.conversations.list_pending_inputs(sid)
    queue.store.require_empty_for_switch(sid)
    monkeypatch.setattr(startup, "schedule_delivery", lambda *args: None)
    monkeypatch.setitem(account_switches, sid, True)
    assert (await auth_client.post(url + "/send", headers=editor)).status_code == 409
    assert (await auth_client.patch(url, headers=editor, json=first)).status_code == 409
    account_switches.pop(sid)
    queue.store.require_empty_for_switch(sid)
    sent = await auth_client.post(url + "/send", headers=editor)
    if changed_scope:
        assert sent.status_code == 409 and "scope" in sent.text
        queue.store.require_empty_for_switch(sid)
        assert not startup.conversations.list_pending_inputs(sid)
        assert (await auth_client.delete(f"{path}/{second['queueId']}", headers=editor)).is_success
        revised = message("reviewed", stable_id=first["stableId"])
        assert (await auth_client.patch(url, headers=editor, json=revised)).status_code == 200
        sent = await auth_client.post(url + "/send", headers=editor)
    assert sent.status_code == 200, sent.text
    assert [row.id for row in startup.conversations.list_pending_inputs(sid)] == [
        first["stableId"]
    ]
    if not changed_scope:
        assert [row["text"] for row in queue.store.read(sid)["suspended"]] == ["private two"]
        assert (await auth_client.delete(f"{path}/{second['queueId']}", headers=editor)).is_success
    assert "suspended" not in queue.store.read(sid)
    with pytest.raises(OmnigentError, match="before switching"):
        queue.store.require_empty_for_switch(sid)
    await startup.shutdown()


async def test_followup_snapshot_and_recall_are_private(
    auth_app, auth_client, startup_permissions
):
    from omnigent.server import message_delivery
    from omnigent.server.auth import LEVEL_EDIT

    auth_client.headers["X-Forwarded-Email"] = "alice"
    agent = await create_test_agent(auth_client)
    created = await auth_client.post("/v1/sessions", json={"agent_id": agent["id"]})
    sid = created.json()["id"]
    store = auth_app.state.startup_inputs.conversations
    store.update_conversation(sid, harness_override="codex-native")
    startup_permissions.grant("bob", sid, LEVEL_EDIT)
    reader = {"X-Forwarded-Email": "bob"}
    path = f"/v1/sessions/{sid}"
    queue = path + "/queued-messages"
    content = [{"type": "input_text", "text": "Alice's steer"}]
    stable = uuid4().hex
    message_delivery.track(
        store, sid, stable, content, "alice", "codex_first", False, mid_turn=True, exact=True
    )
    pending_inputs.record(
        sid,
        content,
        stable_id=stable,
        created_by="alice",
        sent_mid_turn=True,
        exact_receipt_only=True,
    )
    for restart in (False, True):
        if restart:
            pending_inputs.reset_for_tests()
        assert not (await auth_client.get(path, headers=reader)).json()["pending_inputs"]
        [owned] = (await auth_client.get(path)).json()["pending_inputs"]
        assert owned["content"] == content
        assert owned["sent_mid_turn"]
    await message_delivery.end_turn(
        store, sid, "codex_first", accepted={stable}, unread_ids={stable}
    )
    assert not (await auth_client.get(queue, headers=reader)).json()["recovered"]
    [draft] = (await auth_client.get(queue)).json()["recovered"]
    url = f"{queue}/{draft['queueId']}?recall_id={uuid4().hex}"
    assert (await auth_client.delete(url, headers=reader)).status_code == 403
    assert (await auth_client.delete(url)).status_code == 200
    assert (await auth_client.delete(url, headers=reader)).status_code == 409


@pytest.mark.parametrize("command", ["compact", "slash_command"])
async def test_browser_queue_command_checks_the_same_target(client, monkeypatch, command):
    from tests.server.integration.test_sessions_endpoints import _route_to_runner

    agent = await create_test_agent(client)
    created = await client.post("/v1/sessions", json={"agent_id": agent["id"]})
    path = "/v1/sessions/" + created.json()["id"]
    binding = (await client.get(path)).json()["queue_binding"]
    data = (
        {"kind": "skill", "name": "review", "arguments": "draft", "stable_id": uuid4().hex}
        if command == "slash_command"
        else {}
    )
    event = {"type": command, "data": data}
    forwarded = []

    def handle(request):
        if request.url.path.endswith("/skills/resolve"):
            return httpx.Response(200, json={"meta_text": "<skill>review draft</skill>"})
        forwarded.append(json.loads(request.content))
        return httpx.Response(200, json={})

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(handle), base_url="http://runner"
    ) as runner:
        _route_to_runner(monkeypatch, runner)
        for expected, status in (("0" * 64, 409), (binding, 202)):
            response = await client.post(
                path + "/events",
                headers={"X-Triune-Expected-Queue-Binding": expected},
                json=event,
            )
            assert response.status_code == status, response.text
            if status == 409:
                assert not forwarded
    [sent] = forwarded
    assert sent["type"] == ("compact" if command == "compact" else "message")


async def test_browser_queue_file_stays_private_until_accepted(
    auth_app, auth_client, startup_permissions, db_uri, monkeypatch
):
    from omnigent.server.auth import LEVEL_EDIT
    from omnigent.server.queue_attachments import QUEUE_AUTHOR
    from omnigent.server.session_harness_accounts import HARNESS_ACCOUNT_LABEL

    auth_client.headers["X-Forwarded-Email"] = "alice"
    agent = await create_test_agent(auth_client)
    created = await auth_client.post("/v1/sessions", json={"agent_id": agent["id"]})
    assert created.status_code == 201, created.text
    sid = created.json()["id"]
    path = f"/v1/sessions/{sid}"
    store = auth_app.state.startup_inputs.conversations
    startup_permissions.grant("bob", sid, LEVEL_EDIT)
    bob = {"X-Forwarded-Email": "bob"}
    header = "X-Triune-Expected-Queue-Binding"
    original = (await auth_client.get(path)).json()["queue_binding"]
    assert created.json()["queue_binding"] == original
    upload = await auth_client.post(
        f"{path}/resources/files?presentation=true&private_queue=true",
        files={"file": ("draft.txt", b"private draft contents", "text/plain")},
    )
    assert upload.status_code == 201, upload.text
    file_id = upload.json()["id"]
    download = f"{path}/resources/files/{file_id}/content"
    files = SqlAlchemyFileStore(db_uri)
    draft = message("private follow-up")
    event = draft["event"]
    event["data"]["content"].insert(
        0, {"type": "input_file", "file_id": file_id, "filename": "draft.txt"}
    )
    store.set_labels(sid, {HARNESS_ACCOUNT_LABEL: "a" * 32, PEER_STOP_LABEL: "1"})
    current = (await auth_client.get(path)).json()["queue_binding"]
    other = (await auth_client.get(path, headers=bob)).json()["queue_binding"]
    assert original != current and current != other
    calls = []
    runner = _stub_runner(monkeypatch, calls, status=501)
    monkeypatch.setattr("omnigent.server.routes.sessions._ensure_runner_relay_ready", AsyncMock())
    try:
        for headers in (
            {header: original},
            {header: ""},
            {header: "not-a-binding"},
            [(header, current), (header, original)],
            {header: current, **bob},
        ):
            for endpoint, body in (("/events", event), ("/queued-messages", draft)):
                refused = await auth_client.post(path + endpoint, json=body, headers=headers)
                assert refused.status_code == 409, refused.text
                assert "Chat target changed. Review before sending." in refused.text
            assert store.get_conversation(sid).labels.get(PEER_STOP_LABEL) == "1"
        assert not auth_app.state.startup_inputs.message_queue.store.read(sid)["messages"]
        denied = await auth_client.post(
            path + "/events", json=event, headers={header: other, **bob}
        )
        assert denied.status_code == 404, denied.text
        assert store.get_conversation(sid).labels.get(PEER_STOP_LABEL) == "1"
        assert not calls and not store.list_items(sid).data
        headers = {header: current, "Idempotency-Key": draft["stableId"]}

        # Another replica commits a login change while the runner connects.
        async def change_account(*args, **kwargs):
            store.set_labels(sid, {HARNESS_ACCOUNT_LABEL: "b" * 32})

        with monkeypatch.context() as race:
            race.setattr(
                "omnigent.server.routes.sessions._ensure_runner_relay_ready", change_account
            )
            stale = await auth_client.post(path + "/events", json=event, headers=headers)
            assert stale.status_code == 409, stale.text
            assert store.get_conversation(sid).labels.get(PEER_STOP_LABEL) == "1"
        assert not calls and not store.list_items(sid).data
        assert (await auth_client.get(download, headers=bob)).status_code == 404
        store.set_labels(sid, {HARNESS_ACCOUNT_LABEL: "a" * 32})
        refused = await auth_client.post(path + "/events", json=event, headers=headers)
        assert refused.status_code == 503, refused.text
        assert store.get_conversation(sid).labels.get(PEER_STOP_LABEL) == "1"
        assert files.get(file_id, sid).source_metadata[QUEUE_AUTHOR] == "alice"
        assert (await auth_client.get(download, headers=bob)).status_code == 404
    finally:
        await runner.aclose()
    runner = _stub_runner(monkeypatch)
    try:
        sent = await auth_client.post(path + "/events", json=event, headers=headers)
        assert sent.status_code == 202, sent.text
        assert PEER_STOP_LABEL not in store.get_conversation(sid).labels
        assert store.get_item(sid, draft["stableId"]).created_by == "alice"
        assert (await auth_client.get(download, headers=bob)).content == b"private draft contents"
    finally:
        await runner.aclose()


async def test_only_accepted_user_input_resumes_peers(queue_env: _Env, monkeypatch):
    env = queue_env
    sid = await session(env)
    path = f"/v1/sessions/{sid}/events"
    env.conv_store.set_labels(sid, {PEER_STOP_LABEL: "1"})
    event = message("ordinary message")["event"]
    del event["data"]["role"]
    async with _stub_runner(monkeypatch):
        invalid = await env.client.post(path, json=event)
        assert invalid.status_code == 400, invalid.text
        assert env.conv_store.get_conversation(sid).labels[PEER_STOP_LABEL] == "1"
        assistant = {"role": "assistant", "agent": "helper", "content": []}
        reply = await env.client.post(path, json={"type": "message", "data": assistant})
        assert reply.status_code == 202, reply.text
        assert env.conv_store.get_conversation(sid).labels[PEER_STOP_LABEL] == "1"
        event["data"]["role"] = "user"
        accepted = await env.client.post(path, json=event)
        assert accepted.status_code == 202, accepted.text
        assert PEER_STOP_LABEL not in env.conv_store.get_conversation(sid).labels


async def test_late_ack_and_replays_cannot_undo_a_newer_stop(queue_env: _Env, monkeypatch):
    from tests.server.integration.test_sessions_endpoints import _route_to_runner

    env = queue_env
    sid = await session(env)
    path = f"/v1/sessions/{sid}/events"
    env.conv_store.set_labels(sid, {PEER_STOP_LABEL: "1"})
    draft = message("before Stop")
    headers = {"Idempotency-Key": draft["stableId"]}
    forwarded = []

    async def handle(request):
        body = json.loads(request.content or b"{}")
        if body.get("type") == "message":
            forwarded.append(body)
            # The runner has the message, but its acknowledgement hasn't arrived.
            stopped = await env.client.post(path, json={"type": "stop_session"})
            assert stopped.status_code == 202, stopped.text
            assert env.conv_store.get_conversation(sid).labels[PEER_STOP_LABEL] == "1"
        return httpx.Response(202, json={"queued": True})

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(handle), base_url="http://runner"
    ) as runner:
        _route_to_runner(monkeypatch, runner)
        for attempt in (headers, headers, {}):
            sent = await env.client.post(path, json=draft["event"], headers=attempt)
            assert sent.status_code == 202, sent.text
            assert sent.json()["item_id"] == draft["stableId"]
            assert env.conv_store.get_conversation(sid).labels.get(PEER_STOP_LABEL) == "1"
            assert len(forwarded) == 1


async def test_only_new_startup_submission_resumes_peers(queue_env: _Env, monkeypatch):
    env = queue_env
    sid = await session(env)
    path = f"/v1/sessions/{sid}/events"
    env.conv_store.set_labels(sid, {STARTUP_LABEL: "pending", PEER_STOP_LABEL: "1"})
    event = message("wait for startup")["event"]
    sent = await env.client.post(path, json=[event])
    assert sent.status_code == 202, sent.text
    assert sent.json()[0]["queued"]
    assert PEER_STOP_LABEL not in env.conv_store.get_conversation(sid).labels
    env.conv_store.set_labels(sid, {PEER_STOP_LABEL: "1"})
    repeated = await env.client.post(path, json=event)
    assert repeated.status_code == 202, repeated.text
    assert env.conv_store.get_conversation(sid).labels[PEER_STOP_LABEL] == "1"
    [entry] = env.conv_store.list_pending_inputs(sid)
    forwarded = []
    async with _stub_runner(monkeypatch, forwarded):
        await env.app.state.startup_inputs._deliver(env.app, sid, entry)
    assert [item["type"] for item in forwarded] == ["message"]
    assert env.conv_store.get_conversation(sid).labels[PEER_STOP_LABEL] == "1"


async def test_private_queued_files_stay_hidden_until_original_author_dispatches(
    auth_app,
    auth_client,
    startup_permissions,
    db_uri,
    monkeypatch,
):
    from omnigent.server.auth import LEVEL_EDIT
    from omnigent.server.queue_attachments import QUEUE_AUTHOR

    auth_client.headers["X-Forwarded-Email"] = "alice"
    agent = await create_test_agent(auth_client)
    created = await auth_client.post("/v1/sessions", json={"agent_id": agent["id"]})
    assert created.status_code == 201, created.text
    session_id = created.json()["id"]
    startup = auth_app.state.startup_inputs
    startup.conversations.set_runner_id(session_id, uuid4().hex)
    _session_status_cache[session_id] = "running"
    startup_permissions.grant("bob", session_id, LEVEL_EDIT)
    path = f"/v1/sessions/{session_id}"
    upload = await auth_client.post(
        f"{path}/resources/files?presentation=true&private_queue=true",
        files={"file": ("alice-private.txt", b"alice's unsent private bytes", "text/plain")},
    )
    assert upload.status_code == 201, upload.text
    file_id = upload.json()["id"]
    files = SqlAlchemyFileStore(db_uri)
    assert files.get(file_id, session_id).source_metadata[QUEUE_AUTHOR] == "alice"
    for suffix in ("", "/content"):
        denied = await auth_client.get(
            f"{path}/resources/files/{file_id}{suffix}", headers={"X-Forwarded-Email": "bob"}
        )
        assert denied.status_code == 404, denied.text
    denied = await auth_client.delete(
        f"{path}/resources/files/{file_id}", headers={"X-Forwarded-Email": "bob"}
    )
    assert denied.status_code == 404, denied.text
    for suffix in ("/resources/files", "/resources?type=file", "/items"):
        listed = await auth_client.get(path + suffix, headers={"X-Forwarded-Email": "bob"})
        assert listed.status_code == 200, listed.text
        assert file_id not in listed.text and "alice-private.txt" not in listed.text
    owned = await auth_client.get(f"{path}/resources/files/{file_id}/content")
    assert owned.content == b"alice's unsent private bytes"
    assert owned.headers["cache-control"] == "no-store"
    body = message("Alice's private queued follow-up")
    body["event"]["data"]["content"].insert(
        0, {"type": "input_file", "file_id": file_id, "filename": "alice-private.txt"}
    )
    denied = await auth_client.post(
        path + "/queued-messages", json=body, headers={"X-Forwarded-Email": "bob"}
    )
    assert denied.status_code == 404, denied.text
    denied = await auth_client.post(
        path + "/events", json=body["event"], headers={"X-Forwarded-Email": "bob"}
    )
    assert denied.status_code == 404, denied.text
    accepted = await auth_client.post(
        path + "/queued-messages",
        json=body,
        headers={"X-Triune-Expected-Queue-Binding": created.json()["queue_binding"]},
    )
    assert accepted.status_code == 201, accepted.text
    assert (
        await auth_client.get(path + "/queued-messages", headers={"X-Forwarded-Email": "bob"})
    ).json()["data"] == []
    forwarded = []
    runner = _stub_runner(monkeypatch, forwarded)

    async def ready(*args, **kwargs):
        pass

    monkeypatch.setattr("omnigent.server.routes.sessions._ensure_runner_relay_ready", ready)
    try:
        await startup.message_queue.status(
            auth_app, session_id, "idle", "finished-before-private-send"
        )
        # The runner records the request before acceptance and the publication transaction.
        await poll_until_async(
            lambda: (
                any(event.get("type") == "message" for event in forwarded)
                and QUEUE_AUTHOR not in (files.get(file_id, session_id).source_metadata or {})
            ),
            timeout_s=5,
        )
        item = startup.conversations.get_item(session_id, body["stableId"])
        assert item.created_by == "alice"
        assert QUEUE_AUTHOR not in (files.get(file_id, session_id).source_metadata or {})
        public = await auth_client.get(
            f"{path}/resources/files/{file_id}/content", headers={"X-Forwarded-Email": "bob"}
        )
        assert public.status_code == 200 and public.content == b"alice's unsent private bytes"
    finally:
        await runner.aclose()
        await startup.shutdown()


async def test_private_queue_files_do_not_truncate_visible_file_pages(
    auth_client,
    startup_permissions,
    db_uri,
):
    from omnigent.server.auth import LEVEL_READ
    from omnigent.server.queue_attachments import private_queue_metadata

    auth_client.headers["X-Forwarded-Email"] = "alice"
    agent = await create_test_agent(auth_client)
    created = await auth_client.post("/v1/sessions", json={"agent_id": agent["id"]})
    assert created.status_code == 201, created.text
    session_id = created.json()["id"]
    startup_permissions.grant("bob", session_id, LEVEL_READ)
    path = f"/v1/sessions/{session_id}/resources/files"

    files = SqlAlchemyFileStore(db_uri)
    filenames = []
    for index, (filename, private) in enumerate(
        (
            ("secret-before.txt", True),
            ("public-first.txt", False),
            ("secret-between.txt", True),
            ("public-second.txt", False),
            ("secret-after.txt", True),
        ),
        start=1,
    ):
        files.create(
            file_id=f"{index:032x}",
            session_id=session_id,
            filename=filename,
            bytes=len(filename),
            source_metadata=private_queue_metadata(None, "alice") if private else None,
        )
        filenames.append(filename)

    owned = await auth_client.get(path, params={"limit": 10, "order": "asc"})
    assert [item["name"] for item in owned.json()["data"]] == filenames
    assert owned.json()["has_more"] is False

    bob = {"X-Forwarded-Email": "bob"}
    first = await auth_client.get(path, params={"limit": 1, "order": "asc"}, headers=bob)
    assert first.status_code == 200, first.text
    assert [item["name"] for item in first.json()["data"]] == ["public-first.txt"]
    assert first.json()["has_more"] is True

    second = await auth_client.get(
        path,
        params={"limit": 1, "order": "asc", "after": first.json()["last_id"]},
        headers=bob,
    )
    assert [item["name"] for item in second.json()["data"]] == ["public-second.txt"]
    assert second.json()["has_more"] is False

    backward = await auth_client.get(
        path,
        params={"limit": 1, "order": "asc", "before": second.json()["first_id"]},
        headers=bob,
    )
    assert [item["name"] for item in backward.json()["data"]] == ["public-first.txt"]
    assert backward.json()["has_more"] is False
    for response in (first, second, backward):
        assert "secret-" not in response.text


@pytest.mark.parametrize("late_status", ["idle", "failed"])
async def test_stale_terminal_status_cannot_change_current_queue(queue_env, late_status):
    env = queue_env
    session_id = await session(env)
    body = message("follow-up for the current turn")
    path = f"/v1/sessions/{session_id}/queued-messages"
    assert (await env.client.post(path, json=body)).status_code == 201
    queue = env.app.state.startup_inputs.message_queue
    await queue.status(env.app, session_id, "running", "current-turn")
    await queue.status(env.app, session_id, late_status, "older-turn")
    state = queue.store.read(session_id)
    assert state["turn"] == "current-turn"
    assert not state.get("ended")
    assert not state["ready"]
    assert not state["messages"][0].get("error")
    assert not env.conv_store.list_pending_inputs(session_id)


async def test_native_status_forward_completion_cannot_rewind_newer_turn(queue_env, monkeypatch):
    from omnigent._wrapper_labels import CODEX_NATIVE_WRAPPER_VALUE, WRAPPER_LABEL_KEY
    from omnigent.server.routes._sessions.common import _session_active_response_cache
    from omnigent.server.routes.sessions import routes_events

    env = queue_env
    session_id = await session(env)
    env.conv_store.set_labels(session_id, {WRAPPER_LABEL_KEY: CODEX_NATIVE_WRAPPER_VALUE})
    body = message("wait for the current native turn")
    path = f"/v1/sessions/{session_id}/queued-messages"
    assert (await env.client.post(path, json=body)).status_code == 201
    queue = env.app.state.startup_inputs.message_queue
    older_entered, release_older = asyncio.Event(), asyncio.Event()

    async def forward(_session, _router, event):
        if event["data"]["response_id"] == "codex_older-turn":
            older_entered.set()
            await release_older.wait()
        return {}

    monkeypatch.setattr(routes_events, "_forward_session_change_to_runner", forward)

    async def status(response_id):
        return await env.client.post(
            f"/v1/sessions/{session_id}/events",
            json={
                "type": "external_session_status",
                "data": {"status": "running", "response_id": response_id},
            },
        )

    older = asyncio.create_task(status("codex_older-turn"))
    try:
        await asyncio.wait_for(older_entered.wait(), 5)
        current = await status("codex_current-turn")
        assert current.status_code == 202, current.text
        release_older.set()
        result = await asyncio.wait_for(older, 5)
        assert result.status_code == 202, result.text
        assert _session_active_response_cache[session_id] == "codex_current-turn"
        assert queue.store.read(session_id)["turn"] == "codex_current-turn"
    finally:
        release_older.set()
        await asyncio.gather(older, return_exceptions=True)


async def test_empty_native_queue_retires_observer_and_reenqueue_restores_it(queue_env):
    from omnigent._wrapper_labels import CODEX_NATIVE_WRAPPER_VALUE, WRAPPER_LABEL_KEY
    from omnigent.db.db_models import current_workspace_id

    env = queue_env
    session_id = await session(env)
    env.conv_store.set_labels(session_id, {WRAPPER_LABEL_KEY: CODEX_NATIVE_WRAPPER_VALUE})
    queue = env.app.state.startup_inputs.message_queue
    key = (current_workspace_id(), session_id)
    path = f"/v1/sessions/{session_id}/queued-messages"
    for index in range(2):
        body = message(f"native queued draft {index}")
        assert (await env.client.post(path, json=body)).status_code == 201
        assert key in queue._observers
        observer = queue._observers[key]
        assert (await env.client.delete(f"{path}/{body['queueId']}")).status_code == 200
        assert not queue.store.read(session_id)["messages"]
        assert key not in queue._observers
        assert observer.done()
        assert not session_stream._subscribers.get(session_id)
    await queue.shutdown()
    queue.watch(env.app, session_id)
    assert not queue._observers


@pytest.mark.parametrize("alias", ["input_stable_id", "settled_input_id"])
async def test_refresh_after_native_replacement_does_not_resubmit(queue_env, alias):
    from omnigent.server.routes.sessions import _build_new_item
    from omnigent.server.schemas import SessionEventInput

    env = queue_env
    sid = await session(env)
    startup = env.app.state.startup_inputs
    queue = startup.message_queue
    path = f"/v1/sessions/{sid}/queued-messages"
    body = message("ordinary follow-up")
    stable = body["stableId"]
    sent = []

    async def dispatch(context, target, event):
        assert await context.claim(env.conv_store, target)
        sent.append(event.data["stable_id"])
        return {"pending_id": context.input_id}

    startup.dispatch = dispatch
    assert (await env.client.post(path, json=body)).status_code == 201
    await queue.status(env.app, sid, "idle", "codex_previous")
    await poll_until_async(lambda: sent and not startup._deliveries, timeout_s=5)
    receipt = _build_new_item(SessionEventInput.model_validate(body["event"]), "codex_next")
    receipt = receipt.model_copy(
        update={
            "stable_id": uuid4().hex,
            "replaces_pending_id": stable,
            "data": receipt.data.model_copy(update={alias: stable}),
        }
    )
    env.conv_store.append(sid, [receipt])
    assert env.conv_store.get_item(sid, stable) is None
    for result in await asyncio.gather(env.client.get(path), env.client.get(path)):
        assert result.json()["data"] == []
    # A client that lost the POST response retries after the mirror replaced the row.
    repeated = await env.client.post(path, json=body)
    assert repeated.status_code == 201 and repeated.json()["data"] == []
    changed = message("another message", stable_id=stable)
    assert (await env.client.post(path, json=changed)).status_code == 409
    await queue.status(env.app, sid, "running", "codex_next")
    await queue.status(env.app, sid, "idle", "codex_next")
    assert env.conv_store.get_item(sid, stable) is None
    assert sent == [stable]


@pytest.mark.parametrize("completion", ["idle", "heartbeat", "held"])
async def test_delete_failed_selection_restores_turn_guard(queue_env, monkeypatch, completion):
    from omnigent.server.routes._sessions.common import _session_active_response_cache

    env = queue_env
    sid = await session(env)
    startup = env.app.state.startup_inputs
    queue = startup.message_queue
    path = f"/v1/sessions/{sid}/queued-messages"
    turn = "codex_running"
    monkeypatch.setitem(_session_active_response_cache, sid, turn)
    runner = _stub_runner(monkeypatch)
    probe = AsyncMock(return_value=httpx.Response(503))
    monkeypatch.setattr(runner, "get", probe)
    monkeypatch.setattr(startup, "schedule_delivery", lambda *args: None)
    first, selected = message("wait for completion"), message("failed selection")
    if completion == "held":
        first["requiresRetry"] = True
    try:
        for body in (first, selected):
            assert (await env.client.post(path, json=body)).status_code == 201
        url = f"{path}/{selected['queueId']}"
        assert (await env.client.post(f"{url}/send")).status_code == 200
        assert (await env.client.delete(url)).status_code == 409
        assert env.conv_store.transition_pending_input(
            sid, selected["stableId"], expected="in_progress", status="failed"
        )
        await queue.recover(env.app, sid)
        assert (await env.client.delete(url)).status_code == 200
        await queue.recover(env.app, sid)
        assert not env.conv_store.list_pending_inputs(sid)
        if completion in ("idle", "held"):
            await queue.status(env.app, sid, "idle", turn)
            if completion == "held":
                assert (await env.client.get(path)).json()["data"][0]["requiresRetry"]
                assert not env.conv_store.list_pending_inputs(sid)
                return
        else:
            probe.return_value = httpx.Response(
                200, json={"response_id": turn, "turn_status": "completed"}
            )
            session_stream.publish(sid, {"type": "session.heartbeat"})
        await poll_until_async(lambda: bool(env.conv_store.list_pending_inputs(sid)), timeout_s=2)
        assert [row.id for row in env.conv_store.list_pending_inputs(sid)] == [first["stableId"]]
    finally:
        await runner.aclose()


@pytest.mark.parametrize("status", [400, 503, "rejected", "other"])
async def test_codex_followup_forward_failure(queue_env, monkeypatch, status):
    from omnigent.errors import OmnigentError
    from omnigent.server import message_delivery
    from omnigent.server.routes._sessions import orchestration
    from omnigent.server.routes._sessions.common import _session_active_response_cache
    from omnigent.server.schemas import SessionEventInput

    env = queue_env
    sid = await session(env)
    env.conv_store.update_conversation(sid, harness_override="codex-native")
    conv = env.conv_store.get_conversation(sid)
    monkeypatch.setitem(_session_active_response_cache, sid, "codex_first")
    stable = uuid4().hex
    event = SessionEventInput.model_validate(message("private", stable_id=stable)["event"])
    owner = "author@example.com"
    async with _stub_runner(
        monkeypatch, status=status if isinstance(status, int) else 200
    ) as runner:
        if isinstance(status, str):
            failure = {
                "type": "response.failed",
                "response": {"error": {"undelivered": True}},
                "input_stable_id": stable if status == "rejected" else uuid4().hex,
            }
            monkeypatch.setattr(
                runner,
                "post",
                AsyncMock(
                    return_value=httpx.Response(200, text=f"data: {json.dumps(failure)}\n\n")
                ),
            )
        ambiguous = status in (503, "other")
        with contextlib.nullcontext() if ambiguous else pytest.raises(OmnigentError):
            result = await orchestration._dispatch_session_event_to_runner_impl(
                sid,
                conv,
                event,
                env.conv_store,
                runner,
                agent_name=None,
                file_store=None,
                artifact_store=None,
                native_terminal_ready=True,
                created_by=owner,
            )
            assert result.pending_id == pending_inputs.make_pending_id(sid, stable)
    state = env.app.state.startup_inputs.message_queue.store.read(sid)
    assert (stable in state.get("followups", {})) == ambiguous
    waiting = pending_inputs.snapshot_for(sid)
    assert bool(waiting) == ambiguous
    assert not message_delivery.project_waiting(sid, waiting, state, "reader")
    pending = message_delivery.project_waiting(sid, waiting, state, owner)
    if ambiguous:
        assert [entry["content"] for entry in pending] == [event.data["content"]]
        assert pending[0]["sent_mid_turn"]
        await orchestration._settle_undelivered_native_input(
            env.conv_store, sid, "codex_first", stable
        )
        state = env.app.state.startup_inputs.message_queue.store.read(sid)
        assert stable not in state["followups"]
    else:
        assert not pending


async def test_codex_interrupted_steer_receipts(queue_env, db_uri, monkeypatch):
    from omnigent.server.routes._sessions import orchestration
    from omnigent.server.routes._sessions.common import _session_active_response_cache
    from omnigent.server.schemas import SessionEventInput

    env = queue_env
    sid = await session(env)
    env.conv_store.update_conversation(sid, harness_override="codex-native")
    env.conv_store.clear_runner_id(sid)
    headers = _bind_runner(db_uri, sid)
    conv = env.conv_store.get_conversation(sid)
    turn = "codex_steered"
    monkeypatch.setitem(_session_active_response_cache, sid, turn)
    url = f"/v1/sessions/{sid}"
    events = url + "/events"
    path = url + "/queued-messages"
    forwarded = []
    runner = _stub_runner(monkeypatch, forwarded)
    ids = [uuid4().hex for _ in range(4)]
    seen, late, held, unknown = ids
    content = [{"type": "input_text", "text": "same text"}]

    async def echo(stable):
        event = {
            "type": "external_conversation_item",
            "data": {
                "item_type": "message",
                "item_data": {"role": "user", "content": content},
                "response_id": turn,
                "source_id": "mirror-" + stable,
                "input_stable_id": stable,
            },
        }
        posted = await env.client.post(events, json=event, headers=headers)
        assert posted.status_code == 202, posted.text

    try:
        for stable in ids:
            await orchestration._dispatch_session_event_to_runner_impl(
                sid,
                conv,
                SessionEventInput.model_validate(message("same text", stable_id=stable)["event"]),
                env.conv_store,
                runner,
                agent_name=None,
                file_store=None,
                artifact_store=None,
                native_terminal_ready=True,
            )
        assert len(forwarded) == 4
        assert pending_inputs.resolve_matching_text(sid, "same text").matched is None
        await echo(seen)
        terminal = {
            "type": "external_session_status",
            "data": {
                "status": "idle",
                "response_id": turn,
                "turn_outcome": "cancelled",
                "accepted_steer_ids": ids,
                "unconsumed_steer_ids": [seen, late, held],
            },
        }
        assert (await env.client.post(events, json=terminal)).status_code == 403
        monkeypatch.setattr(
            runner,
            "post",
            AsyncMock(
                return_value=httpx.Response(
                    200, json={"response_id": turn, "interrupt_outcome": "interrupted"}
                )
            ),
        )
        for _ in range(2):
            stopped = await env.client.post(
                events, json={"type": "interrupt", "data": {"response_id": turn}}
            )
            assert stopped.status_code == 202, stopped.text
        assert (await env.client.get(path)).json()["recovered"] == []
        # Stop alone proves nothing, so the rest keep waiting in the chat.
        assert [p["item_id"] for p in pending_inputs.snapshot_for(sid)] == [late, held, unknown]
        for _ in range(2):
            posted = await env.client.post(events, json=terminal, headers=headers)
            assert posted.status_code == 202, posted.text
        pending_inputs.reset_for_tests()
        _session_active_response_cache[sid] = "codex_next"
        _session_status_cache[sid] = "running"
        [waiting] = (await env.client.get(url)).json()["pending_inputs"]
        assert waiting["item_id"] == unknown
        result = (await env.client.get(path)).json()
        assert not result["data"]
        assert [r["stableId"] for r in result["recovered"]] == [late, held]
        assert all(r["requiresRetry"] and r["interrupted"] for r in result["recovered"])
        await echo(late)
        await echo(late)
        await echo(unknown)
        assert (await env.client.delete(f"{path}/interrupted_{late}")).status_code == 409
        draft = f"{path}/interrupted_{held}"
        assert (await env.client.post(draft + "/send")).status_code == 409
        claim = {"recall_id": uuid4().hex}
        for _ in range(2):
            assert (await env.client.delete(draft, params=claim)).status_code == 200
        assert (
            await env.client.delete(draft, params={"recall_id": uuid4().hex})
        ).status_code == 409
        assert (await env.client.delete(draft)).status_code == 409
        await env.client.post(events, json=terminal, headers=headers)
        assert _session_active_response_cache[sid] == "codex_next"
        assert _session_status_cache[sid] == "running"
        assert not (await env.client.get(path)).json()["recovered"]
        assert not (await env.client.get(url)).json()["pending_inputs"]
        assert len(env.conv_store.list_items(sid).data) == 3
    finally:
        await runner.aclose()


@pytest.mark.parametrize("terminal", ["idle", "missing", "failed", "interrupted", "recovered"])
async def test_selected_native_steer_waits_for_same_turn(queue_env, monkeypatch, terminal):
    from omnigent.server.routes._sessions.common import _session_active_response_cache
    from omnigent.server.routes.sessions import _build_new_item
    from omnigent.server.schemas import SessionEventInput

    env = queue_env
    sid = await session(env)
    startup = env.app.state.startup_inputs
    queue = startup.message_queue
    path = f"/v1/sessions/{sid}/queued-messages"
    turn = "codex_steered"
    monkeypatch.setitem(_session_active_response_cache, sid, turn)
    runner = _stub_runner(monkeypatch)
    probe = AsyncMock(return_value=httpx.Response(503))
    monkeypatch.setattr(runner, "get", probe)
    sent = []

    async def dispatch(context, target, event):
        assert await context.claim(env.conv_store, target)
        sent.append(event.data["stable_id"])
        if terminal == "recovered":
            from omnigent.server import message_delivery

            message_delivery.track(
                env.conv_store,
                target,
                context.input_id,
                event.data["content"],
                None,
                turn,
                True,
                mid_turn=True,
                exact=True,
            )
        return {"pending_id": context.input_id}

    startup.dispatch = dispatch
    first, selected = message("after completion"), message("steer this turn")
    try:
        for body in (first, selected):
            assert (await env.client.post(path, json=body)).status_code == 201
        assert (await env.client.post(f"{path}/{selected['queueId']}/send")).status_code == 200
        await poll_until_async(lambda: sent and not startup._deliveries, timeout_s=5)
        receipt = _build_new_item(SessionEventInput.model_validate(selected["event"]), turn)
        stable = selected["stableId"]
        if terminal == "recovered":
            from omnigent.server import message_delivery
            from omnigent.server.startup_inputs import restore_pending_inputs

            await restore_pending_inputs(env.conv_store, sid)
            assert pending_inputs.resolve_matching_text(sid, selected["text"]).matched is None
            await message_delivery.end_turn(
                env.conv_store, sid, turn, accepted={stable}, unread_ids={stable}
            )
            result = (await env.client.get(path)).json()
            assert [r["stableId"] for r in result["recovered"]] == [stable]
            assert [r["stableId"] for r in result["data"]] == [first["stableId"]]
            assert not env.conv_store.list_pending_inputs(sid)
            assert sent == [stable]
            return
        receipt = receipt.model_copy(
            update={
                "stable_id": uuid4().hex,
                "replaces_pending_id": stable,
                "data": receipt.data.model_copy(update={"input_stable_id": stable}),
            }
        )
        env.conv_store.append(sid, [receipt])
        await queue.recover(env.app, sid)
        assert sent == [stable]
        assert not queue.store.read(sid)["ready"]
        if terminal in ("idle", "failed"):
            await queue.status(env.app, sid, terminal, turn)
        else:
            outcome = "completed" if terminal == "missing" else terminal
            probe.reset_mock()
            probe.return_value = httpx.Response(
                200, json={"response_id": turn, "turn_status": outcome}
            )
            session_stream.publish(sid, {"type": "session.heartbeat"})
            await poll_until_async(lambda: probe.await_count > 0, timeout_s=3)
        if terminal in ("idle", "missing"):
            await poll_until_async(lambda: len(sent) == 2, timeout_s=3)
            await queue.status(env.app, sid, "idle", turn)
            assert sent == [stable, first["stableId"]]
        else:
            await queue.recover(env.app, sid)
            assert sent == [stable]
            assert not queue.store.read(sid)["ready"]
    finally:
        await runner.aclose()


async def test_selected_send_keeps_other_drafts_behind_the_selected_turn(queue_env, monkeypatch):
    env = queue_env
    session_id = await session(env)
    path = f"/v1/sessions/{session_id}/queued-messages"
    first, selected = message("first stays queued"), message("selected goes first")
    for body in (first, selected):
        assert (await env.client.post(path, json=body)).status_code == 201
    queue = env.app.state.startup_inputs.message_queue
    forwarded = []
    runner = _stub_runner(monkeypatch, forwarded)
    try:
        await queue.status(env.app, session_id, "running", "prior-turn")
        assert (await env.client.post(f"{path}/{selected['queueId']}/send")).status_code == 200
        await poll_until_async(lambda: len(forwarded) == 1, timeout_s=5)
        assert "selected goes first" in json.dumps(forwarded)
        await queue.status(env.app, session_id, "idle", "prior-turn")
        await queue.status(env.app, session_id, "failed", "prior-turn")
        assert len(forwarded) == 1
        assert not queue.store.read(session_id)["messages"][0].get("error")
        await queue.status(env.app, session_id, "running", "selected-turn")
        await queue.status(env.app, session_id, "idle", "selected-turn")
        await poll_until_async(lambda: len(forwarded) == 2, timeout_s=5)
        assert "first stays queued" in json.dumps(forwarded)
    finally:
        await runner.aclose()


@pytest.mark.parametrize("terminal", ["completed", "failed"])
async def test_last_compact_retains_observation_until_control_terminal_event(queue_env, terminal):
    from omnigent.db.db_models import current_workspace_id

    env = queue_env
    session_id = await session(env)
    startup = env.app.state.startup_inputs
    queue = startup.message_queue
    body = message("/compact")
    body["command"] = "compact"
    assert (
        await env.client.post(f"/v1/sessions/{session_id}/queued-messages", json=body)
    ).status_code == 201
    controls = []

    async def dispatch(context, target, event):
        controls.append(event.type)
        return {"queued": False}

    startup.dispatch = dispatch
    await queue.status(env.app, session_id, "idle", "before-compact")
    await poll_until_async(
        lambda: not startup._deliveries and controls == ["compact"], timeout_s=5
    )
    key = (current_workspace_id(), session_id)
    assert not queue.store.read(session_id)["messages"]
    assert queue.store.read(session_id).get("control_turn")
    assert key in queue._observers
    session_stream.publish(session_id, {"type": f"response.compaction.{terminal}"})
    await poll_until_async(lambda: key not in queue._observers, timeout_s=5)
    assert not queue.store.read(session_id).get("control_turn")


async def test_shutdown_retires_observer_cancelled_before_first_execution(queue_env):
    from omnigent.db.db_models import current_workspace_id

    env = queue_env
    session_id = await session(env)
    queue = env.app.state.startup_inputs.message_queue
    queue.watch(env.app, session_id)
    task = queue._observers[(current_workspace_id(), session_id)]
    await queue.shutdown()
    assert task.done()
    assert not queue._observers
