"""Accepted managed input uses normal dispatch after the creating request is gone."""

# Modified for Triune.

from __future__ import annotations

import asyncio
import base64
import json
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import httpx
import pytest
import pytest_asyncio
from fastapi import FastAPI
from starlette.datastructures import Headers

from omnigent.entities.conversation import ErrorData
from omnigent.harness_plugins import CLAUDE_NATIVE_CODING_AGENT, CODEX_NATIVE_CODING_AGENT
from omnigent.host.frames import HostHelloFrame, HostLaunchRunnerFrame, decode_host_frame
from omnigent.runtime import pending_inputs
from omnigent.runtime.agent_cache import AgentCache
from omnigent.server import startup_inputs as startup_inputs_module
from omnigent.server.app import create_app
from omnigent.server.managed_hosts import parse_sandbox_config
from omnigent.server.routes._sessions.helpers import _HostLaunchAttempt
from omnigent.server.routes.sessions import routes_core
from omnigent.server.schemas import SessionEventInput
from omnigent.server.startup_inputs import (
    STARTUP_LABEL,
    ManagedStartupInputs,
    StartupInputContext,
    wake_startup_worker,
)
from omnigent.stores.agent_store.sqlalchemy_store import SqlAlchemyAgentStore
from omnigent.stores.artifact_store.local import LocalArtifactStore
from omnigent.stores.conversation_store.sqlalchemy_store import SqlAlchemyConversationStore
from omnigent.stores.file_store.sqlalchemy_store import SqlAlchemyFileStore
from omnigent.stores.host_store import HostStore
from omnigent.stores.orchestration_preference_store.sqlalchemy_store import (
    SqlAlchemyOrchestrationPreferenceStore,
)
from omnigent.stores.permission_store.sqlalchemy_store import SqlAlchemyPermissionStore
from tests._helpers.polling import poll_until_async
from tests.server.helpers import build_agent_bundle, create_test_agent
from tests.server.integration.test_managed_launch_failure_teardown import (
    _Env,
)
from tests.server.integration.test_managed_launch_failure_teardown import (
    teardown_env as teardown_env,
)
from tests.server.integration.test_sessions_native_kickoff_duplicate import (
    _simulate_transcript_forwarder_echo,
)
from tests.server.integration.test_sessions_web_send_stable_id import _stub_runner

pytestmark = pytest.mark.asyncio
_TEXT = "Run the saved first message after the browser has gone."
_INPUT = {
    "type": "message",
    "data": {"role": "user", "content": [{"type": "input_text", "text": _TEXT}]},
}


@pytest.fixture
def startup_permissions(db_uri: str) -> SqlAlchemyPermissionStore:
    return SqlAlchemyPermissionStore(db_uri)


@pytest.fixture
def auth_app(
    runtime_init: None,
    db_uri: str,
    tmp_path: Path,
    request: pytest.FixtureRequest,
    startup_permissions: SqlAlchemyPermissionStore,
) -> FastAPI:
    """The shared auth-enabled app, with managed sandboxes configured."""
    from omnigent.server.auth import UnifiedAuthProvider

    artifact_store = LocalArtifactStore(str(tmp_path / "artifacts"))
    return create_app(
        agent_store=SqlAlchemyAgentStore(db_uri),
        file_store=SqlAlchemyFileStore(db_uri),
        conversation_store=SqlAlchemyConversationStore(db_uri),
        artifact_store=artifact_store,
        agent_cache=AgentCache(artifact_store=artifact_store, cache_dir=tmp_path / "cache"),
        permission_store=startup_permissions,
        orchestration_preference_store=SqlAlchemyOrchestrationPreferenceStore(db_uri),
        auth_provider=UnifiedAuthProvider(
            source="header", local_single_user=getattr(request, "param", False)
        ),
        host_store=HostStore(db_uri),
        sandbox_config=parse_sandbox_config(
            {
                "provider": "modal",
                "server_url": "https://managed-test.example.com",
                "modal": {"image": "docker.io/test/omnigent-host:latest"},
            }
        ),
    )


@pytest_asyncio.fixture
async def startup_env(teardown_env: _Env, monkeypatch: pytest.MonkeyPatch) -> AsyncIterator[_Env]:
    tasks: set[asyncio.Task[Any]] = set()

    async def wait_for_provisioning(**_: Any) -> None:
        task = asyncio.current_task()
        assert task is not None
        tasks.add(task)
        await asyncio.Future()

    async def relay_ready(*_: Any, **__: Any) -> None:
        pass

    monkeypatch.setattr(routes_core, "_run_managed_launch", wait_for_provisioning)
    monkeypatch.setattr("omnigent.server.routes.sessions._ensure_runner_relay_ready", relay_ready)
    yield teardown_env
    await teardown_env.app.state.startup_inputs.shutdown()
    for task in tasks:
        task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)


async def _create(env: _Env, *, name: str = "startup-probe", **options: Any) -> str:
    agent = await create_test_agent(env.client, name=name)
    response = await env.client.post(
        "/v1/sessions",
        json={"agent_id": agent["id"], "host_type": "managed", "initial_input": _INPUT, **options},
    )
    assert response.status_code == 201, response.text
    return response.json()["id"]


def _bind(env: _Env, session_id: str):
    env.conv_store.set_host_id(session_id, uuid4().hex, "/tmp/managed-workspace")
    return env.conv_store.list_pending_inputs(session_id)[0]


@pytest.mark.parametrize(
    "name,native",
    [
        ("startup-probe", False),
        (CLAUDE_NATIVE_CODING_AGENT.agent_name, True),
        (CODEX_NATIVE_CODING_AGENT.agent_name, True),
    ],
)
async def test_saved_input_survives_service_recreation_and_dispatches_once(
    startup_env: _Env, monkeypatch: pytest.MonkeyPatch, name: str, native: bool
) -> None:
    env = startup_env
    forwarded: list[dict[str, Any]] = []
    runner = _stub_runner(monkeypatch, forwarded)
    try:
        session_id = await _create(env, name=name)
        original = env.app.state.startup_inputs
        entry = env.conv_store.list_pending_inputs(session_id)[0]
        assert entry.status == "in_progress"
        snapshot = (await env.client.get(f"/v1/sessions/{session_id}")).json()
        assert snapshot["items"] == [], "accepted input must not be seeded as history"
        assert snapshot["pending_inputs"][0]["content"] == _INPUT["data"]["content"]
        pending_id = snapshot["pending_inputs"][0]["pending_id"]
        assert not [event for event in forwarded if event.get("type") == "message"]

        entry = _bind(env, session_id)
        restarted = ManagedStartupInputs(env.conv_store, original.hosts)
        restarted.dispatch = original.dispatch
        await asyncio.gather(
            original._deliver(env.app, session_id, entry),
            restarted._deliver(env.app, session_id, entry),
        )
        turns = [event for event in forwarded if event.get("type") == "message"]
        assert len(turns) == 1 and _TEXT in json.dumps(turns[0])
        await restarted._deliver(env.app, session_id, entry)
        assert len([event for event in forwarded if event.get("type") == "message"]) == 1

        snapshot = (await env.client.get(f"/v1/sessions/{session_id}")).json()
        if native:
            assert not [item for item in snapshot["items"] if item["type"] == "message"]
            assert snapshot["pending_inputs"][0]["pending_id"] == pending_id
            pending_inputs.reset_for_tests()
            await _simulate_transcript_forwarder_echo(env.client, session_id, _TEXT)
        snapshot = (await env.client.get(f"/v1/sessions/{session_id}")).json()
        assert len([item for item in snapshot["items"] if item["type"] == "message"]) == 1
        assert snapshot["pending_inputs"] == []
    finally:
        await runner.aclose()


@pytest.mark.parametrize("name", ["startup-probe", CODEX_NATIVE_CODING_AGENT.agent_name])
async def test_startup_interrupted_before_dispatch_remains_recoverable(
    startup_env: _Env, monkeypatch: pytest.MonkeyPatch, name: str
) -> None:
    from omnigent.server.routes._sessions import orchestration

    env = startup_env
    forwarded: list[dict[str, Any]] = []
    async with _stub_runner(monkeypatch, forwarded):
        sid = await _create(env, name=name)
        entry = _bind(env, sid)
        startup = env.app.state.startup_inputs

        # Both dispatch paths finish binding validation before the claim.
        # Attachment publication now belongs to the accepted side of the handover.
        validate = orchestration._require_current_dispatch_owner

        async def interrupt(*args, **kwargs):
            await validate(*args, **kwargs)
            raise asyncio.CancelledError

        with monkeypatch.context() as patch:
            patch.setattr(orchestration, "_require_current_dispatch_owner", interrupt)
            with pytest.raises(asyncio.CancelledError):
                await startup._deliver(env.app, sid, entry)
        assert not [event for event in forwarded if event.get("type") == "message"]
        assert env.conv_store.list_pending_inputs(sid)[0].status == "in_progress"
        restarted = ManagedStartupInputs(env.conv_store, startup.hosts)
        restarted.dispatch = startup.dispatch
        await restarted._deliver(env.app, sid, entry)
        assert len([event for event in forwarded if event.get("type") == "message"]) == 1


@pytest.mark.parametrize("name", ["startup-probe", CODEX_NATIVE_CODING_AGENT.agent_name])
@pytest.mark.parametrize("outcome", ["revoked", "refused", "redirect", "interrupted"])
async def test_private_followup_during_startup_waits_for_runner_acceptance(
    auth_app, auth_client, startup_permissions, db_uri, monkeypatch, name, outcome
):
    from omnigent.server.auth import LEVEL_EDIT
    from omnigent.server.queue_attachments import QUEUE_AUTHOR

    auth_client.headers["X-Forwarded-Email"] = "owner"
    agent = await create_test_agent(auth_client, name=name)
    created = await auth_client.post("/v1/sessions", json={"agent_id": agent["id"]})
    assert created.status_code == 201, created.text
    sid = created.json()["id"]
    path = f"/v1/sessions/{sid}"
    editor = {"X-Forwarded-Email": "editor"}
    startup_permissions.grant("editor", sid, LEVEL_EDIT)
    startup = auth_app.state.startup_inputs
    store = startup.conversations
    store.set_labels(sid, {STARTUP_LABEL: "pending"})
    upload = await auth_client.post(
        path + "/resources/files?presentation=true&private_queue=true",
        headers=editor,
        files={"file": ("draft.txt", b"private follow-up", "text/plain")},
    )
    assert upload.status_code == 201, upload.text
    file_id = upload.json()["id"]
    download = f"{path}/resources/files/{file_id}/content"
    content = [{"type": "input_file", "file_id": file_id, "filename": "draft.txt"}]
    saved = await auth_client.post(
        path + "/events",
        headers=editor,
        json={"type": "message", "data": {"role": "user", "content": content}},
    )
    assert saved.status_code == 202, saved.text
    [entry] = store.list_pending_inputs(sid)
    if outcome == "revoked":
        startup_permissions.revoke("editor", sid)

    files = SqlAlchemyFileStore(db_uri)
    attempts = []

    def handle(request: httpx.Request) -> httpx.Response:
        if (
            request.url.path.endswith("/events")
            and json.loads(request.content)["type"] == "message"
        ):
            metadata = files.get(file_id, sid).source_metadata or {}
            attempts.append((store.get_item(sid, entry.id).status, metadata.get(QUEUE_AUTHOR)))
            if len(attempts) == 1:
                if outcome == "interrupted":
                    raise asyncio.CancelledError
                return httpx.Response(302 if outcome == "redirect" else 501)
        return httpx.Response(202, json={"queued": True})

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(handle), base_url="http://runner"
    ) as runner:
        monkeypatch.setattr(
            "omnigent.server.routes.sessions._get_runner_client", AsyncMock(return_value=runner)
        )
        monkeypatch.setattr(
            "omnigent.server.routes.sessions._ensure_runner_relay_ready", AsyncMock()
        )
        if outcome == "interrupted":
            with pytest.raises(asyncio.CancelledError):
                await startup._deliver(auth_app, sid, entry)
        else:
            await startup._deliver(auth_app, sid, entry)
        restarted = ManagedStartupInputs(store, startup.hosts)
        restarted.dispatch = startup.dispatch
        await restarted._deliver(auth_app, sid, entry)
        assert attempts == ([] if outcome == "revoked" else [("incomplete", "editor")])
        assert (await auth_client.get(download)).status_code == 404
        if outcome == "interrupted":
            assert store.get_item(sid, entry.id).status == "incomplete"
            assert not await restarted.retry(sid)
        if outcome == "refused":
            assert await restarted.retry(sid)
            await asyncio.gather(
                startup._deliver(auth_app, sid, entry), restarted._deliver(auth_app, sid, entry)
            )
            assert attempts == [("incomplete", "editor")] * 2
            assert (await auth_client.get(download)).content == b"private follow-up"


async def test_sdk_direct_retry_cannot_bypass_startup_claim(startup_env: _Env) -> None:
    from omnigent.server.routes._sessions.orchestration import _forward_event_to_runner
    from omnigent.server.session_command_receipts import DispatchRefused

    env = startup_env
    sid = await _create(env)
    first = _bind(env, sid)
    context = StartupInputContext(env.app, Headers(), None, first.id)
    assert await context.claim(env.conv_store, sid)
    runner = AsyncMock(spec=httpx.AsyncClient)
    event = SessionEventInput(type="message", data={**_INPUT["data"], "stable_id": first.id})
    with pytest.raises(DispatchRefused):
        await _forward_event_to_runner(
            sid, env.conv_store.get_conversation(sid), event, env.conv_store, runner
        )
    runner.post.assert_not_awaited()
    assert env.conv_store.get_item(sid, first.id).status == "incomplete"
    assert not env.conv_store.list_items(sid, type="message").data


@pytest.mark.parametrize(
    "status,waiting",
    [
        pytest.param(501, False, id="refused"),
        pytest.param(502, False, id="gateway_error"),
        pytest.param(None, True, id="timeout"),
        pytest.param(300, True, id="multiple_choices"),
        pytest.param(302, True, id="redirect"),
        pytest.param(307, True, id="temporary_redirect"),
        pytest.param(308, True, id="permanent_redirect"),
        pytest.param(399, True, id="unknown_redirect"),
        pytest.param(200, False, id="ok"),
        pytest.param(202, False, id="accepted"),
        pytest.param(204, False, id="no_content"),
    ],
)
async def test_sdk_startup_admission_preserves_queue_identity(
    startup_env: _Env, monkeypatch: pytest.MonkeyPatch, status: int | None, waiting: bool
) -> None:
    from omnigent.server import message_delivery

    env = startup_env
    sid = await _create(env)
    first = _bind(env, sid)
    startup = env.app.state.startup_inputs
    second = await startup.enqueue(
        sid, SessionEventInput.model_validate(_INPUT), user_id=None, headers=Headers(), first=False
    )
    attempts: list[str] = []
    during_submit: list[tuple[str, str]] = []
    consumed = Mock()
    monkeypatch.setattr(
        "omnigent.server.routes._sessions.orchestration._publish_input_consumed", consumed
    )

    def handle(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/events"):
            attempts.append(json.loads(request.content)["persisted_item_id"])
            during_submit.extend(
                (row.id, row.status) for row in env.conv_store.list_pending_inputs(sid)
            )
            if len(attempts) == 1:
                if status is None:
                    raise httpx.ReadTimeout("lost acknowledgement")
                if status >= 400:
                    return httpx.Response(status, json={"detail": "no process manager"})
                if status >= 300:
                    return httpx.Response(status, headers={"Location": "/login"})
                return httpx.Response(status)
        return httpx.Response(202)

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(handle), base_url="http://runner"
    ) as runner:
        monkeypatch.setattr(
            "omnigent.server.routes.sessions._get_runner_client", AsyncMock(return_value=runner)
        )
        result = await startup._deliver(env.app, sid, first)
        assert during_submit == [(first.id, "incomplete"), (second.id, "in_progress")]
        restarted = ManagedStartupInputs(env.conv_store, startup.hosts)
        restarted.dispatch = startup.dispatch
        await restarted._deliver(env.app, sid, first)
        assert attempts == [first.id]
        refused = status in (501, 502)
        if refused:
            consumed.assert_not_called()
            assert result and result["delivery_state"] == "failed"
            assert "no process manager" in result["error"]
            assert not env.conv_store.list_items(sid, type="message").data
            assert env.conv_store.get_item(sid, first.id).status == "failed"
            assert await restarted.retry(sid)
            await restarted._deliver(env.app, sid, first)
        await restarted._deliver(env.app, sid, second)
        assert attempts == [first.id] * (2 if refused else 1) + [second.id]
        assert [call.kwargs["cleared_pending_id"] for call in consumed.call_args_list] == [
            pending_inputs.make_pending_id(sid, row.id) for row in (first, second)
        ]
        awaiting = [call.kwargs["awaiting_agent"] for call in consumed.call_args_list]
        assert awaiting == [waiting, False]
        assert env.conv_store.list_pending_inputs(sid) == []
        messages = env.conv_store.list_items(sid, type="message", order="asc").data
        assert [(row.id, row.position) for row in messages] == [
            (first.id, first.position),
            (second.id, second.position),
        ]
        if waiting:
            for receipt, expected in [(second.id, [first.id]), (first.id, [])]:
                await message_delivery.reported_read(env.conv_store, sid, {receipt})
                snapshot = (await env.client.get(f"/v1/sessions/{sid}")).json()
                assert [row["item_id"] for row in snapshot["pending_inputs"]] == expected
            assert attempts == [first.id, second.id]


@pytest.mark.parametrize("arrived", [False, True])
async def test_sdk_startup_message_survives_a_server_restart_during_its_handover(
    startup_env: _Env, monkeypatch: pytest.MonkeyPatch, arrived: bool
) -> None:
    """The server died before the runner answered, so it asks the runner what it has."""
    from omnigent.server import message_delivery

    env = startup_env
    sid = await _create(env)
    first = _bind(env, sid)
    startup = env.app.state.startup_inputs
    bodies: list[dict[str, Any]] = []

    def handle(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content or b"{}")
        if request.url.path.endswith("/inputs/unread"):
            assert body == {"input_stable_ids": [], "conversation_input_ids": [first.id]}
            named = {"read_input_ids": [], "missing_input_ids": [first.id]}
            if arrived:
                named = {"read_input_ids": [first.id], "missing_input_ids": []}
            return httpx.Response(200, json={"input_stable_ids": [], **named})
        if request.url.path.endswith("/events"):
            bodies.append(body)
            if len(bodies) == 1:
                raise asyncio.CancelledError
        return httpx.Response(202, json={"status": "accepted", "reports_read": True})

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(handle), base_url="http://runner"
    ) as runner:
        monkeypatch.setattr(
            "omnigent.server.routes.sessions._get_runner_client", AsyncMock(return_value=runner)
        )
        with pytest.raises(asyncio.CancelledError):
            await startup._deliver(env.app, sid, first)
        snapshot = (await env.client.get(f"/v1/sessions/{sid}")).json()
        [waiting] = snapshot["pending_inputs"]
        assert (waiting["item_id"], waiting["handed_over"]) == (first.id, True)

        await message_delivery.reconcile(env.conv_store, sid, AsyncMock(return_value=runner))

        assert env.conv_store.list_pending_inputs(sid) == []
        [message] = env.conv_store.list_items(sid, type="message").data
        assert (message.id, message.position) == (first.id, first.position)
        assert [body["persisted_item_id"] for body in bodies] == [first.id] * (1 if arrived else 2)
        assert bodies[-1]["content"] == bodies[0]["content"]
        # The message the runner had to be given again still waits; a read one does not.
        snapshot = (await env.client.get(f"/v1/sessions/{sid}")).json()
        assert [row["item_id"] for row in snapshot["pending_inputs"]] == (
            [] if arrived else [first.id]
        )
        assert all(row["in_conversation"] for row in snapshot["pending_inputs"])


async def test_refused_delivery_retains_input_until_explicit_retry(
    startup_env: _Env, monkeypatch: pytest.MonkeyPatch
) -> None:
    env = startup_env
    session_id = await _create(env)
    entry = _bind(env, session_id)
    startup = env.app.state.startup_inputs
    denied = True

    async def evaluate(*_: Any, **__: Any):
        return {"verdict": "deny", "reason": "Blocked test input"} if denied else None

    monkeypatch.setattr(
        "omnigent.server.routes.sessions.routes_events._evaluate_input_policy", evaluate
    )
    forwarded: list[dict[str, Any]] = []
    runner = _stub_runner(monkeypatch, forwarded)
    try:
        await startup._deliver(env.app, session_id, entry)
        assert env.conv_store.list_pending_inputs(session_id)[0].status == "failed"
        assert not [event for event in forwarded if event.get("type") == "message"]
        snapshot = (await env.client.get(f"/v1/sessions/{session_id}")).json()
        assert any(
            item["type"] == "error" and item["data"]["code"] == "startup_input_failed"
            for item in snapshot["items"]
        )
        denied = False
        env.conv_store.set_runner_id(session_id, uuid4().hex)
        retried = await env.client.post(
            f"/v1/sessions/{session_id}/events", json={"type": "retry_session"}
        )
        assert retried.status_code == 202, retried.text
        await startup._deliver(
            env.app, session_id, env.conv_store.list_pending_inputs(session_id)[0]
        )
        assert env.conv_store.list_pending_inputs(session_id) == []
        assert len([event for event in forwarded if event.get("type") == "message"]) == 1
    finally:
        await runner.aclose()


@pytest.mark.parametrize("bundled", [False, True])
async def test_multipart_input_keeps_attachment_in_session_namespace(
    startup_env: _Env, db_uri: str, monkeypatch: pytest.MonkeyPatch, bundled: bool
) -> None:
    env = startup_env
    agent = await create_test_agent(env.client)
    metadata = {"host_type": "managed", "initial_input": _INPUT}
    files = [("initial_files", ("context.txt", b"context that outlives the tab", "text/plain"))]
    if bundled:
        files.append(
            ("bundle", ("agent.tar.gz", build_agent_bundle("bundled"), "application/gzip"))
        )
    else:
        metadata["agent_id"] = agent["id"]
    response = await env.client.post(
        "/v1/sessions",
        data={"metadata": json.dumps(metadata)},
        files=files,
    )
    assert response.status_code == 201, response.text
    session_id = response.json()["session_id" if bundled else "id"]
    snapshot = (await env.client.get(f"/v1/sessions/{session_id}")).json()
    blocks = snapshot["pending_inputs"][0]["content"]
    assert blocks[0]["type"] == "input_file" and blocks[0]["filename"] == "context.txt"
    stored = SqlAlchemyFileStore(db_uri).get(blocks[0]["file_id"], session_id=session_id)
    assert stored is not None and stored.session_id == session_id
    downloaded = await env.client.get(
        f"/v1/sessions/{session_id}/resources/files/{stored.id}/content"
    )
    assert downloaded.status_code == 200, downloaded.text
    assert downloaded.content == b"context that outlives the tab"
    forwarded: list[dict[str, Any]] = []
    runner = _stub_runner(monkeypatch, forwarded)
    try:
        await env.app.state.startup_inputs._deliver(env.app, session_id, _bind(env, session_id))
    finally:
        await runner.aclose()
    turns = [event for event in forwarded if event.get("type") == "message"]
    assert len(turns) == 1
    file_data = turns[0]["content"][0]["file_data"]
    assert base64.b64decode(file_data.split(",", 1)[1]) == b"context that outlives the tab"


@pytest.mark.parametrize(
    "options",
    [
        {"host_type": "external"},
        {"initial_items": [_INPUT]},
        {"initial_input": {"type": "interrupt", "data": {}}},
        {"initial_input": {**_INPUT, "created_by": "someone-else"}},
        {"initial_input": {"type": "message", "data": {"role": "assistant", "content": []}}},
        {"initial_input": {"type": "slash_command", "data": {"kind": "shell", "name": "x"}}},
    ],
)
async def test_invalid_startup_input_is_refused(
    startup_env: _Env, options: dict[str, Any]
) -> None:
    agent = await create_test_agent(startup_env.client)
    response = await startup_env.client.post(
        "/v1/sessions",
        json={"agent_id": agent["id"], "host_type": "managed", "initial_input": _INPUT, **options},
    )
    assert response.status_code == 422, response.text


@pytest.mark.parametrize("shape", ["json", "multipart", "bundle"])
async def test_external_host_initial_input_is_saved_and_delivered_over_http(
    startup_env: _Env,
    db_uri: str,
    monkeypatch: pytest.MonkeyPatch,
    shape: str,
) -> None:
    env = startup_env
    host_id = uuid4().hex
    env.host_store.upsert_on_connect(host_id, "external-startup", "local")
    registry = env.app.state.host_registry
    connection = registry.register(
        host_id,
        AsyncMock(),
        HostHelloFrame(
            version="test", frame_protocol_version=1, name="external-startup", runners=[]
        ),
        owner=None,
        registered_with_managed_token=False,
    )
    monkeypatch.setattr(
        "omnigent.server.routes._workspace_validation._ask_host_stat",
        AsyncMock(
            return_value={
                "status": "ok",
                "exists": True,
                "type": "directory",
                "canonical_path": "/tmp/external-workspace",
            }
        ),
    )

    def host_reply(conn: Any, text: str) -> None:
        frame = decode_host_frame(text)
        assert isinstance(frame, HostLaunchRunnerFrame)
        conn.pending_launches[frame.request_id].set_result({"status": "ok"})

    monkeypatch.setattr(registry, "send_text", host_reply)
    dispatched = asyncio.Event()
    release = asyncio.Event()
    original_dispatch = env.app.state.startup_inputs.dispatch

    async def wait_for_browser_close(*args: Any, **kwargs: Any):
        dispatched.set()
        await release.wait()
        return await original_dispatch(*args, **kwargs)

    env.app.state.startup_inputs.dispatch = wait_for_browser_close
    agent = await create_test_agent(env.client)
    metadata = {
        "host_id": host_id,
        "workspace": "/tmp/external-workspace",
        "initial_input": _INPUT,
    }
    files = [("initial_files", ("context.txt", b"atomic external attachment", "text/plain"))]
    if shape == "bundle":
        files.append(
            ("bundle", ("agent.tar.gz", build_agent_bundle("bundled"), "application/gzip"))
        )
    else:
        metadata["agent_id"] = agent["id"]
    forwarded: list[dict[str, Any]] = []
    runner = _stub_runner(monkeypatch, forwarded)
    try:
        response = await env.client.post(
            "/v1/sessions",
            **(
                {"json": metadata}
                if shape == "json"
                else {
                    "data": {"metadata": json.dumps(metadata)},
                    "files": files,
                }
            ),
        )
        assert response.status_code == 201, response.text
        session_id = response.json()["session_id" if shape == "bundle" else "id"]
        await asyncio.wait_for(dispatched.wait(), timeout=2)
        [pending] = env.conv_store.list_pending_inputs(session_id)
        assert response.json()["initial_input_id"] == pending.id
        assert pending.status == "in_progress"
        assert env.conv_store.get_conversation(session_id).host_id == host_id
        assert not connection.registered_with_managed_token
        if shape != "json":
            blocks = pending.data.content
            assert blocks[0]["filename"] == "context.txt"
            assert SqlAlchemyFileStore(db_uri).get(blocks[0]["file_id"], session_id=session_id)
        release.set()
        for _ in range(100):
            if any(
                event.get("type") == "message" for event in forwarded
            ) and not env.conv_store.list_pending_inputs(session_id):
                break
            await asyncio.sleep(0.01)
        assert env.conv_store.list_pending_inputs(session_id) == []
        turns = [event for event in forwarded if event.get("type") == "message"]
        assert len(turns) == 1 and _TEXT in json.dumps(turns[0])
        if shape != "json":
            data = turns[0]["content"][0]["file_data"]
            assert base64.b64decode(data.split(",", 1)[1]) == b"atomic external attachment"
    finally:
        release.set()
        await runner.aclose()


async def test_deleting_provisioning_session_discards_saved_input(startup_env: _Env) -> None:
    env = startup_env
    session_id = await _create(env)
    assert env.conv_store.list_pending_inputs(session_id)
    response = await env.client.delete(f"/v1/sessions/{session_id}")
    assert response.status_code == 200, response.text
    assert env.conv_store.list_pending_inputs(session_id) == []


async def test_cancelled_worker_leaves_unsent_input_for_restart(startup_env: _Env) -> None:
    env = startup_env
    session_id = await _create(env)
    entry = _bind(env, session_id)
    startup = env.app.state.startup_inputs
    entered = asyncio.Event()

    async def slow_dispatch(*_: Any) -> dict[str, bool | str]:
        entered.set()
        await asyncio.Future()
        return {"queued": True}

    startup.dispatch = slow_dispatch
    delivery = asyncio.create_task(startup._deliver(env.app, session_id, entry))
    await asyncio.wait_for(entered.wait(), timeout=5)
    delivery.cancel()
    with pytest.raises(asyncio.CancelledError):
        await delivery
    assert env.conv_store.list_pending_inputs(session_id)[0].status == "in_progress"


async def test_interrupt_losing_turn_during_runner_lookup_preserves_startup(
    startup_env: _Env, monkeypatch: pytest.MonkeyPatch
) -> None:
    from omnigent.server.routes.sessions import _session_active_response_cache
    from omnigent.server.session_orchestration import PEER_STOP_LABEL

    env = startup_env
    sid = await _create(env, name=CODEX_NATIVE_CODING_AGENT.agent_name)
    saved = _bind(env, sid)
    env.conv_store.set_runner_id(sid, uuid4().hex)

    async def changed_turn(*args: Any, **kwargs: Any) -> Mock:
        monkeypatch.setitem(_session_active_response_cache, sid, "codex_successor")
        return Mock()

    monkeypatch.setattr("omnigent.server.routes.sessions._get_runner_client", changed_turn)
    response = await env.client.post(f"/v1/sessions/{sid}/events", json={"type": "interrupt"})
    assert response.status_code == 409, response.text
    assert [row.id for row in env.conv_store.list_pending_inputs(sid)] == [saved.id]
    assert PEER_STOP_LABEL not in env.conv_store.get_conversation(sid).labels


async def test_saved_user_after_child_wake_waits_for_idle(
    startup_env: _Env, monkeypatch: pytest.MonkeyPatch
) -> None:
    from omnigent.server.routes.sessions import _session_status_cache

    env = startup_env
    sid = await _create(env, name=CODEX_NATIVE_CODING_AGENT.agent_name, initial_input=None)
    env.conv_store.set_labels(
        sid, {STARTUP_LABEL: "ready", "omnigent.codex_native.child_completion_wake": uuid4().hex}
    )
    startup = env.app.state.startup_inputs
    saved = await startup.enqueue(
        sid, SessionEventInput.model_validate(_INPUT), user_id=None, headers=Headers(), first=False
    )
    sent = []

    async def dispatch(context, target, event):
        if await context.claim(env.conv_store, target):
            sent.append(event.data["stable_id"])
        return {"pending_id": saved.id}

    startup.dispatch = AsyncMock(side_effect=dispatch)
    for status in ("running", "waiting"):
        monkeypatch.setitem(_session_status_cache, sid, status)
        await startup._deliver(env.app, sid, saved)
        startup.dispatch.assert_not_awaited()
    monkeypatch.setitem(_session_status_cache, sid, "idle")
    parent = env.conv_store.get_conversation(sid)
    await startup.resume_framework_head(env.app, parent, idle_edge=True)
    await poll_until_async(lambda: not startup._deliveries, timeout_s=5)
    await startup.resume_framework_head(env.app, parent, idle_edge=True)
    startup.dispatch.assert_awaited_once()
    assert sent == [saved.id]


@pytest.mark.parametrize("control", ["interrupt", "stop_session"])
async def test_stop_before_host_ready_cancels_all_saved_inputs(
    startup_env: _Env, control: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    env = startup_env
    session_id = await _create(env)
    startup = env.app.state.startup_inputs
    for _ in range(2):
        followup = await env.client.post(f"/v1/sessions/{session_id}/events", json=_INPUT)
        assert followup.status_code == 202, followup.text
    assert len(env.conv_store.list_pending_inputs(session_id)) == 3
    entry = env.conv_store.list_pending_inputs(session_id)[0]
    response = await env.client.post(f"/v1/sessions/{session_id}/events", json={"type": control})
    assert response.status_code == 202, response.text
    if control == "interrupt":
        assert response.json()["startup_cancelled"] is True
        named = await env.client.post(
            f"/v1/sessions/{session_id}/events",
            json={"type": "interrupt", "data": {"response_id": "unconfirmed-running-turn"}},
        )
        assert named.status_code == 503
    assert env.conv_store.list_pending_inputs(session_id) == []
    # SDK startup/reconnect loads this endpoint and resumes a trailing user item.
    history = await env.client.get(f"/v1/sessions/{session_id}/items")
    assert history.status_code == 200, history.text
    assert history.json()["data"] == [], "Stop must not turn queued input into recovery history"
    forwarded: list[dict[str, Any]] = []
    runner = _stub_runner(monkeypatch, forwarded)
    try:
        await startup._deliver(env.app, session_id, entry)
    finally:
        await runner.aclose()
    assert forwarded == []


@pytest.mark.parametrize("action, reason", [("stop_session", "stop"), ("interrupt", "interrupt")])
async def test_stop_retains_waiting_and_submitted_inputs_through_restart(
    startup_env: _Env, action: str, reason: str, db_uri: str
) -> None:
    from starlette.datastructures import Headers

    from omnigent.runner.identity import RUNNER_TUNNEL_TOKEN_HEADER, token_bound_runner_id
    from omnigent.server.startup_inputs import restore_pending_inputs

    env = startup_env
    session_id = await _create(env)
    startup = env.app.state.startup_inputs
    submitted = _bind(env, session_id)
    waiting = []
    for text in ("First waiting input", "Second waiting input"):
        waiting.append(
            await startup.enqueue(
                session_id,
                SessionEventInput(
                    type="message",
                    data={"role": "user", "content": [{"type": "input_text", "text": text}]},
                ),
                user_id=None,
                headers=Headers(),
                first=False,
            )
        )
    entered = asyncio.Event()
    stopped = asyncio.Event()

    async def dispatch(
        context: StartupInputContext, sid: str, _: SessionEventInput
    ) -> dict[str, bool | str]:
        assert await context.claim(env.conv_store, sid)
        entered.set()
        try:
            await asyncio.Future()
        finally:
            stopped.set()
        return {"queued": True}

    startup.dispatch = dispatch
    delivery = asyncio.create_task(startup._deliver(env.app, session_id, submitted))
    await asyncio.wait_for(entered.wait(), timeout=5)
    url = f"/v1/sessions/{session_id}"

    async def receipts() -> list[dict[str, Any]]:
        response = await env.client.get(url + "/startup-input-receipts")
        assert response.status_code == 200, response.text
        return response.json()["data"]

    response = await env.client.post(url + "/events", json={"type": action})
    assert response.status_code == 202, response.text
    assert stopped.is_set() and delivery.cancelled()
    retained = await receipts()
    assert [
        (row["item_id"], row["position"], row["created_at"], row["state"], row["content"])
        for row in retained
    ] == [
        (item.id, item.position, item.created_at, state, item.data.content)
        for item, state in [
            (waiting[1], "cancelled_before_sending"),
            (waiting[0], "cancelled_before_sending"),
            (submitted, "delivery_unknown"),
        ]
    ]
    assert all(
        row["reason"] == reason and row["cancelled_at"] >= row["created_at"] for row in retained
    )
    assert len({row["cancelled_at"] for row in retained}) == 1
    page = (await env.client.get(url + "/startup-input-receipts", params={"limit": 1})).json()
    assert page == {"data": retained[:1], "has_more": True}
    assert (
        await env.client.get(
            url + "/startup-input-receipts", params={"before_position": retained[0]["position"]}
        )
    ).json()["data"] == retained[1:]
    assert env.conv_store.list_pending_inputs(session_id) == []
    assert env.conv_store.list_items(session_id).data == []
    assert (
        env.conv_store.get_conversation(session_id).labels["omnigent.startup_inputs_retained"]
        == "true"
    )
    assert (await env.client.post(url + "/events", json={"type": "interrupt"})).status_code == 202
    await startup.shutdown()
    reopened = SqlAlchemyConversationStore(db_uri)
    restarted = ManagedStartupInputs(reopened, env.app.state.host_registry)
    env.app.state.startup_inputs = restarted
    assert [
        row.id for row in reopened.list_startup_receipts(session_id, before=None, limit=100)
    ] == [row["item_id"] for row in retained]
    calls = []

    async def unexpected(*args):
        calls.append(args)
        return {}

    restarted.dispatch = unexpected
    pending_inputs.reset_for_tests()
    await restore_pending_inputs(env.conv_store, session_id)
    for item in [submitted, *waiting]:
        await restarted._deliver(env.app, session_id, item)
    assert not await restarted.retry(session_id)
    assert calls == [] and await receipts() == retained
    assert (
        not (await env.client.get(url, params={"refresh_state": "false"}))
        .json()
        .get("pending_inputs")
    )
    # A same-text transcript observation has no receipt identity.
    await _simulate_transcript_forwarder_echo(env.client, session_id, _TEXT)
    assert await receipts() == retained

    token = "bound-startup-receipt"
    env.conv_store.set_runner_id(session_id, token_bound_runner_id(token))
    event = {
        "type": "external_conversation_item",
        "data": {
            "item_type": "message",
            "item_data": {"role": "user", "content": submitted.data.content},
            "input_stable_id": submitted.id,
            "source_id": "late-receipt",
            "response_id": "native-turn",
        },
    }
    assert (await env.client.post(url + "/events", json=event)).status_code == 403
    headers = {RUNNER_TUNNEL_TOKEN_HEADER: token}
    for rejected in (
        {**event, "data": {**event["data"], "input_stable_id": waiting[0].id}},
        {
            **event,
            "data": {
                **event["data"],
                "item_data": {
                    "role": "user",
                    "content": [{"type": "input_text", "text": "Unrelated body"}],
                },
            },
        },
    ):
        assert (
            await env.client.post(url + "/events", json=rejected, headers=headers)
        ).status_code == 409
        assert await receipts() == retained
    response = await env.client.post(url + "/events", json=event, headers=headers)
    assert response.status_code == 202, response.text
    assert await receipts() == retained[:2]
    assert (await env.client.post(url + "/events", json=event, headers=headers)).status_code == 202
    confirmed = [
        row
        for row in env.conv_store.list_items(session_id).data
        if getattr(row.data, "input_stable_id", None) == submitted.id
    ]
    assert len(confirmed) == 1 and confirmed[0].position == submitted.position


async def test_cancellation_during_claim_releases_only_the_winning_attempt(
    startup_env: _Env, monkeypatch: pytest.MonkeyPatch
) -> None:
    from starlette.datastructures import Headers

    env = startup_env
    sid = await _create(env)
    entry = _bind(env, sid)
    transition = env.conv_store.transition_pending_input
    loop = asyncio.get_running_loop()
    context = StartupInputContext(env.app, Headers(), None, entry.id)

    def cancel_during_claim(*args, **kwargs):
        if kwargs["status"] == "incomplete":
            loop.call_soon_threadsafe(task.cancel)
        return transition(*args, **kwargs)

    monkeypatch.setattr(env.conv_store, "transition_pending_input", cancel_during_claim)
    for expected in ("in_progress", "incomplete"):
        task = asyncio.create_task(context.claim(env.conv_store, sid))
        with pytest.raises(asyncio.CancelledError):
            await task
        assert env.conv_store.list_pending_inputs(sid)[0].status == expected
        if expected == "in_progress":
            assert transition(sid, entry.id, expected="in_progress", status="incomplete")


async def test_uncertain_native_submission_is_not_retried_on_restart(startup_env: _Env) -> None:
    env = startup_env
    session_id = await _create(env, name=CODEX_NATIVE_CODING_AGENT.agent_name)
    entry = _bind(env, session_id)
    startup = env.app.state.startup_inputs
    entered = asyncio.Event()

    async def dispatch(context: StartupInputContext, session_id: str, _: SessionEventInput):
        assert await context.claim(env.conv_store, session_id)
        entered.set()
        await asyncio.Future()
        return {"queued": True}

    startup.dispatch = dispatch
    delivery = asyncio.create_task(startup._deliver(env.app, session_id, entry))
    await asyncio.wait_for(entered.wait(), timeout=5)
    delivery.cancel()
    with pytest.raises(asyncio.CancelledError):
        await delivery
    assert env.conv_store.list_pending_inputs(session_id)[0].status == "incomplete"
    entered.clear()
    await startup._deliver(env.app, session_id, entry)
    assert not entered.is_set()
    assert not await startup.retry(session_id)
    pending_inputs.reset_for_tests()
    await _simulate_transcript_forwarder_echo(env.client, session_id, _TEXT)
    assert env.conv_store.list_pending_inputs(session_id) == []


@pytest.mark.parametrize(
    "auth_app,user_id,revoke_access",
    [(False, "alice", False), (False, "alice", True), (True, "local", False)],
    indirect=["auth_app"],
    ids=["named-user", "revoked-user", "local-user"],
)
async def test_queued_input_preserves_identity_and_rechecks_access(
    auth_app: FastAPI,
    auth_client: httpx.AsyncClient,
    startup_permissions: SqlAlchemyPermissionStore,
    monkeypatch: pytest.MonkeyPatch,
    user_id: str,
    revoke_access: bool,
) -> None:
    if user_id != "local":
        auth_client.headers["X-Forwarded-Email"] = user_id
    agent = await create_test_agent(auth_client)
    response = await auth_client.post("/v1/sessions", json={"agent_id": agent["id"]})
    assert response.status_code == 201, response.text
    session_id = response.json()["id"]
    startup = auth_app.state.startup_inputs
    startup.conversations.set_labels(session_id, {STARTUP_LABEL: "pending"})
    response = await auth_client.post(f"/v1/sessions/{session_id}/events", json=_INPUT)
    assert response.status_code == 202, response.text
    [entry] = startup.conversations.list_pending_inputs(session_id)
    assert response.json()["position"] == entry.position == 0
    pending_snapshot = (await auth_client.get(f"/v1/sessions/{session_id}")).json()
    assert pending_snapshot["pending_inputs"][0]["position"] == entry.position
    assert pending_snapshot["pending_inputs"][0]["item_id"] == entry.id
    assert pending_snapshot["pending_inputs"][0]["created_at"] == entry.created_at
    if revoke_access:
        startup_permissions.revoke(user_id, session_id)
    forwarded: list[dict[str, Any]] = []
    runner = _stub_runner(monkeypatch, forwarded)
    try:
        await startup._deliver(auth_app, session_id, entry)
    finally:
        await runner.aclose()
    if revoke_access:
        assert not forwarded
        assert startup.conversations.list_pending_inputs(session_id)[0].status == "failed"
    else:
        turns = [event for event in forwarded if event.get("type") == "message"]
        assert len(turns) == 1 and _TEXT in json.dumps(turns[0])
        assert startup.conversations.list_pending_inputs(session_id) == []
        history = (await auth_client.get(f"/v1/sessions/{session_id}/items")).json()["data"]
        [message] = [item for item in history if item["type"] == "message"]
        assert message.get("created_by") == (None if user_id == "local" else user_id)
    assert entry.created_by == user_id


@pytest.mark.parametrize("with_first", [True, False])
async def test_accepts_followups_before_provisioning_and_delivers_in_order(
    startup_env: _Env, monkeypatch: pytest.MonkeyPatch, with_first: bool
) -> None:
    env = startup_env
    session_id = await _create(env, initial_input=_INPUT if with_first else None)
    texts = [_TEXT] if with_first else []
    for text in ("Second startup instruction", "Third startup instruction"):
        event = {
            "type": "message",
            "data": {
                "role": "user",
                "content": [{"type": "input_text", "text": text}],
                "stable_id": uuid4().hex,
            },
        }
        response = await env.client.post(f"/v1/sessions/{session_id}/events", json=event)
        assert response.status_code == 202, response.text
        assert response.json()["pending_id"]
        retry = await env.client.post(f"/v1/sessions/{session_id}/events", json=event)
        assert retry.json() == response.json()
        texts.append(text)
    snapshot = (await env.client.get(f"/v1/sessions/{session_id}")).json()
    assert snapshot["host_id"] is None and snapshot["runner_id"] is None
    assert [item["content"][-1]["text"] for item in snapshot["pending_inputs"]] == texts
    _bind(env, session_id)
    forwarded: list[dict[str, Any]] = []
    runner = _stub_runner(monkeypatch, forwarded)
    try:
        for item in env.conv_store.list_pending_inputs(session_id):
            await env.app.state.startup_inputs._deliver(env.app, session_id, item)
    finally:
        await runner.aclose()
    turns = [event for event in forwarded if event.get("type") == "message"]
    assert [turn["content"][-1]["text"] for turn in turns] == texts
    assert env.conv_store.list_pending_inputs(session_id) == []


async def test_native_mirror_retry_does_not_consume_next_identical_input(
    startup_env: _Env, monkeypatch: pytest.MonkeyPatch
) -> None:
    env = startup_env
    session_id = await _create(env, name=CODEX_NATIVE_CODING_AGENT.agent_name)
    response = await env.client.post(f"/v1/sessions/{session_id}/events", json=_INPUT)
    assert response.status_code == 202, response.text
    first = _bind(env, session_id)
    startup = env.app.state.startup_inputs
    forwarded: list[dict[str, Any]] = []
    runner = _stub_runner(monkeypatch, forwarded)

    async def echo(source: str):
        result = await env.client.post(
            f"/v1/sessions/{session_id}/events",
            json={
                "type": "external_conversation_item",
                "data": {
                    "item_type": "message",
                    "item_data": _INPUT["data"],
                    "response_id": source,
                    "source_id": source,
                },
            },
        )
        assert result.status_code == 202, result.text

    try:
        await startup._deliver(env.app, session_id, first)
        pending_inputs.reset_for_tests()
        await echo("native-first")
        [second] = env.conv_store.list_pending_inputs(session_id)
        await startup._deliver(env.app, session_id, second)
        await echo("native-first")
        assert env.conv_store.list_pending_inputs(session_id)[0].id == second.id
        pending_inputs.reset_for_tests()
        await echo("native-second")
    finally:
        await runner.aclose()
    assert env.conv_store.list_pending_inputs(session_id) == []
    assert len([event for event in forwarded if event.get("type") == "message"]) == 2
    snapshot = (await env.client.get(f"/v1/sessions/{session_id}")).json()
    assert len([item for item in snapshot["items"] if item["type"] == "message"]) == 2


async def test_pending_input_retains_request_options_on_service_restart(startup_env: _Env) -> None:
    env = startup_env
    event = {**_INPUT, "model_override": "chosen-model", "tools": []}
    session_id = await _create(env, initial_input=event)
    item = _bind(env, session_id)
    startup = ManagedStartupInputs(env.conv_store, env.app.state.host_registry)
    dispatched = []

    async def dispatch(context: StartupInputContext, session_id: str, event: SessionEventInput):
        assert await context.claim(env.conv_store, session_id)
        dispatched.append(event)
        return {"queued": True}

    startup.dispatch = dispatch
    await startup._deliver(env.app, session_id, item)
    assert dispatched[0].model_override == "chosen-model"
    assert dispatched[0].tools == []
    assert "startup_options" not in dispatched[0].data


@pytest.mark.parametrize("detail", [None, "harness is not configured on this host"])
async def test_host_refusal_keeps_startup_input_without_repeated_launches(
    startup_env: _Env, monkeypatch: pytest.MonkeyPatch, detail: str | None
) -> None:
    env = startup_env
    session_id = await _create(env)
    saved = _bind(env, session_id)
    conv = env.conv_store.get_conversation(session_id)
    env.app.state.host_registry.register(
        conv.host_id,
        AsyncMock(),
        HostHelloFrame(version="test", frame_protocol_version=1, name="startup-test", runners=[]),
        owner=None,
        registered_with_managed_token=True,
    )
    launch = AsyncMock(
        return_value=_HostLaunchAttempt(
            runner_id=uuid4().hex, error_code="harness_not_configured", error=detail
        )
    )
    monkeypatch.setattr(
        "omnigent.server.routes.sessions._get_runner_client", AsyncMock(return_value=None)
    )
    monkeypatch.setattr("omnigent.server.routes.sessions._launch_runner_on_host", launch)
    startup = env.app.state.startup_inputs
    sandbox_status = Mock()
    monkeypatch.setattr("omnigent.server.routes.sessions._publish_sandbox_status", sandbox_status)
    await startup._deliver(env.app, session_id, saved)
    await startup._deliver(env.app, session_id, saved)
    assert launch.await_count == 1
    [pending] = env.conv_store.list_pending_inputs(session_id)
    assert pending.id == saved.id and pending.status == "failed"
    [error] = env.conv_store.list_items(session_id).data
    assert error.data.code == "startup_input_failed"
    assert (detail or "The host refused to launch the session") in error.data.message
    sandbox_status.assert_not_called()


@pytest.mark.parametrize("outcome", ["accepted", "refused", "timeout", "gateway_error", "rebound"])
async def test_saved_sdk_skill_resolves_after_launch_and_replaces_pending_bubble(
    startup_env: _Env, monkeypatch: pytest.MonkeyPatch, outcome: str
) -> None:
    env = startup_env
    calls: list[tuple[str, dict[str, Any]]] = []
    during_submit: list[tuple[str, str]] = []
    meta_text = "<skill>Inspect the saved instruction and its workspace.</skill>"

    def handle(request: httpx.Request) -> httpx.Response:
        calls.append((request.url.path, json.loads(request.content)))
        if request.url.path.endswith("/skills/resolve"):
            if outcome == "rebound":
                env.conv_store.set_runner_id(session_id, uuid4().hex)
            return httpx.Response(200, json={"meta_text": meta_text})
        if request.url.path.endswith("/events"):
            during_submit.extend(
                (row.id, row.status) for row in env.conv_store.list_pending_inputs(session_id)
            )
            if outcome == "refused":
                return httpx.Response(501, json={"detail": "no process manager"})
            if outcome == "timeout":
                raise httpx.ReadTimeout("lost acknowledgement")
            if outcome == "gateway_error":
                return httpx.Response(502)
        return httpx.Response(202, json={"queued": True})

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(handle), base_url="http://runner"
    ) as runner:

        async def get_runner(*_: Any, **__: Any) -> httpx.AsyncClient:
            return runner

        monkeypatch.setattr("omnigent.server.routes.sessions._get_runner_client", get_runner)
        agent = await create_test_agent(
            env.client,
            skills=[{"name": "review", "description": "Review a change", "content": meta_text}],
        )
        response = await env.client.post(
            "/v1/sessions",
            json={
                "agent_id": agent["id"],
                "host_type": "managed",
                "initial_input": {
                    "type": "slash_command",
                    "data": {
                        "kind": "skill",
                        "name": "review",
                        "arguments": "the startup flow",
                    },
                },
            },
        )
        assert response.status_code == 201, response.text
        session_id = response.json()["id"]
        saved = _bind(env, session_id)
        assert not [path for path, _ in calls if path.endswith(("/skills/resolve", "/events"))], (
            "skill resolution and delivery must wait for the host"
        )
        startup = env.app.state.startup_inputs
        result = await startup._deliver(env.app, session_id, saved)
        restarted = ManagedStartupInputs(env.conv_store, startup.hosts)
        restarted.dispatch = startup.dispatch
        await restarted._deliver(env.app, session_id, saved)
        assert len([path for path, _ in calls if path.endswith("/skills/resolve")]) == 1
        if outcome == "rebound":
            assert not [path for path, _ in calls if path.endswith("/events")]
            assert result and result["delivery_state"] == "failed"
            assert env.conv_store.get_item(session_id, saved.id).status == "failed"
            return
        assert during_submit == [(saved.id, "incomplete")]
        [turn] = [body for path, body in calls if path.endswith("/events")]
        assert turn["stable_id"] == saved.id
        if outcome != "accepted":
            [pending] = env.conv_store.list_pending_inputs(session_id)
            assert pending.id == saved.id and pending.data == saved.data
            assert not [
                row
                for row in env.conv_store.list_items(session_id).data
                if row.type in {"message", "slash_command"}
            ]
            if outcome != "refused":
                assert result and result["delivery_state"] == "unknown"
                assert pending.status == "incomplete"
                assert not await restarted.retry(session_id)
                return
            assert result and result["delivery_state"] == "failed"
            assert "no process manager" in result["error"]
            assert pending.status == "failed"
            assert await restarted.retry(session_id)
            outcome = "accepted"
            calls.clear()
            await restarted._deliver(env.app, session_id, saved)

    assert len([path for path, _ in calls if path.endswith("/skills/resolve")]) == 1
    [turn] = [body for path, body in calls if path.endswith("/events")]
    assert turn["content"] == [{"type": "input_text", "text": meta_text}]
    assert env.conv_store.list_pending_inputs(session_id) == []
    items = env.conv_store.list_items(session_id).data
    [visible] = [item for item in items if item.type == "slash_command"]
    [hidden] = [item for item in items if item.type == "message"]
    assert visible.id == saved.id and visible.position == saved.position
    assert hidden.response_id == visible.response_id and hidden.position > visible.position
    assert visible.data.name == "review" and visible.data.arguments == "the startup flow"
    assert hidden.data.is_meta and hidden.id == turn["persisted_item_id"]


def _connect_host(env: _Env, host_id: str) -> Any:
    return env.app.state.host_registry.register(
        host_id,
        AsyncMock(),
        HostHelloFrame(version="test", frame_protocol_version=1, name="startup-test", runners=[]),
        owner=None,
        registered_with_managed_token=True,
    )


def _stub_launch(
    env: _Env,
    monkeypatch: pytest.MonkeyPatch,
    *,
    error_code: str | None = None,
    error: str | None = None,
) -> AsyncMock:
    """Stand in for the host's spawn verdict; the real launch binds the runner first."""

    async def launch(conv: Any, *_: Any) -> _HostLaunchAttempt:
        runner_id = uuid4().hex
        env.conv_store.set_runner_id(conv.id, runner_id)
        return _HostLaunchAttempt(runner_id=runner_id, error_code=error_code, error=error)

    stub = AsyncMock(side_effect=launch)
    monkeypatch.setattr("omnigent.server.routes.sessions._launch_runner_on_host", stub)
    return stub


async def test_host_replica_starts_the_runner_its_launch_skipped(
    startup_env: _Env, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A launch that bound the host on another replica left no runner; the host's replica
    starts one, then clears the session's startup state."""
    env = startup_env
    session_id = await _create(env, initial_input=None)
    host_id = uuid4().hex
    env.conv_store.set_host_id(session_id, host_id, "/tmp/managed-workspace")
    connection = _connect_host(env, host_id)
    launch = _stub_launch(env, monkeypatch)
    startup = env.app.state.startup_inputs

    assert await startup._recover_session(env.app, session_id, connection) is True
    assert launch.await_count == 1
    assert await startup._recover_session(env.app, session_id, connection) is False
    assert launch.await_count == 1
    conv = env.conv_store.get_conversation(session_id)
    assert conv is not None and STARTUP_LABEL not in conv.labels
    assert env.conv_store.list_items(session_id).data == []


async def test_refused_recovery_launch_is_reported_once(
    startup_env: _Env, monkeypatch: pytest.MonkeyPatch
) -> None:
    env = startup_env
    session_id = await _create(env, initial_input=None)
    host_id = uuid4().hex
    env.conv_store.set_host_id(session_id, host_id, "/tmp/managed-workspace")
    connection = _connect_host(env, host_id)
    launch = _stub_launch(
        env,
        monkeypatch,
        error_code="harness_not_configured",
        error="harness is not configured on this host",
    )
    startup = env.app.state.startup_inputs

    await startup._recover_session(env.app, session_id, connection)
    await startup._recover_session(env.app, session_id, connection)
    assert launch.await_count == 1
    [error] = env.conv_store.list_items(session_id).data
    assert isinstance(error.data, ErrorData) and error.data.code == "startup_input_failed"
    assert "harness is not configured on this host" in error.data.message


async def test_finished_startup_skips_pending_input_reads(
    startup_env: _Env, monkeypatch: pytest.MonkeyPatch
) -> None:
    env = startup_env
    session_id = await _create(env, initial_input=None)
    host_id = uuid4().hex
    env.conv_store.set_host_id(session_id, host_id, "/tmp/managed-workspace")
    env.conv_store.set_runner_id(session_id, uuid4().hex)
    startup = env.app.state.startup_inputs
    assert (
        await startup._recover_session(env.app, session_id, _connect_host(env, host_id)) is False
    )
    reads = AsyncMock()
    monkeypatch.setattr(env.conv_store, "list_pending_inputs", reads)
    conv = env.conv_store.get_conversation(session_id)
    assert conv is not None
    assert not await startup.accepts(conv, env.app)
    reads.assert_not_called()


async def test_host_worker_starts_the_runner_once_the_launch_binds_its_host(
    startup_env: _Env, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The host connects before its launch binds a session; the worker keeps checking."""
    env = startup_env
    session_id = await _create(env, initial_input=None)
    host_id = uuid4().hex
    _connect_host(env, host_id)
    launch = _stub_launch(env, monkeypatch)
    startup = env.app.state.startup_inputs

    startup.host_changed(env.app, host_id)
    [(_, worker, _)] = startup._workers.values()
    try:
        await asyncio.sleep(0.5)
        assert launch.await_count == 0
        env.conv_store.set_host_id(session_id, host_id, "/tmp/managed-workspace")
        for _ in range(100):
            conv = env.conv_store.get_conversation(session_id)
            if conv is not None and STARTUP_LABEL not in conv.labels:
                break
            await asyncio.sleep(0.1)
        assert launch.await_count == 1
        assert conv is not None and STARTUP_LABEL not in conv.labels
        assert not worker.done()
    finally:
        worker.cancel()
        await asyncio.gather(worker, return_exceptions=True)


async def test_input_saved_while_startup_finishes_is_still_delivered(
    startup_env: _Env, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A follow-up accepted just before the label was cleared must not be stranded."""
    env = startup_env
    session_id = await _create(env, initial_input=None)
    host_id = uuid4().hex
    env.conv_store.set_host_id(session_id, host_id, "/tmp/managed-workspace")
    env.conv_store.set_runner_id(session_id, uuid4().hex)
    connection = _connect_host(env, host_id)
    startup = env.app.state.startup_inputs
    assert await startup._recover_session(env.app, session_id, connection) is False
    conv = env.conv_store.get_conversation(session_id)
    assert conv is not None and STARTUP_LABEL not in conv.labels

    saved = await startup.enqueue(
        session_id,
        SessionEventInput.model_validate(_INPUT),
        user_id=None,
        headers=Headers(),
        first=False,
    )
    conv = env.conv_store.get_conversation(session_id)
    assert conv is not None and conv.labels[STARTUP_LABEL] == "ready"
    delivered: list[str] = []

    async def deliver(_app: Any, _session_id: str, item: Any) -> None:
        delivered.append(item.id)

    monkeypatch.setattr(startup, "_deliver", deliver)
    env.conv_store.delete_label(session_id, STARTUP_LABEL)
    assert await startup._recover_session(env.app, session_id, connection) is True
    await asyncio.sleep(0)
    assert delivered == [saved.id]


async def test_failed_create_launch_is_visible_to_every_replica(
    startup_env: _Env,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    env = startup_env
    session_id = await _create(env)
    host_id = uuid4().hex
    env.conv_store.set_host_id(session_id, host_id, "/tmp/managed-workspace")
    startup = env.app.state.startup_inputs
    sandbox_status = Mock()
    monkeypatch.setattr("omnigent.server.routes.sessions._publish_sandbox_status", sandbox_status)
    await startup.record_launch_failure(session_id, "spend limit reached")
    sandbox_status.assert_called_once()
    assert sandbox_status.call_args.args[:2] == (session_id, "failed")
    conv = env.conv_store.get_conversation(session_id)
    assert conv is not None and conv.labels[STARTUP_LABEL] == "failed"
    # No sandbox is left to deliver the saved first input; say so in the transcript.
    [pending] = env.conv_store.list_pending_inputs(session_id)
    assert pending.status == "failed"
    [error] = env.conv_store.list_items(session_id).data
    assert isinstance(error.data, ErrorData) and "spend limit reached" in error.data.message
    # Another replica has no tracker entry for the launch.
    env.app.state.managed_launches = type(env.app.state.managed_launches)()
    assert not await startup.accepts(conv, env.app)
    assert (
        await startup._recover_session(env.app, session_id, _connect_host(env, host_id)) is False
    )


async def _session_count(env: _Env) -> int:
    response = await env.client.get("/v1/sessions")
    assert response.status_code == 200, response.text
    return len(response.json()["data"])


async def test_initial_files_without_initial_input_create_nothing(startup_env: _Env) -> None:
    env = startup_env
    agent = await create_test_agent(env.client)
    before = await _session_count(env)
    response = await env.client.post(
        "/v1/sessions",
        data={"metadata": json.dumps({"agent_id": agent["id"], "host_type": "managed"})},
        files=[("initial_files", ("context.txt", b"orphan attachment", "text/plain"))],
    )
    assert response.status_code == 400, response.text
    assert await _session_count(env) == before


async def test_failed_initial_upload_deletes_the_new_session(
    startup_env: _Env, db_uri: str
) -> None:
    env = startup_env
    agent = await create_test_agent(env.client)
    before = await _session_count(env)
    created: list[str] = []
    upload = env.app.state.initial_file_upload

    async def failing_upload(request: Any, session_id: str, file: Any) -> dict[str, Any]:
        created.append(session_id)
        await upload(request, session_id, file)
        raise RuntimeError("attachment storage is unavailable")

    env.app.state.initial_file_upload = failing_upload
    with pytest.raises(RuntimeError, match="attachment storage is unavailable"):
        await env.client.post(
            "/v1/sessions",
            data={
                "metadata": json.dumps(
                    {"agent_id": agent["id"], "host_type": "managed", "initial_input": _INPUT}
                )
            },
            files=[("initial_files", ("context.txt", b"never delivered", "text/plain"))],
        )
    assert await _session_count(env) == before
    [session_id] = created
    assert env.conv_store.get_conversation(session_id) is None
    assert SqlAlchemyFileStore(db_uri).list(session_id=session_id).data == []


async def test_crashed_create_launch_is_recorded_on_the_session(
    startup_env: _Env, monkeypatch: pytest.MonkeyPatch
) -> None:
    env = startup_env

    async def crash(**_: Any) -> None:
        raise RuntimeError("store unavailable")

    monkeypatch.setattr(routes_core, "_run_managed_launch", crash)
    session_id = await _create(env)
    # The failed label lands before its error item.
    for _ in range(50):
        conv = env.conv_store.get_conversation(session_id)
        items = env.conv_store.list_items(session_id).data
        if conv is not None and conv.labels.get(STARTUP_LABEL) == "failed" and items:
            break
        await asyncio.sleep(0.1)
    assert conv is not None and conv.labels.get(STARTUP_LABEL) == "failed"
    [error] = items
    assert isinstance(error.data, ErrorData) and "store unavailable" in error.data.message


async def test_launch_cancelled_at_shutdown_before_binding_fails_its_saved_input(
    startup_env: _Env,
) -> None:
    """A launch shutdown gives up on before it binds a host leaves no replica to deliver
    the saved first message, so the session reports that instead of waiting forever."""
    from omnigent.server.routes.sessions import cancel_managed_launch_tasks

    env = startup_env
    session_id = await _create(env)

    await asyncio.wait_for(cancel_managed_launch_tasks(drain_s=0.2), timeout=5)

    conv = env.conv_store.get_conversation(session_id)
    assert conv is not None and conv.labels[STARTUP_LABEL] == "failed"
    [pending] = env.conv_store.list_pending_inputs(session_id)
    assert pending.status == "failed"
    [error] = env.conv_store.list_items(session_id).data
    assert isinstance(error.data, ErrorData) and "shut down" in error.data.message


async def test_refused_input_does_not_hold_back_the_next_one(
    startup_env: _Env, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Policy denies A; B behind it is still delivered, and retrying A doesn't replay B."""
    env = startup_env
    session_id = await _create(env)
    host_id = uuid4().hex
    env.conv_store.set_host_id(session_id, host_id, "/tmp/managed-workspace")
    env.conv_store.set_runner_id(session_id, uuid4().hex)
    connection = _connect_host(env, host_id)
    startup = env.app.state.startup_inputs
    first = env.conv_store.list_pending_inputs(session_id)[0]
    follow_up = {
        "type": "message",
        "data": {"role": "user", "content": [{"type": "input_text", "text": "Second input"}]},
    }
    second = await startup.enqueue(
        session_id,
        SessionEventInput.model_validate(follow_up),
        user_id=None,
        headers=Headers(),
        first=False,
    )
    denied_texts = {_TEXT}

    async def evaluate(_request: Any, _session_id: str, _conv: Any, body: Any, *_: Any, **__: Any):
        text = body.data["content"][-1]["text"]
        return (
            {"verdict": "deny", "reason": "Blocked test input"} if text in denied_texts else None
        )

    monkeypatch.setattr(
        "omnigent.server.routes.sessions.routes_events._evaluate_input_policy", evaluate
    )
    forwarded: list[dict[str, Any]] = []
    runner = _stub_runner(monkeypatch, forwarded)

    def sent() -> list[str]:
        return [
            event["content"][-1]["text"] for event in forwarded if event.get("type") == "message"
        ]

    async def recover_until_idle() -> None:
        for _ in range(10):
            await startup._recover_session(env.app, session_id, connection)
            await asyncio.gather(*startup._deliveries.values(), return_exceptions=True)

    try:
        await recover_until_idle()
        assert sent() == ["Second input"]
        [refused] = env.conv_store.list_pending_inputs(session_id)
        assert refused.id == first.id and refused.status == "failed"
        assert second.id not in {
            item.id for item in env.conv_store.list_pending_inputs(session_id)
        }

        denied_texts.clear()
        assert await startup.retry(session_id)
        await recover_until_idle()
        assert sent() == ["Second input", _TEXT]
        assert env.conv_store.list_pending_inputs(session_id) == []
    finally:
        await runner.aclose()


async def test_native_receipt_wakes_the_host_worker(
    startup_env: _Env, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The transcript echo that replaces a submitted input frees the next one at once."""
    env = startup_env
    session_id = await _create(env, name=CODEX_NATIVE_CODING_AGENT.agent_name)
    entry = _bind(env, session_id)
    startup = env.app.state.startup_inputs

    async def dispatch(context: StartupInputContext, session_id: str, _: SessionEventInput):
        assert await context.claim(env.conv_store, session_id)
        return {"queued": True, "pending_id": "pending"}

    startup.dispatch = dispatch
    await startup._deliver(env.app, session_id, entry)
    assert env.conv_store.list_pending_inputs(session_id)[0].status == "incomplete"
    woken: list[str] = []
    monkeypatch.setattr(
        "omnigent.server.routes._sessions.orchestration.wake_startup_worker", woken.append
    )
    pending_inputs.reset_for_tests()
    await _simulate_transcript_forwarder_echo(env.client, session_id, _TEXT)
    assert env.conv_store.list_pending_inputs(session_id) == []
    conv = env.conv_store.get_conversation(session_id)
    assert conv is not None and woken == [conv.host_id]


async def test_waking_a_host_worker_sets_its_event(startup_env: _Env) -> None:
    env = startup_env
    host_id = uuid4().hex
    _connect_host(env, host_id)
    startup = env.app.state.startup_inputs
    startup.host_changed(env.app, host_id)
    [(_, worker, wake)] = startup._workers.values()
    try:
        wake.clear()
        wake_startup_worker(host_id)
        assert wake.is_set()
    finally:
        worker.cancel()
        await asyncio.gather(worker, return_exceptions=True)


async def test_idle_host_sweep_reads_once_and_wakes_for_a_new_input(
    startup_env: _Env, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Idle chats cost one indexed read per sweep; a saved input is recovered without the timer."""
    env = startup_env
    host_id = uuid4().hex
    for _ in range(40):
        idle_id = env.conv_store.create_conversation().id
        env.conv_store.set_host_id(idle_id, host_id, "/tmp/managed-workspace")
    session_id = env.conv_store.create_conversation().id
    env.conv_store.set_host_id(session_id, host_id, "/tmp/managed-workspace")
    env.conv_store.set_runner_id(session_id, uuid4().hex)
    _connect_host(env, host_id)
    startup = env.app.state.startup_inputs
    reads = Mock(wraps=env.conv_store.list_host_startup_work_ids)
    monkeypatch.setattr(env.conv_store, "list_host_startup_work_ids", reads)
    recovered: list[str] = []
    recover = startup._recover_session

    async def record(app: Any, recovered_id: str, connection: Any) -> bool:
        recovered.append(recovered_id)
        return await recover(app, recovered_id, connection)

    monkeypatch.setattr(startup, "_recover_session", record)
    monkeypatch.setattr(startup, "_deliver", AsyncMock(return_value=None))
    # Only a wakeup can trigger a second sweep within this test.
    monkeypatch.setattr(startup_inputs_module, "_SWEEP_MIN_DELAY_S", 30.0)

    startup.host_changed(env.app, host_id)
    [(_, worker, _)] = startup._workers.values()
    try:
        await poll_until_async(lambda: reads.call_count == 1, timeout_s=5)
        await asyncio.sleep(0.5)
        assert reads.call_count == 1 and recovered == []
        await startup.enqueue(
            session_id,
            SessionEventInput.model_validate(_INPUT),
            user_id=None,
            headers=Headers(),
            first=False,
        )
        startup.host_changed(env.app, host_id)
        await poll_until_async(lambda: recovered == [session_id], timeout_s=5)
        assert reads.call_count == 2
    finally:
        worker.cancel()
        await asyncio.gather(worker, return_exceptions=True)


@pytest.mark.parametrize("start_dispatch", [False, True])
async def test_shutdown_keeps_next_system_input_durable_without_spawning_replacement(
    startup_env: _Env,
    monkeypatch: pytest.MonkeyPatch,
    start_dispatch: bool,
) -> None:
    from omnigent.entities.communication import MessageCommunication

    env = startup_env
    session_id = await _create(env)
    first = _bind(env, session_id)
    service = ManagedStartupInputs(env.conv_store, env.app.state.host_registry)
    first = first.model_copy(
        update={
            "data": first.data.model_copy(
                update={
                    "communication": MessageCommunication(
                        kind="system",
                        message_id=first.id,
                        destination_conversation_id=session_id,
                    ),
                }
            )
        }
    )
    second = await service.enqueue(
        session_id,
        SessionEventInput.model_validate(_INPUT),
        user_id=None,
        headers=Headers(),
        first=False,
    )
    entered, calls = asyncio.Event(), []

    async def dispatch(context, _session_id, _event):
        calls.append(context.input_id)
        entered.set()
        await asyncio.Future()

    service.dispatch = dispatch
    try:
        service.schedule_delivery(env.app, session_id, first)
        if start_dispatch:
            await asyncio.wait_for(entered.wait(), 5)
        # Simulate the head advancing only after the first delivery starts.
        monkeypatch.setattr(env.conv_store, "list_pending_inputs", lambda _session_id: [second])
        await asyncio.wait_for(service.shutdown(), 5)
        assert not service._deliveries
        assert calls == ([first.id] if start_dispatch else [])
        assert env.conv_store.get_item(session_id, second.id).status == "in_progress"
        service.schedule_delivery(env.app, session_id, second)
        service.host_changed(env.app, "closed-host")
        await service._deliver(env.app, session_id, second)
        assert not service._deliveries and not service._workers
        assert calls == ([first.id] if start_dispatch else [])
    finally:
        service.dispatch = None
        await service.shutdown()
