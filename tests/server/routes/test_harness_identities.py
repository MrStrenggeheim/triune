# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Identity metadata against a real store with synthetic host terminal replies."""

import asyncio
from collections.abc import AsyncIterator
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import httpx
import pytest
from asgiref.testing import ApplicationCommunicator
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse

from omnigent.db.account_authority import account_authority_scope, bind_account_authority
from omnigent.db.db_models import workspace_scope
from omnigent.errors import OmnigentError
from omnigent.host.frames import CAP_HARNESS_ACCOUNTS, CAP_HARNESS_LOGIN_TERMINAL
from omnigent.preference_sync import PreferenceMutation
from omnigent.server.accounts_store import SqlAlchemyAccountStore
from omnigent.server.auth import UnifiedAuthProvider
from omnigent.server.host_registry import HostRegistry
from omnigent.server.routes.hosts import create_hosts_router
from omnigent.stores.harness_identity_store import Profile, QuotaSource, identity_key
from omnigent.stores.host_store import HostStore
from omnigent.stores.preference_store.sqlalchemy_store import SqlAlchemyPreferenceStore
from tests.server.helpers import websocket_scope

OWNER = "owner@example.test"
OTHER = {"X-Forwarded-Email": "other@example.test"}
ROOT = "/v1/harness-identities"
HOST, SECOND = "1" * 32, "2" * 32
ACCOUNT = "a" * 32
LOCAL = f"/v1/hosts/{HOST}/harnesses/codex-native/accounts"
PROFILE = {"host_id": HOST, "account_id": ACCOUNT}
CREATE = {**PROFILE, "name": "Team", "harness": "codex-native"}


@pytest.fixture
async def api(
    db_uri: str, monkeypatch: pytest.MonkeyPatch
) -> AsyncIterator[tuple[httpx.AsyncClient, dict, AsyncMock]]:
    hosts = HostStore(db_uri)
    registry = HostRegistry()
    connections = {}
    for host_id in (HOST, SECOND):
        hosts.upsert_on_connect(host_id, host_id, OWNER)
        connections[host_id] = SimpleNamespace(
            host_id=host_id,
            owner=OWNER,
            account_generation=None,
            registered_with_managed_token=False,
            hello=SimpleNamespace(capabilities=[CAP_HARNESS_ACCOUNTS]),
        )
    monkeypatch.setattr(registry, "get", connections.get)
    rpc = AsyncMock(
        return_value={
            "accounts": [
                {"id": ACCOUNT, "name": "Local", "signed_in": False, "ignored": "private-marker"},
                {"id": "b" * 32, "name": "Local"},
            ]
        }
    )
    monkeypatch.setattr("omnigent.server.workbench_terminal_service.request_host_terminal", rpc)
    app = FastAPI()
    app.include_router(
        create_hosts_router(
            registry,
            hosts,
            Mock(),
            auth_provider=UnifiedAuthProvider(source="header", local_single_user=False),
        ),
        prefix="/v1",
    )

    @app.exception_handler(OmnigentError)
    async def app_error(request: Request, exc: OmnigentError) -> JSONResponse:
        return JSONResponse({"error": exc.message}, status_code=exc.http_status)

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="http://test",
        headers={"X-Forwarded-Email": OWNER},
    ) as client:
        yield client, connections, rpc


@pytest.mark.parametrize("account_id", [None, ACCOUNT], ids=["machine", "named"])
async def test_login_rejects_rotation_during_host_lookup(db_uri, monkeypatch, account_id):
    monkeypatch.setenv("OMNIGENT_FEATURES", "harness_install")
    users = SqlAlchemyAccountStore(db_uri)
    original = users.create_user_with_password("alice", "synthetic-hash")
    hosts = HostStore(db_uri)
    with account_authority_scope("alice", original.account_generation):
        hosts.upsert_on_connect(HOST, "fixture", "alice")
    registry = HostRegistry()
    auth = Mock()

    def authenticate(request):
        bind_account_authority("alice", original.account_generation)
        return "alice"

    auth.get_user_id.side_effect = authenticate
    lookup = hosts.get_host

    def rotate(host_id):
        generation = users.update_password("alice", "replacement", revoke_sessions=True)
        conn = SimpleNamespace(
            host_id=HOST,
            owner="alice",
            account_generation=generation,
            registered_with_managed_token=False,
            hello=SimpleNamespace(capabilities=[CAP_HARNESS_ACCOUNTS, CAP_HARNESS_LOGIN_TERMINAL]),
        )
        monkeypatch.setattr(registry, "get", lambda _: conn)
        return lookup(host_id)

    monkeypatch.setattr(hosts, "get_host", rotate)
    app = FastAPI()
    app.include_router(
        create_hosts_router(registry, hosts, Mock(), auth_provider=auth), prefix="/v1"
    )
    scope = websocket_scope(f"/v1/hosts/{HOST}/harnesses/codex/login")
    if account_id is not None:
        scope["query_string"] = f"account_id={account_id}".encode("ascii")
    login = ApplicationCommunicator(app, scope)
    await login.send_input({"type": "websocket.connect"})
    response = await login.receive_output(timeout=5)
    assert response["type"] == "websocket.close"
    assert response["code"] == 4403
    await login.wait(timeout=3)


async def test_machine_login_requires_explicit_null_and_owned_host(api):
    client, connections, rpc = api
    body = {"host_id": HOST, "harness": "codex-native", "name": "Team"}
    assert (await client.post(ROOT, json=body)).status_code == 422
    machine = {**body, "account_id": None}
    assert (await client.post(ROOT, json=machine, headers=OTHER)).status_code == 403
    connections[HOST].account_generation = "stale"
    assert (await client.post(ROOT, json=machine)).status_code == 403
    connections[HOST].account_generation = None
    replies = await asyncio.gather(*(client.post(ROOT, json=machine) for _ in range(2)))
    assert sorted(r.status_code for r in replies) == [200, 409]
    identity = next(r for r in replies if r.status_code == 200).json()["identities"][0]
    assert identity["profiles"] == [{"host_id": HOST, "account_id": None}]
    path = f"{ROOT}/{identity['id']}/profiles"
    assert (await client.post(path, json={"host_id": SECOND})).status_code == 422
    link = {"host_id": SECOND, "account_id": None}
    conn = connections.pop(SECOND)
    assert (await client.post(path, json=link)).status_code == 409
    connections[SECOND] = conn
    linked = (await client.post(path, json=link)).json()
    assert linked["identities"][0]["profiles"] == [*identity["profiles"], link]
    assert (await client.post(ROOT, json={**machine, **link})).status_code == 409
    connections.clear()
    assert (await client.get(ROOT)).json() == linked
    assert (await client.delete(f"{path}/{HOST}")).json()["identities"][0]["profiles"] == [link]
    assert (await client.delete(f"{path}/{SECOND}")).json() == {"identities": []}
    rpc.assert_not_awaited()


async def test_machine_login_coexists_with_named_profiles_and_other_harness(api):
    client, _, rpc = api
    for harness in ("codex-native", "claude-native"):
        machine = {**CREATE, "harness": harness, "account_id": None}
        assert (await client.post(ROOT, json=machine)).status_code == 200
    rpc.assert_not_awaited()
    identities = (await client.post(ROOT, json=CREATE)).json()["identities"]
    assert [i["profiles"][0]["account_id"] for i in identities] == [None, None, ACCOUNT]
    path = f"{ROOT}/{identities[2]['id']}/profiles"
    assert (await client.post(path, json={"host_id": HOST, "account_id": None})).status_code == 409
    link = {"host_id": SECOND, "account_id": None}
    assert (await client.post(path, json=link)).json()["identities"][2]["profiles"] == [
        PROFILE,
        link,
    ]
    rpc.assert_awaited_once()


async def test_same_names_concurrent_links_and_preferences(api):
    client, _, _ = api
    replies = await asyncio.gather(*(client.post(ROOT, json=CREATE) for _ in range(2)))
    assert sorted(r.status_code for r in replies) == [200, 409]
    first = (await client.get(ROOT)).json()["identities"][0]
    assert first == {
        "id": first["id"],
        "name": "Team",
        "harness": "codex-native",
        "preferred": False,
        "profiles": [PROFILE],
    }
    second = (await client.post(ROOT, json={**CREATE, "account_id": "b" * 32})).json()[
        "identities"
    ][1]
    assert second["id"] != first["id"] and second["name"] == first["name"]
    third = (await client.post(ROOT, json={**CREATE, "harness": "claude-native"})).json()[
        "identities"
    ][2]
    targets = [f"{ROOT}/{item['id']}" for item in (first, second, third)]
    replies = await asyncio.gather(
        *(client.patch(path, json={"preferred": True}) for path in targets)
    )
    assert all(r.status_code == 200 for r in replies)
    identities = (await client.get(ROOT)).json()["identities"]
    assert sum(i["preferred"] for i in identities[:2]) == 1
    assert identities[2]["preferred"]
    chosen = next(i for i in identities[:2] if i["preferred"])
    result = await client.patch(
        f"{ROOT}/{chosen['id']}", json={"preferred": False, "name": " New "}
    )
    assert [i["preferred"] for i in result.json()["identities"]] == [False, False, True]
    assert "New" in result.text
    link = {**PROFILE, "host_id": SECOND}
    replies = await asyncio.gather(
        *(client.post(f"{path}/profiles", json=link) for path in targets[:2])
    )
    assert sorted(r.status_code for r in replies) == [200, 409]
    assert (
        await client.post(f"{targets[0]}/profiles", json={**PROFILE, "account_id": "b" * 32})
    ).status_code == 409


async def test_private_offline_unlink_and_safe_removal(api, db_uri):
    client, connections, rpc = api
    created = (await client.post(ROOT, json=CREATE)).json()
    assert list(created) == ["identities"]
    path = f"{ROOT}/{created['identities'][0]['id']}"
    rpc.reset_mock()
    assert (await client.get(ROOT, headers=OTHER)).json() == {"identities": []}
    assert (await client.post(ROOT, headers=OTHER, json=CREATE)).status_code == 403
    assert (await client.patch(path, headers=OTHER, json={"preferred": True})).status_code == 404
    assert (await client.post(f"{path}/profiles", headers=OTHER, json=PROFILE)).status_code == 404
    assert (await client.delete(f"{path}/profiles/{HOST}", headers=OTHER)).status_code == 404
    assert (await client.delete(f"{LOCAL}/{ACCOUNT}")).status_code == 409
    rpc.assert_not_awaited()
    link = {**PROFILE, "host_id": SECOND}
    result = await client.post(f"{path}/profiles", json=link)
    assert result.json()["identities"][0]["profiles"] == [PROFILE, link]
    assert len(HostStore(db_uri).harness_identities.read(OWNER).identities[0].profiles) == 2
    conn = connections.pop(HOST)
    rpc.reset_mock()
    result = await client.delete(f"{path}/profiles/{HOST}")
    assert result.json()["identities"][0]["profiles"] == [link]
    assert (await client.delete(f"{path}/profiles/{SECOND}")).json() == {"identities": []}
    rpc.assert_not_awaited()
    connections[HOST] = conn
    assert (await client.delete(f"{LOCAL}/{ACCOUNT}")).status_code == 204
    rpc.assert_awaited_once()


async def test_removal_invalidates_inflight_inventory(api):
    client, _, rpc = api
    ready = asyncio.Event()
    resume = asyncio.Event()

    async def delayed_reply(registry, conn, frame):
        if frame.params["action"] == "list":
            ready.set()
            await resume.wait()
        return rpc.return_value

    rpc.side_effect = delayed_reply
    linking = asyncio.create_task(client.post(ROOT, json=CREATE))
    await asyncio.wait_for(ready.wait(), timeout=5)
    try:
        assert (await client.delete(f"{LOCAL}/{ACCOUNT}")).status_code == 204
    finally:
        resume.set()
    assert (await linking).status_code == 409
    assert (await client.get(ROOT)).json() == {"identities": []}


@pytest.mark.parametrize("account_id", [ACCOUNT, "default"])
async def test_logout_requires_confirmation_and_preserves_owned_links(api, account_id, db_uri):
    client, connections, rpc = api
    body = {**CREATE, "account_id": None if account_id == "default" else ACCOUNT}
    linked = (await client.post(ROOT, json=body)).json()
    assert linked["identities"]
    store = HostStore(db_uri).harness_identities
    store.remember_quota_source(
        OWNER,
        None,
        store.read(OWNER).revision,
        "chat",
        QuotaSource(
            identity=linked["identities"][0]["id"], host_id=HOST, group="group", binding="binding"
        ),
    )
    assert (await client.get(ROOT)).json() == linked
    rpc.reset_mock()
    url = f"{LOCAL}/{account_id}/logout"
    confirm = {"confirm": True}
    for invalid in (
        {},
        {"confirm": False},
        {"confirm": 1},
        {"confirm": "true"},
        {**confirm, "all": True},
    ):
        assert (await client.post(url, json=invalid)).status_code == 422
    assert (await client.post(url, headers=OTHER, json=confirm)).status_code == 403
    assert (await client.post(f"{LOCAL}/unknown/logout", json=confirm)).status_code == 422
    assert (
        await client.post(url.replace("codex-native", "claude-sdk"), json=confirm)
    ).status_code == 404
    connections[HOST].account_generation = "stale"
    assert (await client.post(url, json=confirm)).status_code == 403
    connections[HOST].account_generation = None
    rpc.assert_not_awaited()
    rpc.return_value = {"signed_in": False, "ignored": "private-marker"}
    assert "chat" in store.read(OWNER).quota_sources
    assert (await client.post(url, json=confirm)).json() == {"signed_in": False}
    assert not store.read(OWNER).quota_sources
    assert rpc.await_args.args[1] is connections[HOST]
    assert rpc.await_args.args[2].params == {
        "action": "logout",
        "account_id": account_id,
        "harness": "codex-native",
    }
    rpc.return_value = {"signed_in": 0}
    assert (await client.post(url, json=confirm)).status_code == 502
    rpc.side_effect = HTTPException(409, "private-marker")
    failed = await client.post(url, json=confirm)
    assert failed.status_code == 409 and "private-marker" not in failed.text
    assert (await client.get(ROOT)).json() == linked


async def test_inventory_and_explicit_check(api):
    client, connections, rpc = api
    check = f"{LOCAL}/{ACCOUNT}/check"
    assert (await client.post(check, headers=OTHER)).status_code == 403
    assert (await client.post(ROOT, json={**CREATE, "account_id": "default"})).status_code == 422
    assert (await client.post(ROOT, json={**CREATE, "token": "invalid"})).status_code == 422
    connections[HOST].account_generation = "stale"
    assert (await client.post(ROOT, json=CREATE)).status_code == 403
    connections[HOST].account_generation = None
    rpc.assert_not_awaited()
    assert (await client.post(ROOT, json={**CREATE, "account_id": "c" * 32})).status_code == 404
    inventory = await client.get(LOCAL)
    assert [a["signed_in"] for a in inventory.json()["accounts"]] == [False, None]
    assert "private-marker" not in inventory.text
    assert (await client.post(check)).json() == {"signed_in": True}
    assert rpc.await_args.args[2].params == {
        "action": "check",
        "account_id": ACCOUNT,
        "harness": "codex-native",
    }
    rpc.side_effect = HTTPException(400, "private-marker")
    failed = await client.post(check)
    assert failed.status_code == 400 and "private-marker" not in failed.text
    client.headers.clear()
    assert (await client.get(ROOT)).status_code == 401


def test_registration_and_preference_namespace(db_uri):
    users = SqlAlchemyAccountStore(db_uri)
    account = users.create_user_with_password("alice", "synthetic-hash")
    hosts = HostStore(db_uri)
    store = hosts.harness_identities
    prefs = SqlAlchemyPreferenceStore(db_uri, authority_id="test-authority")
    with account_authority_scope("alice", account.account_generation):
        hosts.upsert_on_connect(HOST, "fixture", "alice")
        store.link(
            "alice", 0, "codex-native", Profile(**PROFILE), identity_id=None, name="Private"
        )
        assert not prefs.read(user_id="alice").entries
        prefs.apply(
            PreferenceMutation(
                protocol_version=1,
                identity=prefs.identity("alice"),
                operation_id=uuid4(),
                installation_id="fixture",
                key={"kind": "harness_args", "name": identity_key(account.account_generation)},
                expected_version=0,
                value=["--fixture"],
                resolves=[],
            ),
            user_id="alice",
        )
        assert "Private" not in prefs.read(user_id="alice").model_dump_json()
        assert store.read("alice").identities[0].name == "Private"
        with workspace_scope(42):
            assert not store.read("alice").identities
        new = users.update_password("alice", "replacement", revoke_sessions=True)
        with pytest.raises(OmnigentError):
            store.read("alice")
    with account_authority_scope("alice", new):
        assert store.read("alice").identities[0].name == "Private"
    assert users.delete_user("alice")
    recreated = users.create_user_with_password("alice", "synthetic-hash")
    with account_authority_scope("alice", recreated.account_generation):
        assert not store.read("alice").identities
    with account_authority_scope("alice", new), pytest.raises(OmnigentError):
        store.read("alice")
