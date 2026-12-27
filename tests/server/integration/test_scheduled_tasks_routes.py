# Modified for Triune.
"""Integration tests for the scheduled-tasks CRUD routes.

Uses a real ``SqlAlchemyScheduledTaskStore`` + ``SqlAlchemyPermissionStore`` so
the full request → store → response pipeline is exercised, including RRULE
validation (400s) and live-scheduler sync on every mutation.
"""

from __future__ import annotations

import os
from collections.abc import AsyncIterator
from pathlib import Path
from unittest.mock import AsyncMock

import httpx
import pytest
import pytest_asyncio
from fastapi import FastAPI

from omnigent.db.utils import builtin_agent_id
from omnigent.native.native_coding_agents import CLAUDE_NATIVE_AGENT_NAME
from omnigent.runtime.agent_cache import AgentCache
from omnigent.server.app import create_app
from omnigent.server.feature_flags import resolve_feature_flags
from omnigent.server.routes import scheduled_tasks as scheduled_tasks_routes
from omnigent.server.scheduled.dispatch_scheduler import (
    PersistentTaskScheduler,
    ScheduledTaskDispatchHooks,
)
from omnigent.stores.agent_store.sqlalchemy_store import SqlAlchemyAgentStore
from omnigent.stores.artifact_store.local import LocalArtifactStore
from omnigent.stores.conversation_store.sqlalchemy_store import SqlAlchemyConversationStore
from omnigent.stores.file_store.sqlalchemy_store import SqlAlchemyFileStore
from omnigent.stores.permission_store.sqlalchemy_store import SqlAlchemyPermissionStore
from omnigent.stores.scheduled_task_store.sqlalchemy_store import (
    SqlAlchemyScheduledTaskStore,
)
from tests.server.conftest import ControllableMockClient

pytestmark = [pytest.mark.asyncio, pytest.mark.usefixtures("frozen_recurrence_clock")]


@pytest.fixture(autouse=True)
def _stub_host_workspace_validation(monkeypatch: pytest.MonkeyPatch) -> None:
    async def _validate_workspace(**kwargs: object) -> str:
        workspace = kwargs["workspace"]
        if not isinstance(workspace, str) or not workspace.startswith("/"):
            from omnigent.errors import ErrorCode, OmnigentError

            raise OmnigentError(
                "workspace must be an absolute path starting with /",
                code=ErrorCode.INVALID_INPUT,
            )
        return workspace

    monkeypatch.setattr(
        scheduled_tasks_routes,
        "validate_existing_host_workspace",
        _validate_workspace,
    )


@pytest.fixture()
def auth_app(
    runtime_init: None, db_uri: str, tmp_path: Path, request: pytest.FixtureRequest
) -> FastAPI:
    from omnigent.server.auth import UnifiedAuthProvider
    from omnigent.stores.host_store import HostStore

    persistent = getattr(request, "param", False)
    artifact_store = LocalArtifactStore(str(tmp_path / "artifacts"))
    app = create_app(
        agent_store=SqlAlchemyAgentStore(db_uri),
        file_store=SqlAlchemyFileStore(db_uri),
        conversation_store=SqlAlchemyConversationStore(db_uri),
        artifact_store=artifact_store,
        agent_cache=AgentCache(artifact_store=artifact_store, cache_dir=tmp_path / "cache"),
        permission_store=SqlAlchemyPermissionStore(db_uri),
        scheduled_task_store=SqlAlchemyScheduledTaskStore(db_uri),
        # A real host store so pinned-host create authorization (existence +
        # ownership) resolves against actual host rows. Without it,
        # ``app.state.host_store`` is None and the route skips the check.
        host_store=HostStore(db_uri),
        auth_provider=UnifiedAuthProvider(source="header"),
        feature_flags=resolve_feature_flags(
            {"OMNIGENT_FEATURES": "automations_v2" if persistent else "-automations_v2"}
        ),
        server_config={"scheduled_task_scheduler": {"startup_retry_seconds": 0.01}},
        scheduled_task_dispatch=(
            ScheduledTaskDispatchHooks(AsyncMock(), AsyncMock(return_value=None))
            if persistent is True
            else None
        ),
    )
    _make_user(db_uri)
    _register_host(app, "4b653f6031f35d168cc0b37caa1306d1", "alice@example.com")
    return app


def _register_host(app: FastAPI, host_id: str, owner: str) -> None:
    """Persist a host owned by ``owner`` so the pinned-host owner check resolves.

    A local store row is all the create-time authorization needs — it never
    contacts the host (no ``host.stat`` / workspace RPC in the no-workspace
    path), so the host does not need to be online in the registry.
    """
    app.state.host_store.upsert_on_connect(host_id, f"{owner}-laptop", owner)


@pytest_asyncio.fixture()
async def auth_client(
    auth_app: FastAPI,
    mock_llm: ControllableMockClient,
    tmp_path: Path,
) -> AsyncIterator[httpx.AsyncClient]:
    from omnigent.runtime import set_harness_process_manager
    from omnigent.runtime.harnesses.process_manager import HarnessProcessManager

    pm = HarnessProcessManager(tmp_parent=tmp_path / "harness_pm")
    await pm.start()
    set_harness_process_manager(pm)

    # Enter the lifespan so app.state.scheduled_task_scheduler exists and the
    # routes can sync to it.
    async with auth_app.router.lifespan_context(auth_app):
        transport = httpx.ASGITransport(app=auth_app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as c:
            yield c

    mock_llm.release_all()
    set_harness_process_manager(None)
    await pm.shutdown()


def _headers(email: str = "alice@example.com") -> dict[str, str]:
    return {"X-Forwarded-Email": email}


def _make_user(db_uri: str, email: str = "alice@example.com") -> None:
    SqlAlchemyPermissionStore(db_uri).ensure_user(email, is_admin=False)


_VALID_RRULE = "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=9;BYMINUTE=0"


def _create_body(**overrides: object) -> dict[str, object]:
    body: dict[str, object] = {
        "name": "nightly triage",
        "prompt": "triage the queue",
        "rrule": _VALID_RRULE,
        "agent_id": builtin_agent_id(CLAUDE_NATIVE_AGENT_NAME),
        "timezone": "America/Los_Angeles",
        "workspace": "/repo",
        "host_id": "4b653f6031f35d168cc0b37caa1306d1",
    }
    body.update(overrides)
    return body


def _approval(response: httpx.Response) -> dict[str, object]:
    assert response.status_code == 409, response.text
    error = response.json()["error"]
    assert error["code"] == "permission_confirmation_required"
    return {
        "confirm_broader_permissions": True,
        "permission_revision": error["review"]["revision"],
    }


async def _create_reviewed(client: httpx.AsyncClient, **overrides: object) -> httpx.Response:
    payload = _create_body(**overrides)
    tasks = "/v1/scheduled-tasks"
    review = await client.post(tasks, json=payload, headers=_headers())
    return await client.post(tasks, json={**payload, **_approval(review)}, headers=_headers())


async def test_create_rejects_stale_inherited_permissions_and_account(
    auth_client: httpx.AsyncClient, auth_app: FastAPI
) -> None:
    from omnigent.stores.harness_identity_store import Profile

    tasks = "/v1/scheduled-tasks"
    payload = _create_body()
    profile = Profile(host_id=str(payload["host_id"]), account_id="b" * 32)
    identity = auth_app.state.host_store.harness_identities.link(
        "alice@example.com", 0, "claude-native", profile, identity_id=None, name="Work"
    ).identities[0]

    async def change_defaults(**defaults: str) -> None:
        changed = await auth_client.put(
            "/v1/execution-defaults",
            json={
                "agent_id": payload["agent_id"],
                "defaults": defaults,
                "confirm_broader_permissions": True,
            },
            headers=_headers(),
        )
        assert changed.status_code == 200, changed.text

    async def submit(**approval: object) -> httpx.Response:
        return await auth_client.post(tasks, json={**payload, **approval}, headers=_headers())

    await change_defaults(approval="acceptEdits")
    first = await submit()
    # A second tab widens the agent while the first tab is reviewing edits.
    await change_defaults(approval="bypassPermissions")
    legacy = await submit(confirm_broader_permissions=True)
    assert legacy.status_code == 409, legacy.text
    assert first.json()["error"]["review"]["approval"] == "acceptEdits"
    second = await submit(**_approval(first))
    assert _approval(second) == _approval(legacy) != _approval(first)
    assert second.json()["error"]["review"]["approval"] == "bypassPermissions"
    await change_defaults(approval="bypassPermissions", account=identity.id)
    third = await submit(**_approval(second))
    assert _approval(third) != _approval(second)
    assert third.json()["error"]["review"]["account"] == "Work"
    for private in (payload["prompt"], identity.id, profile.account_id, "alice@example.com"):
        assert str(private) not in third.text
    unconfirmed = await submit(permission_revision=_approval(third)["permission_revision"])
    assert _approval(unconfirmed) == _approval(third)
    assert (await auth_client.get(tasks, headers=_headers())).json()["scheduled_tasks"] == []
    saved = await submit(**_approval(third))
    assert saved.status_code == 200, saved.text
    assert "permission_revision" not in saved.json()


async def test_shared_agent_review_binds_the_copy_only_after_acceptance(
    auth_client: httpx.AsyncClient, db_uri: str
) -> None:
    from omnigent.server.auth import LEVEL_READ
    from omnigent.server.execution_defaults import TaskSettings
    from tests.server.helpers import create_test_agent

    _make_user(db_uri, "bob@example.com")
    shared = await create_test_agent(
        auth_client,
        user="bob@example.com",
        executor={"type": "omnigent", "config": {"harness": "claude-native"}},
        include_llm=False,
    )
    SqlAlchemyPermissionStore(db_uri).grant("alice@example.com", shared["_session_id"], LEVEL_READ)
    created = await _create_reviewed(
        auth_client, agent_id=shared["id"], execution_overrides={"approval": "acceptEdits"}
    )
    assert created.status_code == 200, created.text
    body = created.json()
    assert body["agent_id"] != shared["id"] == body["source_agent_id"]
    copy = SqlAlchemyAgentStore(db_uri).get(body["agent_id"])
    task = SqlAlchemyScheduledTaskStore(db_uri).get(body["id"])
    assert task and task.execution_settings and copy
    reviewed = TaskSettings.model_validate_json(task.execution_settings).reviewed
    assert reviewed[0] == copy.id and reviewed[-2] == copy.bundle_location
    assert copy.bundle_location not in created.text
    unchanged = await auth_client.patch(
        f"/v1/scheduled-tasks/{task.id}",
        json={"execution_overrides": body["execution_overrides"]},
        headers=_headers(),
    )
    assert unchanged.status_code == 200, unchanged.text


async def test_personal_execution_defaults_and_task_inheritance(
    auth_client: httpx.AsyncClient, db_uri: str
) -> None:
    agent = builtin_agent_id(CLAUDE_NATIVE_AGENT_NAME)
    endpoint = "/v1/execution-defaults"
    general = {"defaults": {"harness": {"last_used": True}}}
    saved = await auth_client.put(endpoint, json=general, headers=_headers())
    assert saved.status_code == 200, saved.text
    settings = {"agent_id": agent, "defaults": {"model": "sonnet", "approval": "acceptEdits"}}
    denied = await auth_client.put(endpoint, json=settings, headers=_headers())
    assert denied.status_code == 409, denied.text
    assert denied.json()["error"]["code"] == "permission_confirmation_required"
    saved = await auth_client.put(
        endpoint, json={**settings, "confirm_broader_permissions": True}, headers=_headers()
    )
    assert saved.json() == {
        "new_chats": general["defaults"],
        "agents": {agent: settings["defaults"]},
    }
    _make_user(db_uri, "bob@example.com")
    other = await auth_client.get(endpoint, headers=_headers("bob@example.com"))
    assert other.json() == {"new_chats": {}, "agents": {}}
    tasks = "/v1/scheduled-tasks"
    payload = _create_body(execution_overrides={"effort": "high", "account": None})
    blocked = await auth_client.post(tasks, json=payload, headers=_headers())
    assert blocked.status_code == 409, blocked.text
    created = await auth_client.post(
        tasks, json={**payload, **_approval(blocked)}, headers=_headers()
    )
    assert created.status_code == 200, created.text
    path = f"{tasks}/{created.json()['id']}"
    task = (await auth_client.get(path, headers=_headers())).json()
    assert task["execution_overrides"] == payload["execution_overrides"]
    assert task["model_override"] is None
    assert task["reasoning_effort"] == "high"
    patched = await auth_client.patch(path, json={"execution_overrides": {}}, headers=_headers())
    assert patched.json()["execution_overrides"] == {}
    assert patched.json()["reasoning_effort"] is None


async def test_defaults_reject_what_could_not_launch(
    auth_client: httpx.AsyncClient, auth_app: FastAPI, db_uri: str
) -> None:
    from omnigent.stores.harness_identity_store import Profile

    agent = builtin_agent_id(CLAUDE_NATIVE_AGENT_NAME)
    _make_user(db_uri, "bob@example.com")
    identities = auth_app.state.host_store.harness_identities
    linked = identities.link(
        "alice@example.com",
        0,
        "claude-native",
        Profile(host_id="4b653f6031f35d168cc0b37caa1306d1", account_id="b" * 32),
        identity_id=None,
        name="Work",
    )
    account = linked.identities[0].id
    endpoint = "/v1/execution-defaults"
    mine = {"agent_id": agent, "defaults": {"account": account}}
    # An account belongs to one person, so another user cannot adopt its ID.
    foreign = await auth_client.put(endpoint, json=mine, headers=_headers("bob@example.com"))
    assert foreign.status_code == 400, foreign.text
    for body, status in [
        ({"defaults": {"model": "opus"}}, 400),
        ({"defaults": {"approval": "plan"}}, 400),
        ({"defaults": {"harness": "unknown"}}, 400),
        ({"agent_id": agent, "defaults": {"approval": "read-only"}}, 400),
        ({"agent_id": agent, "defaults": {"harness": "codex-native"}}, 400),
        ({"agent_id": agent, "defaults": {"model": {"last_used": True}}}, 400),
        ({"agent_id": "f" * 32, "defaults": {"model": "opus"}}, 404),
        ({"agent_id": agent, "defaults": {"surprise": 1}}, 422),
        ({"defaults": {}, "confirm_broader_permissions": "yes"}, 422),
    ]:
        denied = await auth_client.put(endpoint, json=body, headers=_headers())
        assert denied.status_code == status, (body, denied.text)
    unchanged = await auth_client.get(endpoint, headers=_headers())
    assert unchanged.json() == {"new_chats": {}, "agents": {}}
    saved = await auth_client.put(endpoint, json=mine, headers=_headers())
    assert saved.json()["agents"] == {agent: {"account": account}}
    cleared = await auth_client.put(
        endpoint, json={"agent_id": agent, "defaults": {}}, headers=_headers()
    )
    assert cleared.json()["agents"] == {}


async def test_widening_an_agent_default_needs_consent_again_on_its_tasks(
    auth_client: httpx.AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from omnigent.server.routes import _session_create_validation as validation

    monkeypatch.setattr(
        validation,
        "validate_existing_host_workspace",
        scheduled_tasks_routes.validate_existing_host_workspace,
    )
    agent = builtin_agent_id(CLAUDE_NATIVE_AGENT_NAME)
    created = await auth_client.post(
        "/v1/scheduled-tasks", json=_create_body(), headers=_headers()
    )
    assert created.status_code == 200, created.text
    path = f"/v1/scheduled-tasks/{created.json()['id']}"
    widened = await auth_client.put(
        "/v1/execution-defaults",
        json={
            "agent_id": agent,
            "defaults": {"approval": "bypassPermissions"},
            "confirm_broader_permissions": True,
        },
        headers=_headers(),
    )
    assert widened.status_code == 200, widened.text
    # Renaming launches nothing new. Moving the work does.
    renamed = await auth_client.patch(path, json={"name": "renamed"}, headers=_headers())
    assert renamed.status_code == 200, renamed.text
    edited = await auth_client.patch(path, json={"prompt": "new prompt"}, headers=_headers())
    assert edited.status_code == 409, edited.text
    assert edited.json()["error"]["review"]["approval"] == "bypassPermissions"
    move = {"workspace": "/other"}
    denied = await auth_client.patch(path, json=move, headers=_headers())
    assert denied.status_code == 409, denied.text
    assert (await auth_client.get(path, headers=_headers())).json()["workspace"] == "/repo"
    narrowed = await auth_client.patch(
        path, json={**move, "execution_overrides": {"approval": "plan"}}, headers=_headers()
    )
    assert narrowed.status_code == 200, narrowed.text
    inherit = {"execution_overrides": {}}
    denied = await auth_client.patch(path, json=inherit, headers=_headers())
    assert denied.json()["error"]["code"] == "permission_confirmation_required"
    confirmed = await auth_client.patch(
        path, json={**inherit, **_approval(denied)}, headers=_headers()
    )
    assert confirmed.status_code == 200, confirmed.text
    assert confirmed.json()["execution_overrides"] == {}

    # Each extra directory also extends the scope of unattended edits.
    roots = {"additional_workspace_roots": ["/shared"]}
    blocked = await auth_client.patch(path, json=roots, headers=_headers())
    assert blocked.status_code == 409, blocked.text
    assert blocked.json()["error"]["code"] == "permission_confirmation_required"
    assert (await auth_client.get(path, headers=_headers())).json()[
        "additional_workspace_roots"
    ] == []
    approved = await auth_client.patch(
        path, json={**roots, **_approval(blocked)}, headers=_headers()
    )
    assert approved.status_code == 200, approved.text
    unchanged = await auth_client.patch(path, json=inherit, headers=_headers())
    assert unchanged.status_code == 200, unchanged.text
    moved = await auth_client.patch(
        path, json={"additional_workspace_roots": ["/elsewhere"]}, headers=_headers()
    )
    assert moved.status_code == 409, moved.text


async def test_reapproval_requires_the_latest_saved_directories(
    auth_client: httpx.AsyncClient, db_uri: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    from omnigent.server.execution_defaults import TaskSettings
    from omnigent.server.routes import _session_create_validation as validation

    monkeypatch.setattr(
        validation,
        "validate_existing_host_workspace",
        scheduled_tasks_routes.validate_existing_host_workspace,
    )

    agent = builtin_agent_id(CLAUDE_NATIVE_AGENT_NAME)
    created = await auth_client.post(
        "/v1/scheduled-tasks", json=_create_body(), headers=_headers()
    )
    task_id = created.json()["id"]
    store = SqlAlchemyScheduledTaskStore(db_uri)

    def accepted_mode() -> str | None:
        task = store.get(task_id)
        assert task is not None and task.execution_settings is not None
        return TaskSettings.model_validate_json(task.execution_settings).reviewed[-1]

    widened = await auth_client.put(
        "/v1/execution-defaults",
        json={
            "agent_id": agent,
            "defaults": {"approval": "acceptEdits"},
            "confirm_broader_permissions": True,
        },
        headers=_headers(),
    )
    assert widened.status_code == 200, widened.text
    assert accepted_mode() is None
    path = f"/v1/scheduled-tasks/{task_id}"
    pending = await auth_client.patch(
        path, json={"confirm_broader_permissions": True}, headers=_headers()
    )
    # A different editor pins a restricted mode and adds a directory.
    changed = await auth_client.patch(
        path,
        json={
            "execution_overrides": {"approval": "plan"},
            "additional_workspace_roots": ["/shared"],
        },
        headers=_headers(),
    )
    assert changed.status_code == 200, changed.text
    inherit = {"execution_overrides": {}}
    stale = await auth_client.patch(
        path, json={**inherit, **_approval(pending)}, headers=_headers()
    )
    assert _approval(stale) != _approval(pending)
    assert stale.json()["error"]["review"]["additional_workspace_roots"] == ["/shared"]
    assert accepted_mode() == "plan"
    confirmed = await auth_client.patch(
        path, json={**inherit, **_approval(stale)}, headers=_headers()
    )
    assert confirmed.status_code == 200, confirmed.text
    assert confirmed.json()["execution_overrides"] == {}
    assert accepted_mode() == "acceptEdits"


async def test_builtin_agent_cannot_run_on_another_harness(
    auth_client: httpx.AsyncClient,
) -> None:
    body = _create_body(execution_overrides={"harness": "codex-native"})
    denied = await auth_client.post("/v1/scheduled-tasks", json=body, headers=_headers())
    assert denied.status_code == 400, denied.text
    assert "always runs on claude-native" in denied.text
    same = _create_body(execution_overrides={"harness": "claude-native"})
    created = await auth_client.post("/v1/scheduled-tasks", json=same, headers=_headers())
    assert created.status_code == 200, created.text


async def test_task_saved_before_consent_can_be_edited(
    auth_client: httpx.AsyncClient, db_uri: str
) -> None:
    agent = builtin_agent_id(CLAUDE_NATIVE_AGENT_NAME)
    row = SqlAlchemyScheduledTaskStore(db_uri).create(
        scheduled_task_id="e" * 32,
        name="old",
        prompt="work",
        rrule=_VALID_RRULE,
        user_id="alice@example.com",
        agent_id=agent,
        timezone="UTC",
        permission_mode="acceptEdits",
        workspace="/repo",
        host_id="4b653f6031f35d168cc0b37caa1306d1",
    )
    path = f"/v1/scheduled-tasks/{row.id}"
    current = (await auth_client.get(path, headers=_headers())).json()
    assert current["execution_overrides"] == {"approval": "acceptEdits"}
    same = await auth_client.patch(path, json={"model_override": "opus"}, headers=_headers())
    assert same.status_code == 200, same.text
    assert same.json()["execution_overrides"] == {"approval": "acceptEdits", "model": "opus"}
    wider = {"permission_mode": "bypassPermissions"}
    denied = await auth_client.patch(path, json=wider, headers=_headers())
    assert denied.status_code == 409, denied.text


@pytest.mark.parametrize("operation", ["create", "update"])
async def test_schedule_validation_keeps_requests_responsive(
    auth_client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch, operation: str
) -> None:
    import asyncio
    import threading

    url = "/v1/scheduled-tasks"
    method = "POST"
    body = _create_body(rrule="FREQ=DAILY")
    if operation == "update":
        created = await auth_client.post(url, json=body, headers=_headers())
        assert created.status_code == 200, created.text
        url += "/" + created.json()["id"]
        method = "PATCH"
        body = {"rrule": "FREQ=WEEKLY"}

    entered = threading.Event()
    release = threading.Event()

    def recurrence_clock() -> float:
        # Hold the clock boundary to check concurrent HTTP service, then expire
        # the real iterator's deadline without an expensive recurrence.
        if not entered.is_set():
            entered.set()
            assert release.wait(5), "recurrence validation blocked the event loop"
            return 0
        return 1

    monkeypatch.setattr("omnigent.server.scheduled._bounded_rrule.monotonic", recurrence_clock)
    pending = asyncio.create_task(auth_client.request(method, url, json=body, headers=_headers()))
    try:
        assert await asyncio.to_thread(entered.wait, 2)
        response = await asyncio.wait_for(
            auth_client.get("/v1/scheduled-tasks", headers=_headers()), timeout=2
        )
        assert response.status_code == 200, response.text
        assert not pending.done()
    finally:
        release.set()
        result = await pending
    assert result.status_code == 400, result.text
    assert "time limit" in result.text


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-e4fe0e387e588d"
)
async def test_create_lists_and_gets(auth_client: httpx.AsyncClient, db_uri: str) -> None:
    _make_user(db_uri)
    resp = await auth_client.post("/v1/scheduled-tasks", json=_create_body(), headers=_headers())
    assert resp.status_code == 200, resp.text
    created = resp.json()
    assert created["name"] == "nightly triage"
    assert created["rrule"] == _VALID_RRULE
    assert created["owner_user_id"] == "alice@example.com"
    assert created["workspace"] == "/repo"
    assert created["host_id"] == "4b653f6031f35d168cc0b37caa1306d1"
    assert "base_branch" not in created
    # execution_target is now surfaced (defaults to connected_host); base_branch
    # stays an internal legacy column.
    assert created["execution_target"] == "connected_host"
    task_id = created["id"]

    listed = await auth_client.get("/v1/scheduled-tasks", headers=_headers())
    assert listed.status_code == 200
    ids = [t["id"] for t in listed.json()["scheduled_tasks"]]
    assert task_id in ids

    got = await auth_client.get(f"/v1/scheduled-tasks/{task_id}", headers=_headers())
    assert got.status_code == 200
    assert got.json()["id"] == task_id


@pytest.mark.parametrize("auth_app", ["builtin"], indirect=True)
async def test_durable_manual_handoff_and_recovery(auth_client, auth_app, db_uri, monkeypatch):
    import asyncio

    from omnigent.server.routes import _session_create_validation as validation
    from omnigent.server.scheduled import fire
    from omnigent.server.startup_inputs import initial_input_id

    monkeypatch.setattr(
        fire,
        "validate_existing_host_workspace",
        scheduled_tasks_routes.validate_existing_host_workspace,
    )
    monkeypatch.setattr(
        validation,
        "validate_existing_host_workspace",
        scheduled_tasks_routes.validate_existing_host_workspace,
    )
    monkeypatch.setattr(auth_app.state.host_registry, "get", lambda host_id: object())
    scheduler = auth_app.state.scheduled_task_scheduler
    store = SqlAlchemyScheduledTaskStore(db_uri)
    conversations = SqlAlchemyConversationStore(db_uri)
    created = await auth_client.post(
        "/v1/scheduled-tasks",
        headers=_headers(),
        json=_create_body(catch_up_seconds=3600, additional_workspace_roots=["/shared"]),
    )
    assert created.status_code == 200, created.text
    task = store.get(created.json()["id"])
    url = f"/v1/scheduled-tasks/{task.id}/run"
    headers = {**_headers(), "Idempotency-Key": "once"}
    assert (await auth_client.post(url, headers=headers)).status_code == 202
    await asyncio.gather(*list(scheduler._startups.values()))
    assert (await auth_client.post(url, headers=headers)).status_code == 202
    assert (await auth_client.post(url, headers=_headers())).status_code == 409
    [run], _ = store.list_runs(task.id)
    assert run.status == "running", run
    assert store.get(task.id).next_run_at == task.next_run_at
    assert task.catch_up_seconds == 3600
    conv = conversations.get_conversation(run.conversation_id)
    assert conv.host_id == task.host_id
    assert conv.terminal_launch_args[-2:] == ["--add-dir", "/shared"]
    assert [item.id for item in conversations.list_pending_inputs(conv.id)] == [
        initial_input_id(conv.id)
    ]
    assert await scheduler._on_expired(run) == "running"
    assert await scheduler._on_expired(run) == "running"
    assert len(conversations.list_pending_inputs(conv.id)) == 1


@pytest.mark.parametrize("auth_app", ["builtin"], indirect=True)
async def test_automation_requires_current_owner_account_and_grant(
    auth_client, auth_app, db_uri, monkeypatch
):
    import asyncio
    from types import SimpleNamespace

    from omnigent.host.frames import CAP_MCP_REGISTRY
    from omnigent.mcp_selection import MCP_SELECTION_PREFIX
    from omnigent.server.mcp_access import account_access, automation_grant
    from omnigent.server.mcp_registry import McpRegistry, McpRegistryConfig
    from omnigent.server.routes.connections_base import ConnectionError
    from omnigent.server.scheduled import fire
    from omnigent.stores.credential_store.sqlalchemy_store import CredentialStore
    from tests.server.test_credential_store import _FakeCipher
    from tests.server.test_mcp_registry import service

    owner = "alice@example.com"
    credentials = CredentialStore(db_uri, _FakeCipher())
    entry = service()
    registry = McpRegistry(McpRegistryConfig(services=[entry]), credentials)
    auth_app.state.mcp_registry = registry
    host = SimpleNamespace(hello=SimpleNamespace(capabilities=[CAP_MCP_REGISTRY]))
    monkeypatch.setattr(auth_app.state.host_registry, "get", lambda host_id: host)
    monkeypatch.setattr(
        fire,
        "validate_existing_host_workspace",
        scheduled_tasks_routes.validate_existing_host_workspace,
    )
    metadata = {"grant_id": "1" * 32, "access": {"tools": ["read_ticket"]}}
    credentials.upsert(
        owner, entry.provider, secret={"access_token": "synthetic-private"}, metadata=metadata
    )
    selected = {entry.id: automation_grant(entry, owner, metadata)}
    for wrong in ("0" * 64, automation_grant(entry, "someone-else", metadata)):
        denied = await auth_client.post(
            "/v1/scheduled-tasks",
            headers=_headers(),
            json=_create_body(mcp_accounts={entry.id: wrong}),
        )
        assert denied.status_code == 403
    created = await auth_client.post(
        "/v1/scheduled-tasks", headers=_headers(), json=_create_body(mcp_accounts=selected)
    )
    assert created.status_code == 200, created.text
    assert created.json()["mcp_accounts"] == selected
    task_id = created.json()["id"]
    store = SqlAlchemyScheduledTaskStore(db_uri)
    task = store.get(task_id)
    assert "synthetic-private" not in task.delegation_ref
    assert metadata["grant_id"] not in task.delegation_ref
    scheduler = auth_app.state.scheduled_task_scheduler
    path = f"/v1/scheduled-tasks/{task_id}"

    async def launch():
        assert (await auth_client.post(f"{path}/run", headers=_headers())).status_code == 202
        await asyncio.gather(*list(scheduler._startups.values()))

    await launch()
    [run], _ = store.list_runs(task_id)
    assert run.status == "running", run
    conv = SqlAlchemyConversationStore(db_uri).get_conversation(run.conversation_id)
    assert conv.labels[MCP_SELECTION_PREFIX + entry.id] == "1"
    assert "synthetic-private" not in str(conv.labels)
    from dataclasses import replace

    from omnigent.server.mcp_access import SCHEDULED_GRANT_PREFIX

    unbound = dict(conv.labels)
    del unbound[SCHEDULED_GRANT_PREFIX + entry.id]
    with pytest.raises(ConnectionError):
        await account_access(registry, entry, owner, replace(conv, labels=unbound))
    store.update_run(run.id, status="succeeded", finished_at=run.fired_at + 1)
    credentials.upsert(
        owner,
        entry.provider,
        secret={"access_token": "replacement"},
        metadata=metadata | {"grant_id": "2" * 32},
    )
    with pytest.raises(ConnectionError):
        await account_access(registry, entry, owner, conv)
    await launch()
    runs, _ = store.list_runs(task_id)
    [rejected] = [row for row in runs if row.status == "failed"]
    assert rejected.error_code == "connector_access_unavailable"
    assert rejected.conversation_id is None
    cleared = await auth_client.patch(path, headers=_headers(), json={"mcp_accounts": {}})
    assert cleared.status_code == 200 and store.get(task_id).delegation_ref is None
    store.update(task_id, delegation_ref="future:v2:unknown")
    assert (
        await auth_client.patch(path, headers=_headers(), json={"mcp_accounts": {}})
    ).status_code == 409
    await launch()
    assert any(r.error_code == "unsupported_delegation" for r in store.list_runs(task_id)[0])


async def test_create_no_workspace_task_persists_null_host_and_workspace(
    auth_client: httpx.AsyncClient, db_uri: str
) -> None:
    """A task that does no code work omits workspace + host_id; the row persists
    both as null and the connected-host workspace validation is skipped."""
    _make_user(db_uri)
    body = _create_body()
    del body["workspace"]
    del body["host_id"]
    resp = await auth_client.post("/v1/scheduled-tasks", json=body, headers=_headers())
    assert resp.status_code == 200, resp.text
    created = resp.json()
    assert created["workspace"] is None
    assert created["host_id"] is None
    task_id = created["id"]

    # The null binding survives a round-trip read.
    got = await auth_client.get(f"/v1/scheduled-tasks/{task_id}", headers=_headers())
    assert got.status_code == 200
    assert got.json()["workspace"] is None
    assert got.json()["host_id"] is None


async def test_create_rejects_workspace_without_host(
    auth_client: httpx.AsyncClient, db_uri: str
) -> None:
    """A workspace with no host is a broken binding, not a no-workspace task."""
    _make_user(db_uri)
    body = _create_body()
    del body["host_id"]
    resp = await auth_client.post("/v1/scheduled-tasks", json=body, headers=_headers())
    assert resp.status_code == 400, resp.text


async def test_create_managed_sandbox_rejects_pinned_host(
    auth_client: httpx.AsyncClient, db_uri: str
) -> None:
    """A managed_sandbox task runs in a fresh sandbox; a pinned host/workspace is a 422."""
    _make_user(db_uri)
    # _create_body pins host_id + workspace by default — invalid with a sandbox.
    body = _create_body(execution_target="managed_sandbox")
    resp = await auth_client.post("/v1/scheduled-tasks", json=body, headers=_headers())
    assert resp.status_code == 422, resp.text


async def test_create_managed_sandbox_requires_configured_sandboxes(
    auth_client: httpx.AsyncClient, db_uri: str
) -> None:
    """managed_sandbox is rejected (400) when the server has no sandbox config."""
    _make_user(db_uri)
    body = _create_body(execution_target="managed_sandbox")
    del body["host_id"]
    del body["workspace"]
    resp = await auth_client.post("/v1/scheduled-tasks", json=body, headers=_headers())
    assert resp.status_code == 400, resp.text


async def test_patch_execution_target_roundtrip_clears_host_and_workspace(
    auth_app: FastAPI, auth_client: httpx.AsyncClient, db_uri: str
) -> None:
    """A pinned task can switch to managed_sandbox and back without a 400.

    Regression for the round-trip bug: switching to managed_sandbox must clear
    BOTH host_id and workspace (via the store's explicit-null), otherwise a
    retained workspace makes the switch back to connected_host fail validation
    with "host_id required when workspace is set".
    """
    _make_user(db_uri)

    # Configure managed sandboxes so the managed switch is accepted (the default
    # test app has none). Validation only reads managed_launch_supported.
    class _Cfg:
        managed_launch_supported = True

    auth_app.state.sandbox_config = _Cfg()
    try:
        created = (
            await auth_client.post("/v1/scheduled-tasks", json=_create_body(), headers=_headers())
        ).json()
        tid = created["id"]
        assert created["host_id"] is not None and created["workspace"] is not None

        to_managed = await auth_client.patch(
            f"/v1/scheduled-tasks/{tid}",
            json={"execution_target": "managed_sandbox"},
            headers=_headers(),
        )
        assert to_managed.status_code == 200, to_managed.text
        b = to_managed.json()
        assert b["execution_target"] == "managed_sandbox"
        assert b["host_id"] is None and b["workspace"] is None

        back = await auth_client.patch(
            f"/v1/scheduled-tasks/{tid}",
            json={"execution_target": "connected_host"},
            headers=_headers(),
        )
        assert back.status_code == 200, back.text
        assert back.json()["execution_target"] == "connected_host"
    finally:
        auth_app.state.sandbox_config = None


async def test_create_rejects_invalid_rrule(auth_client: httpx.AsyncClient, db_uri: str) -> None:
    _make_user(db_uri)
    # FREQ=SECONDLY fires far below the 1-hour floor.
    resp = await auth_client.post(
        "/v1/scheduled-tasks",
        json=_create_body(rrule="FREQ=SECONDLY"),
        headers=_headers(),
    )
    assert resp.status_code == 400, resp.text


async def test_create_rejects_unknown_agent(auth_client: httpx.AsyncClient, db_uri: str) -> None:
    _make_user(db_uri)
    resp = await auth_client.post(
        "/v1/scheduled-tasks",
        json=_create_body(agent_id="missing_agent"),
        headers=_headers(),
    )
    assert resp.status_code == 404, resp.text


@pytest.mark.parametrize("model_override", ["--danger", "bad model"])
async def test_create_rejects_invalid_model_override(
    auth_client: httpx.AsyncClient, db_uri: str, model_override: str
) -> None:
    _make_user(db_uri)
    resp = await auth_client.post(
        "/v1/scheduled-tasks",
        json=_create_body(model_override=model_override),
        headers=_headers(),
    )
    assert resp.status_code == 400, resp.text


async def test_create_rejects_invalid_reasoning_effort(
    auth_client: httpx.AsyncClient, db_uri: str
) -> None:
    _make_user(db_uri)
    resp = await auth_client.post(
        "/v1/scheduled-tasks",
        json=_create_body(reasoning_effort="--extreme"),
        headers=_headers(),
    )
    assert resp.status_code == 400, resp.text


async def test_create_persists_permission_mode(
    auth_client: httpx.AsyncClient, db_uri: str
) -> None:
    """A valid permission mode round-trips on create and read."""
    _make_user(db_uri)
    resp = await _create_reviewed(auth_client, permission_mode="acceptEdits")
    assert resp.status_code == 200, resp.text
    created = resp.json()
    assert created["permission_mode"] == "acceptEdits"
    task_id = created["id"]

    got = await auth_client.get(f"/v1/scheduled-tasks/{task_id}", headers=_headers())
    assert got.status_code == 200
    assert got.json()["permission_mode"] == "acceptEdits"


@pytest.mark.parametrize("permission_mode", ["yolo", "--danger", "Auto"])
async def test_create_rejects_invalid_permission_mode(
    auth_client: httpx.AsyncClient, db_uri: str, permission_mode: str
) -> None:
    _make_user(db_uri)
    resp = await auth_client.post(
        "/v1/scheduled-tasks",
        json=_create_body(permission_mode=permission_mode),
        headers=_headers(),
    )
    assert resp.status_code == 400, resp.text


async def test_create_rejects_relative_workspace(
    auth_client: httpx.AsyncClient, db_uri: str
) -> None:
    _make_user(db_uri)
    resp = await auth_client.post(
        "/v1/scheduled-tasks",
        json=_create_body(workspace="relative/path"),
        headers=_headers(),
    )
    assert resp.status_code == 400, resp.text


async def test_create_pinned_host_without_workspace_persists_null_workspace(
    auth_app: FastAPI, auth_client: httpx.AsyncClient, db_uri: str
) -> None:
    """A pinned host with NO workspace is allowed (e.g. an MCP-only task) WHEN
    the caller owns the host: the row persists the host and a null workspace, and
    the connected-host workspace RPC is skipped. The fire path defaults the
    workspace to host HOME. Ownership is still authorized at create (local read),
    so an owned/existing host is required — see the rejection tests below."""
    _make_user(db_uri)
    _register_host(auth_app, "4b653f6031f35d168cc0b37caa1306d1", "alice@example.com")
    body = _create_body()
    del body["workspace"]
    resp = await auth_client.post("/v1/scheduled-tasks", json=body, headers=_headers())
    assert resp.status_code == 200, resp.text
    created = resp.json()
    assert created["host_id"] == "4b653f6031f35d168cc0b37caa1306d1"
    assert created["workspace"] is None

    got = await auth_client.get(f"/v1/scheduled-tasks/{created['id']}", headers=_headers())
    assert got.status_code == 200
    assert got.json()["host_id"] == "4b653f6031f35d168cc0b37caa1306d1"
    assert got.json()["workspace"] is None


async def test_create_pinned_host_without_workspace_rejects_nonexistent_host(
    auth_client: httpx.AsyncClient, db_uri: str
) -> None:
    """A pinned host with NO workspace that references a NONEXISTENT host is
    rejected at create (404) instead of persisting an unvalidated host that only
    fails at fire time."""
    _make_user(db_uri)
    body = _create_body(host_id="dead1111beef2222dead3333beef4444")
    del body["workspace"]  # host_id set, no workspace → the fixed authz gap
    resp = await auth_client.post("/v1/scheduled-tasks", json=body, headers=_headers())
    assert resp.status_code == 404, resp.text


async def test_create_pinned_host_without_workspace_rejects_nonowned_host(
    auth_app: FastAPI, auth_client: httpx.AsyncClient, db_uri: str
) -> None:
    """A pinned host with NO workspace owned by ANOTHER user is rejected at
    create (403) — create-time authorization mirrors the fire-path owner check so
    a caller cannot persist a reference to a host they do not own."""
    _make_user(db_uri, email="alice@example.com")
    _make_user(db_uri, email="bob@example.com")
    # The host belongs to bob; alice pins it with no workspace.
    _register_host(auth_app, "eeee5555ffff6666aaaa7777bbbb8888", "bob@example.com")
    body = _create_body(host_id="eeee5555ffff6666aaaa7777bbbb8888")
    del body["workspace"]
    resp = await auth_client.post(
        "/v1/scheduled-tasks", json=body, headers=_headers("alice@example.com")
    )
    assert resp.status_code == 403, resp.text


async def test_patch_add_host_without_workspace_authorizes_owner(
    auth_app: FastAPI, auth_client: httpx.AsyncClient, db_uri: str
) -> None:
    """PATCH shares ``_validate_launch_inputs``: adding a host_id with no
    workspace authorizes the pin. An owned host succeeds; a non-owned host is
    rejected (403)."""
    _make_user(db_uri, email="alice@example.com")
    _make_user(db_uri, email="bob@example.com")
    # Start from a no-host, no-workspace task (a valid MCP-only task).
    body = _create_body()
    del body["workspace"]
    del body["host_id"]
    created = (await auth_client.post("/v1/scheduled-tasks", json=body, headers=_headers())).json()
    task_id = created["id"]

    # PATCH in a host alice owns, still no workspace → 200.
    _register_host(auth_app, "aaaa1111bbbb2222cccc3333dddd4444", "alice@example.com")
    ok = await auth_client.patch(
        f"/v1/scheduled-tasks/{task_id}",
        json={"host_id": "aaaa1111bbbb2222cccc3333dddd4444"},
        headers=_headers(),
    )
    assert ok.status_code == 200, ok.text
    assert ok.json()["host_id"] == "aaaa1111bbbb2222cccc3333dddd4444"
    assert ok.json()["workspace"] is None

    # PATCH in a host bob owns → 403 (not authorized), no drift from the fire path.
    _register_host(auth_app, "eeee5555ffff6666aaaa7777bbbb8888", "bob@example.com")
    denied = await auth_client.patch(
        f"/v1/scheduled-tasks/{task_id}",
        json={"host_id": "eeee5555ffff6666aaaa7777bbbb8888"},
        headers=_headers("alice@example.com"),
    )
    assert denied.status_code == 403, denied.text


@pytest.mark.parametrize("method", ["create", "patch"])
@pytest.mark.parametrize("workspace", [None, "/repo"])
@pytest.mark.parametrize("detached", [False, True])
async def test_rejects_existing_sandbox_before_workspace_rpc(
    auth_app: FastAPI,
    auth_client: httpx.AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    method: str,
    workspace: str | None,
    detached: bool,
) -> None:
    """Managed host pins are invalid even after their sandbox has been detached."""
    host = auth_app.state.host_store.register_managed_host(
        host_id="aaaa1111bbbb2222cccc3333dddd4444",
        name="existing-sandbox",
        user_id="alice@example.com",
        token="test-launch-token",
        provider="agent_sandbox",
        sandbox_id="sandbox-existing",
        token_expires_at=2_000_000_000,
    )
    if detached:
        assert auth_app.state.host_store.detach_stale_managed_sandbox(
            host.host_id,
            sandbox_id=host.sandbox_id,
            expected_updated_at=host.updated_at,
        )
    workspace_probe = AsyncMock(side_effect=AssertionError("must reject before host RPC"))
    monkeypatch.setattr(
        scheduled_tasks_routes, "validate_existing_host_workspace", workspace_probe
    )

    if method == "create":
        response = await auth_client.post(
            "/v1/scheduled-tasks",
            json=_create_body(host_id=host.host_id, workspace=workspace),
            headers=_headers(),
        )
    else:
        created = await auth_client.post(
            "/v1/scheduled-tasks",
            json=_create_body(host_id=None, workspace=None),
            headers=_headers(),
        )
        assert created.status_code == 200, created.text
        response = await auth_client.patch(
            f"/v1/scheduled-tasks/{created.json()['id']}",
            json={
                "host_id": host.host_id,
                **({"workspace": workspace} if workspace is not None else {}),
            },
            headers=_headers(),
        )
        unchanged = await auth_client.get(
            f"/v1/scheduled-tasks/{created.json()['id']}", headers=_headers()
        )
        assert unchanged.json()["host_id"] is None
        assert unchanged.json()["workspace"] is None

    assert response.status_code == 400, response.text
    assert "select a new sandbox for each run" in response.text
    workspace_probe.assert_not_awaited()


@pytest.mark.parametrize("workspace", [None, "/repo"])
async def test_existing_sandbox_pin_checks_ownership_first(
    auth_app: FastAPI,
    auth_client: httpx.AsyncClient,
    db_uri: str,
    workspace: str | None,
) -> None:
    _make_user(db_uri, email="bob@example.com")
    host = auth_app.state.host_store.register_managed_host(
        host_id="aaaa1111bbbb2222cccc3333dddd4444",
        name="bobs-sandbox",
        user_id="bob@example.com",
        token="test-launch-token",
        provider="agent_sandbox",
        sandbox_id="sandbox-bob",
        token_expires_at=2_000_000_000,
    )
    response = await auth_client.post(
        "/v1/scheduled-tasks",
        json=_create_body(host_id=host.host_id, workspace=workspace),
        headers=_headers(),
    )
    assert response.status_code == 403, response.text


async def test_create_rejects_unsupported_public_fields(
    auth_client: httpx.AsyncClient, db_uri: str
) -> None:
    _make_user(db_uri)
    resp = await auth_client.post(
        "/v1/scheduled-tasks",
        json=_create_body(base_branch="main", execution_target="managed_sandbox"),
        headers=_headers(),
    )
    assert resp.status_code == 422, resp.text


async def test_update_changes_fields_and_validates_rrule(
    auth_client: httpx.AsyncClient, db_uri: str
) -> None:
    _make_user(db_uri)
    created = (
        await auth_client.post("/v1/scheduled-tasks", json=_create_body(), headers=_headers())
    ).json()
    task_id = created["id"]

    # Valid partial update.
    patched = await auth_client.patch(
        f"/v1/scheduled-tasks/{task_id}",
        json={"name": "renamed", "state": "paused"},
        headers=_headers(),
    )
    assert patched.status_code == 200, patched.text
    assert patched.json()["name"] == "renamed"
    assert patched.json()["state"] == "paused"

    # Invalid rrule on update is a 400.
    bad = await auth_client.patch(
        f"/v1/scheduled-tasks/{task_id}",
        json={"rrule": "FREQ=SECONDLY"},
        headers=_headers(),
    )
    assert bad.status_code == 400, bad.text

    # Deletion is a DELETE operation, not an arbitrary PATCH state.
    deleted_state = await auth_client.patch(
        f"/v1/scheduled-tasks/{task_id}",
        json={"state": "deleted"},
        headers=_headers(),
    )
    assert deleted_state.status_code == 422, deleted_state.text


async def test_update_switches_the_bound_agent(
    auth_client: httpx.AsyncClient, db_uri: str
) -> None:
    """PATCH ``agent_id`` rebinds a task to a different harness.

    An existing automation must be switchable in place — the alternative is
    recreating it, which loses the task id and its run history.
    """
    from omnigent.native.native_coding_agents import CODEX_NATIVE_AGENT_NAME

    _make_user(db_uri)
    created = (
        await auth_client.post("/v1/scheduled-tasks", json=_create_body(), headers=_headers())
    ).json()
    task_id = created["id"]
    assert created["agent_id"] == builtin_agent_id(CLAUDE_NATIVE_AGENT_NAME)

    target = builtin_agent_id(CODEX_NATIVE_AGENT_NAME)
    patched = await auth_client.patch(
        f"/v1/scheduled-tasks/{task_id}",
        json={"agent_id": target},
        headers=_headers(),
    )
    assert patched.status_code == 200, patched.text
    assert patched.json()["agent_id"] == target
    # Same task row, not a recreate.
    assert patched.json()["id"] == task_id

    got = await auth_client.get(f"/v1/scheduled-tasks/{task_id}", headers=_headers())
    assert got.json()["agent_id"] == target


async def test_update_agent_switch_clears_the_old_harnesss_settings(
    auth_client: httpx.AsyncClient, db_uri: str
) -> None:
    """A switch drops per-agent settings the new harness can't use.

    ``permission_mode`` is a Claude-only flag and a model id is provider-bound,
    so carrying them onto a codex task would break the fire with an unknown
    ``--permission-mode`` / a model its CLI has never heard of.
    """
    from omnigent.native.native_coding_agents import CODEX_NATIVE_AGENT_NAME

    _make_user(db_uri)
    created = (
        await _create_reviewed(
            auth_client,
            permission_mode="bypassPermissions",
            model_override="databricks-claude-sonnet-4-6",
            reasoning_effort="high",
        )
    ).json()
    task_id = created["id"]
    assert created["permission_mode"] == "bypassPermissions"

    patched = await auth_client.patch(
        f"/v1/scheduled-tasks/{task_id}",
        json={"agent_id": builtin_agent_id(CODEX_NATIVE_AGENT_NAME)},
        headers=_headers(),
    )
    assert patched.status_code == 200, patched.text
    got = (await auth_client.get(f"/v1/scheduled-tasks/{task_id}", headers=_headers())).json()
    assert got["permission_mode"] is None
    assert got["model_override"] is None
    assert got["reasoning_effort"] is None


async def test_update_agent_switch_revalidates_workspace_against_the_new_agent(
    auth_client: httpx.AsyncClient,
    db_uri: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A switch re-checks the pinned workspace against the TARGET agent.

    The ``os_env`` boundary is per-agent, so a workspace validated for the old
    harness proves nothing about the new one. The autouse fixture stubs the
    validator, so capture the agent it receives to pin down WHICH agent the
    boundary check runs against — asserting a 200 alone would pass even if the
    route kept checking the old agent.
    """
    from omnigent.native.native_coding_agents import CODEX_NATIVE_AGENT_NAME

    _make_user(db_uri)
    created = (
        await auth_client.post("/v1/scheduled-tasks", json=_create_body(), headers=_headers())
    ).json()

    seen: list[str] = []

    async def _recording_validate(**kwargs: object) -> str:
        agent = kwargs["agent"]
        seen.append(getattr(agent, "id", ""))
        workspace = kwargs["workspace"]
        assert isinstance(workspace, str)
        return workspace

    monkeypatch.setattr(
        scheduled_tasks_routes, "validate_existing_host_workspace", _recording_validate
    )

    target = builtin_agent_id(CODEX_NATIVE_AGENT_NAME)
    patched = await auth_client.patch(
        f"/v1/scheduled-tasks/{created['id']}",
        json={"agent_id": target},
        headers=_headers(),
    )
    assert patched.status_code == 200, patched.text
    # Ran once, against the agent being switched TO — not the one being left.
    assert seen == [target], seen


async def test_update_agent_switch_keeps_settings_resent_in_the_same_patch(
    auth_client: httpx.AsyncClient, db_uri: str
) -> None:
    """Settings sent alongside a switch are kept and gated on the NEW agent."""
    from omnigent.native.native_coding_agents import CODEX_NATIVE_AGENT_NAME

    _make_user(db_uri)
    created = (
        await auth_client.post(
            "/v1/scheduled-tasks",
            json=_create_body(agent_id=builtin_agent_id(CODEX_NATIVE_AGENT_NAME)),
            headers=_headers(),
        )
    ).json()

    path = f"/v1/scheduled-tasks/{created['id']}"
    switch = {
        "agent_id": builtin_agent_id(CLAUDE_NATIVE_AGENT_NAME),
        "permission_mode": "acceptEdits",
    }
    challenge = await auth_client.patch(path, json=switch, headers=_headers())
    patched = await auth_client.patch(
        path,
        json={**switch, **_approval(challenge)},
        headers=_headers(),
    )
    assert patched.status_code == 200, patched.text
    assert patched.json()["permission_mode"] == "acceptEdits"


async def test_update_agent_switch_gates_permission_mode_on_the_new_agent(
    auth_client: httpx.AsyncClient, db_uri: str
) -> None:
    """A Claude-only mode sent with a switch to codex is rejected, not persisted."""
    from omnigent.native.native_coding_agents import CODEX_NATIVE_AGENT_NAME

    _make_user(db_uri)
    created = (
        await auth_client.post("/v1/scheduled-tasks", json=_create_body(), headers=_headers())
    ).json()

    resp = await auth_client.patch(
        f"/v1/scheduled-tasks/{created['id']}",
        json={
            "agent_id": builtin_agent_id(CODEX_NATIVE_AGENT_NAME),
            "permission_mode": "acceptEdits",
        },
        headers=_headers(),
    )
    assert resp.status_code == 400, resp.text
    assert "permission_mode" in resp.text
    # Rejected before any write: the task keeps its original agent.
    got = await auth_client.get(f"/v1/scheduled-tasks/{created['id']}", headers=_headers())
    assert got.json()["agent_id"] == builtin_agent_id(CLAUDE_NATIVE_AGENT_NAME)


async def test_update_rejects_unknown_agent(auth_client: httpx.AsyncClient, db_uri: str) -> None:
    """Switching to a nonexistent agent 404s instead of persisting a dead binding."""
    _make_user(db_uri)
    created = (
        await auth_client.post("/v1/scheduled-tasks", json=_create_body(), headers=_headers())
    ).json()

    resp = await auth_client.patch(
        f"/v1/scheduled-tasks/{created['id']}",
        json={"agent_id": "ag_does_not_exist"},
        headers=_headers(),
    )
    assert resp.status_code == 404, resp.text


async def test_update_rejects_null_agent(auth_client: httpx.AsyncClient, db_uri: str) -> None:
    """A task must always have an agent — an explicit null is a 422, not a no-op."""
    _make_user(db_uri)
    created = (
        await auth_client.post("/v1/scheduled-tasks", json=_create_body(), headers=_headers())
    ).json()

    resp = await auth_client.patch(
        f"/v1/scheduled-tasks/{created['id']}",
        json={"agent_id": None},
        headers=_headers(),
    )
    assert resp.status_code == 422, resp.text


async def test_create_rejects_permission_mode_for_non_claude_agent(
    auth_client: httpx.AsyncClient, db_uri: str
) -> None:
    """A valid mode on a non-Claude agent is rejected (server capability gate).

    The web dialog only shows the permission control for Claude Code; the server
    enforces the same gate so a codex/cursor/etc. task can't persist a mode the
    fire path would inject as an unknown ``--permission-mode`` flag. The value
    itself is a valid Claude mode — the rejection is purely about the agent's
    harness.
    """
    from omnigent.native.native_coding_agents import CODEX_NATIVE_AGENT_NAME

    _make_user(db_uri)
    resp = await auth_client.post(
        "/v1/scheduled-tasks",
        json=_create_body(
            agent_id=builtin_agent_id(CODEX_NATIVE_AGENT_NAME),
            permission_mode="acceptEdits",
        ),
        headers=_headers(),
    )
    assert resp.status_code == 400, resp.text
    assert "permission_mode" in resp.text


async def test_update_clears_permission_mode_with_explicit_null(
    auth_client: httpx.AsyncClient, db_uri: str
) -> None:
    """PATCH ``permission_mode: null`` clears a previously-set mode end-to-end.

    The edit dialog resets the control to Default by sending an explicit null,
    so a task launched with ``bypassPermissions`` must actually revert to the
    agent default (not silently keep the dangerous mode). Asserts the PERSISTED
    value via a read-back, not just the response.
    """
    _make_user(db_uri)
    created = (await _create_reviewed(auth_client, permission_mode="bypassPermissions")).json()
    task_id = created["id"]
    assert created["permission_mode"] == "bypassPermissions"

    patched = await auth_client.patch(
        f"/v1/scheduled-tasks/{task_id}",
        json={"permission_mode": None},
        headers=_headers(),
    )
    assert patched.status_code == 200, patched.text
    assert patched.json()["permission_mode"] is None

    got = await auth_client.get(f"/v1/scheduled-tasks/{task_id}", headers=_headers())
    assert got.json()["permission_mode"] is None


async def test_update_omitting_permission_mode_leaves_it_unchanged(
    auth_client: httpx.AsyncClient, db_uri: str
) -> None:
    """A PATCH that omits ``permission_mode`` must not clear a set mode."""
    _make_user(db_uri)
    created = (await _create_reviewed(auth_client, permission_mode="acceptEdits")).json()
    task_id = created["id"]

    patched = await auth_client.patch(
        f"/v1/scheduled-tasks/{task_id}",
        json={"name": "renamed"},
        headers=_headers(),
    )
    assert patched.status_code == 200, patched.text
    assert patched.json()["permission_mode"] == "acceptEdits"


async def test_update_rejects_invalid_model_override(
    auth_client: httpx.AsyncClient, db_uri: str
) -> None:
    _make_user(db_uri)
    created = (
        await auth_client.post("/v1/scheduled-tasks", json=_create_body(), headers=_headers())
    ).json()

    bad = await auth_client.patch(
        f"/v1/scheduled-tasks/{created['id']}",
        json={"model_override": "--danger"},
        headers=_headers(),
    )
    assert bad.status_code == 400, bad.text


async def test_update_rejects_invalid_reasoning_effort(
    auth_client: httpx.AsyncClient, db_uri: str
) -> None:
    _make_user(db_uri)
    created = (
        await auth_client.post("/v1/scheduled-tasks", json=_create_body(), headers=_headers())
    ).json()

    bad = await auth_client.patch(
        f"/v1/scheduled-tasks/{created['id']}",
        json={"reasoning_effort": "extreme\n"},
        headers=_headers(),
    )
    assert bad.status_code == 400, bad.text


async def test_scheduled_selection_respects_column_limits(
    auth_client: httpx.AsyncClient, db_uri: str
) -> None:
    _make_user(db_uri)
    created = await auth_client.post(
        "/v1/scheduled-tasks",
        json=_create_body(reasoning_effort="extreme"),
        headers=_headers(),
    )
    assert created.status_code == 200, created.text
    assert created.json()["reasoning_effort"] == "extreme"
    path = f"/v1/scheduled-tasks/{created.json()['id']}"
    selection = {"model_override": "M" * 128, "reasoning_effort": "β" * 32}
    updated = await auth_client.patch(path, json=selection, headers=_headers())
    assert updated.status_code == 200, updated.text
    for field, value in selection.items():
        bad = await auth_client.patch(path, json={field: value + "x"}, headers=_headers())
        assert bad.status_code == 422, bad.text
    stored = await auth_client.get(path, headers=_headers())
    assert selection.items() <= stored.json().items()


@pytest.mark.parametrize("claimed", [False, True])
async def test_delete_removes_task(
    auth_client: httpx.AsyncClient, db_uri: str, claimed: bool
) -> None:
    _make_user(db_uri)
    created = (
        await auth_client.post("/v1/scheduled-tasks", json=_create_body(), headers=_headers())
    ).json()
    task_id = created["id"]
    store = SqlAlchemyScheduledTaskStore(db_uri)
    if claimed:
        task = store.get(task_id)
        from omnigent.server.scheduled.schedule import next_scheduled_time

        assert store.initialize_next_run_at(task, next_scheduled_time(task, task.created_at))
        task = store.get(task_id)
        assert task is not None and task.next_run_at is not None
        assert (
            store.claim_scheduled_run(
                task,
                now=task.next_run_at,
                next_run_at=task.next_run_at + 3600,
                host_id=task.host_id,
                lease_seconds=120,
            )
            is not None
        )

    deleted = await auth_client.delete(f"/v1/scheduled-tasks/{task_id}", headers=_headers())
    assert deleted.status_code == 200, deleted.text

    got = await auth_client.get(f"/v1/scheduled-tasks/{task_id}", headers=_headers())
    assert got.status_code == 404
    listed = await auth_client.get("/v1/scheduled-tasks", headers=_headers())
    assert listed.json()["scheduled_tasks"] == []
    if claimed:
        assert store.get(task_id).state == "deleted"
        assert len(store.list_runs(task_id)[0]) == 1
        for method, suffix, body in [
            ("get", "/runs", None),
            ("post", "/run", None),
            ("patch", "", {"state": "active"}),
            ("delete", "", None),
        ]:
            response = await auth_client.request(
                method,
                f"/v1/scheduled-tasks/{task_id}{suffix}",
                headers=_headers(),
                json=body,
            )
            assert response.status_code == 404


async def test_delete_cleanup_failure_still_returns_success_off_event_loop(
    auth_client,
    auth_app,
    db_uri,
    monkeypatch,
):
    import threading

    created = (
        await auth_client.post("/v1/scheduled-tasks", json=_create_body(), headers=_headers())
    ).json()
    request_thread = threading.get_ident()
    cleanup_threads = []

    def fail_cleanup(self, task_id, *, after=None):
        cleanup_threads.append(threading.get_ident())
        raise RuntimeError("cleanup interrupted")

    with monkeypatch.context() as patch:
        patch.setattr(SqlAlchemyScheduledTaskStore, "_purge_deleted_task_page", fail_cleanup)
        response = await auth_client.delete(
            f"/v1/scheduled-tasks/{created['id']}", headers=_headers()
        )
    assert response.status_code == 200, response.text
    assert cleanup_threads and request_thread not in cleanup_threads
    assert auth_app.state.scheduled_task_scheduler.job_count == 0
    assert (
        await auth_client.get(f"/v1/scheduled-tasks/{created['id']}", headers=_headers())
    ).status_code == 404
    store = SqlAlchemyScheduledTaskStore(db_uri)
    assert store.get(created["id"]).state == "deleted"
    store.purge_deleted_tasks()
    assert store.get(created["id"]) is None


@pytest.mark.parametrize("operation", ["create", "update"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-c7d601b8036df5"
)
async def test_schedule_search_failure_returns_400_and_rolls_back(
    auth_client,
    auth_app,
    db_uri,
    monkeypatch,
    operation,
):
    from omnigent.server.scheduled.rrule import RRuleSearchError
    from omnigent.stores.scheduled_task_store import sqlalchemy_store

    store = auth_app.state.scheduled_task_scheduler._store
    store.configure_dispatch(True)
    existing = None
    if operation == "update":
        created = (
            await auth_client.post("/v1/scheduled-tasks", json=_create_body(), headers=_headers())
        ).json()
        existing = store.get(created["id"])

    def fail_actual_schedule(*args):
        raise RRuleSearchError("search budget exceeded")

    monkeypatch.setattr(sqlalchemy_store, "next_scheduled_time", fail_actual_schedule)
    if operation == "create":
        response = await auth_client.post(
            "/v1/scheduled-tasks", json=_create_body(), headers=_headers()
        )
    else:
        response = await auth_client.patch(
            f"/v1/scheduled-tasks/{existing.id}",
            json={"rrule": "FREQ=DAILY;BYHOUR=12"},
            headers=_headers(),
        )
    assert response.status_code == 400, response.text
    assert "Could not calculate the next run time for this schedule." in response.text
    expected_outcome = (
        "The task was not created." if operation == "create" else "Your changes were not saved."
    )
    assert expected_outcome in response.text
    if existing is None:
        assert store.list() == []
    else:
        assert store.get(existing.id) == existing


async def test_other_users_task_is_not_visible(
    auth_client: httpx.AsyncClient, db_uri: str
) -> None:
    _make_user(db_uri, "alice@example.com")
    _make_user(db_uri, "bob@example.com")
    created = (
        await auth_client.post(
            "/v1/scheduled-tasks", json=_create_body(), headers=_headers("alice@example.com")
        )
    ).json()
    task_id = created["id"]

    # Bob cannot see or fetch Alice's task.
    got = await auth_client.get(
        f"/v1/scheduled-tasks/{task_id}", headers=_headers("bob@example.com")
    )
    assert got.status_code == 404
    listed = await auth_client.get("/v1/scheduled-tasks", headers=_headers("bob@example.com"))
    assert listed.json()["scheduled_tasks"] == []


@pytest.mark.parametrize("tz", ["Not/A_Timezone", "", "../UTC"])
async def test_create_rejects_invalid_timezone(
    auth_client: httpx.AsyncClient, db_uri: str, tz: str
) -> None:
    _make_user(db_uri)
    resp = await auth_client.post(
        "/v1/scheduled-tasks",
        json=_create_body(timezone=tz),
        headers=_headers(),
    )
    assert resp.status_code == 400, resp.text


@pytest.mark.parametrize("tz", ["Bogus/Zone", "", "../UTC"])
async def test_update_rejects_invalid_timezone(
    auth_client: httpx.AsyncClient, db_uri: str, tz: str
) -> None:
    _make_user(db_uri)
    created = (
        await auth_client.post("/v1/scheduled-tasks", json=_create_body(), headers=_headers())
    ).json()
    task_id = created["id"]

    bad = await auth_client.patch(
        f"/v1/scheduled-tasks/{task_id}",
        json={"timezone": tz},
        headers=_headers(),
    )
    assert bad.status_code == 400, bad.text


async def test_scheduler_synced_on_create_and_delete(
    auth_client: httpx.AsyncClient, auth_app: FastAPI, db_uri: str
) -> None:
    _make_user(db_uri)
    scheduler = auth_app.state.scheduled_task_scheduler
    before = scheduler.job_count

    created = (
        await auth_client.post("/v1/scheduled-tasks", json=_create_body(), headers=_headers())
    ).json()
    assert scheduler.job_count == before + 1

    await auth_client.delete(f"/v1/scheduled-tasks/{created['id']}", headers=_headers())
    assert scheduler.job_count == before


# ── GET /v1/scheduled-tasks/{id}/runs (run history) ──────────────────────────


def _seed_run(db_uri: str, task_id: str, run_id: str, **overrides: object) -> None:
    """Seed a run row directly (the sweep/fire path writes these in prod).

    Tests run at the default workspace (no tenant middleware), matching the
    route's read scope.
    """
    from omnigent.stores.scheduled_task_store.sqlalchemy_store import (
        SqlAlchemyScheduledTaskStore,
    )

    store = SqlAlchemyScheduledTaskStore(db_uri)
    kwargs: dict[str, object] = {
        "run_id": run_id,
        "scheduled_task_id": task_id,
        "status": "succeeded",
        "scheduled_at": 1000,
        "conversation_id": "conv_seed",
        "fired_at": 1001,
        "finished_at": 1002,
    }
    kwargs.update(overrides)
    store.create_run(**kwargs)  # type: ignore[arg-type]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b2dd04d56edd25"
)
async def test_list_runs_returns_history_for_owned_task(
    auth_client: httpx.AsyncClient, db_uri: str
) -> None:
    """An owned task's run history comes back most-recent-first with run fields."""
    _make_user(db_uri)
    created = (
        await auth_client.post("/v1/scheduled-tasks", json=_create_body(), headers=_headers())
    ).json()
    task_id = created["id"]

    import uuid

    older_id = uuid.uuid4().hex
    newer_id = uuid.uuid4().hex
    conv_id = uuid.uuid4().hex
    _seed_run(
        db_uri, task_id, older_id, scheduled_at=1000, status="succeeded", conversation_id=conv_id
    )
    _seed_run(
        db_uri,
        task_id,
        newer_id,
        scheduled_at=2000,
        status="failed",
        error_code="incomplete",
        finished_at=2002,
        conversation_id=conv_id,
    )

    resp = await auth_client.get(f"/v1/scheduled-tasks/{task_id}/runs", headers=_headers())
    assert resp.status_code == 200, resp.text
    runs = resp.json()["runs"]
    assert [r["id"] for r in runs] == [newer_id, older_id]  # scheduled_at DESC
    newest = runs[0]
    assert newest["status"] == "failed"
    assert newest["error_code"] == "incomplete"
    assert newest["finished_at"] == 2002
    assert newest["conversation_id"] == conv_id
    assert newest["scheduled_task_id"] == task_id
    # The free-text error blob is not exposed on the run list.
    assert "error" not in newest


async def test_list_runs_empty_for_task_with_no_runs(
    auth_client: httpx.AsyncClient, db_uri: str
) -> None:
    """A task that has never fired returns an empty run list (not a 404)."""
    _make_user(db_uri)
    created = (
        await auth_client.post("/v1/scheduled-tasks", json=_create_body(), headers=_headers())
    ).json()
    resp = await auth_client.get(f"/v1/scheduled-tasks/{created['id']}/runs", headers=_headers())
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["runs"] == []
    assert body["next_cursor"] is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-f260046918e8f2"
)
async def test_list_runs_cursor_pagination(auth_client: httpx.AsyncClient, db_uri: str) -> None:
    """Paging through runs via ``limit`` + ``after`` yields every run once, in
    order, with a null cursor on the final page."""
    import uuid

    _make_user(db_uri)
    created = (
        await auth_client.post("/v1/scheduled-tasks", json=_create_body(), headers=_headers())
    ).json()
    task_id = created["id"]

    total = 25
    # scheduled_at ascending with i so newest-first order is deterministic.
    seeded_newest_first: list[str] = []
    for i in range(total):
        rid = uuid.uuid4().hex
        _seed_run(db_uri, task_id, rid, scheduled_at=1000 + i, conversation_id=uuid.uuid4().hex)
        seeded_newest_first.insert(0, rid)

    collected: list[str] = []
    after: str | None = None
    pages = 0
    while True:
        params = {"limit": 10}
        if after is not None:
            params["after"] = after
        resp = await auth_client.get(
            f"/v1/scheduled-tasks/{task_id}/runs", params=params, headers=_headers()
        )
        assert resp.status_code == 200, resp.text
        body = resp.json()
        collected.extend(r["id"] for r in body["runs"])
        pages += 1
        after = body["next_cursor"]
        if after is None:
            break
        assert pages < 10, "pagination did not terminate"

    # No gaps, no dupes, correct newest-first order across pages.
    assert collected == seeded_newest_first
    assert len(collected) == total


async def test_list_runs_404_for_nonexistent_task(
    auth_client: httpx.AsyncClient, db_uri: str
) -> None:
    """Runs for an unknown task id 404 (owner-scoped, not enumerable)."""
    _make_user(db_uri)
    resp = await auth_client.get(
        "/v1/scheduled-tasks/ffffffffffffffffffffffffffffffff/runs", headers=_headers()
    )
    assert resp.status_code == 404, resp.text


async def test_list_runs_404_for_nonowned_task(
    auth_client: httpx.AsyncClient, db_uri: str
) -> None:
    """A task owned by another user 404s its runs (no cross-user enumeration)."""
    _make_user(db_uri, "alice@example.com")
    _make_user(db_uri, "bob@example.com")
    created = (
        await auth_client.post(
            "/v1/scheduled-tasks", json=_create_body(), headers=_headers("alice@example.com")
        )
    ).json()
    # Bob asks for Alice's task runs → 404.
    resp = await auth_client.get(
        f"/v1/scheduled-tasks/{created['id']}/runs", headers=_headers("bob@example.com")
    )
    assert resp.status_code == 404, resp.text


# ── lazy-on-read orphan backstop ─────────────────────────────────────────────


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-c57bc2a4d7dc74"
)
async def test_list_runs_force_fails_stale_running_run(
    auth_client: httpx.AsyncClient, db_uri: str
) -> None:
    """Reading history force-fails a run left ``running`` past the 6h max age.

    The lazy-on-read backstop for a genuine orphan (terminal event never
    fired). ``scheduled_at`` is set well beyond the max age, so the read
    transitions it to ``failed(incomplete)`` with ``finished_at`` stamped.
    """
    import time
    import uuid

    from omnigent.server.scheduled.run_reconciler import STALE_RUN_MAX_AGE_SECONDS

    _make_user(db_uri)
    created = (
        await auth_client.post("/v1/scheduled-tasks", json=_create_body(), headers=_headers())
    ).json()
    task_id = created["id"]
    run_id = uuid.uuid4().hex
    stale_scheduled_at = int(time.time()) - STALE_RUN_MAX_AGE_SECONDS - 60
    _seed_run(
        db_uri,
        task_id,
        run_id,
        status="running",
        scheduled_at=stale_scheduled_at,
        fired_at=stale_scheduled_at + 1,
        finished_at=None,
        conversation_id=uuid.uuid4().hex,
    )

    resp = await auth_client.get(f"/v1/scheduled-tasks/{task_id}/runs", headers=_headers())
    assert resp.status_code == 200, resp.text
    run = resp.json()["runs"][0]
    assert run["status"] == "failed"
    assert run["error_code"] == "incomplete"
    assert run["finished_at"] is not None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-8564a946883aea"
)
async def test_list_runs_leaves_young_running_run_untouched(
    auth_client: httpx.AsyncClient, db_uri: str
) -> None:
    """A recently-fired ``running`` run is NOT force-failed on read.

    Only runs past the max age are reaped; a young in-flight run is left for
    the event hook to complete normally.
    """
    import time
    import uuid

    _make_user(db_uri)
    created = (
        await auth_client.post("/v1/scheduled-tasks", json=_create_body(), headers=_headers())
    ).json()
    task_id = created["id"]
    run_id = uuid.uuid4().hex
    recent = int(time.time()) - 30  # 30s ago, well within the max age
    _seed_run(
        db_uri,
        task_id,
        run_id,
        status="running",
        scheduled_at=recent,
        fired_at=recent + 1,
        finished_at=None,
        conversation_id=uuid.uuid4().hex,
    )

    resp = await auth_client.get(f"/v1/scheduled-tasks/{task_id}/runs", headers=_headers())
    assert resp.status_code == 200, resp.text
    run = resp.json()["runs"][0]
    assert run["status"] == "running"
    assert run["finished_at"] is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-ebf29964522260"
)
async def test_list_tasks_force_fails_stale_running_run(
    auth_client: httpx.AsyncClient, db_uri: str
) -> None:
    """The LIST endpoint also force-fails a stale ``running`` run (no conv read).

    Reading GET /v1/scheduled-tasks reaps the owner's stale orphans so a
    Tasks-list badge never shows one as ``running``. Verified via the detail
    endpoint afterward (the list response itself carries no run rows yet).
    """
    import time
    import uuid

    from omnigent.server.scheduled.run_reconciler import STALE_RUN_MAX_AGE_SECONDS

    _make_user(db_uri)
    created = (
        await auth_client.post("/v1/scheduled-tasks", json=_create_body(), headers=_headers())
    ).json()
    task_id = created["id"]
    run_id = uuid.uuid4().hex
    stale_at = int(time.time()) - STALE_RUN_MAX_AGE_SECONDS - 60
    _seed_run(
        db_uri,
        task_id,
        run_id,
        status="running",
        scheduled_at=stale_at,
        fired_at=stale_at + 1,
        finished_at=None,
        conversation_id=uuid.uuid4().hex,
    )

    # Hitting the LIST endpoint triggers the lazy stale backstop.
    list_resp = await auth_client.get("/v1/scheduled-tasks", headers=_headers())
    assert list_resp.status_code == 200, list_resp.text

    # The run was force-failed as a side effect of the list read.
    detail = await auth_client.get(f"/v1/scheduled-tasks/{task_id}/runs", headers=_headers())
    run = detail.json()["runs"][0]
    assert run["status"] == "failed"
    assert run["error_code"] == "incomplete"
    assert run["finished_at"] is not None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-7367f62646325b"
)
async def test_list_tasks_leaves_young_running_run_untouched(
    auth_client: httpx.AsyncClient, db_uri: str
) -> None:
    """The LIST endpoint does NOT reap a young in-flight run."""
    import time
    import uuid

    _make_user(db_uri)
    created = (
        await auth_client.post("/v1/scheduled-tasks", json=_create_body(), headers=_headers())
    ).json()
    task_id = created["id"]
    run_id = uuid.uuid4().hex
    recent = int(time.time()) - 30
    _seed_run(
        db_uri,
        task_id,
        run_id,
        status="running",
        scheduled_at=recent,
        fired_at=recent + 1,
        finished_at=None,
        conversation_id=uuid.uuid4().hex,
    )

    list_resp = await auth_client.get("/v1/scheduled-tasks", headers=_headers())
    assert list_resp.status_code == 200, list_resp.text

    detail = await auth_client.get(f"/v1/scheduled-tasks/{task_id}/runs", headers=_headers())
    run = detail.json()["runs"][0]
    assert run["status"] == "running"
    assert run["finished_at"] is None


# ── event-hook wiring: _publish_status -> persist_scheduled_run_completion ────
#
# These lock the PRIMARY completion mechanism at the _publish_status seam (not
# by re-calling the hook directly): a real terminal edge published the way the
# SSE relay publishes it must reach the hook and transition the run, resolving
# under the run's workspace_scope via the shared session_live_state executor.
# Layer exercised: the sync _publish_status(...) call (its no-subscriber
# session_stream.publish is a no-op) → session_live_state.persist_scheduled_run_
# completion → the ThreadPoolExecutor(max_workers=1) worker → store.update_run.
# A full runner/relay round-trip is covered by the live E2E; this covers the
# server-side wiring so a future _publish_status refactor can't silently break
# scheduled-run completion.


def _seed_running_run_for_conv(db_uri: str, conversation_id: str) -> tuple[str, str]:
    """Create a task + a ``running`` run bound to ``conversation_id``.

    :returns: ``(task_id, run_id)``.
    """
    import uuid

    from omnigent.stores.scheduled_task_store.sqlalchemy_store import (
        SqlAlchemyScheduledTaskStore,
    )

    store = SqlAlchemyScheduledTaskStore(db_uri)
    task_id = uuid.uuid4().hex
    store.create(
        scheduled_task_id=task_id,
        name="hook-wiring",
        prompt="p",
        rrule="FREQ=HOURLY;BYMINUTE=0",
        user_id=None,
        agent_id=uuid.uuid4().hex,
        timezone="UTC",
    )
    run_id = uuid.uuid4().hex
    store.create_run(
        run_id=run_id,
        scheduled_task_id=task_id,
        status="running",
        scheduled_at=1000,
        conversation_id=conversation_id,
        fired_at=1001,
    )
    return task_id, run_id


def _wait_for_run_status(
    db_uri: str, task_id: str, run_id: str, want: str, timeout_s: float = 10.0
):  # type: ignore[no-untyped-def]
    """Poll the store until ``run_id`` reaches ``want`` (or timeout).

    The hook write lands on session_live_state's background single-worker
    executor, so the assertion must wait for that thread rather than read
    synchronously.
    """
    import time

    from omnigent.stores.scheduled_task_store.sqlalchemy_store import (
        SqlAlchemyScheduledTaskStore,
    )

    store = SqlAlchemyScheduledTaskStore(db_uri)
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        for r in store.list_runs(task_id)[0]:
            if r.id == run_id and r.status == want:
                return r
        time.sleep(0.02)
    # Return the current row (whatever status) so the caller's assert reports it.
    for r in store.list_runs(task_id):
        if r.id == run_id:
            return r
    return None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-f2de07ecc2bcbb"
)
async def test_publish_status_idle_edge_transitions_scheduled_run_to_succeeded(
    db_uri: str,
) -> None:
    """A completed-turn edge through _publish_status flips the run to succeeded.

    Drives the real _publish_status(conversation_id, "idle") the relay emits and
    asserts the run transitions running -> succeeded with finished_at set, via
    the hook + executor path (workspace_scope contract exercised, not bypassed).

    Async to satisfy the module's ``pytestmark = pytest.mark.asyncio``; the body
    is synchronous (the hook write lands on session_live_state's background
    executor, polled below) — no awaits needed.
    """
    import uuid

    from omnigent.server import session_live_state
    from omnigent.server.routes.sessions import _publish_status, _session_status_cache
    from omnigent.stores.conversation_store.sqlalchemy_store import SqlAlchemyConversationStore
    from omnigent.stores.scheduled_task_store.sqlalchemy_store import (
        SqlAlchemyScheduledTaskStore,
    )

    conv_id = uuid.uuid4().hex
    task_id, run_id = _seed_running_run_for_conv(db_uri, conv_id)

    session_live_state.configure(
        SqlAlchemyConversationStore(db_uri), SqlAlchemyScheduledTaskStore(db_uri)
    )
    try:
        _publish_status(conv_id, "running")
        _publish_status(conv_id, "idle")
        row = _wait_for_run_status(db_uri, task_id, run_id, "succeeded")
    finally:
        session_live_state.configure(None)
        _session_status_cache.pop(conv_id, None)

    assert row is not None
    assert row.status == "succeeded"
    assert row.finished_at is not None
    assert row.error_code is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-f83cb9e5fd3d65"
)
async def test_publish_status_idle_after_cache_loss_completes_run(
    db_uri: str,
) -> None:
    """Run completion still works after a restart loses cached session status."""
    import uuid

    from omnigent.server import session_live_state
    from omnigent.server.routes.sessions import _publish_status, _session_status_cache
    from omnigent.stores.conversation_store.sqlalchemy_store import SqlAlchemyConversationStore
    from omnigent.stores.scheduled_task_store.sqlalchemy_store import (
        SqlAlchemyScheduledTaskStore,
    )

    conv_id = uuid.uuid4().hex
    task_id, run_id = _seed_running_run_for_conv(db_uri, conv_id)
    session_live_state.configure(
        SqlAlchemyConversationStore(db_uri), SqlAlchemyScheduledTaskStore(db_uri)
    )
    try:
        _session_status_cache.pop(conv_id, None)
        _publish_status(conv_id, "idle")
        run = _wait_for_run_status(db_uri, task_id, run_id, "succeeded")
    finally:
        session_live_state.configure(None)
        _session_status_cache.pop(conv_id, None)

    assert run is not None
    assert run.status == "succeeded"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-c1de557b19f5c1"
)
async def test_publish_status_idle_after_waiting_completes_run(db_uri: str) -> None:
    """An idle that follows ``waiting`` (e.g. Stop while parked) completes the run."""
    import uuid

    from omnigent.server import session_live_state
    from omnigent.server.routes.sessions import _publish_status, _session_status_cache
    from omnigent.stores.conversation_store.sqlalchemy_store import SqlAlchemyConversationStore
    from omnigent.stores.scheduled_task_store.sqlalchemy_store import (
        SqlAlchemyScheduledTaskStore,
    )

    conv_id = uuid.uuid4().hex
    task_id, run_id = _seed_running_run_for_conv(db_uri, conv_id)
    session_live_state.configure(
        SqlAlchemyConversationStore(db_uri), SqlAlchemyScheduledTaskStore(db_uri)
    )
    try:
        _publish_status(conv_id, "waiting")
        _publish_status(conv_id, "idle")
        row = _wait_for_run_status(db_uri, task_id, run_id, "succeeded")
    finally:
        session_live_state.configure(None)
        _session_status_cache.pop(conv_id, None)

    assert row is not None
    assert row.status == "succeeded"


async def test_patch_pinning_host_on_managed_task_is_rejected(
    auth_app: FastAPI, auth_client: httpx.AsyncClient, db_uri: str
) -> None:
    """Pinning host_id on an already-managed task is rejected, not silently dropped."""
    _make_user(db_uri)

    class _Cfg:
        managed_launch_supported = True

    auth_app.state.sandbox_config = _Cfg()
    try:
        body = _create_body(execution_target="managed_sandbox")
        del body["host_id"]
        del body["workspace"]
        created = (
            await auth_client.post("/v1/scheduled-tasks", json=body, headers=_headers())
        ).json()
        tid = created["id"]

        # No execution_target in the PATCH, so the request model can't catch it;
        # the handler must reject against the effective (managed) target.
        resp = await auth_client.patch(
            f"/v1/scheduled-tasks/{tid}",
            json={"host_id": "4b653f6031f35d168cc0b37caa1306d1"},
            headers=_headers(),
        )
        assert resp.status_code == 400, resp.text
    finally:
        auth_app.state.sandbox_config = None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-128ed899565c36"
)
async def test_publish_status_failed_edge_transitions_scheduled_run_to_failed(
    db_uri: str,
) -> None:
    """A failed-turn edge through _publish_status flips the run to failed+code.

    Async for the module ``pytestmark`` (see the idle-edge test); body is sync.
    """
    import uuid

    from omnigent.server import session_live_state
    from omnigent.server.routes.sessions import _publish_status, _session_status_cache
    from omnigent.server.schemas import ErrorDetail
    from omnigent.stores.conversation_store.sqlalchemy_store import SqlAlchemyConversationStore
    from omnigent.stores.scheduled_task_store.sqlalchemy_store import (
        SqlAlchemyScheduledTaskStore,
    )

    conv_id = uuid.uuid4().hex
    task_id, run_id = _seed_running_run_for_conv(db_uri, conv_id)

    session_live_state.configure(
        SqlAlchemyConversationStore(db_uri), SqlAlchemyScheduledTaskStore(db_uri)
    )
    try:
        _publish_status(
            conv_id, "failed", ErrorDetail(code="runner_disconnected", message="dropped")
        )
        row = _wait_for_run_status(db_uri, task_id, run_id, "failed")
    finally:
        session_live_state.configure(None)
        _session_status_cache.pop(conv_id, None)

    assert row is not None
    assert row.status == "failed"
    assert row.finished_at is not None
    assert row.error_code == "runner_disconnected"


# ── serializer fields: last_run_status + next_run_at ─────────────────────────


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d4c26e3d910292"
)
async def test_list_and_get_carry_last_run_status_and_next_run_at(
    auth_client: httpx.AsyncClient, auth_app: FastAPI, db_uri: str
) -> None:
    """LIST + GET surface the latest run's status and the scheduler's next fire.

    ``last_run_status`` comes from the windowed store query (the most-recent run
    by scheduled_at DESC); ``next_run_at`` comes from the live scheduler, so an
    armed active task reports a non-null ISO timestamp.
    """
    import uuid

    _make_user(db_uri)
    created = (
        await auth_client.post("/v1/scheduled-tasks", json=_create_body(), headers=_headers())
    ).json()
    task_id = created["id"]
    # A freshly created task has never run.
    assert created["last_run_status"] is None
    # It is armed on the scheduler, so next_run_at is a non-null ISO string.
    assert isinstance(created["next_run_at"], str)

    # Seed two runs; the newer (failed) one is the reported status.
    _seed_run(
        db_uri,
        task_id,
        uuid.uuid4().hex,
        scheduled_at=1000,
        status="succeeded",
        conversation_id=uuid.uuid4().hex,
    )
    _seed_run(
        db_uri,
        task_id,
        uuid.uuid4().hex,
        scheduled_at=2000,
        status="failed",
        finished_at=2002,
        conversation_id=uuid.uuid4().hex,
    )

    list_body = (await auth_client.get("/v1/scheduled-tasks", headers=_headers())).json()
    row = next(t for t in list_body["scheduled_tasks"] if t["id"] == task_id)
    assert row["last_run_status"] == "failed"
    assert isinstance(row["next_run_at"], str)

    get_body = (await auth_client.get(f"/v1/scheduled-tasks/{task_id}", headers=_headers())).json()
    assert get_body["last_run_status"] == "failed"
    assert isinstance(get_body["next_run_at"], str)


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-45c5b8916e731c"
)
async def test_paused_task_has_null_next_run_at(
    auth_client: httpx.AsyncClient, db_uri: str
) -> None:
    """A paused task is not armed, so next_run_at is null."""
    _make_user(db_uri)
    created = (
        await auth_client.post("/v1/scheduled-tasks", json=_create_body(), headers=_headers())
    ).json()
    task_id = created["id"]
    patched = (
        await auth_client.patch(
            f"/v1/scheduled-tasks/{task_id}", json={"state": "paused"}, headers=_headers()
        )
    ).json()
    assert patched["state"] == "paused"
    assert patched["next_run_at"] is None


# ── POST /v1/scheduled-tasks/{id}/run (run now) ──────────────────────────────


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-382da7f6cfb070"
)
async def test_run_now_triggers_and_records_a_run(
    auth_client: httpx.AsyncClient, auth_app: FastAPI, db_uri: str
) -> None:
    """POST /run returns 202 and drives the wired run-now trigger for the task.

    The route delegates to ``app.state.scheduled_task_run_now`` (built over the
    shared fire path). Here we stub that trigger with a recorder that writes a
    ``running`` run row, then assert the row appears in the task's history and as
    ``last_run_status`` — the integration contract the real trigger fulfills.
    """
    import time
    import uuid

    from omnigent.stores.scheduled_task_store.sqlalchemy_store import (
        SqlAlchemyScheduledTaskStore,
    )

    _make_user(db_uri)
    created = (
        await auth_client.post("/v1/scheduled-tasks", json=_create_body(), headers=_headers())
    ).json()
    task_id = created["id"]

    calls: list[tuple[int, str]] = []
    now = int(time.time())

    async def _fake_run_now(workspace_id: int, scheduled_task_id: str) -> bool:
        calls.append((workspace_id, scheduled_task_id))
        # Use a current-time fire so the LIST endpoint's stale backstop (6h age
        # from fired_at) does NOT reap this fresh in-flight run to ``failed``.
        SqlAlchemyScheduledTaskStore(db_uri).create_run(
            run_id=uuid.uuid4().hex,
            scheduled_task_id=scheduled_task_id,
            status="running",
            scheduled_at=now,
            conversation_id=uuid.uuid4().hex,
            fired_at=now,
        )
        return True

    auth_app.state.scheduled_task_run_now = _fake_run_now

    resp = await auth_client.post(f"/v1/scheduled-tasks/{task_id}/run", headers=_headers())
    assert resp.status_code == 202, resp.text
    assert resp.json() == {"triggered": True, "id": task_id}
    # The trigger was invoked with the task's workspace + id.
    assert calls == [(0, task_id)]

    runs = (
        await auth_client.get(f"/v1/scheduled-tasks/{task_id}/runs", headers=_headers())
    ).json()["runs"]
    assert len(runs) == 1
    assert runs[0]["status"] == "running"
    # And the completion badge source now reports it.
    list_body = (await auth_client.get("/v1/scheduled-tasks", headers=_headers())).json()
    row = next(t for t in list_body["scheduled_tasks"] if t["id"] == task_id)
    assert row["last_run_status"] == "running"


async def test_run_now_allows_paused_task(
    auth_client: httpx.AsyncClient, auth_app: FastAPI, db_uri: str
) -> None:
    """Run-now is a manual override — a paused task is still triggerable (202)."""
    _make_user(db_uri)
    created = (
        await auth_client.post("/v1/scheduled-tasks", json=_create_body(), headers=_headers())
    ).json()
    task_id = created["id"]
    await auth_client.patch(
        f"/v1/scheduled-tasks/{task_id}", json={"state": "paused"}, headers=_headers()
    )

    triggered: list[str] = []

    async def _fake_run_now(workspace_id: int, scheduled_task_id: str) -> bool:
        triggered.append(scheduled_task_id)
        return True

    auth_app.state.scheduled_task_run_now = _fake_run_now
    resp = await auth_client.post(f"/v1/scheduled-tasks/{task_id}/run", headers=_headers())
    assert resp.status_code == 202, resp.text
    assert triggered == [task_id]


async def test_run_now_conflict_when_already_in_flight(
    auth_client: httpx.AsyncClient, auth_app: FastAPI, db_uri: str
) -> None:
    """A trigger that reports it was skipped (already in flight) surfaces as 409."""
    _make_user(db_uri)
    created = (
        await auth_client.post("/v1/scheduled-tasks", json=_create_body(), headers=_headers())
    ).json()
    task_id = created["id"]

    async def _fake_run_now(workspace_id: int, scheduled_task_id: str) -> bool:
        return False  # already in flight

    auth_app.state.scheduled_task_run_now = _fake_run_now
    resp = await auth_client.post(f"/v1/scheduled-tasks/{task_id}/run", headers=_headers())
    assert resp.status_code == 409, resp.text


async def test_run_now_404_for_nonowned_task(
    auth_client: httpx.AsyncClient, auth_app: FastAPI, db_uri: str
) -> None:
    """Running another user's task 404s (not enumerable across users)."""
    _make_user(db_uri, "alice@example.com")
    _make_user(db_uri, "bob@example.com")
    created = (
        await auth_client.post(
            "/v1/scheduled-tasks", json=_create_body(), headers=_headers("alice@example.com")
        )
    ).json()

    async def _fake_run_now(workspace_id: int, scheduled_task_id: str) -> bool:
        raise AssertionError("run_now must not be reached for a non-owned task")

    auth_app.state.scheduled_task_run_now = _fake_run_now
    resp = await auth_client.post(
        f"/v1/scheduled-tasks/{created['id']}/run", headers=_headers("bob@example.com")
    )
    assert resp.status_code == 404, resp.text


async def test_run_now_503_when_scheduler_not_running(
    auth_client: httpx.AsyncClient, auth_app: FastAPI, db_uri: str
) -> None:
    """With no run-now trigger wired, the endpoint reports the subsystem is down."""
    _make_user(db_uri)
    created = (
        await auth_client.post("/v1/scheduled-tasks", json=_create_body(), headers=_headers())
    ).json()
    auth_app.state.scheduled_task_run_now = None
    resp = await auth_client.post(f"/v1/scheduled-tasks/{created['id']}/run", headers=_headers())
    assert resp.status_code == 503, resp.text


@pytest.mark.parametrize("auth_app", [True], indirect=True)
@pytest.mark.parametrize("scheduler_available", [True, False])
async def test_database_scheduler_crud_uses_persisted_next_run(
    auth_app: FastAPI,
    auth_client: httpx.AsyncClient,
    db_uri: str,
    scheduler_available: bool,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from datetime import datetime

    # The opt-in scheduler has no per-task timers to update; each request persists
    # its schedule and renders that same value without another scheduler lookup.
    assert isinstance(auth_app.state.scheduled_task_scheduler, PersistentTaskScheduler)
    assert auth_app.state.scheduled_task_scheduler.is_started
    store = SqlAlchemyScheduledTaskStore(db_uri)
    if not scheduler_available:
        await auth_app.state.scheduled_task_scheduler.stop()
        monkeypatch.setattr(auth_app.state, "scheduled_task_scheduler", None)
    created = await auth_client.post(
        "/v1/scheduled-tasks", json=_create_body(), headers=_headers()
    )
    assert created.status_code == 200, created.text
    task = created.json()
    assert (
        datetime.fromisoformat(task["next_run_at"]).timestamp()
        == store.get(task["id"]).next_run_at
    )
    url = f"/v1/scheduled-tasks/{task['id']}"
    fetched = await auth_client.get(url, headers=_headers())
    assert fetched.status_code == 200, fetched.text
    assert fetched.json()["next_run_at"] == task["next_run_at"]
    listed = await auth_client.get("/v1/scheduled-tasks", headers=_headers())
    assert listed.status_code == 200, listed.text
    assert listed.json()["scheduled_tasks"][0]["next_run_at"] == task["next_run_at"]
    for edit in ({"rrule": "FREQ=DAILY;BYHOUR=17"}, {"timezone": "Asia/Tokyo"}):
        changed = await auth_client.patch(url, json=edit, headers=_headers())
        assert changed.status_code == 200, changed.text
        assert all(changed.json()[key] == value for key, value in edit.items())
        assert changed.json()["next_run_at"] != fetched.json()["next_run_at"]
        assert (
            datetime.fromisoformat(changed.json()["next_run_at"]).timestamp()
            == store.get(task["id"]).next_run_at
        )
        fetched = changed
    paused = await auth_client.patch(url, json={"state": "paused"}, headers=_headers())
    assert paused.status_code == 200, paused.text
    assert paused.json()["next_run_at"] is None
    resumed = await auth_client.patch(url, json={"state": "active"}, headers=_headers())
    assert resumed.status_code == 200, resumed.text
    assert resumed.json()["next_run_at"] is not None
    deleted = await auth_client.delete(url, headers=_headers())
    assert deleted.status_code == 200, deleted.text
    assert store.get(task["id"]) is None


@pytest.mark.parametrize("load_fails", [False, True])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-5128460e312f8f"
)
async def test_legacy_retry_keeps_tasks_created_and_edited_during_load(
    auth_app, db_uri, monkeypatch, load_fails
):
    import asyncio
    from threading import Event

    from tests._helpers.polling import poll_until_async

    store = SqlAlchemyScheduledTaskStore(db_uri)
    existing = store.create(
        "0123456789abcdef0123456789abcdef",
        "existing",
        "prompt",
        "FREQ=DAILY;BYHOUR=9",
        "alice@example.com",
        builtin_agent_id(CLAUDE_NATIVE_AGENT_NAME),
        "UTC",
    )
    entered, release = asyncio.Event(), Event()
    loop = asyncio.get_running_loop()
    load = SqlAlchemyScheduledTaskStore.list_active_all_workspaces
    attempts = 0

    def fail_then_snapshot(self):
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise RuntimeError("temporary database outage")
        snapshot = load(self)
        loop.call_soon_threadsafe(entered.set)
        assert release.wait(10), "Startup snapshot was never released"
        if load_fails and attempts == 2:
            raise RuntimeError("database read failed after route mutations")
        return snapshot

    monkeypatch.setattr(
        SqlAlchemyScheduledTaskStore, "list_active_all_workspaces", fail_then_snapshot
    )
    async with auth_app.router.lifespan_context(auth_app):
        assert auth_app.state.scheduled_task_scheduler is None
        try:
            await asyncio.wait_for(entered.wait(), 10)
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=auth_app), base_url="http://test"
            ) as client:
                created = await client.post(
                    "/v1/scheduled-tasks", json=_create_body(), headers=_headers()
                )
                assert created.status_code == 200, created.text
                edited = await client.patch(
                    f"/v1/scheduled-tasks/{existing.id}",
                    json={"rrule": "FREQ=DAILY;BYHOUR=17", "timezone": "Asia/Tokyo"},
                    headers=_headers(),
                )
                assert edited.status_code == 200, edited.text
                assert created.json()["next_run_at"] is not None
                assert edited.json()["next_run_at"] is not None
        finally:
            release.set()
        await poll_until_async(
            lambda: (
                auth_app.state.scheduled_task_scheduler is not None
                and auth_app.state.scheduled_task_scheduler.is_started
            ),
            timeout_s=10,
        )
        scheduler = auth_app.state.scheduled_task_scheduler
        assert scheduler.job_count == 2
        assert scheduler.next_run_at(created.json()["id"]) == created.json()["next_run_at"]
        assert scheduler.next_run_at(existing.id) == edited.json()["next_run_at"]
