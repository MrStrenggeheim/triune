# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Web session creation survives a missing response without accepting two first inputs."""

import asyncio
import json
from typing import Any
from uuid import uuid4

import httpx
import pytest
from sqlalchemy import select

from omnigent.db.db_models import SqlSessionCommandReceipt
from omnigent.server.routes.sessions import routes_core
from omnigent.server.session_command_receipts import SessionCommandReceipts
from omnigent.stores.permission_store.sqlalchemy_store import SqlAlchemyPermissionStore
from tests.server.helpers import build_agent_bundle, create_test_agent
from tests.server.integration.test_managed_startup_inputs import (
    _INPUT,
    _Env,
    _session_count,
)
from tests.server.integration.test_managed_startup_inputs import (
    startup_env as startup_env,
)
from tests.server.integration.test_managed_startup_inputs import (
    teardown_env as teardown_env,
)

pytestmark = pytest.mark.asyncio
TOKEN = "omnigent.client_create_token"


@pytest.mark.parametrize("before_insert", [True, False])
async def test_tab_closed_during_first_send(
    startup_env: _Env,
    client: httpx.AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    before_insert: bool,
):
    env = startup_env
    agent = await create_test_agent(env.client)
    before = await _session_count(env)
    token = uuid4().hex
    body = {
        "labels": {TOKEN: token},
        "agent_id": agent["id"],
        "host_type": "managed",
        "initial_input": _INPUT,
    }
    entered, release = asyncio.Event(), asyncio.Event()
    target = routes_core if before_insert else env.app.state.startup_inputs
    stage = "_create_session_from_existing_agent" if before_insert else "enqueue"
    original = getattr(target, stage)
    attempts = 0

    async def hold_first(*args: Any, **kwargs: Any):
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            entered.set()
            await release.wait()
        return await original(*args, **kwargs)

    monkeypatch.setattr(target, stage, hold_first)
    first = asyncio.create_task(env.client.post("/v1/sessions", json=body))
    try:
        await asyncio.wait_for(entered.wait(), 5)
        if before_insert:
            assert await _session_count(env) == before
        first.cancel()
        racing = await env.client.post("/v1/sessions", json=body)
        assert racing.status_code == 409, racing.text
    finally:
        release.set()
        await asyncio.gather(first, return_exceptions=True)
    # A separate app with new stores and no launch tracker shares only the isolated database.
    replay = await client.post("/v1/sessions", json=body)
    assert replay.status_code == 201, replay.text
    session_id = replay.json()["id"]
    assert attempts == 1
    assert session_id != token and replay.json()["labels"][TOKEN] == token
    [item] = env.conv_store.list_pending_inputs(session_id)
    assert replay.json()["initial_input_id"] == item.id
    changed = await env.client.post("/v1/sessions", json={**body, "initial_input": None})
    assert changed.status_code == 409
    assert await _session_count(env) == before + 1


@pytest.mark.parametrize("bundled", [False, True])
async def test_retry_after_upload_rollback_and_replay(
    startup_env: _Env, db_uri: str, bundled: bool
):
    env = startup_env
    metadata: dict[str, Any] = {
        "labels": {TOKEN: uuid4().hex},
        "host_type": "managed",
        "initial_input": _INPUT,
    }
    bundle = build_agent_bundle("uploaded")
    if not bundled:
        metadata["agent_id"] = (await create_test_agent(env.client))["id"]
    before = await _session_count(env)

    async def submit(content: bytes = b"private attachment", agent: bytes = bundle):
        files = [("initial_files", ("context.txt", content, "text/plain"))]
        if bundled:
            files.append(("bundle", ("agent.tar.gz", agent, "application/gzip")))
        return await env.client.post(
            "/v1/sessions", data={"metadata": json.dumps(metadata)}, files=files
        )

    upload = env.app.state.initial_file_upload

    async def fail(*args: Any):
        raise RuntimeError("upload failed")

    env.app.state.initial_file_upload = fail
    with pytest.raises(RuntimeError, match="upload failed"):
        await submit()
    env.app.state.initial_file_upload = upload
    assert await _session_count(env) == before
    created = await submit()
    assert created.status_code == 201, created.text
    replay = await submit()
    assert replay.status_code == 201, replay.text
    for key in ("session_id" if bundled else "id", "initial_input_id", "agent_id"):
        assert replay.json()[key] == created.json()[key]
    if bundled:
        assert replay.json() == created.json()
        assert (await submit(agent=build_agent_bundle("another"))).status_code == 409
    assert (await submit(content=b"changed attachment")).status_code == 409
    assert await _session_count(env) == before + 1
    with SessionCommandReceipts(db_uri).session("inspect_create") as db:
        [receipt] = db.scalars(select(SqlSessionCommandReceipt))
        assert json.loads(receipt.acknowledgement) == {
            "session_id": created.json()["session_id" if bundled else "id"],
            "initial_input_id": created.json()["initial_input_id"],
            "agent_id": created.json()["agent_id"],
        }


async def test_create_token_is_private_to_the_original_owner(
    auth_client: httpx.AsyncClient, db_uri: str
):
    token = uuid4().hex
    bundle = build_agent_bundle("private-agent")

    async def submit(actor: str):
        return await auth_client.post(
            "/v1/sessions",
            headers={"X-Forwarded-Email": actor},
            data={"metadata": json.dumps({"labels": {TOKEN: token}})},
            files={"bundle": ("agent.tar.gz", bundle, "application/gzip")},
        )

    owner = "owner@example.test"
    original = await submit(owner)
    assert original.status_code == 201, original.text
    session_id = original.json()["session_id"]
    assert (await submit(owner)).json() == original.json()
    other = await submit("other@example.test")
    assert other.status_code == 201 and other.json()["session_id"] != session_id
    assert SqlAlchemyPermissionStore(db_uri).revoke(owner, session_id)
    denied = await submit(owner)
    assert denied.status_code in {403, 404} and session_id not in denied.text


async def test_create_refusal_and_legacy_labels(client: httpx.AsyncClient):
    agent = await create_test_agent(client)
    legacy = {"agent_id": agent["id"], "labels": {TOKEN: "old-client"}}
    first = await client.post("/v1/sessions", json=legacy)
    second = await client.post("/v1/sessions", json=legacy)
    assert first.json()["id"] != second.json()["id"]
    body = {"agent_id": agent["id"], "labels": {TOKEN: uuid4().hex}}
    invalid = await client.post("/v1/sessions", json={**body, "initial_input": _INPUT})
    assert invalid.status_code == 422 and "initial_input requires" in invalid.text
    assert _INPUT["data"]["content"][0]["text"] not in invalid.text
    metadata = {"labels": body["labels"], "title": "private draft", "initial_input": _INPUT}
    invalid_bundle = await client.post(
        "/v1/sessions",
        data={"metadata": json.dumps(metadata)},
        files={"bundle": ("agent.tar.gz", build_agent_bundle("another"), "application/gzip")},
    )
    assert invalid_bundle.status_code == 400 and "initial_input requires" in invalid_bundle.text
    assert "private draft" not in invalid_bundle.text
    refused = await client.post("/v1/sessions", json={**body, "model_override": "--unsafe"})
    assert refused.status_code == 400 and "model_override" in refused.text
    created = await client.post("/v1/sessions", json=body)
    assert created.status_code == 201, created.text
    url = f"/v1/sessions/{created.json()['id']}"
    changed = await client.patch(url, json={"labels": {TOKEN: uuid4().hex}})
    assert changed.status_code == 400
    fork = await client.post(url + "/fork", json={})
    assert fork.status_code == 201, fork.text
    assert TOKEN not in fork.json()["labels"]


async def test_launch_refusal_after_acceptance_keeps_the_original_chat(startup_env: _Env):
    env = startup_env
    agent = await create_test_agent(env.client)
    before = await _session_count(env)
    body = {
        "labels": {TOKEN: uuid4().hex},
        "agent_id": agent["id"],
        "host_type": "managed",
        "initial_input": _INPUT,
    }
    env.app.state.managed_launches = None
    refused = await env.client.post("/v1/sessions", json=body)
    assert refused.status_code == 400 and "not configured" in refused.text
    assert await _session_count(env) == before + 1
    retry = await env.client.post("/v1/sessions", json=body)
    assert retry.status_code == 409
    assert await _session_count(env) == before + 1


async def test_failure_after_insert_before_create_returns(
    startup_env: _Env, monkeypatch: pytest.MonkeyPatch
):
    env = startup_env
    agent = await create_test_agent(env.client)
    before = await _session_count(env)
    body = {"agent_id": agent["id"], "labels": {TOKEN: uuid4().hex}}

    insert = env.conv_store.create_conversation

    def broken_insert(*args: Any, **kwargs: Any):
        insert(*args, **kwargs)
        raise RuntimeError("insert acknowledgement unavailable")

    with monkeypatch.context() as patch:
        patch.setattr(env.conv_store, "create_conversation", broken_insert)
        with pytest.raises(RuntimeError, match="insert acknowledgement unavailable"):
            await env.client.post("/v1/sessions", json=body)
    assert (await env.client.post("/v1/sessions", json=body)).status_code == 409
    assert await _session_count(env) == before + 1


async def test_label_without_receipt_cannot_authorize_another_create(startup_env: _Env):
    env = startup_env
    agent = await create_test_agent(env.client)
    body = {"agent_id": agent["id"], "labels": {TOKEN: uuid4().hex}}
    env.conv_store.create_conversation(**body)
    before = await _session_count(env)
    assert (await env.client.post("/v1/sessions", json=body)).status_code == 409
    assert await _session_count(env) == before
