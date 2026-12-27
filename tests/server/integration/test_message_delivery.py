"""Where a sent message is, for every harness, both queue settings and every interruption.

A message is in exactly one place: on the shelf, in the chat waiting for the agent, or in
the conversation as read. Each harness proves reading in its own way; nothing else moves it.

SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""

from __future__ import annotations

import asyncio
import contextlib
import inspect
import json
from typing import Any
from uuid import uuid4

import httpx
import pytest
import pytest_asyncio

from omnigent.runner.session_history import build_session_history
from omnigent.runtime import pending_elicitations, pending_inputs, session_stream
from omnigent.server import message_delivery, startup_inputs
from omnigent.server.host_transition import moving_host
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


def _input_ids(item: dict[str, Any]) -> tuple[str | None, ...]:
    return (
        item["id"],
        item["data"].get("input_stable_id"),
        item["data"].get("settled_input_id"),
    )


class _Machine:
    """A session with one agent that reports what it read the way its harness does."""

    def __init__(self, env: _Env, sid: str, harness: str, headers: dict[str, str]) -> None:
        self.env, self.sid, self.harness, self.headers = env, sid, harness, headers
        self.native = harness != "headless"
        self.turn_id = "codex_turn" if harness == "codex-native" else "turn"
        self.url = f"/v1/sessions/{sid}"
        self.shelf = f"{self.url}/queued-messages"
        self.runner = httpx.AsyncClient(
            transport=httpx.MockTransport(self._handle), base_url="http://runner"
        )
        self.given: list[str] = []
        self.unread: dict[str, dict[str, Any]] = {}
        self.seen: set[str] = set()
        self.lose: str | None = None
        self.gone = False
        self.asked = 0
        # How often it answers before an ended agent's last records are complete.
        self.unsure = 0

    def _handle(self, request: httpx.Request) -> httpx.Response:
        if self.gone:
            raise httpx.ConnectError("The runner has ended")
        body = json.loads(request.content or b"{}")
        if request.url.path.endswith("/inputs/unread"):
            self.asked += 1
            known = {*self.unread, *self.seen}
            asked = body["conversation_input_ids"]
            judged = body["input_stable_ids"] if self.asked > self.unsure else []
            return httpx.Response(
                200,
                json={
                    "input_stable_ids": [i for i in judged if i not in known],
                    "read_input_ids": [i for i in asked if i in self.seen],
                    "missing_input_ids": [i for i in asked if i not in known],
                },
            )
        if not request.url.path.endswith("/events") or body.get("type") != "message":
            if body.get("type") == "stop_session" and self.native:
                # This ends the agent's own process, with everything it had not read.
                self.unread.clear()
            answer = {"response_id": self.turn_id, "interrupt_outcome": "interrupted"}
            return httpx.Response(200, json=answer)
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
            "response_id": self.turn_id,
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

    async def compact(self) -> None:
        """Finish a compaction that knows only what the agent has read so far."""
        summary = "This session is being continued from a previous conversation. Summary."
        data = {
            "summary": summary,
            "last_item_id": "",
            "token_count": 0,
            "compaction_id": uuid4().hex,
            "compacted_messages": [{"type": "message", "role": "user", "content": summary}],
        }
        posted = await self.env.client.post(
            f"{self.url}/events", json={"type": "compaction", "data": data}
        )
        assert posted.status_code == 202, posted.text

    def rebuilt_chat(self) -> str:
        """What a new agent process would be told about this session."""
        items = self.env.conv_store.list_items(self.sid, limit=100, order="asc").data
        unused: dict[str, Any] = {
            name: {} for name in inspect.signature(build_session_history).parameters
        }
        convert = build_session_history(**unused).convert_raw_items_to_input
        return json.dumps(convert([item.to_api_dict() for item in items]))

    async def turn(self, status: str) -> None:
        """Start or end a turn."""
        _session_status_cache[self.sid] = status
        if status == "running":
            _session_active_response_cache[self.sid] = self.turn_id
        else:
            _session_active_response_cache.pop(self.sid, None)
        queue = self.env.app.state.startup_inputs.message_queue
        await queue.status(self.env.app, self.sid, status, self.turn_id)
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
        snapshot = (await self.env.client.get(self.url)).json()
        chat = snapshot["pending_inputs"]
        items = self.env.conv_store.list_items(self.sid, type="message").data
        data = [row for row in shelf["data"] if not row["dispatching"]]
        found = []
        for body in bodies:
            stable = body["stableId"]
            waiting = [row for row in chat if row["item_id"] == stable]
            stored = [
                item
                for item in items
                if stable in (item.id, item.data.input_stable_id, item.data.settled_input_id)
            ]
            recorded = [
                item
                for item in snapshot["items"]
                if item["type"] == "message" and stable in _input_ids(item)
            ]
            assert len(waiting) <= 1 and len(stored) <= 1 and len(recorded) <= 1
            if stored and not recorded:
                # The SDK may commit between the snapshot's history read and our store read.
                assert not self.native and len(waiting) == 1
                latest = (await self.env.client.get(self.url)).json()
                assert stored[0].id in {item["id"] for item in latest["items"]}
                [current] = [row for row in latest["pending_inputs"] if row["item_id"] == stable]
                assert current["in_conversation"]
            else:
                assert [item.id for item in stored] == [item["id"] for item in recorded]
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


@pytest.mark.parametrize("between_sends", ["nothing", "server restart", "interrupt"])
async def test_identical_messages_are_read_one_by_one(machine: _Machine, between_sends: str):
    first, second = message("Same words"), message("Same words")
    await machine.turn("running")
    await machine.send(first)
    if between_sends == "server restart":
        # The runner still holds the first message when the server loses its in-memory index.
        pending_inputs.reset_for_tests()
    elif between_sends == "interrupt":
        stopped = await machine.env.client.post(
            f"{machine.url}/events",
            json={"type": "interrupt", "data": {"response_id": machine.turn_id}},
        )
        assert stopped.status_code == 202, stopped.text
        await machine.turn("running")
    await machine.send(second)
    assert await machine.places(first, second) == [WAITING, WAITING]
    await machine.read(first["stableId"])
    assert await machine.places(first, second) == [READ, WAITING]
    await machine.read(second["stableId"])
    assert await machine.places(first, second) == [READ, READ]
    assert machine.given == [first["stableId"], second["stableId"]]


@pytest.mark.parametrize("machine", ["codex-native"], indirect=True)
async def test_stop_before_codex_records_the_opening_prompt(machine: _Machine):
    first, second = message("Same words"), message("Same words")
    stable = first["stableId"]
    await machine.turn("idle")
    await machine.send(first)
    await machine.turn("running")
    stopped = await machine.env.client.post(
        f"{machine.url}/events",
        json={"type": "interrupt", "data": {"response_id": machine.turn_id}},
        headers={"Idempotency-Key": uuid4().hex},
    )
    assert stopped.json()["interrupt_outcome"] == "interrupted"
    await machine.turn("idle")
    assert await machine.places(first) == [WAITING]
    # A terminal user's identical words cannot stand in for the missing client ID.
    assert pending_inputs.resolve_matching_text(machine.sid, first["text"]).matched is None
    assert pending_inputs.resolve_oldest(machine.sid) is None

    terminal = await machine.env.client.post(
        f"{machine.url}/events",
        headers=machine.headers,
        json={
            "type": "external_session_status",
            "data": {
                "status": "idle",
                "response_id": machine.turn_id,
                "turn_outcome": "cancelled",
                "accepted_steer_ids": [stable],
                "unconsumed_steer_ids": [stable],
            },
        },
    )
    assert terminal.status_code == 202, terminal.text
    assert await machine.places(first) == [NOT_READ]
    machine.turn_id = "codex_successor"
    await machine.send(second)
    await machine.turn("running")
    await machine.read(second["stableId"])
    await machine.turn("idle")
    await machine.reconcile()
    assert await machine.places(first, second) == [NOT_READ, READ]
    assert machine.given == [stable, second["stableId"]]


async def test_message_sent_while_the_agent_compacts_is_kept(machine: _Machine):
    before, during, after = message("Before"), message("During"), message("After")
    await machine.turn("running")
    await machine.send(before)
    await machine.read(before["stableId"])
    await machine.send(during)
    await machine.compact()
    # The summary cannot know it, so the agent has yet to read it.
    assert await machine.places(before, during) == [READ, WAITING]
    await machine.reconcile()
    await machine.send(after)
    assert await machine.places(before, during, after) == [READ, WAITING, WAITING]
    await machine.read(during["stableId"])
    await machine.read(after["stableId"])
    assert await machine.places(before, during, after) == [READ, READ, READ]
    assert machine.given == [body["stableId"] for body in (before, during, after)]
    # A rebuilt chat starts from the summary.
    rebuilt = machine.rebuilt_chat()
    assert [rebuilt.count(body["text"]) for body in (before, during, after)] == [0, 1, 1]
    assert rebuilt.index(during["text"]) < rebuilt.index(after["text"])


@pytest.mark.parametrize("proof", ["in time", "after a restart"])
async def test_stop_returns_only_what_the_agent_never_read(
    machine: _Machine, proof: str, monkeypatch: pytest.MonkeyPatch
):
    read, unread, shelved = message("Before Stop"), message("After Stop"), message("Later")
    machine.env.conv_store.set_host_id(machine.sid, uuid4().hex, "/tmp/managed-workspace")
    left_behind: list[str] = []

    async def end_runner(*_: Any, **__: Any) -> bool:
        """Stopping a session on a managed machine ends its runner as well."""
        left_behind.extend(await machine.places(unread))
        machine.gone = True
        return True

    monkeypatch.setattr("omnigent.server.routes.sessions._stop_session_host_runner", end_runner)

    async def stop(kind: str) -> list[str]:
        stopped = await machine.env.client.post(
            f"{machine.url}/events", json={"type": kind, "data": {"response_id": machine.turn_id}}
        )
        assert stopped.status_code == 202, stopped.text
        return await machine.places(read, unread, shelved)

    await machine.turn("running")
    await machine.send(read)
    await machine.send(unread)
    await machine.queue(shelved)
    await machine.read(read["stableId"])
    # Stopping the turn proves nothing: the agent can still take what it already holds.
    assert await stop("interrupt") == [READ, WAITING, SHELF]

    if proof == "in time":
        machine.unsure = machine.asked + 2
    else:
        machine.unsure = machine.asked + 10**6
        monkeypatch.setattr(message_delivery, "_STOP_SETTLE_DELAYS_S", (0.0, 0.0))
    # Stopping the session ends the agent. A message of the conversation cannot leave it.
    after = NOT_READ if machine.native else WAITING
    now = after if proof == "in time" else WAITING
    assert await stop("stop_session") == [READ, now, SHELF]
    # Once the runner has ended too, nobody can be asked until the session starts again.
    assert left_behind == [now]
    await machine.reconcile()
    assert await machine.places(unread) == [now]
    machine.gone, machine.unsure = False, 0
    await machine.reconcile()
    assert await machine.places(read, unread, shelved) == [READ, after, SHELF]
    assert machine.given == [read["stableId"], unread["stableId"]]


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


@pytest.mark.parametrize("machine", ["headless"], indirect=True)
async def test_sdk_handover_between_snapshot_and_store_read(machine: _Machine, monkeypatch):
    env = machine.env
    startup = env.app.state.startup_inputs
    monkeypatch.setattr(startup, "schedule_delivery", lambda *args: None)
    body = message("Commit after the snapshot")
    await machine.turn("running")
    await machine.queue(body)
    await machine.send_from_shelf(body)
    [saved] = env.conv_store.list_pending_inputs(machine.sid)

    async def commit_after_snapshot(response: httpx.Response) -> None:
        if response.request.url.path == machine.url and not machine.given:
            await response.aread()
            assert response.json()["items"] == []
            [waiting] = response.json()["pending_inputs"]
            assert waiting["item_id"] == saved.id and not waiting.get("in_conversation")
            await startup._deliver_input(env.app, machine.sid, saved, selected=True)

    env.client.event_hooks["response"].append(commit_after_snapshot)
    try:
        assert await machine.places(body) == [WAITING]
        assert machine.given == [body["stableId"]]
    finally:
        env.client.event_hooks["response"].remove(commit_after_snapshot)


async def test_snapshot_during_shelf_handover(machine: _Machine, monkeypatch):
    """Observe the committed item before the queue has retired its selected draft."""
    startup = machine.env.app.state.startup_inputs
    first, second = message("Same words"), message("Same words")
    stable = first["stableId"]
    await machine.turn("running")
    with monkeypatch.context() as paused:
        paused.setattr(startup, "schedule_delivery", lambda *args: None)
        for draft in (first, second):
            await machine.queue(draft)
            await machine.send_from_shelf(draft)
    [saved] = machine.env.conv_store.list_pending_inputs(machine.sid)
    assert saved.id == stable
    await startup._deliver_input(machine.env.app, machine.sid, saved, selected=True)
    assert machine.given == [stable]

    async def snapshot():
        response = await machine.env.client.get(machine.url)
        assert response.status_code == 200, response.text
        return response.json()

    if not machine.native:
        before = await snapshot()
        assert [item["id"] for item in before["items"]] == [stable]
        assert [
            (row["item_id"], row.get("in_conversation", False)) for row in before["pending_inputs"]
        ] == [
            (stable, True),
            (second["stableId"], False),
        ]
        slim = await machine.env.client.get(machine.url, params={"include_items": False})
        assert slim.json()["items"] == []
        assert slim.json()["pending_inputs"] == before["pending_inputs"]
    await machine.read(stable)
    after = await snapshot()
    [item] = after["items"]
    assert stable in _input_ids(item)
    assert [row["item_id"] for row in after["pending_inputs"]] == [second["stableId"]]


async def test_saved_shelf_input_stays_private_until_in_conversation(
    auth_app, auth_client, db_uri, monkeypatch
):
    from unittest.mock import AsyncMock

    from omnigent.server.auth import LEVEL_READ
    from omnigent.stores.permission_store.sqlalchemy_store import SqlAlchemyPermissionStore
    from tests.server.helpers import create_test_agent
    from tests.server.integration.test_sessions_endpoints import _route_to_runner

    auth_client.headers["X-Forwarded-Email"] = "alice"
    agent = await create_test_agent(auth_client)
    created = await auth_client.post("/v1/sessions", json={"agent_id": agent["id"]})
    assert created.status_code == 201, created.text
    sid = created.json()["id"]
    SqlAlchemyPermissionStore(db_uri).grant("bob", sid, LEVEL_READ)
    monkeypatch.setitem(_session_status_cache, sid, "running")
    startup = auth_app.state.startup_inputs
    monkeypatch.setattr(startup, "schedule_delivery", lambda *args: None)
    path = f"/v1/sessions/{sid}"
    shelf = path + "/queued-messages"
    reader = {"X-Forwarded-Email": "bob"}
    draft = message("Unpublished")
    stable = draft["stableId"]
    assert (await auth_client.post(shelf, json=draft)).status_code == 201
    assert (await auth_client.post(f"{shelf}/{draft['queueId']}/send")).status_code == 200
    [saved] = startup.conversations.list_pending_inputs(sid)
    assert saved.id == stable

    async def check_private():
        for include in (True, False):
            params = {"include_items": include}
            other = await auth_client.get(path, params=params, headers=reader)
            assert other.status_code == 200, other.text
            assert not other.json()["pending_inputs"] and draft["text"] not in other.text
            [owned] = (await auth_client.get(path, params=params)).json()["pending_inputs"]
            assert owned["item_id"] == stable and owned["created_by"] == "alice"
            assert not owned.get("in_conversation")

    checked = []

    async def accept(request):
        if request.url.path.endswith("/events"):
            await check_private()
            checked.append(json.loads(request.content)["stable_id"])
        return httpx.Response(202, json={"queued": True, "reports_read": True})

    try:
        await check_private()
        async with httpx.AsyncClient(
            transport=httpx.MockTransport(accept), base_url="http://runner"
        ) as runner:
            _route_to_runner(monkeypatch, runner)
            monkeypatch.setattr(
                "omnigent.server.routes.sessions._ensure_runner_relay_ready", AsyncMock()
            )
            await startup._deliver_input(auth_app, sid, saved, selected=True)
        assert checked == [stable]
        for include in (True, False):
            shared = await auth_client.get(path, params={"include_items": include}, headers=reader)
            assert shared.status_code == 200, shared.text
            assert shared.json()["title"] == draft["text"]
            [waiting] = shared.json()["pending_inputs"]
            assert waiting["item_id"] == stable and waiting["in_conversation"]
            assert waiting["created_by"] == "alice"
    finally:
        await startup.shutdown()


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


@pytest.mark.parametrize("machine", ["headless"], indirect=True)
@pytest.mark.parametrize("gate", ["stored", "waiting", "live", "moving"])
async def test_restart_and_sweep_wait_for_replay_permission(machine: _Machine, gate: str):
    env, sid = machine.env, machine.sid
    store = env.conv_store
    startup = env.app.state.startup_inputs
    body = message("Only after the question is answered or the move finishes")
    await machine.send(body)
    stable = body["stableId"]
    machine.restart()
    if gate == "stored":
        store.set_pending_elicitation_count(sid, 1)
    elif gate == "waiting":
        store.set_session_live_status(sid, "waiting")
    elif gate == "live":
        pending_elicitations.record_publish(
            sid, {"type": "response.elicitation_request", "elicitation_id": "approval"}
        )

    async def sweep():
        await startup._reconcile_waiting(env.app, sid)

    try:
        with moving_host(sid) if gate == "moving" else contextlib.nullcontext():
            await env.app.state.runner_session_initializer.initialize(
                store.get_conversation(sid),
                machine.runner,
                timeout=5,
                suppress_recovery_turn=True,
                trigger="retry_session",
            )
            assert machine.given == [stable]
            await sweep()
            assert machine.given == [stable]
            assert await machine.places(body) == [WAITING]
    finally:
        if gate == "live":
            pending_elicitations.resolve(sid, "approval")
        store.set_pending_elicitation_count(sid, 0)
        store.set_session_live_status(sid, "idle")
    await asyncio.gather(sweep(), sweep())
    assert machine.given == [stable, stable]
    await machine.read(stable)
    assert await machine.places(body) == [READ]


@pytest.mark.parametrize("machine", ["headless"], indirect=True)
async def test_optional_question_holds_only_automatic_replay(machine: _Machine):
    env, sid = machine.env, machine.sid
    waiting, direct = message("Previously accepted"), message("Direct while optional")
    await machine.send(waiting)
    machine.restart()
    pending_elicitations.record_publish(
        sid,
        {
            "type": "response.elicitation_request",
            "elicitation_id": "optional",
            "params": {"ask_user_question": {"isBlocking": False}},
        },
    )
    try:
        queue = env.app.state.startup_inputs.message_queue
        assert not queue.has_blocking_elicitation(env.conv_store.get_conversation(sid))
        await machine.reconcile()
        await machine.send(direct)
        assert machine.given == [waiting["stableId"], direct["stableId"]]
        await machine.read(direct["stableId"])
        assert await machine.places(waiting, direct) == [WAITING, READ]
    finally:
        pending_elicitations.resolve(sid, "optional")
    await machine.reconcile()
    assert machine.given == [waiting["stableId"], direct["stableId"], waiting["stableId"]]


@pytest.mark.parametrize("machine", ["codex-native"], indirect=True)
async def test_connect_can_finish_stop_settlement_before_reconciliation(machine: _Machine):
    body = message("Stopped before read")
    await machine.send(body)
    machine.restart()

    async def connected():
        return machine.runner

    async def finish_stop():
        await message_delivery.settle_stopped(machine.env.conv_store, machine.sid, connected)
        return machine.runner

    async with asyncio.timeout(5):
        await message_delivery.reconcile(machine.env.conv_store, machine.sid, finish_stop)
    assert machine.asked == 1
    assert await machine.places(body) == [NOT_READ]


@pytest.mark.parametrize("machine", ["headless"], indirect=True)
async def test_replay_stops_between_messages_and_keeps_late_reads(machine: _Machine):
    env, sid = machine.env, machine.sid
    first, second = message("First"), message("Second")
    await machine.send(first)
    await machine.send(second)
    machine.restart()
    ids = [first["stableId"], second["stableId"]]

    async def pause_after_first(response: httpx.Response) -> None:
        if response.request.url.path.endswith("/events"):
            env.conv_store.set_pending_elicitation_count(sid, 1)

    machine.runner.event_hooks["response"].append(pause_after_first)
    await machine.reconcile()
    machine.runner.event_hooks["response"].remove(pause_after_first)
    assert machine.given == [*ids, ids[0]]
    await machine.read(ids[0])
    await message_delivery.reported_read(env.conv_store, sid, {ids[1]})
    env.conv_store.set_pending_elicitation_count(sid, 0)
    await machine.reconcile()
    assert machine.given == [*ids, ids[0]]
    assert await machine.places(first, second) == [READ, READ]


@pytest.mark.parametrize("machine", ["headless"], indirect=True)
@pytest.mark.parametrize("change", ["question", "late-read"])
async def test_sweep_rechecks_missing_input_after_probe(machine: _Machine, change: str):
    env, sid = machine.env, machine.sid
    body = message("Do not replay after a late receipt")
    stable = body["stableId"]
    await machine.send(body)
    machine.restart()

    async def after_probe(response: httpx.Response) -> None:
        if response.request.url.path.endswith("/inputs/unread"):
            assert response.json()["missing_input_ids"] == [stable]
            if change == "question":
                env.conv_store.set_pending_elicitation_count(sid, 1)
            else:
                await message_delivery.reported_read(env.conv_store, sid, {stable})

    machine.runner.event_hooks["response"].append(after_probe)
    await env.app.state.startup_inputs._reconcile_waiting(env.app, sid)
    machine.runner.event_hooks["response"].remove(after_probe)
    assert machine.given == [stable]
    if change == "question":
        assert await machine.places(body) == [WAITING]
        env.conv_store.set_pending_elicitation_count(sid, 0)
        await machine.reconcile()
        assert machine.given == [stable, stable]
        await machine.read(stable)
    assert await machine.places(body) == [READ]


@pytest.mark.parametrize("chat", ["main", "sub-agent"])
async def test_recovery_worker_settles_waiting_messages_by_itself(
    machine: _Machine, chat: str, monkeypatch: pytest.MonkeyPatch
):
    """Nobody has to reload or send anything after an agent ended with unread messages."""
    env, startup = machine.env, machine.env.app.state.startup_inputs
    host_id = uuid4().hex
    hosted = machine.sid
    if chat == "sub-agent":
        # Its session names no machine, only the runner of the chat that started it.
        hosted = await session(env)
        shared = env.conv_store.get_conversation(machine.sid).runner_id
        env.conv_store.replace_runner_id(hosted, shared)
    env.conv_store.set_host_id(hosted, host_id, "/tmp/managed-workspace")
    _connect_host(env, host_id)

    async def runner(*_: Any, **__: Any) -> httpx.AsyncClient:
        return machine.runner

    monkeypatch.setattr("omnigent.server.routes._sessions.helpers._get_runner_client", runner)
    # A worker with nothing to do has slowed down to one look every 30 seconds.
    monkeypatch.setattr(startup_inputs, "_SWEEP_MIN_DELAY_S", 30.0)
    body = message("Still there?")
    await machine.turn("running")
    await machine.send(body)
    startup.host_changed(env.app, host_id)
    [(_, worker, _)] = startup._workers.values()
    try:
        await poll_until_async(lambda: machine.asked)
        assert await machine.places(body) == [WAITING]
        monkeypatch.setattr(startup_inputs, "_SWEEP_MIN_DELAY_S", 0.01)
        machine.restart()
        machine.unsure = machine.asked + 1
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
