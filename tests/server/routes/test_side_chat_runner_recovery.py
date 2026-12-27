# Modified for Triune.
"""Side chats recover their shared runner through their source session."""

import asyncio
import dataclasses
import json
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, Mock

import httpx
import pytest
from fastapi import FastAPI, Request

from omnigent.db.utils import generate_agent_id
from omnigent.entities import Conversation, MessageData, NewConversationItem
from omnigent.errors import ErrorCode, OmnigentError
from omnigent.host.frames import HOST_CAPABILITIES, HostHelloFrame
from omnigent.runner.transports.ws_tunnel.registry import TunnelRegistry
from omnigent.server.auth import LEVEL_EDIT, LEVEL_OWNER, LEVEL_READ
from omnigent.server.host_registry import HostConnection
from omnigent.server.routes import sessions
from omnigent.server.routes._sessions import helpers, orchestration
from omnigent.server.routes.sessions import routes_events
from omnigent.server.runner_session_init import RunnerSessionInitializer
from omnigent.stores.agent_store.sqlalchemy_store import SqlAlchemyAgentStore
from omnigent.stores.conversation_store import (
    PENDING_INPUT_RESPONSE_ID,
    SIDE_CHAT_LABEL_KEY,
    SIDE_CHAT_SOURCE_LABEL_KEY,
)
from omnigent.stores.conversation_store.sqlalchemy_store import SqlAlchemyConversationStore
from omnigent.stores.host_store import HostStore
from omnigent.stores.permission_store.sqlalchemy_store import SqlAlchemyPermissionStore
from tests.budgets import budget
from tests.server.helpers import create_test_agent

_HOST_ID = "0f1e2d3c4b5a69788796a5b4c3d2e1f0"
_OWNER = "alice@example.com"
_OTHER = "bob@example.com"


def _source_and_side_chat(
    store: SqlAlchemyConversationStore, db_uri: str
) -> tuple[Conversation, Conversation]:
    """Create a host-bound source and a side chat still bound to its old runner."""
    agent_id = generate_agent_id()
    SqlAlchemyAgentStore(db_uri).create(agent_id, name="test", bundle_location="test:///bundle")
    source = store.create_conversation(agent_id=agent_id)
    store.set_host_id(source.id, _HOST_ID, workspace="/workspace")
    store.set_runner_id(source.id, "runner-replacement")
    side = store.fork_conversation(
        source.id,
        extra_labels={SIDE_CHAT_LABEL_KEY: "1", SIDE_CHAT_SOURCE_LABEL_KEY: source.id},
    )
    store.set_runner_id(side.id, "runner-exited")
    saved_source = store.get_conversation(source.id)
    saved_side = store.get_conversation(side.id)
    assert saved_source is not None and saved_side is not None
    return saved_source, saved_side


async def _recover(
    store: SqlAlchemyConversationStore,
    side: Conversation,
    *,
    user_id: str | None = None,
    permission_store: SqlAlchemyPermissionStore | None = None,
    runner_router: Mock | None = None,
) -> tuple[httpx.AsyncClient | None, Conversation]:
    return await orchestration._recover_side_chat_runner_via_source(
        side,
        app_state=SimpleNamespace(),
        conversation_store=store,
        runner_router=runner_router,
        user_id=user_id,
        permission_store=permission_store,
    )


async def test_side_chat_rebinds_to_source_runner(
    db_uri: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = SqlAlchemyConversationStore(db_uri)
    source, side = _source_and_side_chat(store, db_uri)
    runner_client = httpx.AsyncClient(base_url="http://runner")
    ensure = AsyncMock(return_value=(runner_client, source))
    monkeypatch.setattr(orchestration, "ensure_runner_connected", ensure)
    monkeypatch.setattr(sessions, "_get_runner_client", AsyncMock(return_value=runner_client))

    try:
        client, recovered = await _recover(store, side)
    finally:
        await runner_client.aclose()

    assert client is runner_client
    assert recovered.runner_id == "runner-replacement"
    assert ensure.await_args is not None
    assert ensure.await_args.kwargs["session_id"] == source.id
    saved = store.get_conversation(side.id)
    assert saved is not None and saved.runner_id == "runner-replacement"
    assert saved.host_id is None


@pytest.mark.parametrize("source_level", [None, LEVEL_READ])
async def test_side_chat_recovery_requires_edit_access_to_source(
    db_uri: str, monkeypatch: pytest.MonkeyPatch, source_level: int | None
) -> None:
    store = SqlAlchemyConversationStore(db_uri)
    source, side = _source_and_side_chat(store, db_uri)
    permissions = SqlAlchemyPermissionStore(db_uri)
    for user in (_OWNER, _OTHER):
        permissions.ensure_user(user)
    permissions.grant(_OWNER, source.id, LEVEL_OWNER)
    permissions.grant(_OTHER, side.id, LEVEL_EDIT)
    if source_level is not None:
        permissions.grant(_OTHER, source.id, source_level)
    ensure = AsyncMock()
    monkeypatch.setattr(orchestration, "ensure_runner_connected", ensure)

    client, unchanged = await _recover(store, side, user_id=_OTHER, permission_store=permissions)

    assert client is None and unchanged is side
    ensure.assert_not_awaited()
    saved = store.get_conversation(side.id)
    assert saved is not None and saved.runner_id == "runner-exited"


async def test_side_chat_binding_unchanged_when_source_runner_unavailable(
    db_uri: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = SqlAlchemyConversationStore(db_uri)
    source, side = _source_and_side_chat(store, db_uri)
    ensure = AsyncMock(return_value=(None, source))
    monkeypatch.setattr(orchestration, "ensure_runner_connected", ensure)

    client, unchanged = await _recover(store, side)

    assert client is None and unchanged is side
    ensure.assert_awaited_once()
    saved = store.get_conversation(side.id)
    assert saved is not None and saved.runner_id == "runner-exited"


class _AdvancingSource:
    """Stage ``ensure_runner_connected`` with a stale snapshot, then the advanced row.

    The first call returns a snapshot pinned to *stale_runner*, as if taken
    before a concurrent recovery advanced the source; later calls return the
    advanced row, as they would after revalidation retries against the fresh
    source binding.
    """

    def __init__(self, advanced: str, stale_runner: str) -> None:
        self.advanced = advanced
        self.stale_runner = stale_runner
        self.calls = 0
        self.stale_client = object()
        self.advanced_client = object()

    async def __call__(self, *, conv: Conversation, **_kwargs: object):
        self.calls += 1
        if self.calls == 1:
            return self.stale_client, dataclasses.replace(conv, runner_id=self.stale_runner)
        return self.advanced_client, dataclasses.replace(conv, runner_id=self.advanced)


@pytest.mark.parametrize(
    "initial_binding", ["initially-bound", "initially-unbound"], ids=["bound", "unbound"]
)
async def test_side_chat_recovery_preserves_concurrent_rebind(
    db_uri: str, monkeypatch: pytest.MonkeyPatch, initial_binding: str
) -> None:
    """A concurrent recovery's newer binding survives a stale source snapshot.

    Regression for the lost update: recovery snapshots the side chat on B (or
    unbound) while a concurrent recovery moves the source and the side chat to
    C. The compare-and-swap rebind for a bound side chat, and the absent-only
    bind for a previously unbound one, must both leave the side chat on C
    instead of overwriting it back to B.
    """
    store = SqlAlchemyConversationStore(db_uri)
    source, side = _source_and_side_chat(store, db_uri)
    stale_side = dataclasses.replace(side, runner_id="runner-stale-b")
    advanced = "runner-live-c"
    if initial_binding == "initially-bound":
        # The concurrent recovery finished before this one snapshotted anything.
        stale_runner = "runner-stale-b"
        staged = _AdvancingSource(advanced=advanced, stale_runner=stale_runner)
        store.replace_runner_id(source.id, advanced)
        store.replace_runner_id(side.id, advanced)
        expected_ensure_calls = 2  # revalidation catches the advance and retries
    else:
        # Unbound side chat: the concurrent recovery lands between source
        # validation and the bind, so only the absent-only write keeps C from
        # being overwritten by stale B.
        stale_runner = "runner-replacement"
        staged = _AdvancingSource(advanced=advanced, stale_runner=stale_runner)
        store.clear_runner_id(side.id)
        stale_side = dataclasses.replace(side, runner_id=None)
        real_set = store.set_runner_id

        def _racing_set(conversation_id: str, runner_id: str) -> bool:
            current_source = store.get_conversation(source.id)
            assert current_source is not None
            if conversation_id == side.id and current_source.runner_id != advanced:
                store.replace_runner_id(source.id, advanced)
                store.replace_runner_id(side.id, advanced)
            return real_set(conversation_id, runner_id)

        monkeypatch.setattr(store, "set_runner_id", _racing_set)
        expected_ensure_calls = 1  # validation already passed; the race is at the write

    monkeypatch.setattr(orchestration, "ensure_runner_connected", staged)
    monkeypatch.setattr(
        sessions, "_get_runner_client", AsyncMock(return_value=staged.advanced_client)
    )

    client, recovered = await _recover(store, stale_side)

    assert client is staged.advanced_client
    assert staged.calls == expected_ensure_calls
    assert recovered.runner_id == advanced
    saved = store.get_conversation(side.id)
    assert saved is not None and saved.runner_id == advanced


async def test_side_chat_recovery_follows_source_only_advancement(
    db_uri: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A source that moved while the side chat lagged behind is followed, not trusted.

    The source advanced to C after recovery snapshotted it on B, and the side
    chat still holds B. Recovery must notice the fresh source binding and move
    the side chat to C rather than rebinding it to the superseded B.
    """
    store = SqlAlchemyConversationStore(db_uri)
    source, side = _source_and_side_chat(store, db_uri)
    stale_side = dataclasses.replace(side, runner_id="runner-stale-b")
    advanced = "runner-live-c"
    store.replace_runner_id(source.id, advanced)
    store.replace_runner_id(side.id, "runner-stale-b")
    staged = _AdvancingSource(advanced=advanced, stale_runner="runner-stale-b")

    monkeypatch.setattr(orchestration, "ensure_runner_connected", staged)
    monkeypatch.setattr(
        sessions, "_get_runner_client", AsyncMock(return_value=staged.advanced_client)
    )

    client, recovered = await _recover(store, stale_side)

    assert client is staged.advanced_client
    assert staged.calls == 2
    assert recovered.runner_id == advanced
    saved = store.get_conversation(side.id)
    assert saved is not None and saved.runner_id == advanced


async def test_side_chat_recovery_gates_on_source_edit_access_at_the_routes(
    auth_client: httpx.AsyncClient,
    client: httpx.AsyncClient,
    db_uri: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Route-level recovery requires edit access to the source, not just the side chat.

    Protects ``user_id``/``permission_store`` propagation through the message
    and Resume entry points: a caller who can edit the side chat but not its
    source gets the plain unavailable error with no recovery attempt, while
    the source's owner reaches recovery through the same routes.
    """
    store = SqlAlchemyConversationStore(db_uri)
    permissions = SqlAlchemyPermissionStore(db_uri)
    agent = await create_test_agent(client, name="side-chat-source-edit-gate")
    source = store.create_conversation(agent_id=agent["id"])
    store.set_runner_id(source.id, "runner-shared")
    side = store.fork_conversation(
        source.id,
        extra_labels={SIDE_CHAT_LABEL_KEY: "1", SIDE_CHAT_SOURCE_LABEL_KEY: source.id},
    )
    store.set_runner_id(side.id, "runner-shared")
    for user in (_OWNER, _OTHER):
        permissions.ensure_user(user)
    permissions.grant(_OWNER, source.id, LEVEL_OWNER)
    permissions.grant(_OWNER, side.id, LEVEL_OWNER)
    permissions.grant(_OTHER, side.id, LEVEL_EDIT)

    async def _ensure(*, session_id: str, conv: Conversation, **_kwargs: object):
        return None, conv

    ensure = AsyncMock(side_effect=_ensure)
    # The helper resolves its import through orchestration; the Resume path
    # holds its own binding in routes_events. Patch both to spy on every call.
    monkeypatch.setattr(orchestration, "ensure_runner_connected", ensure)
    monkeypatch.setattr(routes_events, "ensure_runner_connected", ensure)
    monkeypatch.setattr(sessions, "_get_runner_client", AsyncMock(return_value=None))

    message = {
        "type": "message",
        "data": {"role": "user", "content": [{"type": "input_text", "text": "hello"}]},
    }

    denied = await auth_client.post(
        f"/v1/sessions/{side.id}/events",
        json=message,
        headers={"X-Forwarded-Email": _OTHER},
    )
    assert denied.status_code == 503, denied.text
    ensure.assert_not_awaited()

    denied_resume = await auth_client.post(
        f"/v1/sessions/{side.id}/events",
        json={"type": "retry_session", "data": {}},
        headers={"X-Forwarded-Email": _OTHER},
    )
    assert denied_resume.status_code == 503, denied_resume.text
    # Resume resolves the side chat's own binding first; the source is never
    # touched when access is denied.
    assert [c.kwargs["session_id"] for c in ensure.await_args_list] == [side.id]

    allowed = await auth_client.post(
        f"/v1/sessions/{side.id}/events",
        json=message,
        headers={"X-Forwarded-Email": _OWNER},
    )
    assert allowed.status_code == 503, allowed.text
    assert [c.kwargs["session_id"] for c in ensure.await_args_list] == [side.id, source.id]


@pytest.mark.parametrize(
    ("code", "status"),
    [(ErrorCode.WRONG_REPLICA, 400), (ErrorCode.FORBIDDEN, 403)],
    ids=["wrong-replica", "foreign-runner"],
)
async def test_side_chat_recovery_errors_reach_both_routes(
    auth_client: httpx.AsyncClient,
    client: httpx.AsyncClient,
    db_uri: str,
    monkeypatch: pytest.MonkeyPatch,
    code: str,
    status: int,
) -> None:
    """Message and Resume return recovery's redirect and ownership errors unchanged.

    Neither route may consume the message or replace the error with the generic
    unavailable response.
    """
    store = SqlAlchemyConversationStore(db_uri)
    permissions = SqlAlchemyPermissionStore(db_uri)
    agent = await create_test_agent(client, name=f"side-chat-recovery-error-{code}")
    source = store.create_conversation(agent_id=agent["id"])
    store.set_runner_id(source.id, "runner-shared")
    side = store.fork_conversation(
        source.id,
        extra_labels={SIDE_CHAT_LABEL_KEY: "1", SIDE_CHAT_SOURCE_LABEL_KEY: source.id},
    )
    store.set_runner_id(side.id, "runner-shared")
    permissions.ensure_user(_OWNER)
    permissions.grant(_OWNER, source.id, LEVEL_OWNER)
    permissions.grant(_OWNER, side.id, LEVEL_OWNER)

    async def _ensure(*, conv: Conversation, **_kwargs: object):
        return None, conv

    monkeypatch.setattr(routes_events, "ensure_runner_connected", AsyncMock(side_effect=_ensure))
    monkeypatch.setattr(sessions, "_get_runner_client", AsyncMock(return_value=None))
    recover = AsyncMock(side_effect=OmnigentError("recovery refused", code=code))
    monkeypatch.setattr(routes_events, "_recover_side_chat_runner_via_source", recover)

    message = {
        "type": "message",
        "data": {"role": "user", "content": [{"type": "input_text", "text": "hello"}]},
    }
    for event in (message, {"type": "retry_session", "data": {}}):
        response = await auth_client.post(
            f"/v1/sessions/{side.id}/events",
            json=event,
            headers={"X-Forwarded-Email": _OWNER},
        )
        assert response.status_code == status, response.text
        assert response.json()["error"]["code"] == code, response.text

    assert recover.await_count == 2
    assert store.list_items(side.id).data == []


@pytest.mark.parametrize("resume_interrupted_turn", [False, True])
async def test_resume_single_flight_is_shared_only_within_one_caller(
    db_uri: str, monkeypatch: pytest.MonkeyPatch, resume_interrupted_turn: bool
) -> None:
    """Concurrent Resume calls on a side chat share an attempt only within one caller.

    Both callers may edit the source, but only one owns its runner. The other
    editor starts recovery first and is held open; the runner owner arriving
    meanwhile gets its own attempt instead of the editor's 503, and the owner's
    second request shares that attempt.
    """
    store = SqlAlchemyConversationStore(db_uri)
    source, side = _source_and_side_chat(store, db_uri)
    permissions = SqlAlchemyPermissionStore(db_uri)
    for user in (_OWNER, _OTHER):
        permissions.ensure_user(user)
        permissions.grant(user, side.id, LEVEL_OWNER)
    permissions.grant(_OWNER, source.id, LEVEL_OWNER)
    permissions.grant(_OTHER, source.id, LEVEL_EDIT)

    started = {_OWNER: asyncio.Event(), _OTHER: asyncio.Event()}
    release = {_OWNER: asyncio.Event(), _OTHER: asyncio.Event()}
    recoveries: list[str | None] = []

    async def _recover(*, user_id: str, **_kwargs: Any) -> dict[str, bool | str]:
        recoveries.append(user_id)
        started[user_id].set()
        await release[user_id].wait()
        if user_id == _OTHER:
            raise OmnigentError(
                "No runner is available to recover this session.",
                code=ErrorCode.RUNNER_UNAVAILABLE,
            )
        return {"queued": False, "recovered": True, "recovery": "runner_relaunched"}

    monkeypatch.setattr(routes_events, "_recover_retry_session", _recover)

    def _resume(user_id: str) -> asyncio.Task[dict[str, bool | str]]:
        return asyncio.create_task(
            routes_events._retry_session_single_flight(
                request=Request({"type": "http"}),
                session_id=side.id,
                conversation=side,
                conversation_store=store,
                runner_router=None,
                user_id=user_id,
                permission_store=permissions,
                resume_interrupted_turn=resume_interrupted_turn,
            )
        )

    async def _within_budget(event: asyncio.Event, what: str) -> None:
        try:
            await asyncio.wait_for(event.wait(), timeout=budget(5.0))
        except TimeoutError:
            pytest.fail(f"{what} never started its own recovery attempt")

    tasks: list[asyncio.Task[dict[str, bool | str]]] = []
    try:
        tasks.append(editor := _resume(_OTHER))
        await _within_budget(started[_OTHER], "the non-owner editor")
        tasks.append(owner := _resume(_OWNER))
        await asyncio.sleep(0)
        assert not started[_OWNER].is_set()
        release[_OTHER].set()
        await _within_budget(started[_OWNER], "the runner owner")
        tasks.append(joiner := _resume(_OWNER))
        # The joiner has no awaits before joining, so a few loop turns let it join.
        for _ in range(5):
            await asyncio.sleep(0)
        release[_OWNER].set()
        assert (await owner)["recovery"] == "runner_relaunched"
        assert (await joiner)["recovery"] == "runner_relaunched"
        with pytest.raises(OmnigentError) as raised:
            await editor
        assert raised.value.code == ErrorCode.RUNNER_UNAVAILABLE
    finally:
        for event in release.values():
            event.set()
        await asyncio.gather(*tasks, return_exceptions=True)
    assert recoveries == [_OTHER, _OWNER]


@pytest.mark.parametrize(
    ("caller", "data", "status"),
    [
        (_OWNER, {"resume_interrupted_turn": True}, 202),
        (_OTHER, {"resume_interrupted_turn": True}, 403),
        (_OTHER, {"resume_interrupted_turn": True, "expected_last_item_id": "tail"}, 403),
        (_OTHER, {}, 202),
        (_OTHER, {"resume_interrupted_turn": False}, 202),
        (_OWNER, {"resume_interrupted_turn": "true"}, 400),
        (_OWNER, {"resume_interrupted_turn": 1}, 400),
        (_OWNER, {"resume_interrupted_turn": None}, 400),
        (_OWNER, {"restore_only": 1}, 400),
        (_OWNER, {"restore_only": True, "resume_interrupted_turn": True}, 400),
        (
            _OWNER,
            {"restore_only": True, "reconcile_only": True, "expected_last_item_id": "x"},
            400,
        ),
        (_OWNER, {"reconcile_only": True}, 400),
        (_OTHER, {"reconcile_only": True, "expected_last_item_id": "a" * 32}, 403),
        (_OWNER, {"reconcile_only": True, "expected_last_item_id": "a" * 32}, 202),
    ],
)
async def test_retry_continuation_flag_requires_owner_and_boolean(
    auth_client: httpx.AsyncClient,
    client: httpx.AsyncClient,
    db_uri: str,
    monkeypatch: pytest.MonkeyPatch,
    caller: str,
    data: dict[str, Any],
    status: int,
) -> None:
    store = SqlAlchemyConversationStore(db_uri)
    permissions = SqlAlchemyPermissionStore(db_uri)
    agent = await create_test_agent(client, name="retry-continuation-owner")
    conv = store.create_conversation(agent_id=agent["id"])
    for user, level in ((_OWNER, LEVEL_OWNER), (_OTHER, LEVEL_EDIT)):
        permissions.ensure_user(user)
        permissions.grant(user, conv.id, level)
    recover = AsyncMock(return_value={"queued": False, "recovered": True})
    monkeypatch.setattr(routes_events, "_retry_session_single_flight", recover)

    response = await auth_client.post(
        f"/v1/sessions/{conv.id}/events",
        json={"type": "retry_session", "data": data},
        headers={"X-Forwarded-Email": caller},
    )

    assert response.status_code == status, response.text
    if status == 202 and data.get("reconcile_only"):
        recover.assert_not_awaited()
        assert response.json()["recovery"] == "receipt"
        assert response.json()["recovery_turn"] == "unknown"
    elif status == 202:
        recover.assert_awaited_once()
        assert recover.await_args is not None
        assert recover.await_args.kwargs["resume_interrupted_turn"] is data.get(
            "resume_interrupted_turn", False
        )
    else:
        recover.assert_not_awaited()
    assert store.list_items(conv.id).data == []


@pytest.mark.parametrize(
    "after_registration", ["running", "waiting", "stale", "ambiguous", "refused", "crashed"]
)
async def test_restart_waits_for_host_before_requesting_one_continuation(
    auth_app: FastAPI,
    auth_client: httpx.AsyncClient,
    db_uri: str,
    monkeypatch: pytest.MonkeyPatch,
    after_registration: str,
) -> None:
    from deploy.local import session_restart
    from omnigent import cli

    store = SqlAlchemyConversationStore(db_uri)
    source, _ = _source_and_side_chat(store, db_uri)
    permissions = SqlAlchemyPermissionStore(db_uri)
    permissions.ensure_user(_OWNER)
    permissions.grant(_OWNER, source.id, LEVEL_OWNER)
    store.set_session_live_status(source.id, "running")
    message = NewConversationItem(
        type="message",
        response_id="task",
        data=MessageData(role="user", content=[{"type": "input_text", "text": "Run"}]),
    )
    store.append(source.id, [message])
    tail = store.item_checkpoint(source.id)["last_item_id"]
    entry = {"id": source.id, "running": True, "pending": False, "expected_last_item_id": tail}
    startup = AsyncMock(return_value=False)
    monkeypatch.setattr(auth_app.state.startup_inputs, "retry", startup)
    hosts = HostStore(db_uri)
    hosts.upsert_on_connect(_HOST_ID, "test", _OWNER)
    hosts.set_offline(_HOST_ID)
    monkeypatch.setattr(auth_app.state, "host_store", hosts)
    registry = auth_app.state.host_registry
    launches: list[str] = []

    def launch(conn: HostConnection, frame: str) -> None:
        launches.append(json.loads(frame)["session_id"])
        _, reply = conn.pending_launches.popitem()
        if after_registration == "refused":
            reply.set_result({"status": "failed", "error": "spawn failed"})
        else:
            reply.set_result({"status": "launched"})
        if after_registration == "crashed":
            registry.deregister(_HOST_ID)
            hosts.set_offline(_HOST_ID)

    failed_launch = after_registration in ("refused", "crashed")
    monkeypatch.setattr(registry, "send_text", launch)
    monkeypatch.setattr(helpers, "_spawn_superseded_runner_stop", Mock())
    monkeypatch.setattr(sessions, "_get_runner_client", AsyncMock(return_value=None))
    monkeypatch.setattr(sessions, "_HOST_BOUND_RUNNER_CONNECT_GRACE_S", 0)
    monkeypatch.setattr(orchestration, "_wait_for_runner_client", AsyncMock(return_value=None))
    monkeypatch.setattr(
        orchestration,
        "_wait_for_host_bound_runner_client",
        AsyncMock(return_value=None if failed_launch else Mock()),
    )
    monkeypatch.setattr(routes_events, "_ensure_runner_relay_ready", AsyncMock())
    initialize = AsyncMock(return_value=False)
    if after_registration == "ambiguous":
        initialize.side_effect = OmnigentError("lost reply", code=ErrorCode.RUNNER_UNAVAILABLE)
    monkeypatch.setattr(routes_events, "_ensure_runner_session_initialized", initialize)
    monkeypatch.setattr(
        auth_app.state.runner_session_initializer,
        "recovery_outcome",
        Mock(return_value="continuation"),
    )
    headers = {"X-Forwarded-Email": _OWNER}
    route = f"/v1/sessions/{source.id}/events"
    for data in ({}, {"resume_interrupted_turn": True}):
        response = await auth_client.post(
            route, json={"type": "retry_session", "data": data}, headers=headers
        )
        assert response.status_code == 503, response.text

    loop = asyncio.get_running_loop()
    requests: list[dict[str, Any]] = []

    def send(*, method: str, path: str, json_body: dict[str, Any], **kwargs: Any):
        assert len(requests) < 3
        requests.append(json_body["data"].copy())
        post = auth_client.request(method, path, json=json_body, headers=headers)
        response = asyncio.run_coroutine_threadsafe(post, loop).result(timeout=budget(5))
        return cli._HostHttpResult(response.status_code, response.json())

    def wait(seconds: float) -> None:
        assert seconds == 2
        if len(requests) == 1:
            startup.assert_not_awaited()
            initialize.assert_not_awaited()
            assert not launches
            hosts.upsert_on_connect(_HOST_ID, "test", _OWNER)
            registry.register(
                _HOST_ID,
                Mock(),
                HostHelloFrame(
                    version="0.15.0",
                    frame_protocol_version=1,
                    name="test",
                    capabilities=HOST_CAPABILITIES,
                ),
                owner=_OWNER,
            )
            if after_registration == "waiting":
                store.set_session_live_status(source.id, "waiting")
            elif after_registration == "stale":
                store.append(source.id, [message])

    monkeypatch.setattr(cli, "_host_http_json", send)
    monkeypatch.setattr(session_restart, "time", SimpleNamespace(monotonic=lambda: 0, sleep=wait))
    error = await asyncio.to_thread(session_restart._resume, entry)
    assert (error is None) is (after_registration == "running")
    expected = {"resume_interrupted_turn": True, "expected_last_item_id": tail}
    assert requests[:2] == [expected, expected]
    startup.assert_not_awaited()
    assert launches == [source.id]
    if failed_launch or after_registration == "ambiguous":
        assert requests[2:] == [
            {**expected, "resume_interrupted_turn": False, "reconcile_only": True}
        ]
        assert entry["continuation"] == "unknown"
    if failed_launch:
        initialize.assert_not_awaited()
        return
    initialize.assert_awaited_once()
    assert initialize.await_args is not None
    blocked = after_registration in ("waiting", "stale")
    assert initialize.await_args.kwargs["resume_interrupted_turn"] is not blocked
    if after_registration != "ambiguous":
        assert len(requests) == 2
        assert entry["continuation"] == ("blocked" if blocked else "continuation")


@pytest.mark.parametrize(
    ("status", "data", "requeue"),
    [
        ("running", {"resume_interrupted_turn": True, "expected_last_item_id": "tail"}, False),
        ("waiting", {"resume_interrupted_turn": True, "expected_last_item_id": "tail"}, False),
        ("running", {"resume_interrupted_turn": True, "expected_last_item_id": "stale"}, False),
        ("idle", {"resume_interrupted_turn": True, "expected_last_item_id": "tail"}, False),
        ("waiting", {"resume_interrupted_turn": False, "restore_only": True}, False),
        ("idle", {"resume_interrupted_turn": False, "restore_only": True}, False),
        ("running", {}, True),
        ("running", {"resume_interrupted_turn": False}, True),
        ("running", {"resume_interrupted_turn": True}, True),
    ],
)
async def test_only_ordinary_retry_requeues_failed_startup_input(
    auth_app: FastAPI,
    auth_client: httpx.AsyncClient,
    db_uri: str,
    monkeypatch: pytest.MonkeyPatch,
    status: str,
    data: dict[str, Any],
    requeue: bool,
) -> None:
    store = SqlAlchemyConversationStore(db_uri)
    source, _ = _source_and_side_chat(store, db_uri)
    permissions = SqlAlchemyPermissionStore(db_uri)
    permissions.ensure_user(_OWNER)
    permissions.grant(_OWNER, source.id, LEVEL_OWNER)
    store.set_session_live_status(source.id, status)
    store.append(
        source.id,
        [
            NewConversationItem(
                type="message",
                response_id="task",
                data=MessageData(role="user", content=[{"type": "input_text", "text": "Run"}]),
            ),
            NewConversationItem(
                type="message",
                response_id=PENDING_INPUT_RESPONSE_ID,
                status="failed",
                data=MessageData(role="user", content=[{"type": "input_text", "text": "Unsent"}]),
            ),
        ],
    )
    (failed,) = store.list_pending_inputs(source.id)
    if data.get("expected_last_item_id") == "tail":
        data = {**data, "expected_last_item_id": store.item_checkpoint(source.id)["last_item_id"]}
    startup = auth_app.state.startup_inputs
    retry = AsyncMock(wraps=startup.retry)
    changed = Mock()
    monkeypatch.setattr(startup, "retry", retry)
    monkeypatch.setattr(startup, "host_changed", changed)
    monkeypatch.setattr(routes_events, "_get_runner_client", AsyncMock(return_value=Mock()))
    initialize = AsyncMock(return_value=False)
    monkeypatch.setattr(routes_events, "_ensure_runner_session_initialized", initialize)

    response = await auth_client.post(
        f"/v1/sessions/{source.id}/events",
        json={"type": "retry_session", "data": data},
        headers={"X-Forwarded-Email": _OWNER},
    )
    assert response.status_code == 202, response.text
    assert response.json()["queued"] is requeue
    if data.get("resume_interrupted_turn"):
        assert response.json()["recovery_turn"] == "blocked"
    initialize.assert_awaited_once()
    assert initialize.await_args is not None
    assert initialize.await_args.kwargs["suppress_recovery_turn"]
    assert not initialize.await_args.kwargs["resume_interrupted_turn"]
    (saved,) = store.list_pending_inputs(source.id)
    assert saved.id == failed.id
    assert saved.status == ("in_progress" if requeue else "failed")
    if requeue:
        retry.assert_awaited_once_with(source.id)
        changed.assert_called_once_with(auth_app, _HOST_ID)
    else:
        retry.assert_not_awaited()
        changed.assert_not_called()


@pytest.mark.parametrize("native", [False, True], ids=["managed", "native"])
@pytest.mark.parametrize("shared_initializer", [False, True], ids=["legacy", "shared"])
@pytest.mark.parametrize(
    ("explicit", "connected", "pending"),
    [
        (False, False, "none"),
        (False, True, "none"),
        (True, False, "none"),
        (True, False, "refused"),
        (True, True, "none"),
        (True, False, "stale_checkpoint"),
        (True, False, "stored_prompt"),
        (True, False, "live_prompt"),
        (True, False, "in_progress"),
        (True, False, "incomplete"),
        (True, False, "failed"),
    ],
)
async def test_retry_initializer_continuation_preserves_pending_work(
    db_uri: str,
    monkeypatch: pytest.MonkeyPatch,
    native: bool,
    shared_initializer: bool,
    explicit: bool,
    connected: bool,
    pending: str,
) -> None:
    store = SqlAlchemyConversationStore(db_uri)
    source, _ = _source_and_side_chat(store, db_uri)
    store.set_external_session_id(source.id, "thread-before-restart")
    store.set_session_live_status(source.id, "running")
    if pending == "stored_prompt":
        store.set_pending_elicitation_count(source.id, 1)
    if pending in {"in_progress", "incomplete", "failed"}:
        store.append(
            source.id,
            [
                NewConversationItem(
                    type="message",
                    response_id=PENDING_INPUT_RESPONSE_ID,
                    status=pending,
                    data=MessageData(
                        role="user", content=[{"type": "input_text", "text": "Run once"}]
                    ),
                )
            ],
        )
    before = store.list_items(source.id).data
    payloads: list[dict[str, Any]] = []

    def initialized(request: httpx.Request) -> httpx.Response:
        assert request.method == "POST" and request.url.path == "/v1/sessions"
        payloads.append(json.loads(request.content))
        if shared_initializer and pending == "refused" and len(payloads) == 1:
            return httpx.Response(
                503,
                json={
                    "recovery_id": payloads[-1]["session_init"]["recovery_id"],
                    "recovery_turn": "none",
                    "error": {"code": "recovery_registration_failed", "undelivered": True},
                },
            )
        return httpx.Response(
            201,
            json={
                "session_init_protocol_version": 2,
                "terminal_ready": native,
                "recovery_id": payloads[-1]["session_init"]["recovery_id"],
                "recovery_turn": "continuation",
                "recovery_handoff": True,
            },
        )

    async with httpx.AsyncClient(
        base_url="http://runner", transport=httpx.MockTransport(initialized)
    ) as runner_client:
        initializer = RunnerSessionInitializer(TunnelRegistry(), server_version="test")
        startup = SimpleNamespace(cancel=AsyncMock())
        request = Request(
            {
                "type": "http",
                "app": SimpleNamespace(
                    state=SimpleNamespace(
                        runner_session_initializer=initializer if shared_initializer else None,
                        startup_inputs=startup,
                    )
                ),
            }
        )
        monkeypatch.setattr(
            routes_events,
            "_get_runner_client",
            AsyncMock(return_value=runner_client if connected else None),
        )
        saved = store.get_conversation(source.id)
        assert saved is not None
        recovered = dataclasses.replace(saved, runner_id="runner-after-restart")
        ensure = AsyncMock(return_value=(runner_client, recovered))
        monkeypatch.setattr(routes_events, "ensure_runner_connected", ensure)
        monkeypatch.setattr(routes_events, "_raise_if_runner_on_another_replica", AsyncMock())
        monkeypatch.setattr(routes_events, "_is_native_terminal_session", lambda _conv: native)
        monkeypatch.setattr(
            routes_events.pending_elicitations,
            "count_for",
            lambda _id: int(pending == "live_prompt"),
        )
        monkeypatch.setattr(sessions, "_publish_runner_recovered_status", AsyncMock())
        monkeypatch.setattr(sessions, "_ensure_runner_relay_ready", AsyncMock())
        monkeypatch.setattr(routes_events, "_ensure_runner_relay_ready", AsyncMock())
        monkeypatch.setattr(
            "omnigent.server.child_session_recovery.restore_active_children", AsyncMock()
        )
        monkeypatch.setattr(
            routes_events,
            "_ensure_native_terminal_ready",
            AsyncMock(return_value=SimpleNamespace(error=None)),
        )

        async def retry() -> dict[str, bool | str]:
            return await routes_events._retry_session_single_flight(
                request=request,
                session_id=source.id,
                conversation=saved,
                conversation_store=store,
                runner_router=None,
                user_id=None,
                permission_store=None,
                resume_interrupted_turn=explicit,
                expected_last_item_id="older" if pending == "stale_checkpoint" else None,
            )

        if shared_initializer:
            first, second = await asyncio.gather(retry(), retry())
            assert first == second
            if pending == "refused":
                assert first == {"queued": False, "recovered": False, "recovery_turn": "refused"}
                store.replace_runner_id(source.id, "runner-after-restart")
                store.set_session_live_status(source.id, "idle")
                monkeypatch.setattr(
                    routes_events, "_get_runner_client", AsyncMock(return_value=runner_client)
                )
                assert (await retry())["recovery_turn"] == "continuation"
                assert len(payloads) == 2
                assert payloads[0]["session_init"]["recovery_id"]
                assert (
                    payloads[0]["session_init"]["recovery_id"]
                    == payloads[1]["session_init"]["recovery_id"]
                )
                return
            # A later duplicate also reuses the generation's initializer/recovery id.
            assert await retry() == first
        else:
            first = await retry()

    assert len(payloads) == 1
    envelope = payloads[0]["session_init"]
    should_continue = shared_initializer and explicit and not connected and pending == "none"
    if explicit:
        assert first["recovery_turn"] == ("continuation" if should_continue else "blocked")
    assert envelope["resume_interrupted_turn"] is should_continue
    assert bool(envelope["recovery_id"]) is should_continue
    assert envelope["suppress_recovery_turn"] is not should_continue
    assert envelope["snapshot"]["external_session_id"] == "thread-before-restart"
    assert store.list_items(source.id).data == before
    startup.cancel.assert_not_awaited()


async def test_retry_single_flight_keeps_continuation_intent(
    db_uri: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = SqlAlchemyConversationStore(db_uri)
    source, _ = _source_and_side_chat(store, db_uri)
    started = {False: asyncio.Event(), True: asyncio.Event()}
    release = asyncio.Event()
    intents: list[bool] = []

    async def recover(*, resume_interrupted_turn: bool, **_kwargs: Any) -> dict[str, bool | str]:
        intents.append(resume_interrupted_turn)
        started[resume_interrupted_turn].set()
        await release.wait()
        return {"queued": False, "recovered": True}

    monkeypatch.setattr(routes_events, "_recover_retry_session", recover)

    async def retry(explicit: bool) -> dict[str, bool | str]:
        return await routes_events._retry_session_single_flight(
            request=Request({"type": "http"}),
            session_id=source.id,
            conversation=source,
            conversation_store=store,
            runner_router=None,
            user_id=None,
            permission_store=None,
            resume_interrupted_turn=explicit,
        )

    tasks = [asyncio.create_task(retry(False))]
    try:
        await asyncio.wait_for(started[False].wait(), timeout=budget(5))
        tasks.append(asyncio.create_task(retry(True)))
        tasks.append(asyncio.create_task(retry(True)))
        for _ in range(5):
            await asyncio.sleep(0)
        assert not started[True].is_set()
    finally:
        release.set()
        await asyncio.gather(*tasks)
    assert intents == [False, True]


@pytest.mark.parametrize(
    ("caller", "recovers"), [(_OWNER, True), (_OTHER, False)], ids=["runner-owner", "other-editor"]
)
async def test_side_chat_recovery_requires_ownership_of_source_runner(
    db_uri: str, monkeypatch: pytest.MonkeyPatch, caller: str, recovers: bool
) -> None:
    """Recovery binds a side chat only to a runner its caller owns, like an explicit attach.

    Both callers may edit the source, but its live runner belongs to one of
    them. The other editor gets an explained ``FORBIDDEN`` and their side chat
    stays unbound.
    """
    store = SqlAlchemyConversationStore(db_uri)
    source, side = _source_and_side_chat(store, db_uri)
    store.clear_runner_id(side.id)
    unbound = store.get_conversation(side.id)
    assert unbound is not None and unbound.runner_id is None
    permissions = SqlAlchemyPermissionStore(db_uri)
    for user in (_OWNER, _OTHER):
        permissions.ensure_user(user)
    permissions.grant(_OWNER, source.id, LEVEL_OWNER)
    permissions.grant(_OTHER, source.id, LEVEL_EDIT)
    permissions.grant(caller, side.id, LEVEL_OWNER)
    router = Mock()
    router.host_is_on_another_replica.return_value = False
    router.runner_owner.return_value = _OWNER
    runner_client = object()
    monkeypatch.setattr(
        orchestration, "ensure_runner_connected", AsyncMock(return_value=(runner_client, source))
    )
    get_client = AsyncMock(return_value=runner_client)
    monkeypatch.setattr(sessions, "_get_runner_client", get_client)

    if recovers:
        client, _ = await _recover(
            store, unbound, user_id=caller, permission_store=permissions, runner_router=router
        )
        assert client is runner_client
    else:
        with pytest.raises(OmnigentError) as raised:
            await _recover(
                store, unbound, user_id=caller, permission_store=permissions, runner_router=router
            )
        assert raised.value.code == ErrorCode.FORBIDDEN
        assert "another user's runner" in str(raised.value)
        get_client.assert_not_awaited()

    router.runner_owner.assert_called_with("runner-replacement")
    saved = store.get_conversation(side.id)
    assert saved is not None
    assert saved.runner_id == ("runner-replacement" if recovers else None)


async def test_side_chat_recovery_redirects_when_source_host_is_on_another_replica(
    db_uri: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = SqlAlchemyConversationStore(db_uri)
    _, side = _source_and_side_chat(store, db_uri)
    router = Mock()
    router.host_is_on_another_replica.return_value = True
    ensure = AsyncMock()
    monkeypatch.setattr(orchestration, "ensure_runner_connected", ensure)

    with pytest.raises(OmnigentError) as raised:
        await _recover(store, side, runner_router=router)

    assert raised.value.code == ErrorCode.WRONG_REPLICA
    router.host_is_on_another_replica.assert_called_once_with(_HOST_ID)
    ensure.assert_not_awaited()
    saved = store.get_conversation(side.id)
    assert saved is not None and saved.runner_id == "runner-exited"


@pytest.mark.parametrize(
    ("changes", "expected"),
    [
        ({}, "source-1"),
        ({"host_id": _HOST_ID}, None),
        ({"labels": {SIDE_CHAT_LABEL_KEY: "1"}}, None),
        ({"labels": {SIDE_CHAT_SOURCE_LABEL_KEY: "source-1"}}, None),
        ({"kind": "sub_agent"}, None),
        ({"labels": {SIDE_CHAT_LABEL_KEY: "1", SIDE_CHAT_SOURCE_LABEL_KEY: "side-1"}}, None),
    ],
    ids=[
        "hostless-side-chat",
        "host-bound",
        "missing-source-label",
        "not-side-chat",
        "sub-agent",
        "self-source",
    ],
)
def test_side_chat_source_id_accepts_only_hostless_side_chats(
    changes: dict[str, Any], expected: str | None
) -> None:
    side_chat = Conversation(
        id="side-1",
        created_at=0,
        updated_at=0,
        root_conversation_id="side-1",
        labels={SIDE_CHAT_LABEL_KEY: "1", SIDE_CHAT_SOURCE_LABEL_KEY: "source-1"},
    )

    assert (
        orchestration._side_chat_source_id(dataclasses.replace(side_chat, **changes)) == expected
    )
