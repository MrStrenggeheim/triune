# Modified for Triune.
"""A failed owner-token mint must block callbacks until recovery."""

from __future__ import annotations

import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import httpx
import pytest

from triune.runner._entry import _ManagedMintTokenFactory, _RunnerAuth
from triune.runner.identity import RUNNER_TUNNEL_TOKEN_HEADER


class _MintServer(ThreadingHTTPServer):
    def __init__(self) -> None:
        self.recovered = threading.Event()
        self.status = 502
        super().__init__(("127.0.0.1", 0), _MintHandler)


class _MintHandler(BaseHTTPRequestHandler):
    """Simulate a temporary reverse proxy outage."""

    server: _MintServer

    def log_message(self, format: str, *args: object) -> None:
        """Suppress default request logging."""
        del format, args

    def do_POST(self) -> None:
        if (
            self.headers.get(RUNNER_TUNNEL_TOKEN_HEADER) != "test-binding-token"
            or self.headers.get("Authorization") is not None
        ):
            self.send_error(401)
            return
        if self.server.recovered.is_set():
            body = b'{"token":"recovered","expires_at":4102444800}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
        else:
            body = b"<html><body>Bad Gateway</body></html>"
            self.send_response(self.server.status)
            if self.server.status == 307:
                self.send_header("Location", "/redirected")
            self.send_header("Content-Type", "text/html")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


@pytest.fixture()
def mint_server() -> Iterator[tuple[str, _MintServer]]:
    """Return a mint endpoint and a switch that restores availability."""
    server = _MintServer()
    port = server.server_port
    t = threading.Thread(target=server.serve_forever, daemon=True)
    t.start()
    try:
        yield f"http://127.0.0.1:{port}", server
    finally:
        server.shutdown()
        server.server_close()
        t.join(timeout=5)


def _factory(url: str) -> _ManagedMintTokenFactory:
    return _ManagedMintTokenFactory(
        mint_url=f"{url}/v1/runners/runner_token_deadbeef0000000000000000/token",
        server_url=url,
        binding_token="test-binding-token",
    )


def test_mint_502_does_not_brick_runner(mint_server: tuple[str, _MintServer]) -> None:
    url, server = mint_server
    factory = _factory(url)
    assert factory() is None
    assert not factory.declined
    server.recovered.set()
    assert factory() == "recovered"


@pytest.mark.parametrize("status", [307, 500, 502])
def test_auth_flow_blocks_bare_callback_after_mint_failure(
    mint_server: tuple[str, _MintServer],
    status: int,
) -> None:
    url, server = mint_server
    server.status = status
    auth = _RunnerAuth(_factory(url), server_url=url)
    req = httpx.Request("GET", f"{url}/v1/sessions/test_session_id/agent/contents")
    with pytest.raises(httpx.RequestError, match="token refresh returned no token"):
        next(auth.auth_flow(req))
    server.recovered.set()
    assert next(auth.auth_flow(req)).headers["Authorization"] == "Bearer recovered"


@pytest.mark.parametrize("status", [400, 404])
def test_unsupported_mint_allows_trusted_header_callback(
    mint_server: tuple[str, _MintServer], status: int
) -> None:
    url, server = mint_server
    server.status = status
    factory = _factory(url)
    auth = _RunnerAuth(factory, server_url=url)
    request = httpx.Request("GET", f"{url}/v1/sessions/example/agent/contents")
    assert next(auth.auth_flow(request)) is request
    assert factory.declined
    assert "Authorization" not in request.headers
