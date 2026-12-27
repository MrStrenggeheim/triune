# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Delegated and shared agents use the launching user's private settings."""

import json
from uuid import uuid4

import pytest

from omnigent.host.frames import HostLaunchRunnerFrame, HostStatFrame, decode_host_frame
from omnigent.runner.identity import ORCHESTRATION_SOURCE_HEADER
from omnigent.runner.tool_dispatch import execute_tool
from omnigent.server.auth import LEVEL_READ
from omnigent.server.session_harness_accounts import HARNESS_ACCOUNT_LABEL
from omnigent.stores.conversation_store import CODEX_NATIVE_BYPASS_SANDBOX_LABEL_KEY
from omnigent.stores.conversation_store.sqlalchemy_store import SqlAlchemyConversationStore
from omnigent.stores.harness_identity_store import Profile
from tests.server.helpers import create_test_agent
from tests.server.integration.test_session_orchestration import (
    auth_app as auth_app,
)
from tests.server.integration.test_session_orchestration import (
    peers as peers,
)
from tests.server.integration.test_session_orchestration import (
    startup_permissions as startup_permissions,
)
from tests.server.integration.test_sessions_permissions import _register_online_host

pytestmark = pytest.mark.asyncio
_DEFAULTS = "/v1/execution-defaults"


@pytest.fixture
async def reviewer(auth_client, auth_app, peers, db_uri, monkeypatch):
    source, _, _ = peers
    host = uuid4().hex
    _register_online_host(auth_app, host, "alice")
    store = SqlAlchemyConversationStore(db_uri)
    store.set_host_id(source["id"], host, workspace="/repo")

    def answer_host(connection, payload):
        frame = decode_host_frame(payload)
        if isinstance(frame, HostStatFrame):
            connection.pending_stats[frame.request_id].set_result(
                {"status": "ok", "exists": True, "type": "directory", "canonical_path": frame.path}
            )
        elif isinstance(frame, HostLaunchRunnerFrame):
            connection.pending_launches[frame.request_id].set_result({"status": "launched"})

    monkeypatch.setattr(auth_app.state.host_registry, "send_text", answer_host)
    agent = await create_test_agent(
        auth_client,
        name="reviewer",
        user="alice",
        executor={"type": "omnigent", "config": {"harness": "claude-sdk"}},
        include_llm=False,
    )
    identities = auth_app.state.host_store.harness_identities
    account = (
        identities.link(
            "alice",
            0,
            "codex-native",
            Profile(host_id=host, account_id=None),
            identity_id=None,
            name="Alice studio",
        )
        .identities[0]
        .id
    )
    settings = {
        "harness": "codex-native",
        "account": account,
        "model": "gpt-5.4-mini",
        "effort": "high",
        "speed": "priority",
        "approval": "read-only",
    }
    saved = await auth_client.put(_DEFAULTS, json={"agent_id": agent["id"], "defaults": settings})
    assert saved.status_code == 200, saved.text
    return agent, settings, store


async def test_same_host_delegation_uses_owner_defaults(auth_client, peers, reviewer):
    agent, settings, store = reviewer
    source, _, _ = peers

    async def delegate():
        response = json.loads(
            await execute_tool(
                tool_name="sys_session_create",
                arguments=json.dumps({"agent_id": agent["id"], "placement": "same_host"}),
                server_client=auth_client,
                conversation_id=source["id"],
            )
        )
        assert "conversation_id" in response, response
        return store.get_conversation(response["conversation_id"])

    delegated = await delegate()
    assert delegated.harness_override == settings["harness"]
    assert delegated.host_id == store.get_conversation(source["id"]).host_id
    assert HARNESS_ACCOUNT_LABEL not in delegated.labels
    assert delegated.model_override == settings["model"]
    assert delegated.reasoning_effort == settings["effort"]
    assert delegated.codex_service_tier == settings["speed"]
    assert delegated.terminal_launch_args[:2] == ["--sandbox", "read-only"]
    # A missing link must block the next worker instead of silently using the machine login.
    store.set_host_id(source["id"], uuid4().hex, workspace="/other")
    refused = await auth_client.post(
        "/v1/sessions/orchestrated",
        headers={ORCHESTRATION_SOURCE_HEADER: source["id"]},
        json={"agent_id": agent["id"]},
    )
    assert refused.status_code == 409 and "not linked" in refused.text, refused.text


async def test_shared_agent_does_not_transfer_account_or_defaults(
    auth_client, startup_permissions, reviewer
):
    agent, settings, store = reviewer
    root = agent["_session_id"]
    private_profile = uuid4().hex
    store.set_labels(root, {HARNESS_ACCOUNT_LABEL: private_profile})
    startup_permissions.ensure_user("bob")
    startup_permissions.grant("bob", root, LEVEL_READ)
    viewer = {"X-Forwarded-Email": "bob"}
    for suffix in ("", "/agent", "/labels"):
        result = await auth_client.get(f"/v1/sessions/{root}{suffix}", headers=viewer)
        assert result.status_code == 200, result.text
        assert private_profile not in result.text
        assert settings["account"] not in result.text
        assert "Alice studio" not in result.text
    denied = await auth_client.get(f"/v1/sessions/{root}/harness-account", headers=viewer)
    assert denied.status_code == 403
    assert (await auth_client.get(_DEFAULTS, headers=viewer)).json()["agents"] == {}
    foreign = await auth_client.put(
        _DEFAULTS, headers=viewer, json={"agent_id": agent["id"], "defaults": settings}
    )
    assert foreign.status_code == 400
    own = {"model": "sonnet"}
    saved = await auth_client.put(
        _DEFAULTS, headers=viewer, json={"agent_id": agent["id"], "defaults": own}
    )
    assert saved.status_code == 200, saved.text
    response = await auth_client.post(
        "/v1/sessions", headers=viewer, json={"agent_id": agent["id"]}
    )
    assert response.status_code == 201, response.text
    copy = store.get_conversation(response.json()["id"])
    assert copy.model_override == "sonnet"
    assert copy.harness_override is None and HARNESS_ACCOUNT_LABEL not in copy.labels
    assert copy.codex_service_tier is None and copy.terminal_launch_args is None
    assert (await auth_client.get(_DEFAULTS)).json()["agents"][agent["id"]] == settings


@pytest.mark.parametrize(
    "override",
    [
        {"terminal_launch_args": ["--dangerously-bypass-approvals-and-sandbox"]},
        {"terminal_launch_args": None},
        {"harness_override": "auto"},
        {"harness_account_id": None},
        {"labels": {CODEX_NATIVE_BYPASS_SANDBOX_LABEL_KEY: "1"}},
    ],
)
async def test_independent_worker_cannot_override_restricted_permissions(
    auth_client, peers, reviewer, override
):
    agent, _, _ = reviewer
    source, _, _ = peers
    blocked = await auth_client.post(
        "/v1/sessions/orchestrated",
        headers={ORCHESTRATION_SOURCE_HEADER: source["id"]},
        json={"agent_id": agent["id"], **override},
    )
    assert blocked.status_code == 400, blocked.text


@pytest.mark.parametrize(
    ("config", "expected"),
    [
        ({"harness": "codex-native", "yolo": True}, []),
        ({"harness": "claude-native", "permission_mode": "bypassPermissions"}, []),
        ({"harness": "claude-native", "permission_mode": "plan"}, ["--permission-mode", "plan"]),
    ],
)
async def test_custom_worker_cannot_fall_back_to_bundle_bypass(
    auth_client, peers, reviewer, config, expected
):
    source, _, _ = peers
    _, _, store = reviewer
    agent = await create_test_agent(
        auth_client,
        name="unattended",
        user="alice",
        executor={"type": "omnigent", "config": config},
        include_llm=False,
    )
    delegated = await auth_client.post(
        "/v1/sessions/orchestrated",
        headers={ORCHESTRATION_SOURCE_HEADER: source["id"]},
        json={"agent_id": agent["id"]},
    )
    assert delegated.status_code == 201, delegated.text
    worker = store.get_conversation(delegated.json()["id"])
    assert (worker.terminal_launch_args or []) == expected
    assert CODEX_NATIVE_BYPASS_SANDBOX_LABEL_KEY not in worker.labels
