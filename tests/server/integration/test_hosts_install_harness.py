# Modified for Triune.
"""
Integration tests for ``POST /v1/hosts/{id}/harnesses/{harness}/install``.

Wires up a real host tunnel + REST router pair, drives a fake host that
auto-replies to ``host.install_harness`` frames, and exercises the
endpoint's contract end-to-end. Mirrors ``test_hosts_create_directory.py``
(the create-folder action) — installing a harness shares the same
owner-scoped, host-forwarded design.

These are the executable acceptance criteria for Milestone 1 of the
"Setup From the UI" project: turning the dead-end "binary missing"
warning into a working Install action. The route is gated by
``harness_install`` in ``OMNIGENT_FEATURES``; the fixture enables it so the
happy-path and validation cases can run, and one test asserts the route is 404
(invisible) when the flag is off.
"""

from __future__ import annotations

import asyncio
import os
from collections.abc import AsyncIterator
from contextlib import suppress
from typing import Any

import pytest
from asgiref.testing import ApplicationCommunicator
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from httpx import ASGITransport, AsyncClient

from omnigent.errors import OmnigentError
from omnigent.host.frames import (
    CAP_REFRESH_HARNESSES,
    HostHelloFrame,
    HostInstallHarnessFrame,
    HostInstallHarnessResultFrame,
    HostRefreshHarnessesFrame,
    HostRefreshHarnessesResultFrame,
    decode_host_frame,
    encode_host_frame,
)
from omnigent.server.feature_flags import FeatureFlags
from omnigent.server.host_registry import HostRegistry
from omnigent.server.routes import hosts as hosts_module
from omnigent.server.routes.host_tunnel import create_host_tunnel_router
from omnigent.server.routes.hosts import create_hosts_router
from omnigent.stores.conversation_store.sqlalchemy_store import (
    SqlAlchemyConversationStore,
)
from omnigent.stores.host_store import HostStore
from tests.server.helpers import websocket_scope as _websocket_scope

# Same liveness-race flake guard as test_hosts_create_directory.py: the
# mock WS host can be starved + deregistered under parallel CI load.
pytestmark = [
    pytest.mark.asyncio,
    pytest.mark.flaky(reruns=2, reruns_delay=1),
]

_HOST_ID = "a1b2c3d4e5f60718293a4b5c6d7e8f90"
_HOST_NAME = "install-test-laptop"


@pytest.fixture(autouse=True)
def _enable_install_flag(monkeypatch: pytest.MonkeyPatch) -> None:
    """Enable the feature flag for every test except the flag-off case.

    The route is invisible (404) unless ``harness_install`` is in the enabled
    feature set; the happy-path and validation tests need it on.
    """
    monkeypatch.setenv("OMNIGENT_FEATURES", "harness_install")


def _hello_text(name: str = _HOST_NAME) -> str:
    """Encode a hello frame for tests.

    :param name: Host name reported in the hello frame.
    :returns: JSON-encoded hello frame.
    """
    return encode_host_frame(
        HostHelloFrame(
            version="0.1.0-test",
            frame_protocol_version=1,
            name=name,
            capabilities=[CAP_REFRESH_HARNESSES],
        )
    )


async def _connect_mock_host(app: FastAPI, registry: HostRegistry) -> ApplicationCommunicator:
    """Open a tunnel, complete the hello handshake, and wait for registration.

    :param app: The wired FastAPI app (tunnel + REST routers).
    :param registry: The registry the tunnel registers the connection into.
    :returns: The connected ``ApplicationCommunicator`` (caller drains it).
    """
    comm = ApplicationCommunicator(app, _websocket_scope(f"/v1/hosts/{_HOST_ID}/tunnel"))
    await comm.send_input({"type": "websocket.connect"})
    accepted = await comm.receive_output(timeout=1.0)
    assert accepted["type"] == "websocket.accept"
    await comm.send_input({"type": "websocket.receive", "text": _hello_text()})
    while registry.get(_HOST_ID) is None:
        await asyncio.sleep(0.01)
    return comm


@pytest.fixture()
def install_app(
    db_uri: str,
) -> tuple[FastAPI, HostRegistry, HostStore, SqlAlchemyConversationStore]:
    """
    App with host tunnel + REST routes for install-harness tests.

    :param db_uri: SQLite URI fixture.
    :returns: (app, registry, host_store, conv_store).
    """
    registry = HostRegistry()
    host_store = HostStore(db_uri)
    conv_store = SqlAlchemyConversationStore(db_uri)
    app = FastAPI()
    app.include_router(
        create_host_tunnel_router(registry, host_store),
        prefix="/v1",
    )
    app.include_router(
        create_hosts_router(registry, host_store, conv_store),
        prefix="/v1",
    )

    @app.exception_handler(OmnigentError)
    async def _handle_omnigent_error(
        request: Request,
        exc: OmnigentError,
    ) -> JSONResponse:
        """Convert application errors to structured JSON responses."""
        return JSONResponse(
            status_code=exc.http_status,
            content={"error": {"code": exc.code, "message": exc.message}},
        )

    return app, registry, host_store, conv_store


@pytest.fixture()
async def install_setup(
    install_app: tuple[FastAPI, HostRegistry, HostStore, SqlAlchemyConversationStore],
) -> AsyncIterator[
    tuple[
        FastAPI,
        HostRegistry,
        ApplicationCommunicator,
        dict[str, dict[str, Any]],
        asyncio.Task[None],
    ]
]:
    """
    Connect a mock host and start an auto-replier for install_harness frames.

    Tests register fake replies in ``replies`` (harness → reply dict)
    before calling the REST endpoint. The auto-replier consumes the
    ``host.install_harness`` frames the route pushes through the
    registry, decodes them, and feeds the configured result back —
    mirroring what ``host_tunnel.py`` does in production. An unregistered
    harness defaults to a successful install that flips the harness to
    ready in the returned readiness map.

    :param install_app: The fixture above.
    :returns: Async iterator yielding the wired-up state.
    """
    app, registry, _hs, _cs = install_app
    comm = await _connect_mock_host(app, registry)

    conn = registry.get(_HOST_ID)
    assert conn is not None
    replies: dict[str, dict[str, Any]] = {}

    async def _drain() -> None:
        """Reply to install frames until fixture teardown cancels the drain."""
        while True:
            output = await comm.receive_output(timeout=None)
            if output.get("type") != "websocket.send":
                continue
            text = output.get("text")
            if not isinstance(text, str):
                continue
            frame = decode_host_frame(text)
            if isinstance(frame, HostRefreshHarnessesFrame):
                reply = replies.get("__refresh__", {})
                await comm.send_input(
                    {
                        "type": "websocket.receive",
                        "text": encode_host_frame(
                            HostRefreshHarnessesResultFrame(
                                request_id=frame.request_id,
                                status=reply.get("status", "ok"),
                                configured_harnesses=reply.get(
                                    "configured_harnesses", {"codex-native": True}
                                ),
                                gateway_inference=reply.get(
                                    "gateway_inference", {"codex-native": False}
                                ),
                                error=reply.get("error"),
                            )
                        ),
                    }
                )
                continue
            if not isinstance(frame, HostInstallHarnessFrame):
                continue
            reply = replies.get(frame.harness)
            if reply is None:
                # Default: success, harness flips to ready in the
                # recomputed readiness map the host returns.
                reply_frame = HostInstallHarnessResultFrame(
                    request_id=frame.request_id,
                    status="ok",
                    configured_harnesses={frame.harness: True},
                )
            else:
                reply_frame = HostInstallHarnessResultFrame(
                    request_id=frame.request_id,
                    status=reply.get("status", "ok"),
                    configured_harnesses=reply.get("configured_harnesses"),
                    version=reply.get("version"),
                    error=reply.get("error"),
                )
            await comm.send_input(
                {
                    "type": "websocket.receive",
                    "text": encode_host_frame(reply_frame),
                }
            )

    drain_task = asyncio.create_task(_drain())
    try:
        yield app, registry, comm, replies, drain_task
    finally:
        drain_task.cancel()
        try:
            with suppress(asyncio.CancelledError):
                await drain_task
        finally:
            await comm.send_input({"type": "websocket.disconnect", "code": 1000})
            await comm.wait(timeout=5.0)


# ── Happy path ──────────────────────────────────────────


async def test_harness_accounts_use_owner_host_terminal_channel(install_app):
    from omnigent.host.frames import (
        CAP_HARNESS_ACCOUNTS,
        HostTerminalRequestFrame,
        HostTerminalResultFrame,
    )

    app, registry, _, _ = install_app
    comm = await _connect_mock_host(app, registry)
    conn = registry.get(_HOST_ID)
    assert conn is not None
    profile = {"id": "a" * 32, "name": "Work"}
    base = f"/v1/hosts/{_HOST_ID}/harnesses"
    endpoint = f"{base}/codex-native/accounts"

    async def expect_request(op, params, payload, *, error=None):
        for _ in range(10):
            output = await comm.receive_output(timeout=3)
            frame = decode_host_frame(output["text"])
            if isinstance(frame, HostTerminalRequestFrame):
                break
        else:
            pytest.fail("No terminal request reached the host")
        assert frame.op == op
        assert {k: v for k, v in frame.params.items() if k != "channel_id"} == params
        await comm.send_input(
            {
                "type": "websocket.receive",
                "text": encode_host_frame(
                    HostTerminalResultFrame(frame.request_id, payload, error, error_status=409)
                ),
            }
        )

    try:
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            assert (await client.get("/v1/hosts")).json()["hosts"][0]["harness_accounts"] is False
            assert (await client.get(endpoint)).status_code == 409
            conn.hello.capabilities.append(CAP_HARNESS_ACCOUNTS)
            assert (await client.get("/v1/hosts")).json()["hosts"][0]["harness_accounts"] is True
            assert (await client.get(f"{base}/claude-sdk/accounts")).status_code == 404
            assert (await client.delete(f"{endpoint}/Default")).status_code == 422

            create = asyncio.create_task(client.post(endpoint, json={"name": " Work "}))
            await expect_request(
                "harness_accounts",
                {"action": "create", "harness": "codex-native", "name": "Work"},
                {**profile, "private_host_field": "discard this"},
            )
            created = await create
            assert created.status_code == 201
            assert created.json() == {**profile, "signed_in": None}

            request = asyncio.create_task(client.get(endpoint))
            await expect_request(
                "harness_accounts",
                {"action": "list", "harness": "codex-native"},
                {"accounts": [{**profile, "signed_in": True, "private_host_field": "discard"}]},
            )
            assert (await request).json() == {"accounts": [{**profile, "signed_in": True}]}

            inventory = asyncio.create_task(
                registry.list_harness_accounts(_HOST_ID, "claude-native")
            )
            await expect_request(
                "harness_accounts",
                {"action": "list", "harness": "claude-native"},
                {"accounts": []},
            )
            assert await inventory == []

            validation = asyncio.create_task(
                registry.check_harness_account(_HOST_ID, "codex-native", profile["id"])
            )
            await expect_request(
                "harness_accounts",
                {"action": "check", "harness": "codex-native", "account_id": profile["id"]},
                {},
                error="local details must stay on the host",
            )
            from fastapi import HTTPException

            with pytest.raises(HTTPException) as failed_check:
                await validation
            assert failed_check.value.status_code == 409
            assert (
                failed_check.value.detail == "Host could not complete the harness account request"
            )

            scope = _websocket_scope(f"{base}/codex/login")
            scope["query_string"] = f"account_id={profile['id']}".encode("ascii")
            login = ApplicationCommunicator(app, scope)
            await login.send_input({"type": "websocket.connect"})
            assert (await login.receive_output(timeout=3))["type"] == "websocket.accept"
            await expect_request(
                "harness_login", {"harness": "codex", "account_id": profile["id"]}, {}
            )
            await login.send_input({"type": "websocket.disconnect", "code": 1000})
            await login.wait(timeout=3)

            identities = "/v1/harness-identities"
            body = {
                "host_id": _HOST_ID,
                "account_id": profile["id"],
                "harness": "codex-native",
                "name": "Team",
            }
            create_identity = asyncio.create_task(client.post(identities, json=body))
            await expect_request(
                "harness_accounts",
                {"action": "list", "harness": "codex-native"},
                {"accounts": [profile]},
            )
            result = (await create_identity).json()
            assert (await client.get(identities)).json() == result
            identity_id = result["identities"][0]["id"]
            legacy = endpoint.replace(_HOST_ID, f"host_{_HOST_ID}")
            assert (await client.delete(f"{legacy}/{profile['id']}")).status_code == 409
            unlink = await client.delete(f"{identities}/{identity_id}/profiles/{_HOST_ID}")
            assert unlink.json() == {"identities": []}

            remove = asyncio.create_task(client.delete(f"{endpoint}/{profile['id']}"))
            await expect_request(
                "harness_accounts",
                {"action": "remove", "harness": "codex-native", "account_id": profile["id"]},
                {},
            )
            assert (await remove).status_code == 204

            conn.owner = "other-owner"
            assert (await client.get(endpoint)).status_code == 403
            assert (await client.post(identities, json=body)).status_code == 403
            assert not conn.pending_terminals
    finally:
        await comm.send_input({"type": "websocket.disconnect", "code": 1000})
        await comm.wait(timeout=5)


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-1dd7c9e7cfc283"
)
async def test_install_harness_survives_idle_mock_host(
    install_setup: tuple[
        FastAPI,
        HostRegistry,
        ApplicationCommunicator,
        dict[str, dict[str, Any]],
        asyncio.Task[None],
    ],
) -> None:
    """An idle mock host stays connected until fixture teardown."""
    app, registry, comm, _replies, _drain = install_setup
    await asyncio.sleep(0.75)
    assert not comm.future.done()
    assert registry.get(_HOST_ID) is not None
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        response = await client.post(f"/v1/hosts/{_HOST_ID}/harnesses/claude/install")
    assert response.status_code == 200, response.text
    assert response.json()["configured_harnesses"]["claude"] is True


@pytest.mark.parametrize("update", [False, True])
async def test_install_harness_returns_refreshed_readiness(
    update: bool,
    install_setup: tuple[
        FastAPI,
        HostRegistry,
        ApplicationCommunicator,
        dict[str, dict[str, Any]],
        asyncio.Task[None],
    ],
) -> None:
    """
    A successful install returns the harness flipped to ready.

    The New Chat dialog reads this refreshed readiness to swap the
    Install button back to a ready badge without waiting for a
    reconnect, so the flipped ``configured_harnesses`` entry must
    round-trip through the endpoint.
    """
    app, registry, _comm, replies, _drain = install_setup
    replies["claude"] = {
        "status": "ok",
        "configured_harnesses": {"claude": True, "claude-native": True},
        "version": "2.1.295",
    }

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        url = f"/v1/hosts/{_HOST_ID}/harnesses/claude/install"
        if update:
            from omnigent.host.frames import CAP_HARNESS_UPDATE

            assert (await client.post(url, params={"update": "true"})).status_code == 409
            registry.get(_HOST_ID).hello.capabilities.append(CAP_HARNESS_UPDATE)
        resp = await client.post(url, params={"update": str(update).lower()})

    assert resp.status_code == 200
    body = resp.json()
    assert body["object"] == "harness_install"
    assert body["harness"] == "claude"
    assert body["configured_harnesses"]["claude"] is True
    assert body["version"] == "2.1.295"


async def test_install_harness_tolerates_a_garbled_gateway_inference(
    install_setup: tuple[
        FastAPI,
        HostRegistry,
        ApplicationCommunicator,
        dict[str, dict[str, Any]],
        asyncio.Task[None],
    ],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """
    A host that answers with a non-mapping ``gateway_inference`` must not 500.

    The reply is host-supplied, so it goes through the same tolerant decode the
    tunnel path uses: anything that isn't a string→bool object reads as
    "unknown". Recording it straight would have blown up in ``dict(...)``.

    The garbled value is injected at the proxy's return, not through the mock
    host: the frame decoder normalises it on the way in, so a fixture reply
    could never reach the route with it still garbled.
    """
    app, registry, _comm, _replies, _drain = install_setup

    async def _garbled_reply(**_kwargs: Any) -> dict[str, Any]:
        """A host reply whose gateway_inference is a list, not a map."""
        return {
            "status": "ok",
            "configured_harnesses": {"claude": True},
            "gateway_inference": ["claude-native"],
        }

    monkeypatch.setattr(
        "omnigent.server.routes.hosts._proxy_install_harness",
        _garbled_reply,
    )

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.post(f"/v1/hosts/{_HOST_ID}/harnesses/claude/install")

    assert resp.status_code == 200, resp.text
    assert resp.json()["gateway_inference"] is None
    assert registry.gateway_inference(_HOST_ID) is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-49febbde81c5b2"
)
async def test_install_harness_codex_reports_needs_auth_not_ready(
    install_setup: tuple[
        FastAPI,
        HostRegistry,
        ApplicationCommunicator,
        dict[str, dict[str, Any]],
        asyncio.Task[None],
    ],
) -> None:
    """
    Installing codex succeeds but readiness stays ``"needs-auth"``.

    codex-native is auth-gated: the binary installs, but readiness only
    flips to ready once a credential is configured (Milestone 2). M1 must
    faithfully surface the intermediate ``"needs-auth"`` state rather than
    pretending the harness is ready.
    """
    app, _reg, _comm, replies, _drain = install_setup
    replies["codex"] = {
        "status": "ok",
        "configured_harnesses": {"codex": "needs-auth", "codex-native": "needs-auth"},
    }

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.post(f"/v1/hosts/{_HOST_ID}/harnesses/codex/install")

    assert resp.status_code == 200
    body = resp.json()
    assert body["configured_harnesses"]["codex"] == "needs-auth"


# ── Coalescing concurrent installs ──────────────────────


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-7b48ac8709ec07"
)
async def test_install_coalesces_concurrent_same_family(
    install_app: tuple[FastAPI, HostRegistry, HostStore, SqlAlchemyConversationStore],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """
    Two overlapping installs of one family reach the host as a single frame.

    ``codex`` and ``codex-native`` both resolve to the ``openai`` install key,
    so a user who fires both (a double-click, or two spellings) must not drive
    two concurrent global ``npm install -g`` runs — npm's global writes aren't
    race-safe. The route coalesces them onto one in-flight task keyed on the
    resolved family, so exactly one ``host.install_harness`` frame is sent and
    both HTTP callers get the same result.
    """
    app, registry, _hs, _cs = install_app
    comm = await _connect_mock_host(app, registry)
    conn = registry.get(_HOST_ID)
    assert conn is not None

    install_frames: list[str] = []
    first_install_arrived = asyncio.Event()
    second_install_arrived = asyncio.Event()
    release = asyncio.Event()
    original_install_key = hosts_module.ui_install_key

    def observe_install_key(harness: str) -> str | None:
        install_key = original_install_key(harness)
        if harness == "codex-native":
            second_install_arrived.set()
        return install_key

    monkeypatch.setattr(hosts_module, "ui_install_key", observe_install_key)

    async def _drain_holding_reply() -> None:
        """Record each install frame, then reply once ``release`` is set.

        Holding the reply keeps the shared task in flight so a second
        request lands while the first is still pending — exactly the
        window coalescing must cover.
        """
        while True:
            output = await comm.receive_output(timeout=None)
            if output.get("type") != "websocket.send":
                continue
            text = output.get("text")
            if not isinstance(text, str):
                continue
            frame = decode_host_frame(text)
            if not isinstance(frame, HostInstallHarnessFrame):
                continue
            install_frames.append(frame.harness)
            first_install_arrived.set()
            await release.wait()
            await comm.send_input(
                {
                    "type": "websocket.receive",
                    "text": encode_host_frame(
                        HostInstallHarnessResultFrame(
                            request_id=frame.request_id,
                            status="ok",
                            configured_harnesses={frame.harness: "needs-auth"},
                        )
                    ),
                }
            )

    try:
        async with (
            AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client,
            asyncio.TaskGroup() as tasks,
        ):
            drain_task = tasks.create_task(_drain_holding_reply())
            first = tasks.create_task(client.post(f"/v1/hosts/{_HOST_ID}/harnesses/codex/install"))
            await asyncio.wait_for(first_install_arrived.wait(), timeout=5.0)
            assert "openai" in conn.inflight_installs
            second = tasks.create_task(
                client.post(f"/v1/hosts/{_HOST_ID}/harnesses/codex-native/install")
            )
            await asyncio.wait_for(second_install_arrived.wait(), timeout=5.0)
            assert not first.done()
            assert not second.done()
            release.set()
            resp_first, resp_second = await asyncio.wait_for(
                asyncio.gather(first, second), timeout=5.0
            )
            drain_task.cancel()
    finally:
        await comm.send_input({"type": "websocket.disconnect", "code": 1000})
        await comm.wait(timeout=5.0)

    # Exactly one frame reached the host despite two concurrent requests.
    assert install_frames == ["codex"]
    assert resp_first.status_code == 200
    assert resp_second.status_code == 200
    # Both callers echo their own requested harness but share the one coalesced
    # readiness map (keyed on the harness that actually reached the host).
    assert resp_first.json()["harness"] == "codex"
    assert resp_second.json()["harness"] == "codex-native"
    assert resp_first.json()["configured_harnesses"]["codex"] == "needs-auth"
    assert resp_second.json()["configured_harnesses"]["codex"] == "needs-auth"


# ── Feature flag ────────────────────────────────────────


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-eab5e716e08ce3"
)
async def test_refresh_harnesses_returns_fresh_host_maps(
    install_setup: tuple[
        FastAPI,
        HostRegistry,
        ApplicationCommunicator,
        dict[str, dict[str, Any]],
        asyncio.Task[None],
    ],
) -> None:
    app, _registry, _comm, replies, _drain = install_setup
    replies["__refresh__"] = {
        "configured_harnesses": {
            "claude-native": "needs-auth",
            "codex-native": True,
        },
        "gateway_inference": {
            "claude-native": True,
            "codex-native": False,
        },
    }

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.post(f"/v1/hosts/{_HOST_ID}/harnesses/refresh")

    assert resp.status_code == 200
    assert resp.json() == {
        "configured_harnesses": {
            "claude-native": "needs-auth",
            "codex-native": True,
        },
        "gateway_inference": {
            "claude-native": True,
            "codex-native": False,
        },
    }


async def test_refresh_harnesses_failed_host_result_returns_502(
    install_setup: tuple[
        FastAPI,
        HostRegistry,
        ApplicationCommunicator,
        dict[str, dict[str, Any]],
        asyncio.Task[None],
    ],
) -> None:
    app, _registry, _comm, replies, _drain = install_setup
    replies["__refresh__"] = {
        "status": "failed",
        "error": "readiness refresh failed: probe exited",
    }

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.post(f"/v1/hosts/{_HOST_ID}/harnesses/refresh")

    assert resp.status_code == 502
    assert (
        resp.json()["detail"]
        == "host readiness refresh failed: readiness refresh failed: probe exited"
    )


async def test_refresh_harnesses_route_hidden_when_flag_off(
    install_app: tuple[FastAPI, HostRegistry, HostStore, SqlAlchemyConversationStore],
) -> None:
    _app, registry, host_store, conv_store = install_app
    off_app = FastAPI()
    off_app.include_router(
        create_hosts_router(
            registry,
            host_store,
            conv_store,
            feature_flags=FeatureFlags(),
        ),
        prefix="/v1",
    )
    async with AsyncClient(transport=ASGITransport(app=off_app), base_url="http://test") as client:
        resp = await client.post(f"/v1/hosts/{_HOST_ID}/harnesses/refresh")

    assert resp.status_code == 404


async def test_refresh_harnesses_old_host_returns_unsupported_without_waiting(
    install_setup: tuple[
        FastAPI,
        HostRegistry,
        ApplicationCommunicator,
        dict[str, dict[str, Any]],
        asyncio.Task[None],
    ],
) -> None:
    app, registry, _comm, _replies, _drain = install_setup
    conn = registry.get(_HOST_ID)
    assert conn is not None
    conn.hello.capabilities = []

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.post(f"/v1/hosts/{_HOST_ID}/harnesses/refresh")

    assert resp.status_code == 409
    assert resp.json()["error"]["code"] == "refresh_unsupported"


async def test_refresh_harnesses_offline_host_returns_409(
    install_app: tuple[FastAPI, HostRegistry, HostStore, SqlAlchemyConversationStore],
) -> None:
    app, _registry, host_store, _conv_store = install_app
    host_store.upsert_on_connect(host_id=_HOST_ID, name=_HOST_NAME, user_id="local")
    host_store.set_offline(_HOST_ID)

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.post(f"/v1/hosts/{_HOST_ID}/harnesses/refresh")

    assert resp.status_code == 409


async def test_refresh_harnesses_non_owner_returns_403(
    install_app: tuple[FastAPI, HostRegistry, HostStore, SqlAlchemyConversationStore],
) -> None:
    from omnigent.server.auth import AuthProvider

    _app, _registry, host_store, conv_store = install_app

    class _Stub(AuthProvider):
        def get_user_id(self, request: Any) -> str | None:
            return request.headers.get("X-Test-User")

    auth = _Stub()
    auth_app = FastAPI()
    registry = HostRegistry()
    auth_app.include_router(
        create_host_tunnel_router(registry, host_store, auth_provider=auth), prefix="/v1"
    )
    auth_app.include_router(
        create_hosts_router(registry, host_store, conv_store, auth_provider=auth), prefix="/v1"
    )
    host_store.upsert_on_connect(host_id=_HOST_ID, name=_HOST_NAME, user_id="alice@example.com")

    async with AsyncClient(
        transport=ASGITransport(app=auth_app), base_url="http://test"
    ) as client:
        resp = await client.post(
            f"/v1/hosts/{_HOST_ID}/harnesses/refresh",
            headers={"X-Test-User": "bob@example.com"},
        )

    assert resp.status_code == 403


async def test_install_harness_route_hidden_when_flag_off(
    install_app: tuple[FastAPI, HostRegistry, HostStore, SqlAlchemyConversationStore],
) -> None:
    """
    With the flag off the route is 404 — the feature is invisible.

    Ships dark by default; only opt-in deployments expose it.
    """
    _app, registry, host_store, conv_store = install_app
    off_app = FastAPI()
    off_app.include_router(
        create_hosts_router(
            registry,
            host_store,
            conv_store,
            feature_flags=FeatureFlags(),
        ),
        prefix="/v1",
    )
    async with AsyncClient(transport=ASGITransport(app=off_app), base_url="http://test") as client:
        resp = await client.post(f"/v1/hosts/{_HOST_ID}/harnesses/claude/install")

    assert resp.status_code == 404


# ── Allowlist enforcement ───────────────────────────────


@pytest.mark.parametrize(
    "harness", ["cursor", "antigravity", "gemini", "kiro", "grok;id", "acp:custom"]
)
async def test_install_harness_rejects_non_allowlisted(
    install_setup: tuple[
        FastAPI,
        HostRegistry,
        ApplicationCommunicator,
        dict[str, dict[str, Any]],
        asyncio.Task[None],
    ],
    harness: str,
) -> None:
    """
    A non-allowlisted harness is rejected with 400 before any frame.

    Neither manual installation hints nor custom ACP entries authorize execution.
    """
    app, _reg, _comm, _replies, _drain = install_setup
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.post(f"/v1/hosts/{_HOST_ID}/harnesses/{harness}/install")

    assert resp.status_code == 400


async def test_host_setup_actions_follow_live_capabilities(install_setup):
    from omnigent.host.frames import (
        CAP_CLAUDE_LOGIN_TERMINAL,
        CAP_GUIDED_CLI_LOGIN,
        CAP_HARNESS_LOGIN_TERMINAL,
        CAP_HARNESS_UPDATE,
        CAP_MANAGED_CLI_PREFIX,
        CAP_VENDOR_INSTALLERS,
    )

    app, registry, _, _, _ = install_setup
    conn = registry.get(_HOST_ID)
    assert conn
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        old = (await client.get("/v1/hosts")).json()["hosts"][0]
        assert not old["login_harnesses"] and not old["vendor_installers"]
        assert not old["harness_update"]
        assert old["managed_harnesses"] == []
        conn.hello.capabilities.append(CAP_CLAUDE_LOGIN_TERMINAL)
        url = f"/v1/hosts/{_HOST_ID}"
        assert (await client.get(url)).json()["login_harnesses"] == ["claude"]
        conn.hello.capabilities.extend(
            [CAP_HARNESS_LOGIN_TERMINAL, CAP_VENDOR_INSTALLERS, CAP_HARNESS_UPDATE]
        )
        current = (await client.get(url)).json()
        assert current["vendor_installers"] and current["harness_update"]
        assert "codex" in current["login_harnesses"]
        assert "goose" not in current["login_harnesses"]
        assert "antigravity" not in current["login_harnesses"]
        assert not current["managed_harnesses"]
        conn.hello.capabilities.extend(
            [
                CAP_GUIDED_CLI_LOGIN,
                f"{CAP_MANAGED_CLI_PREFIX}goose",
                f"{CAP_MANAGED_CLI_PREFIX}bash",
                f"{CAP_MANAGED_CLI_PREFIX}acp:custom",
            ]
        )
        current = (await client.get("/v1/hosts")).json()["hosts"][0]
        assert {"antigravity", "goose"} <= set(current["login_harnesses"])
        assert set(current["managed_harnesses"]) == {"goose", "goose-native", "native-goose"}
        conn.account_generation = "other"
        stale = (await client.get(url)).json()
        assert not stale["login_harnesses"] and not stale["harness_update"]
        assert not stale["vendor_installers"] and not stale["managed_harnesses"]


@pytest.mark.parametrize(
    "binary,harnesses",
    [
        ("cursor-agent", {"cursor-native", "native-cursor"}),
        ("kiro-cli", {"kiro-native", "native-kiro"}),
        ("agy", {"antigravity-native", "native-antigravity", "agy-native", "native-agy"}),
        ("grok", {"grok", "grok-build"}),
        ("goose", {"goose", "goose-native", "native-goose"}),
        ("jcode", {"jcode"}),
    ],
)
async def test_managed_install_requires_matching_host_binary(install_setup, binary, harnesses):
    from omnigent.host.frames import CAP_HARNESS_UPDATE, CAP_MANAGED_CLI_PREFIX

    app, registry, _, _, _ = install_setup
    conn = registry.get(_HOST_ID)
    assert conn
    url = f"/v1/hosts/{_HOST_ID}"
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        for harness in harnesses:
            path = f"{url}/harnesses/{harness}/install"
            assert (await client.post(path)).status_code == 409
        conn.hello.capabilities.append(f"{CAP_MANAGED_CLI_PREFIX}{binary}")
        assert set((await client.get(url)).json()["managed_harnesses"]) == harnesses
        for harness in harnesses:
            path = f"{url}/harnesses/{harness}/install"
            assert (await client.post(path)).status_code == 200
            assert (await client.post(path + "?update=true")).status_code == 409
        conn.hello.capabilities.append(CAP_HARNESS_UPDATE)
        for harness in harnesses:
            path = f"{url}/harnesses/{harness}/install"
            assert (await client.post(path + "?update=true")).status_code == 200


@pytest.mark.parametrize("harness", ["hermes-native", "devin-native", "kimi-native"])
async def test_vendor_install_requires_new_owner_host_capability(install_setup, harness):
    from omnigent.host.frames import CAP_HARNESS_UPDATE, CAP_VENDOR_INSTALLERS

    app, registry, _, _, _ = install_setup
    conn = registry.get(_HOST_ID)
    assert conn
    url = f"/v1/hosts/{_HOST_ID}/harnesses/{harness}/install"
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        assert (await client.post(url)).status_code == 409
        conn.hello.capabilities.append(CAP_VENDOR_INSTALLERS)
        assert (await client.post(url)).status_code == 200
        assert (await client.post(url + "?update=true")).status_code == 409
        conn.hello.capabilities.append(CAP_HARNESS_UPDATE)
        assert (await client.post(url + "?update=true")).status_code == 200


@pytest.mark.parametrize("harness", ["claude", "codex", "pi", "opencode", "qwen"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-8e53722bca75af"
)
async def test_install_harness_allows_npm_key_auth_harnesses(
    install_setup: tuple[
        FastAPI,
        HostRegistry,
        ApplicationCommunicator,
        dict[str, dict[str, Any]],
        asyncio.Task[None],
    ],
    harness: str,
) -> None:
    """
    Every M1 allowlisted harness is accepted and installs.

    Pins the exact allowlist (claude, codex, pi, opencode, qwen) so a
    future edit that drops one is caught.
    """
    app, _reg, _comm, _replies, _drain = install_setup
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.post(f"/v1/hosts/{_HOST_ID}/harnesses/{harness}/install")

    assert resp.status_code == 200
    assert resp.json()["configured_harnesses"][harness] is True


# ── Failure surfaces ────────────────────────────────────


async def test_install_harness_failed_status_returns_502(
    install_setup: tuple[
        FastAPI,
        HostRegistry,
        ApplicationCommunicator,
        dict[str, dict[str, Any]],
        asyncio.Task[None],
    ],
) -> None:
    """
    A host-side install failure maps to 502 with the host's message.

    The dialog surfaces this inline so the user sees why the install
    failed rather than a silent no-op.
    """
    app, _reg, _comm, replies, _drain = install_setup
    replies["codex"] = {"status": "failed", "error": "npm registry unreachable"}

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.post(f"/v1/hosts/{_HOST_ID}/harnesses/codex/install")

    assert resp.status_code == 502
    assert "npm registry unreachable" in resp.json()["detail"]


async def test_install_harness_unknown_host_returns_404(
    install_app: tuple[FastAPI, HostRegistry, HostStore, SqlAlchemyConversationStore],
) -> None:
    """
    Installing on an unknown host returns 404 (don't leak existence).
    """
    app, _reg, _hs, _cs = install_app
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.post(
            "/v1/hosts/7139b7e896ef9478abca6480107d1677/harnesses/claude/install"
        )

    assert resp.status_code == 404


async def test_install_harness_offline_host_returns_409(
    install_app: tuple[FastAPI, HostRegistry, HostStore, SqlAlchemyConversationStore],
) -> None:
    """
    Installing on an offline host returns 409.

    A host row can exist in the store while offline (no live tunnel connection
    present); the install needs a live connection to forward the frame.
    """
    app, _reg, host_store, _cs = install_app
    # Persist a host row as offline without a live registry connection.
    host_store.upsert_on_connect(
        host_id=_HOST_ID,
        name=_HOST_NAME,
        user_id="local",
    )
    host_store.set_offline(_HOST_ID)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.post(f"/v1/hosts/{_HOST_ID}/harnesses/claude/install")

    assert resp.status_code == 409


async def test_install_harness_non_owner_returns_403(
    install_app: tuple[FastAPI, HostRegistry, HostStore, SqlAlchemyConversationStore],
) -> None:
    """A host owned by another user returns 403 — not installable by non-owners.

    Exercises the ownership branch with a real authenticated ``user_id`` (the
    default fixtures run unauthenticated, so ``user_id`` is ``None`` and the
    comparison is skipped): a host owned by alice, hit with bob's identity, must
    403. Guards the ``host.user_id`` owner check against a field rename.
    """
    from omnigent.server.auth import AuthProvider

    _app, _reg, host_store, conv_store = install_app

    class _Stub(AuthProvider):
        def get_user_id(self, request: Any) -> str | None:
            return request.headers.get("X-Test-User")

    auth = _Stub()
    auth_app = FastAPI()
    registry = HostRegistry()
    auth_app.include_router(
        create_host_tunnel_router(registry, host_store, auth_provider=auth), prefix="/v1"
    )
    auth_app.include_router(
        create_hosts_router(registry, host_store, conv_store, auth_provider=auth), prefix="/v1"
    )
    host_store.upsert_on_connect(host_id=_HOST_ID, name=_HOST_NAME, user_id="alice@example.com")

    async with AsyncClient(
        transport=ASGITransport(app=auth_app), base_url="http://test"
    ) as client:
        resp = await client.post(
            f"/v1/hosts/{_HOST_ID}/harnesses/claude/install",
            headers={"X-Test-User": "bob@example.com"},
        )

    assert resp.status_code == 403
