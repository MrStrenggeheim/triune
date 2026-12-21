# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Exercise the browser relay through a real local worker socket with synthetic data."""

import asyncio
import base64
import json
import os
from contextlib import asynccontextmanager

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from omnigent.server.auth import UnifiedAuthProvider
from omnigent.server.routes.vault import create_vault_router
from omnigent.server.routes.vault_browser import _command_valid, _destination
from omnigent.stores.preference_store.sqlalchemy_store import SqlAlchemyPreferenceStore
from omnigent.vault import VaultEnvelope, VaultWrite

PATH = "/v1/vault/browser"
ORIGIN = "https://preview.example.test:8445"
SITE = "https://signin.example.test"
OWNER = {"Origin": ORIGIN, "Host": "preview.example.test:8445", "X-Forwarded-Email": "alice"}
SUBMIT = {"op": "submit", "username": "synthetic-user", "password": "synthetic-test-value"}
FRAME = {
    "ok": True,
    "origin": SITE,
    "width": 1280,
    "height": 800,
    "image": "data:image/jpeg;base64," + base64.b64encode(b"\xff\xd8mock\xff\xd9").decode(),
}


@pytest.fixture
def relay(db_uri, monkeypatch):
    from tempfile import TemporaryDirectory

    monkeypatch.setenv("OMNIGENT_LOCAL_SINGLE_USER", "0")
    monkeypatch.setenv("PREVIEW_ORIGIN", ORIGIN)
    store = SqlAlchemyPreferenceStore(db_uri, authority_id="test-vault")
    initial = store.read_vault(user_id="alice")
    envelope = VaultEnvelope(
        version=1,
        salt=base64.b64encode(os.urandom(16)).decode(),
        iv=base64.b64encode(os.urandom(12)).decode(),
        ciphertext=base64.b64encode(os.urandom(48)).decode(),
    )
    write = VaultWrite(
        scope=initial.scope, binding=initial.binding, expected_revision=0, envelope=envelope
    )
    revision = store.write_vault(write, user_id="alice")
    start = {
        "op": "start",
        "url": SITE + "/login",
        "origin": SITE,
        "binding": initial.binding,
        "revision": revision,
    }
    commands = []
    replies = [{"ok": True, "ready": True}, FRAME, FRAME]

    async def worker(reader, writer):
        try:
            while line := await reader.readline():
                commands.append(json.loads(line))
                writer.write(json.dumps(replies.pop(0)).encode() + b"\n")
                await writer.drain()
        finally:
            writer.close()

    # Keep the Unix socket path below the kernel limit on deep checkout paths.
    with TemporaryDirectory() as root:
        path = f"{root}/worker.sock"
        monkeypatch.setenv("TRIUNE_VAULT_BROWSER_SOCKET", path)

        @asynccontextmanager
        async def lifespan(_app):
            server = await asyncio.start_unix_server(worker, path)
            os.chmod(path, 0o600)
            async with server:
                yield

        app = FastAPI(lifespan=lifespan)
        app.include_router(
            create_vault_router(store, UnifiedAuthProvider(source="header")), prefix="/v1"
        )
        with TestClient(app) as client:
            yield client, start, commands, replies, store, write


def test_main_application_serves_browser_before_spa(db_uri, tmp_path, monkeypatch):
    import socket
    from tempfile import TemporaryDirectory

    from omnigent.runtime.agent_cache import AgentCache
    from omnigent.server.app import create_app
    from omnigent.stores.agent_store.sqlalchemy_store import SqlAlchemyAgentStore
    from omnigent.stores.artifact_store.local import LocalArtifactStore
    from omnigent.stores.conversation_store.sqlalchemy_store import SqlAlchemyConversationStore
    from omnigent.stores.file_store.sqlalchemy_store import SqlAlchemyFileStore

    monkeypatch.setenv("OMNIGENT_WS_ALLOWED_ORIGINS", ORIGIN)
    monkeypatch.setenv("PREVIEW_ORIGIN", ORIGIN)
    artifacts = LocalArtifactStore(str(tmp_path / "artifacts"))
    app = create_app(
        SqlAlchemyAgentStore(db_uri),
        SqlAlchemyFileStore(db_uri),
        SqlAlchemyConversationStore(db_uri),
        artifacts,
        AgentCache(artifact_store=artifacts, cache_dir=tmp_path / "cache"),
        vault_store=SqlAlchemyPreferenceStore(db_uri, authority_id="test-vault"),
    )
    with (
        TemporaryDirectory() as root,
        socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener,
    ):
        path = f"{root}/worker.sock"
        listener.bind(path)
        listener.listen()
        os.chmod(path, 0o600)
        monkeypatch.setenv("TRIUNE_VAULT_BROWSER_SOCKET", path)
        client = TestClient(app, base_url=ORIGIN)
        assert client.get(PATH, headers=OWNER).json() == {"available": True}
        with client.websocket_connect(PATH, headers=OWNER) as ws:
            ws.send_json(
                {
                    "op": "start",
                    "url": SITE + "/",
                    "origin": SITE,
                    "binding": "b" * 64,
                    "revision": 1,
                },
                mode="binary",
            )
            assert ws.receive_json() == {"ok": False, "reason": "unavailable"}
        listener.setblocking(False)
        with pytest.raises(BlockingIOError):
            listener.accept()


def test_vault_socket_is_owner_bound_and_one_submission_only(relay, monkeypatch):
    client, start, commands, *_ = relay
    response = client.get(PATH, headers=OWNER)
    assert (
        response.json() == {"available": True} and "no-store" in response.headers["cache-control"]
    )
    for headers in (
        {},
        OWNER | {"Origin": "https://other.example.test"},
        OWNER | {"Host": "other.example.test"},
        OWNER | {"Sec-Fetch-Site": "cross-site"},
    ):
        with pytest.raises(WebSocketDisconnect), client.websocket_connect(PATH, headers=headers):
            pytest.fail("untrusted caller accepted")
    for headers, request in [
        (OWNER | {"X-Forwarded-Email": "bob"}, start),
        (OWNER, start | {"revision": 7}),
    ]:
        with client.websocket_connect(PATH, headers=headers) as ws:
            ws.send_json(request, mode="binary")
            assert not ws.receive_json()["ok"]
    assert commands == []
    with client.websocket_connect(PATH, headers=OWNER) as ws:
        ws.send_json(start, mode="binary")
        assert ws.receive_json() == {"ok": True, "ready": True}
        assert commands == [{"op": "start", "url": start["url"], "origin": SITE}]
        with pytest.raises(WebSocketDisconnect), client.websocket_connect(PATH, headers=OWNER):
            pytest.fail("worker shared across tabs")
        ws.send_json(SUBMIT, mode="binary")
        assert ws.receive_json() == FRAME
        ws.send_json({"op": "click", "x": 0, "y": 1}, mode="binary")
        assert ws.receive_json() == FRAME
        ws.send_json(SUBMIT, mode="binary")
        assert not ws.receive_json()["ok"]
        assert commands.count(SUBMIT) == 1
    monkeypatch.delenv("TRIUNE_VAULT_BROWSER_SOCKET")
    assert client.get(PATH, headers=OWNER).status_code == 404


def test_revision_change_aborts_before_submit(relay):
    client, start, commands, _, store, write = relay
    with client.websocket_connect(PATH, headers=OWNER) as ws:
        ws.send_json(start, mode="binary")
        assert ws.receive_json()["ready"]
        store.write_vault(write.model_copy(update={"expected_revision": 1}), user_id="alice")
        ws.send_json(SUBMIT, mode="binary")
        assert not ws.receive_json()["ok"]
    assert [r["op"] for r in commands] == ["start"]


@pytest.mark.parametrize(
    "reply",
    [
        FRAME,
        {"ok": False, "reason": "ambiguous", "detail": "sensitive"},
        {"ok": False, "reason": "sensitive"},
        {"ok": True, "ready": True, "html": "sensitive"},
    ],
)
def test_worker_preflight_never_forwards_unapproved_data(relay, reply):
    client, start, commands, replies, *_ = relay
    replies[0] = reply
    with client.websocket_connect(PATH, headers=OWNER) as ws:
        ws.send_json(start, mode="binary")
        assert ws.receive_json() == {
            "ok": False,
            "reason": "ambiguous" if reply.get("reason") == "ambiguous" else "unavailable",
        }
    assert len(commands) == 1


def test_relay_rejects_ambiguous_destinations_and_early_input():
    for url in [
        "http://insecure.test/",
        "https://127.0.0.1/",
        "https://user@secure.test/",
        "https://site.test:444/",
        "https://foo.local/",
        SITE + "/?login",
        SITE + "/#ok",
        SITE + "/%2e%2e/",
    ]:
        with pytest.raises(ValueError):
            _destination(
                {
                    "op": "start",
                    "url": url,
                    "origin": url.rstrip("/"),
                    "revision": 1,
                    "binding": "b",
                }
            )
    assert not _command_valid({"op": "frame"}, submit=True)
    assert not _command_valid({"op": "click", "x": True, "y": 1}, submit=False)
    assert not _command_valid({"op": "key", "key": "F12"}, submit=False)
    assert not _command_valid({"op": "text", "text": "line\nbreak"}, submit=False)
    assert _command_valid({"op": "text", "text": "test"}, submit=False)
    assert _command_valid({"op": "scroll", "deltaY": 200}, submit=False)
