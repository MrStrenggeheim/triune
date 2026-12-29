# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Verify the mobile admission boundary and the exact report disclosed to the publisher."""

import json
import secrets
from unittest.mock import Mock

import httpx
import pytest
from fastapi import FastAPI

from tests.server.test_accounts import _build_accounts_app, _login
from triune.server.auth import RESERVED_USER_PUBLIC, AuthProvider, SharingMode, UnifiedAuthProvider
from triune.server.routes.mobile_companion import MobilePolicy, create_mobile_router, mobile_policy

PATH = "/api/mobile/reports"
DISCLOSURE = {
    "version": 1,
    "operator": "Example Studio",
    "recipients": ["Example AI"],
    "privacy_url": "https://studio.example/privacy",
}
ENDPOINT = "https://reports.example/intake"
CONFIG = {"disclosure": DISCLOSURE, "reports_url": ENDPOINT}
HEADER = {"X-Forwarded-Email": "current@example.test"}


def _header_auth(*, local_single_user: bool = False) -> UnifiedAuthProvider:
    return UnifiedAuthProvider(
        "header",
        local_single_user=local_single_user,
        header_name="X-Forwarded-Email",
        header_strip_prefix="",
    )


@pytest.fixture
def configured(monkeypatch):
    monkeypatch.setenv("TRIUNE_LOCAL_SINGLE_USER", "0")
    monkeypatch.setenv("TRIUNE_SHARING_MODE", "off")
    monkeypatch.setenv("TRIUNE_PUBLIC_SHARING", "off")
    monkeypatch.setenv("TRIUNE_DEFAULT_PUBLIC_SESSIONS", "off")
    monkeypatch.setenv("TRIUNE_MOBILE_COMPANION", json.dumps(CONFIG))


@pytest.fixture
def account_client(configured, monkeypatch, tmp_path):
    password = secrets.token_hex(18)
    for client in _build_accounts_app(tmp_path, monkeypatch, init_admin_password=password):
        yield client, password


async def test_no_implicit_store_support(auth_client):
    info = (await auth_client.get("/v1/info")).json()
    assert info.get("mobile_companion") is None
    assert "mobile_companion" not in (await auth_client.get("/.well-known/triune.json")).json()
    response = await auth_client.post(PATH, headers=HEADER, json={"category": "unsafe"})
    assert response.status_code == 404


async def test_header_mode_does_not_advertise_store_login(configured, auth_client):
    assert (await auth_client.get("/v1/info")).json()["mobile_companion"] is None
    assert "mobile_companion" not in (await auth_client.get("/.well-known/triune.json")).json()


def test_disclose_before_login_and_forward_only_opted_in_text(account_client, monkeypatch):
    auth_client, password = account_client
    requests = []

    async def accept(self, request):
        requests.append(request)
        return httpx.Response(201, json={"receipt": "report-1"})

    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", accept)
    for endpoint in ["/v1/info", "/.well-known/triune.json"]:
        data = (auth_client.get(endpoint)).json()
        disclosed = data["mobile_companion"]
        revision = disclosed.pop("revision")
        assert disclosed == DISCLOSURE
        assert revision == MobilePolicy.model_validate(CONFIG).profile().revision
        assert ENDPOINT not in json.dumps(data)
    report = {"category": "harassment", "comment": "I chose to send this text."}
    assert (auth_client.post(PATH, json=report)).status_code == 401
    _login(auth_client, "admin", password)
    plain = auth_client.post(PATH, content=json.dumps(report), headers=HEADER)
    assert plain.status_code == 415
    for extra in [{"transcript": "private"}, {"category": "unknown"}, {"comment": "a" * 1001}]:
        invalid = auth_client.post(PATH, headers=HEADER, json={**report, **extra})
        assert invalid.status_code == 422 and report["comment"] not in invalid.text
    long = auth_client.post(PATH, headers=HEADER, json={"comment": "a" * 9000})
    assert long.status_code == 413
    assert not requests
    response = auth_client.post(PATH, headers=HEADER, json=report)
    assert response.status_code == 201 and response.json() == {"receipt": "report-1"}
    (forwarded,) = requests
    assert str(forwarded.url) == ENDPOINT and json.loads(forwarded.content) == report
    assert not {"authorization", "cookie", "x-forwarded-email"}.intersection(forwarded.headers)


def test_profile_changes_refuse_old_writes_before_report_or_session_mutation(
    account_client, monkeypatch
):
    auth_client, password = account_client
    auth_app = auth_client.app
    _login(auth_client, "admin", password)
    seen = []

    async def accept(self, request):
        seen.append(request)
        return httpx.Response(201, json={"receipt": "accepted"})

    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", accept)
    key = "X-Triune-Mobile-Disclosure"
    original = (auth_client.get("/v1/info")).json()["mobile_companion"]["revision"]
    for changed in (
        {"disclosure": {**DISCLOSURE, "operator": "A different team"}},
        {"disclosure": {**DISCLOSURE, "recipients": ["A different provider"]}},
        {"reports_url": "https://new.example/intake"},
        {"deployment_revision": "new-terms"},
    ):
        stale = MobilePolicy.model_validate({**CONFIG, **changed}).profile().revision
        assert stale != original
        response = auth_client.post(
            PATH, headers={**HEADER, key: stale}, json={"category": "unsafe"}
        )
        assert response.status_code == 412
        assert response.headers["X-Triune-Mobile-Review"] == "required"
        assert response.headers["Cache-Control"] == "no-store"
    for versions in ((original, original), (original, "old"), ("old", original), ("",)):
        refused = auth_client.post(
            "/v1/sessions",
            headers=[*HEADER.items(), *((key, value) for value in versions)],
            json={},
        )
        assert refused.status_code == 412
    assert not seen

    headers = {**HEADER, key: original}
    report = {"category": "unsafe"}
    assert (auth_client.post(PATH, headers=headers, json=report)).status_code == 201
    assert len(seen) == 1
    for name, value in (("sharing_mode", SharingMode.ON), ("public_sharing", True)):
        with monkeypatch.context() as change:
            change.setattr(auth_app.state, name, lambda v=value: v)
            assert (auth_client.get("/v1/info")).json()["mobile_companion"] is None
            manifest = (auth_client.get("/.well-known/triune.json")).json()
            assert "mobile_companion" not in manifest
            assert (auth_client.post(PATH, headers=headers, json=report)).status_code == 412
            assert len(seen) == 1


@pytest.mark.parametrize("default_public", ["all", "sandbox"])
def test_default_public_override_withdraws_mobile_profile(
    account_client, monkeypatch, default_public
):
    client, password = account_client
    _login(client, "admin", password)
    forwarded = []

    async def accept(self, request):
        forwarded.append(request)
        return httpx.Response(201, json={"receipt": "accepted"})

    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", accept)
    profile = client.get("/v1/info").json()["mobile_companion"]
    assert client.get("/.well-known/triune.json").json()["mobile_companion"] == profile
    headers = {"X-Triune-Mobile-Disclosure": profile["revision"]}
    report = {"category": "unsafe"}
    assert client.post(PATH, headers=headers, json=report).status_code == 201

    updated = client.put("/v1/sharing", json={"default_public_sessions": default_public})
    assert updated.status_code == 200
    sharing = updated.json()
    assert sharing["default_public_sessions"] == default_public
    assert sharing["sharing_mode"] == "off"
    assert sharing["public_sharing_enabled"] is False
    assert client.get("/v1/info").json()["mobile_companion"] is None
    assert "mobile_companion" not in client.get("/.well-known/triune.json").json()
    refused = client.post(PATH, headers=headers, json=report)
    assert refused.status_code == 412
    assert refused.headers["X-Triune-Mobile-Review"] == "required"
    assert refused.headers["Cache-Control"] == "no-store"
    assert len(forwarded) == 1
    assert client.post(PATH, json=report).status_code == 201
    assert len(forwarded) == 2

    private = {"default_public_sessions": "off"}
    assert client.put("/v1/sharing", headers=headers, json=private).status_code == 412
    restored = client.put("/v1/sharing", json=private)
    assert restored.status_code == 200
    assert restored.json()["default_public_sessions"] == "off"
    assert client.get("/.well-known/triune.json").json()["mobile_companion"] == profile
    assert client.get("/v1/info").json()["mobile_companion"] == profile
    assert client.post(PATH, headers=headers, json=report).status_code == 201
    assert len(forwarded) == 3


async def test_retired_profile_refuses_store_writes_only(auth_client):
    stale = {**HEADER, "X-Triune-Mobile-Disclosure": "d" * 64}
    assert (await auth_client.post(PATH, headers=stale, json={})).status_code == 412
    assert (await auth_client.post(PATH, headers=HEADER, json={})).status_code == 404


@pytest.mark.parametrize(
    "change",
    [
        {"reports_url": "http://insecure.example"},
        {"reports_url": "https://reports.example/?private=hidden"},
        {"disclosure": {**DISCLOSURE, "privacy_url": "https://secret@studio.example"}},
        {"disclosure": {**DISCLOSURE, "privacy_url": "https://127.0.0.1/privacy"}},
        {"disclosure": {**DISCLOSURE, "privacy_url": "https://server.local/privacy"}},
        {"disclosure": {**DISCLOSURE, "privacy_url": "https://example.com/policy#private"}},
        {"disclosure": {**DISCLOSURE, "version": True}},
        {"disclosure": {**DISCLOSURE, "recipients": []}},
        {"disclosure": {**DISCLOSURE, "operator": " "}},
        {"disclosure": {**DISCLOSURE, "operator": "Fake\nExample"}},
        {"disclosure": {**DISCLOSURE, "version": 4}},
    ],
)
def test_bad_configuration_does_not_expose_values(monkeypatch, change):
    monkeypatch.setenv("TRIUNE_MOBILE_COMPANION", json.dumps({**CONFIG, **change}))
    with pytest.raises(
        ValueError, match=r"^Invalid TRIUNE_MOBILE_COMPANION\. Check disclosure and reports_url\.$"
    ):
        mobile_policy()


@pytest.mark.parametrize("mode", ["no-provider", "header", "local", "public", "blank"])
async def test_reports_require_named_user_before_reading_body(configured, monkeypatch, mode):
    auth: AuthProvider | None
    if mode == "no-provider":
        auth = None
    elif mode in {"header", "local"}:
        auth = _header_auth(local_single_user=mode == "local")
    else:
        custom_auth = Mock(spec=AuthProvider)
        custom_auth.get_user_id.return_value = RESERVED_USER_PUBLIC if mode == "public" else " "
        auth = custom_auth

    async def reject_outbound(self, request):
        pytest.fail("Unauthenticated report reached the outbound transport")

    body_read = False

    async def body():
        nonlocal body_read
        body_read = True
        yield b""

    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", reject_outbound)
    app = FastAPI()
    app.include_router(create_mobile_router(auth, mobile_policy()))
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="https://test"
    ) as client:
        response = await client.post(
            PATH, headers={"Content-Type": "application/json"}, content=body()
        )
    assert response.status_code == 401
    assert response.json() == {"detail": "Authentication required"}
    assert not body_read


@pytest.mark.parametrize(
    "result",
    [
        httpx.Response(302, headers={"Location": "https://unrelated.example"}),
        httpx.Response(500, text="private diagnostic"),
        httpx.Response(201, json={"receipt": "invalid receipt!"}),
        httpx.Response(201, json={"receipt": "x" * 2048}),
        httpx.Response(201, json={"receipt": "ok", "extra": "private"}),
        httpx.Response(201, json={}, headers={"content-encoding": "identity"}),
        httpx.Response(200, json={"receipt": "not-accepted"}),
    ],
)
async def test_no_follow_no_blind_retry_and_no_false_success(configured, monkeypatch, result):
    hits = 0

    async def reject(self, request):
        nonlocal hits
        hits += 1
        return result

    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", reject)
    app = FastAPI()
    app.include_router(create_mobile_router(_header_auth(), mobile_policy()))
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="https://test"
    ) as client:
        for _ in range(6):
            failure = await client.post(PATH, headers=HEADER, json={"category": "unsafe"})
            assert failure.status_code == 502 and "private" not in failure.text
        limited = await client.post(PATH, headers=HEADER, json={"category": "spam"})
        assert limited.status_code == 429
    assert hits == 6
