# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Ordinary session access and bounded public release checks."""

import asyncio

import httpx
import pytest
from fastapi import FastAPI

from omnigent.server.routes import release_notice as notice
from omnigent.version import VERSION

PATH = "/api/release-notice"
METADATA = (
    "Activated Triune build 0.1.10-01c841a07b08\r\n"
    f"Commit: {'a' * 40}\r\nManifest SHA-256: {'b' * 64}"
)
RELEASE = {"tag_name": "triune-v0.1.10", "draft": False, "prerelease": False, "body": METADATA}


@pytest.fixture(params=[True, False], ids=["local", "multi-user"])
def local(request, monkeypatch):
    monkeypatch.setenv("OMNIGENT_LOCAL_SINGLE_USER", "1" if request.param else "0")
    return request.param


async def test_session_access(local, auth_client, monkeypatch):
    requests = []

    async def github(self, request):
        requests.append(request)
        return httpx.Response(200, json={**RELEASE, "tag_name": "triune-v999.0.0"})

    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", github)
    info = (await auth_client.get("/v1/info")).json()
    assert info["capabilities"]["release_notice"] is True
    headers = {} if local else {"X-Forwarded-Email": "member@example.test"}
    if not local:
        assert (await auth_client.get(PATH)).status_code == 401
    assert not requests
    auth_client.cookies.set("session", "private")
    response = await auth_client.get(PATH, headers=headers)
    assert response.status_code == 200
    assert response.json() == {
        "status": "available",
        "current_version": VERSION,
        "version": "999.0.0",
        "notes": None,
    }
    if not local:
        assert (await auth_client.get(PATH)).status_code == 401
    (request,) = requests
    assert request.method == "GET"
    assert str(request.url) == "https://api.github.com/repos/MrStrenggeheim/triune/releases/latest"
    assert not {"cookie", "authorization", "x-forwarded-email"}.intersection(request.headers)


def test_numeric_comparison_and_notes():
    release = {**RELEASE, "body": METADATA + "\r\n\r\nFixed scrolling."}
    result = notice._notice("0.1.9", release)
    assert (result.status, result.version, result.notes) == (
        "available",
        "0.1.10",
        "Fixed scrolling.",
    )
    for current in ("0.1.10", "0.2.0", "1.0.0"):
        result = notice._notice(current, release)
        assert (result.status, result.version, result.notes) == ("up_to_date", None, None)


@pytest.fixture
async def client():
    app = FastAPI()
    app.include_router(notice.create_release_notice_router(None, "0.1.9"))
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        yield client


@pytest.mark.parametrize(
    "response",
    [
        httpx.Response(302, headers={"Location": "https://other.invalid"}),
        httpx.Response(403, text="private"),
        httpx.Response(200, text="bad json"),
        httpx.Response(200, json={**RELEASE, "body": "x" * notice._MAX_BYTES}),
        httpx.Response(200, json={**RELEASE, "draft": True}),
        httpx.Response(200, json={**RELEASE, "prerelease": True}),
        httpx.Response(200, json={**RELEASE, "tag_name": "triune-v1.2.3-rc1"}),
        httpx.Response(200, json={**RELEASE, "tag_name": "v1.2.3"}),
    ],
)
async def test_quiet_offline(client, monkeypatch, response):
    async def github(self, request):
        assert str(request.url) == notice._LATEST
        return response

    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", github)
    assert (await client.get(PATH)).json() == {
        "status": "offline",
        "current_version": "0.1.9",
        "version": None,
        "notes": None,
    }


async def test_single_flight_and_expiry(client, monkeypatch):
    now = 0
    calls = 0

    async def lookup():
        nonlocal calls
        calls += 1
        await asyncio.sleep(0)
        if calls == 1:
            raise httpx.ReadTimeout("private")
        return RELEASE

    monkeypatch.setattr(notice, "monotonic", lambda: now)
    monkeypatch.setattr(notice, "_latest_release", lookup)
    for now, expected_calls, status in (
        (0, 1, "offline"),
        (899, 1, "offline"),
        (900, 2, "available"),
        (900 + 21599, 2, "available"),
        (900 + 21600, 3, "available"),
    ):
        responses = await asyncio.gather(*(client.get(PATH) for _ in range(5)))
        assert {response.json()["status"] for response in responses} == {status}
        assert calls == expected_calls


async def test_manual_refresh_shares_cooldown_after_success_and_failure(client, monkeypatch):
    now = 0
    attempts = []

    async def lookup():
        attempts.append(now)
        await asyncio.sleep(0)
        if now == 120:
            raise httpx.ReadTimeout("offline")
        return RELEASE

    monkeypatch.setattr(notice, "monotonic", lambda: now)
    monkeypatch.setattr(notice, "_latest_release", lookup)
    assert (await client.get(PATH)).json()["status"] == "available"
    for now, expected in (
        (119, "available"),
        (120, "offline"),
        (239, "offline"),
        (240, "available"),
    ):
        responses = await asyncio.gather(*(client.get(PATH + "?refresh=true") for _ in range(5)))
        assert {response.json()["status"] for response in responses} == {expected}
    assert attempts == [0, 120, 240]
