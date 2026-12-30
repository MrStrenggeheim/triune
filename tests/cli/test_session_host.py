# Modified for Triune.
"""Session host affinity and its integration with CLI authentication."""

from __future__ import annotations

import httpx
import pytest
from triune_client import TriuneClient

from triune.cli_auth import TRIUNE_SLICE_KEY_HEADER, server_request_headers
from triune.session_host import get_session_host, route_session_request, set_session_host


def test_set_session_host_clears_on_empty() -> None:
    """A ``None``/empty host clears any stale mapping."""
    set_session_host("conv_1", "host_abc")
    assert get_session_host("conv_1") == "host_abc"
    set_session_host("conv_1", None)
    assert get_session_host("conv_1") is None
    set_session_host("conv_1", "host_abc")
    set_session_host("conv_1", "")
    assert get_session_host("conv_1") is None


@pytest.mark.asyncio
@pytest.mark.parametrize("enabled", [False, True])
async def test_session_routes_use_opt_in_replica_affinity(monkeypatch, enabled: bool) -> None:
    if enabled:
        monkeypatch.setenv("TRIUNE_HOST_SLICE_KEY_ENABLED", "1")
    set_session_host("conv_1", "host_abc")
    for route in (
        "sessions/conv_1/events",
        "sessions/conv_1/stream",
        "sessions/unknown/events",
        "agents",
        "hosts",
        "runners",
        "sessions",
        "sessions-other",
        "me",
    ):
        request = httpx.Request("GET", f"https://example.test/team/v1/{route}")
        await route_session_request(request)
        expected = "host_abc" if enabled and route.startswith("sessions/conv_1/") else None
        assert request.headers.get(TRIUNE_SLICE_KEY_HEADER) == expected


@pytest.mark.parametrize("target_host", ["host_new", None], ids=["override", "fallback"])
@pytest.mark.asyncio
async def test_request_routing_follows_the_target_session(
    monkeypatch: pytest.MonkeyPatch, target_host: str | None
) -> None:
    """The SDK hook overrides stale auth routing without changing shared headers."""
    monkeypatch.setenv("TRIUNE_HOST_SLICE_KEY_ENABLED", "1")
    monkeypatch.setenv("TRIUNE_RUNNER_SLICE_KEY", "host_fallback")
    mount = "http://127.0.0.1/team"
    set_session_host("conv_new", target_host)

    class ClientAuth(httpx.Auth):
        def auth_flow(self, request: httpx.Request):
            request.headers.update(
                server_request_headers(
                    bearer_token="test-token",
                    host_id="old" if "/sessions/" in request.url.path else None,
                )
            )
            yield request

    auth = ClientAuth()

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.headers["Authorization"] == "Bearer test-token"
        route = request.url.path.removeprefix("/team/v1/")
        if route in {"agents", "hosts", "runners"}:
            assert request.headers[TRIUNE_SLICE_KEY_HEADER] == "host_fallback"
            return httpx.Response(200, json={"data": [], "hosts": []})
        assert route == "sessions/conv_new"
        assert request.headers[TRIUNE_SLICE_KEY_HEADER] == (target_host or "host_fallback")
        return httpx.Response(
            200, json={"id": "conv_new", "agent_id": "ag_new", "status": "idle", "created_at": 0}
        )

    async with TriuneClient(mount, auth=auth, request_hooks=[route_session_request]) as client:
        async with httpx.MockTransport(handler) as transport:
            with monkeypatch.context() as patcher:
                patcher.setattr(client._http, "_transport", transport)
                assert (await client.sessions.get("conv_new")).id == "conv_new"
                assert await client.sessions.list_registered_agents() == []
                assert await client.sessions.list_launch_hosts() == []
                assert await client.sessions.resolve_online_runner() is None
                assert TRIUNE_SLICE_KEY_HEADER not in client._http.headers


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("path", "body", "content_type", "expected_host"),
    [
        ("/v1/hosts", b"", "", "host_existing"),
        ("/v1/sessions-other", b"", "", "host_existing"),
        ("/v1/sessions/conv%2Fencoded/events?q=1", b"", "", "host_encoded"),
        ("/v1/sessions", b'{"host_id":"host_launch"}', "application/json", "host_launch"),
        ("/v1/sessions", b"[]", "application/json", "host_fallback"),
        ("/v1/sessions", b"broken", "application/json", "host_fallback"),
        ("/v1/sessions", b"bundle", "multipart/form-data", "host_fallback"),
    ],
)
async def test_request_routing_only_interprets_session_routes(
    monkeypatch: pytest.MonkeyPatch, path: str, body: bytes, content_type: str, expected_host: str
) -> None:
    monkeypatch.setenv("TRIUNE_HOST_SLICE_KEY_ENABLED", "1")
    monkeypatch.setenv("TRIUNE_RUNNER_SLICE_KEY", "host_fallback")
    set_session_host("conv/encoded", "host_encoded")
    request = httpx.Request(
        "POST",
        f"http://127.0.0.1/team{path}",
        content=body,
        headers={TRIUNE_SLICE_KEY_HEADER: "host_existing", "content-type": content_type},
    )
    await route_session_request(request)
    assert request.headers[TRIUNE_SLICE_KEY_HEADER] == expected_host
    assert request.content == body
