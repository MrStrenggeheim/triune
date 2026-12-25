"""Where a sent message is, for every harness, both queue settings and every interruption.

A message is in exactly one place: on the shelf, in the chat waiting for the agent, or in
the conversation as read. Each harness proves reading in its own way; nothing else moves it.

SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""

from __future__ import annotations

import asyncio
import json
from typing import Any
from uuid import uuid4

import httpx
import pytest
import pytest_asyncio

from omnigent.runtime import pending_inputs, session_stream
from omnigent.server import message_delivery, startup_inputs
from omnigent.server.routes._sessions.common import (
    _session_active_response_cache,
    _session_status_cache,
)
from omnigent.server.routes._sessions.helpers import _publish_status
from tests._helpers.polling import poll_until_async
from tests.server.integration.test_managed_launch_failure_teardown import _Env
from tests.server.integration.test_managed_launch_failure_teardown import (
    teardown_env as teardown_env,
)
from tests.server.integration.test_managed_startup_inputs import _connect_host
from tests.server.integration.test_message_queue import message, session
from tests.server.integration.test_message_queue import queue_env as queue_env
from tests.server.integration.test_sessions_attribution import _bind_runner

pytestmark = pytest.mark.asyncio

SHELF, WAITING, READ, NOT_READ = "shelf", "waiting", "read", "not read"


class _Machine:
    """A session with one agent that reports what it read the way its harness does."""

    def __init__(self, env: _Env, sid: str, harness: str, headers: dict[str, str]) -> None:
        self.env, self.sid, self.harness, self.headers = env, sid, harness, headers
        self.native = harness != "headless"
        self.url = f"/v1/sessions/{sid}"
        self.shelf = f"{self.url}/queued-messages"
        self.runner = httpx.AsyncClient(
            transport=httpx.MockTransport(self._handle), base_url="http://runner"
        )
        self.given: list[str] = []
        self.unread: dict[str, dict[str, Any]] = {}
        self.seen: set[str] = set()
        self.lose: str | None = None
        self.asked = 0

    def _handle(self, request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content or b"{}")
        if request.url.path.endswith("/inputs/unread"):
            self.asked += 1
            known = {*self.unread, *self.seen}
            asked = body["conversation_input_ids"]
            return httpx.Response(
                200,
                json={
                    "input_stable_ids": [i for i in body["input_stable_ids"] if i not in known],
                    "read_input_ids": [i for i in asked if i in self.seen],
                    "missing_input_ids": [i for i in asked if i not in known],
                },
            )
        if not request.url.path.endswith("/events") or body.get("type") != "message":
            return httpx.Response(200, json={"interrupt_outcome": "interrupted"})
        lost, self.lose = self.lose, None
        if lost == "message":
            raise httpx.ConnectError("The machine never got it")
        self.given.append(body["stable_id"])
        self.unread[body["stable_id"]] = body
        if lost == "answer":
            raise httpx.ReadTimeout("The machine has it, but its answer was lost")
        return httpx.Response(202, json={"queued": True, "reports_read": not self.native})

    async def read(self, stable: str) -> None:
        """Take one message into the running turn and prove it."""
        body = self.unread.pop(stable)
        self.seen.add(stable)
        if not self.native:
            await message_delivery.reported_read(self.env.conv_store, self.sid, {stable})
            return
        data = {
            "item_type": "message",
            "item_data": {"role": "user", "content": body["content"]},
            "response_id": "turn",
            "source_id": f"record-{stable}",
            # Only Codex names the message. Terminals record what was typed into them.
            **({"input_stable_id": stable} if self.harness == "codex-native" else {}),
        }
        posted = await self.env.client.post(
            f"{self.url}/events",
            json={"type": "external_conversation_item", "data": data},
            headers=self.headers,
        )
        assert posted.status_code == 202, posted.text

    async def turn(self, status: str) -> None:
        """Start or end a turn."""
        _session_status_cache[self.sid] = status
        if status == "running":
            _session_active_response_cache[self.sid] = "turn"
        else:
            _session_active_response_cache.pop(self.sid, None)
        queue = self.env.app.state.startup_inputs.message_queue
        await queue.status(self.env.app, self.sid, status, "turn")
        session_stream.publish(self.sid, {"type": "session.status", "status": status})

    async def send(self, body: dict[str, Any]) -> None:
        """Send from the composer with the setting on, or while the agent is idle."""
        sent = await self.env.client.post(
            f"{self.url}/events",
            json=body["event"],
            headers={"Idempotency-Key": body["stableId"]},
        )
        assert sent.status_code == 202, sent.text

    async def queue(self, body: dict[str, Any]) -> None:
        """Send from the composer with the setting off while the agent works."""
        queued = await self.env.client.post(self.shelf, json=body)
        assert queued.status_code == 201, queued.text

    async def send_from_shelf(self, body: dict[str, Any]) -> None:
        sent = await self.env.client.post(f"{self.shelf}/{body['queueId']}/send")
        assert sent.status_code == 200, sent.text

    async def reconcile(self) -> None:
        """Do what the recovery worker does once the machine can be reached."""

        async def connect() -> httpx.AsyncClient:
            return self.runner

        await message_delivery.reconcile(self.env.conv_store, self.sid, connect)

    def restart(self) -> None:
        """Lose everything the runner and its agent process had in memory."""
        self.unread.clear()
        self.seen.clear()

    async def places(self, *bodies: dict[str, Any]) -> list[str]:
        """Tell where a client that opens the chat now shows each message."""
        shelf = (await self.env.client.get(self.shelf)).json()
        chat = (await self.env.client.get(self.url)).json()["pending_inputs"]
        items = self.env.conv_store.list_items(self.sid, type="message").data
        data = [row for row in shelf["data"] if not row["dispatching"]]
        found = []
        for body in bodies:
            stable = body["stableId"]
            waiting = [row for row in chat if row["item_id"] == stable]
            recorded = [
                item
                for item in items
                if stable in (item.id, item.data.input_stable_id, item.data.settled_input_id)
            ]
            assert len(waiting) <= 1 and len(recorded) <= 1
            place = [
                *(SHELF for r in data if r["stableId"] == stable),
                *(NOT_READ for r in shelf["recovered"] if r["stableId"] == stable),
                *(WAITING for _ in waiting),
                *(READ for _ in recorded if not any(r.get("in_conversation") for r in waiting)),
            ]
            assert len(place) == 1, (body["text"], place)
            found += place
        return found


@pytest_asyncio.fixture(params=["claude-native", "codex-native", "cursor-native", "headless"])
async def machine(request, queue_env: _Env, db_uri: str, monkeypatch):
    env = queue_env
    sid = await session(env)
    env.conv_store.clear_runner_id(sid)
    headers = _bind_runner(db_uri, sid)
    if request.param != "headless":
        env.conv_store.update_conversation(sid, harness_override=request.param)
    made = _Machine(env, sid, request.param, headers)

    async def runner(*_: Any, **__: Any) -> httpx.AsyncClient:
        return made.runner

    monkeypatch.setattr("omnigent.server.routes.sessions._get_runner_client", runner)
    try:
        yield made
    finally:
        _session_active_response_cache.pop(sid, None)
        await made.runner.aclose()


@pytest.mark.parametrize("way", ["idle", "setting on", "setting off", "sent from the shelf"])
@pytest.mark.parametrize("restart", [False, True], ids=["", "server restarts"])
async def test_message_moves_only_on_evidence(machine: _Machine, way: str, restart: bool):
    body = message("Look at this too")

    async def place() -> str:
        if restart:
            pending_inputs.reset_for_tests()
        [found] = await machine.places(body)
        return found

    await machine.turn("idle" if way == "idle" else "running")
    if way in ("idle", "setting on"):
        await machine.send(body)
    else:
        await machine.queue(body)
        assert (await place(), machine.given) == (SHELF, [])
        if way == "sent from the shelf":
            await machine.send_from_shelf(body)
        else:
            await machine.turn("idle")
    await poll_until_async(lambda: machine.given)
    assert (await place(), machine.given) == (WAITING, [body["stableId"]])
    # Turns come and go, and none of them says whether the agent read it.
    for status in ("running", "idle", "running"):
        await machine.turn(status)
        await machine.reconcile()
        assert await place() == WAITING
    await machine.read(body["stableId"])
    assert (await place(), machine.given) == (READ, [body["stableId"]])


async def test_identical_messages_are_read_one_by_one(machine: _Machine):
    first, second = message("Same words"), message("Same words")
    await machine.turn("running")
    await machine.send(first)
    await machine.send(second)
    assert await machine.places(first, second) == [WAITING, WAITING]
    await machine.read(first["stableId"])
    assert await machine.places(first, second) == [READ, WAITING]
    await machine.read(second["stableId"])
    assert await machine.places(first, second) == [READ, READ]
    assert machine.given == [first["stableId"], second["stableId"]]


async def test_stop_moves_only_what_the_agent_never_read(machine: _Machine):
    read, unread, shelved = message("Before Stop"), message("After Stop"), message("Later")
    await machine.turn("running")
    await machine.send(read)
    await machine.send(unread)
    await machine.queue(shelved)
    await machine.read(read["stableId"])
    stopped = await machine.env.client.post(
        f"{machine.url}/events", json={"type": "stop_session", "data": {}}
    )
    assert stopped.status_code == 202, stopped.text
    # Stop itself proves nothing: an agent can still take what it already holds.
    assert await machine.places(read, unread, shelved) == [READ, WAITING, SHELF]
    # Its process has ended, so it never will.
    machine.restart()
    await machine.reconcile()
    # A message that is part of the conversation cannot leave it, so the agent gets it again.
    after = NOT_READ if machine.native else WAITING
    assert await machine.places(read, unread, shelved) == [READ, after, SHELF]
    assert machine.given.count(unread["stableId"]) == (1 if machine.native else 2)


@pytest.mark.parametrize("lost", ["message", "answer"])
@pytest.mark.parametrize("way", ["setting on", "sent from the shelf"])
async def test_lost_connection_during_the_handover_settles_itself(
    machine: _Machine, lost: str, way: str
):
    body = message("Did you get this?")
    stable = body["stableId"]
    await machine.turn("running")
    machine.lose = lost
    if way == "setting on":
        await machine.send(body)
        # The browser asks again because it saw no answer either.
        await machine.send(body)
    else:
        await machine.queue(body)
        await machine.send_from_shelf(body)
        await poll_until_async(lambda: machine.lose is None)
    assert await machine.places(body) == [WAITING]
    arrived = lost == "answer"
    assert machine.given == ([stable] if arrived else [])

    await machine.reconcile()
    if arrived or not machine.native:
        assert await machine.places(body) == [WAITING]
        await machine.read(stable)
        await machine.reconcile()
        assert await machine.places(body) == [READ]
        assert machine.given == [stable]
    else:
        assert await machine.places(body) == [NOT_READ]


# The others first send everything their ended agent recorded, so nothing can follow.
@pytest.mark.parametrize("machine", ["codex-native", "headless"], indirect=True)
async def test_late_proof_takes_a_message_off_the_shelf_again(machine: _Machine):
    body = message("Read at the last moment")
    await machine.turn("running")
    await machine.send(body)
    record = machine.unread.copy()
    machine.restart()
    await machine.reconcile()
    machine.unread.update(record)
    await machine.read(body["stableId"])
    assert await machine.places(body) == [READ]


async def test_message_with_a_file_is_settled_like_any_other(machine: _Machine):
    uploaded = await machine.env.client.post(
        f"{machine.url}/resources/files",
        files={"file": ("notes.txt", b"Some notes", "text/plain")},
    )
    assert uploaded.status_code in (200, 201), uploaded.text
    body = message("See the file")
    file = {"type": "input_file", "file_id": uploaded.json()["id"], "filename": "notes.txt"}
    body["event"]["data"]["content"].insert(0, file)
    await machine.turn("running")
    await machine.queue(body)
    assert await machine.places(body) == [SHELF]
    await machine.send_from_shelf(body)
    await poll_until_async(lambda: machine.given)
    assert await machine.places(body) == [WAITING]
    await machine.read(body["stableId"])
    assert await machine.places(body) == [READ]


async def test_recovery_worker_settles_waiting_messages_by_itself(
    machine: _Machine, monkeypatch: pytest.MonkeyPatch
):
    """Nobody has to reload or send anything after an agent ended with unread messages."""
    env, startup = machine.env, machine.env.app.state.startup_inputs
    host_id = uuid4().hex
    env.conv_store.set_host_id(machine.sid, host_id, "/tmp/managed-workspace")
    _connect_host(env, host_id)

    async def runner(*_: Any, **__: Any) -> httpx.AsyncClient:
        return machine.runner

    monkeypatch.setattr("omnigent.server.routes._sessions.helpers._get_runner_client", runner)
    # Only a wakeup can trigger a second look within this test.
    monkeypatch.setattr(startup_inputs, "_SWEEP_MIN_DELAY_S", 30.0)
    body = message("Still there?")
    await machine.turn("running")
    await machine.send(body)
    startup.host_changed(env.app, host_id)
    [(_, worker, _)] = startup._workers.values()
    try:
        await poll_until_async(lambda: machine.asked)
        assert await machine.places(body) == [WAITING]
        machine.restart()
        if machine.native:
            # The agent's process ended, and with it the turn.
            _publish_status(machine.sid, "failed")
            await poll_until_async(lambda: not pending_inputs.pending_ids(machine.sid))
            assert await machine.places(body) == [NOT_READ]
        else:
            # Only a runner that starts anew forgets a message of the conversation.
            startup.host_changed(env.app, host_id)
            await poll_until_async(lambda: machine.given == [body["stableId"]] * 2)
            assert await machine.places(body) == [WAITING]
    finally:
        worker.cancel()
        await asyncio.gather(worker, return_exceptions=True)
