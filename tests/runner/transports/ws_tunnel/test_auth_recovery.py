# Modified for Triune.
"""Runner tunnels recover from credential rejection and refuse redirects."""

from __future__ import annotations

import asyncio
from http import HTTPStatus
from types import SimpleNamespace
from typing import Any

import pytest
from websockets.asyncio.server import ServerConnection, serve
from websockets.datastructures import Headers
from websockets.exceptions import InvalidStatus
from websockets.http11 import Request, Response

from triune.runner import _entry
from triune.runner.identity import RUNNER_TUNNEL_TOKEN_HEADER
from triune.runner.transports.ws_tunnel import serve as serve_module
from triune.runner.transports.ws_tunnel.frames import HelloFrame, decode_frame


@pytest.mark.parametrize("status", [401, 403])
@pytest.mark.parametrize("login_succeeds", [False, True])
async def test_connected_tunnel_survives_delayed_or_failed_relogin(
    monkeypatch: pytest.MonkeyPatch, status: int, login_succeeds: bool
) -> None:
    """Simulate ten minutes of rejections without killing a connected runner."""
    now = 0.0
    attempts = 0
    recovered = False
    sleeps: list[float] = []
    shutdown = asyncio.Event()

    def discover(*args: object, **kwargs: object):
        return (lambda: "renewed") if login_succeeds and now >= 600 else None

    async def serve_once(app: Any, **kwargs: Any) -> None:
        nonlocal attempts, recovered
        attempts += 1
        if attempts == 1:
            kwargs["on_connected"]()
            return
        if kwargs["auth_token"] == "renewed":
            kwargs["on_connected"]()
            recovered = True
            shutdown.set()
            return
        raise InvalidStatus(Response(status, HTTPStatus(status).phrase, Headers(), b""))

    async def sleep(delay: float) -> None:
        nonlocal now
        sleeps.append(delay)
        now += delay
        if now >= 660:
            shutdown.set()
        await asyncio.sleep(0)

    monkeypatch.setattr(_entry, "time", SimpleNamespace(monotonic=lambda: now))
    monkeypatch.setattr(_entry, "_make_auth_token_factory", discover)
    monkeypatch.setattr(serve_module, "_serve_tunnel_once", serve_once)
    monkeypatch.setattr(
        serve_module, "asyncio", SimpleNamespace(**(vars(asyncio) | {"sleep": sleep}))
    )
    monkeypatch.setattr(serve_module.random, "uniform", lambda *args: 0.0)
    factory = _entry._InitialAuthTokenFactory("bootstrap", "https://example.invalid")
    await serve_module.serve_tunnel(
        serve_once,
        server_url="https://example.invalid",
        runner_id="synthetic-runner",
        runner_version="0.1.0",
        auth_token="bootstrap",
        auth_token_factory=factory,
        shutdown_event=shutdown,
    )
    assert recovered is login_succeeds
    assert now >= 600
    assert attempts > 3
    assert max(sleeps) <= 10


@pytest.mark.parametrize("status", [401, 403])
@pytest.mark.parametrize("refresh_fails", [False, True])
async def test_rejection_invalidates_off_loop_and_tolerates_refresh_failure(
    monkeypatch: pytest.MonkeyPatch, status: int, refresh_fails: bool
) -> None:
    shutdown = asyncio.Event()
    attempts: list[str] = []

    class Provider:
        invalidations = 0

        def __call__(self) -> str:
            return "renewed" if self.invalidations else "expired"

        def invalidate(self) -> bool:
            with pytest.raises(RuntimeError, match="no running event loop"):
                asyncio.get_running_loop()
            self.invalidations += 1
            if refresh_fails:
                raise OSError("temporary credential provider failure")
            return True

    provider = Provider()

    async def serve_once(app: Any, **kwargs: Any) -> None:
        attempts.append(kwargs["auth_token"])
        if len(attempts) == 2:
            kwargs["on_connected"]()
            shutdown.set()
            return
        raise InvalidStatus(Response(status, HTTPStatus(status).phrase, Headers(), b""))

    async def sleep(delay: float) -> None:
        await asyncio.sleep(0)

    monkeypatch.setattr(serve_module, "_serve_tunnel_once", serve_once)
    monkeypatch.setattr(
        serve_module, "asyncio", SimpleNamespace(**(vars(asyncio) | {"sleep": sleep}))
    )
    await asyncio.wait_for(
        serve_module.serve_tunnel(
            serve_once,
            server_url="https://example.invalid",
            runner_id="synthetic-runner",
            runner_version="0.1.0",
            auth_token_factory=provider,
            shutdown_event=shutdown,
        ),
        timeout=5,
    )
    assert attempts == ["expired", "renewed"]
    assert provider.invalidations == 1


@pytest.mark.parametrize("location", ["/other/tunnel", "https://127.0.0.1:{port}/other/tunnel"])
@pytest.mark.parametrize("established", [False, True])
async def test_redirect_retries_only_the_configured_tunnel(
    monkeypatch: pytest.MonkeyPatch, established: bool, location: str
) -> None:
    """A refused redirect keeps the bootstrap credential and the original mount."""
    statuses = [101, 302, 302, 302, 302, 101] if established else [302, 302, 302]
    requests: list[Request] = []
    reconnects: list[int] = []
    messages: list[str | bytes] = []
    shutdown = asyncio.Event()

    def handshake(ws: ServerConnection, request: Request) -> Response | None:
        requests.append(request)
        if len(requests) > len(statuses):
            shutdown.set()
        elif statuses[len(requests) - 1] == 101:
            return None
        response = ws.respond(HTTPStatus.FOUND, "Different mount")
        response.headers["Location"] = location.format(port=port)
        return response

    async def peer(ws: ServerConnection) -> None:
        messages.append(await ws.recv())
        if len(messages) == 2:
            await ws.wait_closed()

    async def on_reconnect() -> None:
        reconnects.append(len(requests))
        shutdown.set()

    async def app(_scope: Any, _receive: Any, _send: Any) -> None:
        raise AssertionError("Unexpected application request")

    async def sleep(delay: float) -> None:
        await asyncio.sleep(0)

    def unexpected_discovery(*args: object, **kwargs: object) -> None:
        pytest.fail("A redirect must not invalidate the bootstrap bearer")

    monkeypatch.setattr(_entry, "_make_auth_token_factory", unexpected_discovery)
    monkeypatch.setattr(
        serve_module, "asyncio", SimpleNamespace(**(vars(asyncio) | {"sleep": sleep}))
    )
    async with serve(peer, "127.0.0.1", 0, process_request=handshake) as server:
        port = server.sockets[0].getsockname()[1]
        server_url = f"http://127.0.0.1:{port}/team"
        factory = _entry._InitialAuthTokenFactory("bootstrap", server_url)
        tunnel = serve_module.serve_tunnel(
            app,
            server_url=server_url,
            runner_id="synthetic-runner",
            runner_version="0.1.0",
            auth_token_factory=factory,
            tunnel_token="binding",
            on_reconnect=on_reconnect,
            shutdown_event=shutdown,
        )
        if established:
            await asyncio.wait_for(tunnel, timeout=5)
        else:
            with pytest.raises(
                serve_module.RunnerTunnelAuthRejectedError, match="HTTP 302 redirect refused"
            ) as rejection:
                await asyncio.wait_for(tunnel, timeout=5)
            assert isinstance(rejection.value.__cause__, InvalidStatus)
            assert "/other/tunnel" not in str(rejection.value)

    assert factory() == "bootstrap"
    assert len(requests) == len(statuses)
    for request in requests:
        assert request.path == "/team/v1/runners/synthetic-runner/tunnel"
        assert request.headers["Authorization"] == "Bearer bootstrap"
        assert request.headers[RUNNER_TUNNEL_TOKEN_HEADER] == "binding"
    assert len(messages) == statuses.count(101)
    for message in messages:
        assert isinstance(message, str)
        assert isinstance(decode_frame(message), HelloFrame)
    assert reconnects == ([len(statuses)] if established else [])
