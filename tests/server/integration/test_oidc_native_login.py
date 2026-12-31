# Modified for Triune.
"""Integration tests for the native (RFC 8252 loopback / private-use scheme) OIDC sign-in.

Drives the real ``/auth/login`` → ``/auth/callback`` → ``/auth/native-token``
routes on a FastAPI app with OIDC auth enabled. Only the external IdP
(token and email endpoints) is mocked.
"""

from __future__ import annotations

import time
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch
from urllib.parse import parse_qs, urlencode, urlparse

import httpx
import jwt
import pytest

from scripts.check_mobile_server import check_info, check_manifest
from tests._helpers.providers import isolate_provider_resolution
from tests.server.integration.test_well_known_auth import _app, _oidc_config
from tests.server.routes.test_mobile_companion import configured as configured
from triune.db.db_models import workspace_scope
from triune.server.accounts_store import SqlAlchemyAccountStore
from triune.server.admin_list import AdminList, resolve_admin_list_path
from triune.server.auth import UnifiedAuthProvider
from triune.server.device_grant_store import DeviceGrantStore
from triune.server.oidc import OIDCConfig, derive_code_challenge
from triune.server.routes import auth as auth_routes
from triune.server.routes.auth import create_auth_router
from triune.stores.permission_store.sqlalchemy_store import SqlAlchemyPermissionStore

pytestmark = pytest.mark.asyncio

_TEST_SECRET = b"n" * 32
_REDIRECT = "http://127.0.0.1:53682/callback"
_IOS_REDIRECT = "io.github.mrstrenggeheim.triune.ios:/oauth/callback"
_ANDROID_REDIRECT = "io.github.mrstrenggeheim.triune.android:/oauth/callback"
_APP_REDIRECTS = [_IOS_REDIRECT, _ANDROID_REDIRECT]
_VERIFIER = "v" * 64
_NATIVE_STATE = "desktop-state-123"


@pytest.fixture(autouse=True)
def _isolate_admission_files(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("TRIUNE_ADMIN_LIST_PATH", str(tmp_path / "admins"))
    monkeypatch.setenv("TRIUNE_OIDC_ALLOWED_DOMAINS_PATH", str(tmp_path / "domains"))


def _config(allowed_domains: frozenset[str] | None, *, allow_invites: bool) -> OIDCConfig:
    """Build a GitHub-flavoured OIDC config whose IdP calls are mocked."""
    return OIDCConfig(
        issuer="https://github.com",
        client_id="test-client-id",
        client_secret="test-client-secret",
        redirect_uri="http://localhost:8000/auth/callback",
        cookie_secret=_TEST_SECRET,
        scopes="read:user user:email",
        session_ttl_hours=8,
        logout_redirect_uri=None,
        allowed_domains=allowed_domains,
        provider_type="github",
        authorization_endpoint="https://github.com/login/oauth/authorize",
        token_endpoint="https://github.com/login/oauth/access_token",
        jwks_uri=None,
        userinfo_endpoint="https://api.github.com/user",
        allow_invites=allow_invites,
    )


def _transport(
    *,
    allowed_domains: frozenset[str] | None = None,
    device_grant_store: DeviceGrantStore | None = None,
    permission_store: SqlAlchemyPermissionStore | None = None,
    account_store: SqlAlchemyAccountStore | None = None,
    admins: frozenset[str] = frozenset(),
    mobile_existing_accounts_only: bool = False,
) -> httpx.ASGITransport:
    """Mount only the OIDC auth router on a bare FastAPI app."""
    from fastapi import FastAPI

    config = _config(allowed_domains, allow_invites=account_store is not None)
    router = create_auth_router(
        auth_provider=UnifiedAuthProvider(source="oidc", oidc_config=config),
        permission_store=permission_store,
        account_store=account_store,
        admin_list=AdminList(resolve_admin_list_path(), extra=admins),
        device_grant_store=device_grant_store,
        mobile_existing_accounts_only=mobile_existing_accounts_only,
    )
    app = FastAPI()
    app.include_router(router, prefix="/auth")
    return httpx.ASGITransport(app=app)


def _idp_client(token_status: int = 200, email: str = "alice@example.com") -> AsyncMock:
    """Mock ``httpx.AsyncClient`` for GitHub's token and email endpoints."""
    token_resp = MagicMock(status_code=token_status, text="{}")
    token_resp.json.return_value = {"access_token": "gho_test", "token_type": "bearer"}
    emails_resp = MagicMock(status_code=200)
    emails_resp.json.return_value = [{"email": email, "primary": True, "verified": True}]
    client = AsyncMock()
    client.post = AsyncMock(return_value=token_resp)
    client.get = AsyncMock(return_value=emails_resp)
    cm = AsyncMock()
    cm.__aenter__ = AsyncMock(return_value=client)
    cm.__aexit__ = AsyncMock(return_value=False)
    return cm


def _native_params(**overrides: str) -> dict[str, str]:
    params = {
        "native_redirect_uri": _REDIRECT,
        "native_state": _NATIVE_STATE,
        "code_challenge": derive_code_challenge(_VERIFIER),
        "code_challenge_method": "S256",
    }
    params.update(overrides)
    return params


async def _start(
    client: httpx.AsyncClient, redirect: str = _REDIRECT, **params: str
) -> tuple[str, str]:
    """Begin a native sign-in; return the IdP ``state`` and the state cookie."""
    resp = await client.get(
        "/auth/login", params=_native_params(native_redirect_uri=redirect, **params)
    )
    assert resp.status_code == 302
    idp_state = parse_qs(urlparse(resp.headers["location"]).query)["state"][0]
    return idp_state, resp.cookies["ap_auth_state"]


async def _callback(
    client: httpx.AsyncClient,
    idp_state: str,
    state_cookie: str,
    idp: AsyncMock | None = None,
    params: dict[str, str] | None = None,
) -> httpx.Response:
    client.cookies.clear()
    client.cookies.set("ap_auth_state", state_cookie)
    with patch("triune.server.routes.auth.httpx.AsyncClient", return_value=idp or _idp_client()):
        return await client.get(
            "/auth/callback",
            params=params if params is not None else {"code": "idp-code", "state": idp_state},
        )


def _loopback_query(resp: httpx.Response) -> dict[str, str]:
    """Assert ``resp`` redirects to the loopback and return its query."""
    assert resp.status_code == 302
    location = urlparse(resp.headers["location"])
    assert f"{location.scheme}://{location.netloc}{location.path}" == _REDIRECT
    return {k: v[0] for k, v in parse_qs(location.query).items()}


def _app_query(resp: httpx.Response, redirect: str) -> dict[str, str]:
    """Assert ``resp`` redirects to the app ``redirect`` and return its query."""
    assert resp.status_code == 302
    base, _, query = resp.headers["location"].partition("?")
    assert base == redirect
    return {k: v[0] for k, v in parse_qs(query).items()}


async def _exchange(client: httpx.AsyncClient, **form: str) -> httpx.Response:
    return await client.post("/auth/native-token", data=form)


def _client(transport: httpx.ASGITransport) -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=transport, base_url="http://test", follow_redirects=False)


async def test_native_sign_in_delivers_code_and_exchanges_for_session() -> None:
    """The full loopback flow ends with a session token, and the browser gets none."""
    grant_store = MagicMock()
    with patch.object(auth_routes, "issue_login_grant", return_value="refresh-abc") as issue:
        async with _client(_transport(device_grant_store=grant_store)) as client:
            idp_state, state_cookie = await _start(client)
            callback = await _callback(client, idp_state, state_cookie)
            query = _loopback_query(callback)
            assert query["state"] == _NATIVE_STATE
            assert "ap_session" not in callback.cookies

            resp = await _exchange(
                client, code=query["code"], code_verifier=_VERIFIER, redirect_uri=_REDIRECT
            )

    assert resp.status_code == 200
    assert resp.headers["cache-control"] == "no-store"
    body = resp.json()
    assert jwt.decode(body["token"], _TEST_SECRET, algorithms=["HS256"])["sub"] == (
        "alice@example.com"
    )
    assert body["user_id"] == "alice@example.com"
    assert body["expires_in"] == 8 * 3600
    assert body["refresh_token"] == "refresh-abc"
    issue.assert_called_once()
    assert issue.call_args.kwargs["user_id"] == "alice@example.com"


async def test_native_token_omits_refresh_without_grant_store() -> None:
    async with _client(_transport()) as client:
        idp_state, state_cookie = await _start(client)
        query = _loopback_query(await _callback(client, idp_state, state_cookie))
        resp = await _exchange(
            client, code=query["code"], code_verifier=_VERIFIER, redirect_uri=_REDIRECT
        )

    assert resp.status_code == 200
    assert "refresh_token" not in resp.json()


async def test_native_code_is_single_use() -> None:
    async with _client(_transport()) as client:
        idp_state, state_cookie = await _start(client)
        query = _loopback_query(await _callback(client, idp_state, state_cookie))
        form = {"code": query["code"], "code_verifier": _VERIFIER, "redirect_uri": _REDIRECT}
        first = await _exchange(client, **form)
        second = await _exchange(client, **form)

    assert first.status_code == 200
    assert second.status_code == 400
    assert second.json() == {"error": "invalid_grant"}


@pytest.mark.parametrize(
    "override",
    [
        {"code_verifier": "w" * 64},
        {"code_verifier": "short"},
        {"redirect_uri": "http://127.0.0.1:53683/callback"},
    ],
    ids=["wrong-verifier", "malformed-verifier", "other-redirect"],
)
async def test_native_exchange_rejects_mismatch_and_consumes_code(
    override: dict[str, str],
) -> None:
    """A failed attempt burns the code, so a stolen code can't be retried."""
    async with _client(_transport()) as client:
        idp_state, state_cookie = await _start(client)
        query = _loopback_query(await _callback(client, idp_state, state_cookie))
        good = {"code": query["code"], "code_verifier": _VERIFIER, "redirect_uri": _REDIRECT}
        bad = await _exchange(client, **{**good, **override})
        retry = await _exchange(client, **good)

    assert bad.status_code == 400
    assert bad.json() == {"error": "invalid_grant"}
    assert retry.status_code == 400


async def test_native_code_expires() -> None:
    async with _client(_transport()) as client:
        idp_state, state_cookie = await _start(client)
        query = _loopback_query(await _callback(client, idp_state, state_cookie))
        with patch.object(auth_routes, "_NATIVE_CODE_TTL_SECONDS", -1):
            resp = await _exchange(
                client, code=query["code"], code_verifier=_VERIFIER, redirect_uri=_REDIRECT
            )

    assert resp.status_code == 400
    assert resp.json() == {"error": "invalid_grant"}


async def test_native_exchange_requires_fields_and_still_burns_the_code() -> None:
    async with _client(_transport()) as client:
        idp_state, state_cookie = await _start(client)
        query = _loopback_query(await _callback(client, idp_state, state_cookie))
        incomplete = await _exchange(client, code=query["code"])
        retry = await _exchange(
            client, code=query["code"], code_verifier=_VERIFIER, redirect_uri=_REDIRECT
        )
        no_code = await _exchange(client, code_verifier=_VERIFIER, redirect_uri=_REDIRECT)

    assert incomplete.status_code == 400
    assert incomplete.json() == {"error": "invalid_request"}
    assert retry.json() == {"error": "invalid_grant"}
    assert no_code.json() == {"error": "invalid_request"}


@pytest.mark.parametrize(
    "override",
    [
        {"native_redirect_uri": "http://localhost:53682/callback"},
        {"native_redirect_uri": "https://127.0.0.1:53682/callback"},
        {"native_redirect_uri": "http://0.0.0.0:53682/callback"},
        {"native_redirect_uri": "http://evil.example/callback"},
        {"native_redirect_uri": "http://127.0.0.1/callback"},
        {"native_redirect_uri": "http://user@127.0.0.1:53682/callback"},
        {"native_redirect_uri": "http://127.0.0.1:53682/callback?x=1"},
        {"native_redirect_uri": "http://127.0.0.1:53682/callback#x"},
        {"native_redirect_uri": "http://127.0.0.1.evil.example:53682/callback"},
        {"code_challenge_method": "plain"},
        {"code_challenge": "too-short"},
        {"native_state": ""},
        {"native_state": "has space"},
    ],
)
async def test_login_rejects_invalid_native_parameters(override: dict[str, str]) -> None:
    async with _client(_transport()) as client:
        resp = await client.get("/auth/login", params=_native_params(**override))

    assert resp.status_code == 400
    assert resp.json() == {"error": "Invalid native sign-in parameters"}


async def test_login_rejects_incomplete_native_parameters() -> None:
    async with _client(_transport()) as client:
        resp = await client.get("/auth/login", params={"native_redirect_uri": _REDIRECT})

    assert resp.status_code == 400


async def test_login_accepts_ipv6_loopback() -> None:
    redirect = "http://[::1]:53682/callback"
    async with _client(_transport()) as client:
        resp = await client.get("/auth/login", params=_native_params(native_redirect_uri=redirect))

    assert resp.status_code == 302
    state = jwt.decode(resp.cookies["ap_auth_state"], _TEST_SECRET, algorithms=["HS256"])
    assert state["native"]["redirect_uri"] == redirect


async def test_login_rejects_native_with_ticket() -> None:
    async with _client(_transport()) as client:
        resp = await client.get("/auth/login", params={**_native_params(), "ticket": "t"})

    assert resp.status_code == 400


async def test_native_callback_reports_admission_denial_to_loopback() -> None:
    async with _client(_transport(allowed_domains=frozenset({"corp.example"}))) as client:
        idp_state, state_cookie = await _start(client)
        query = _loopback_query(await _callback(client, idp_state, state_cookie))

    assert query["error"] == "access_denied"
    assert (
        query["error_description"] == "Email domain 'example.com' is not permitted on this server"
    )
    assert query["state"] == _NATIVE_STATE
    assert "code" not in query


async def test_native_callback_reports_idp_error_to_loopback() -> None:
    async with _client(_transport()) as client:
        idp_state, state_cookie = await _start(client)
        resp = await _callback(
            client,
            idp_state,
            state_cookie,
            params={"error": "access_denied", "state": idp_state},
        )

    query = _loopback_query(resp)
    assert query["error"] == "access_denied"
    assert query["state"] == _NATIVE_STATE


async def test_native_callback_reports_token_exchange_failure_to_loopback() -> None:
    async with _client(_transport()) as client:
        idp_state, state_cookie = await _start(client)
        query = _loopback_query(
            await _callback(client, idp_state, state_cookie, idp=_idp_client(token_status=401))
        )

    assert query["error"] == "server_error"
    assert query["state"] == _NATIVE_STATE


async def test_callback_without_valid_state_never_redirects_to_loopback() -> None:
    """A forged or missing state cookie can't steer the browser to a loopback."""
    async with _client(_transport()) as client:
        idp_state, _ = await _start(client)
        forged = jwt.encode(
            {"state": idp_state, "native": {"redirect_uri": _REDIRECT}},
            b"x" * 32,
            algorithm="HS256",
        )
        resp = await _callback(
            client,
            idp_state,
            forged,
            params={"error": "access_denied", "state": idp_state},
        )

    assert resp.status_code == 400
    assert resp.json() == {"error": "Missing code or state parameter"}


@pytest.mark.parametrize("existing_only", [False, True])
async def test_browser_login_is_unchanged_by_native_support(
    db_uri: str, existing_only: bool
) -> None:
    """A plain browser login still lands on the app with a session cookie."""
    permissions = SqlAlchemyPermissionStore(db_uri)
    transport = _transport(
        permission_store=permissions, mobile_existing_accounts_only=existing_only
    )
    async with _client(transport) as client:
        resp = await client.get("/auth/login", params={"return_to": "/c/1"})
        idp_state = parse_qs(urlparse(resp.headers["location"]).query)["state"][0]
        callback = await _callback(client, idp_state, resp.cookies["ap_auth_state"])

    assert callback.status_code == 302
    assert callback.headers["location"] == "/c/1"
    assert "ap_session" in callback.cookies
    assert permissions.user_exists("alice@example.com")


async def test_redirect_query_round_trips() -> None:
    """The loopback query carries exactly the delivered params plus ``state``."""
    native = {"redirect_uri": _REDIRECT, "state": "s", "code_challenge": "c"}
    resp = auth_routes._native_redirect(native, {"code": "a b&c"})
    assert resp.headers["location"] == f"{_REDIRECT}?{urlencode({'code': 'a b&c', 'state': 's'})}"


@pytest.mark.parametrize("redirect", _APP_REDIRECTS)
async def test_app_sign_in_delivers_code_to_app_scheme_and_exchanges(redirect: str) -> None:
    """A mobile app's private-use-scheme redirect runs the same flow as loopback."""
    async with _client(_transport()) as client:
        idp_state, state_cookie = await _start(client, redirect)
        state = jwt.decode(state_cookie, _TEST_SECRET, algorithms=["HS256"])
        callback = await _callback(client, idp_state, state_cookie)
        query = _app_query(callback, redirect)
        resp = await _exchange(
            client, code=query["code"], code_verifier=_VERIFIER, redirect_uri=redirect
        )

    assert state["native"]["redirect_uri"] == redirect
    assert callback.headers["location"] == (
        f"{redirect}?{urlencode({'code': query['code'], 'state': _NATIVE_STATE})}"
    )
    assert "ap_session" not in callback.cookies
    assert resp.status_code == 200
    assert resp.json()["user_id"] == "alice@example.com"


@pytest.mark.usefixtures("configured", "runtime_init")
async def test_mounted_ios_oidc_session(
    db_uri: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Rehearse Release discovery and cookie renewal against the mounted application."""
    origin = "https://beta.example"
    mount = "/team/triune"
    server = origin + mount
    callback_uri = server + "/auth/callback"
    email = "member@example.com"
    isolate_provider_resolution(monkeypatch, tmp_path / "config")
    monkeypatch.setenv("TRIUNE_WEB_BASE_PATH", mount)
    SqlAlchemyPermissionStore(db_uri).ensure_user(email)
    provider = UnifiedAuthProvider(source="oidc", oidc_config=_oidc_config(callback_uri))
    transport = httpx.ASGITransport(app=_app(db_uri, tmp_path, provider))

    # Keep the system sign-in sheet's cookies separate from the native client.
    async with (
        httpx.AsyncClient(transport=transport, base_url=server) as native,
        httpx.AsyncClient(transport=transport, base_url=server) as browser,
    ):
        discovery = await native.get(origin + "/.well-known/triune.json")
        info = await native.get("/v1/info")
        assert discovery.status_code == info.status_code == 200
        assert discovery.headers["content-type"].split(";")[0] == "application/json"
        manifest = discovery.json()
        mode, profile = check_manifest(manifest)
        assert mode == "oidc"
        check_info(info.json(), mode, profile)
        cookie = manifest["auth"]["session_cookie"]
        assert cookie == "__Host-ap_session"
        assert (await native.get("/v1/me")).status_code == 401

        login = await browser.get(
            "/auth/login", params=_native_params(native_redirect_uri=_IOS_REDIRECT)
        )
        assert login.status_code == 302
        params = parse_qs(urlparse(login.headers["location"]).query)
        assert params["redirect_uri"] == [callback_uri]
        with patch.object(auth_routes.httpx, "AsyncClient", return_value=_idp_client(email=email)):
            callback = await browser.get(
                callback_uri, params={"code": "idp-code", "state": params["state"][0]}
            )
        query = _app_query(callback, _IOS_REDIRECT)
        assert query["state"] == _NATIVE_STATE
        assert cookie not in browser.cookies
        exchange = await _exchange(
            native, code=query["code"], code_verifier=_VERIFIER, redirect_uri=_IOS_REDIRECT
        )
        assert exchange.status_code == 200
        session = exchange.json()
        assert session["user_id"] == email
        expected = {"user_id": email, "is_admin": False}
        me = await native.get("/v1/me", headers={"Cookie": f"{cookie}={session['token']}"})
        assert me.status_code == 200 and me.json() == expected

        grant = {"refresh_token": session["refresh_token"]}
        refresh = {"grant_type": "refresh_token", **grant}
        renewed = await native.post("/oauth/token", data=refresh)
        assert renewed.status_code == 200
        headers = {"Cookie": f"{cookie}={renewed.json()['access_token']}"}
        me = await native.get("/v1/me", headers=headers)
        assert me.status_code == 200 and me.json() == expected

        revoked = await native.post("/oauth/revoke", data=grant)
        assert revoked.status_code == 200
        assert (await native.get("/v1/me", headers=headers)).status_code == 401
        retry = await native.post("/oauth/token", data=refresh)
        assert retry.status_code == 400 and retry.json()["error"] == "invalid_grant"


@pytest.mark.parametrize("redirect", [*_APP_REDIRECTS, _REDIRECT])
async def test_first_login_still_provisions_outside_mobile_gate(
    db_uri: str, redirect: str
) -> None:
    permissions = SqlAlchemyPermissionStore(db_uri)
    transport = _transport(
        permission_store=permissions, mobile_existing_accounts_only=redirect == _REDIRECT
    )
    async with _client(transport) as client:
        start = await _start(client, redirect)
        callback = await _callback(client, *start)
        code = _app_query(callback, redirect)["code"]
        response = await _exchange(
            client, code=code, code_verifier=_VERIFIER, redirect_uri=redirect
        )

    assert response.status_code == 200
    assert permissions.user_exists("alice@example.com")


@pytest.mark.parametrize("redirect", _APP_REDIRECTS)
async def test_mobile_requires_membership_before_redeeming_invite(
    db_uri: str, redirect: str
) -> None:
    permissions = SqlAlchemyPermissionStore(db_uri)
    accounts = SqlAlchemyAccountStore(db_uri)
    now = int(time.time())
    accounts.create_token(
        "invite",
        kind="invite",
        user_id=None,
        created_by="admin@example.com",
        created_at=now,
        expires_at=now + 3600,
    )
    transport = _transport(
        mobile_existing_accounts_only=True,
        permission_store=permissions,
        account_store=accounts,
        device_grant_store=DeviceGrantStore(db_uri),
        allowed_domains=frozenset({"corp.example"}),
    )
    async with _client(transport) as client:
        start = await _start(client, redirect, invite="invite")
        denied = _app_query(await _callback(client, *start), redirect)
        assert denied["error"] == "access_denied"
        assert "code" not in denied
        assert not permissions.user_exists("alice@example.com")
        assert not accounts.is_email_invited("alice@example.com")

        permissions.ensure_user("alice@example.com")
        start = await _start(client, redirect)
        denied = _app_query(await _callback(client, *start), redirect)
        assert denied["error"] == "access_denied"
        assert "Email domain" in denied["error_description"]

        start = await _start(client, redirect, invite="invite")
        callback = await _callback(client, *start, idp=_idp_client(email="Alice@Example.com"))
        code = _app_query(callback, redirect)["code"]
        response = await _exchange(
            client, code=code, code_verifier=_VERIFIER, redirect_uri=redirect
        )

    assert accounts.is_email_invited("alice@example.com")
    assert response.status_code == 200
    assert response.json()["user_id"] == "alice@example.com"
    assert response.json()["refresh_token"]


@pytest.mark.parametrize("redirect", _APP_REDIRECTS)
@pytest.mark.parametrize("status", ["new", "no-store", "deleted", "foreign", "password"])
async def test_mobile_denies_nonmembers_even_with_open_domains(
    db_uri: str, redirect: str, status: str
) -> None:
    email = "alice@example.com"
    permissions = SqlAlchemyPermissionStore(db_uri)
    if status == "deleted":
        permissions.ensure_user(email)
        assert SqlAlchemyAccountStore(db_uri).delete_user(email)
    elif status == "foreign":
        with workspace_scope(7):
            permissions.ensure_user(email)
    elif status == "password":
        SqlAlchemyAccountStore(db_uri).create_user_with_password(email, "synthetic-hash")

    transport = _transport(
        mobile_existing_accounts_only=True,
        permission_store=None if status == "no-store" else permissions,
        admins=frozenset({email}),
    )
    before = permissions.get_user(email)
    async with _client(transport) as client:
        start = await _start(client, redirect)
        callback = await _callback(client, *start)

    query = _app_query(callback, redirect)
    assert query["error"] == "access_denied"
    assert query["state"] == _NATIVE_STATE
    assert "code" not in query
    assert "ap_session" not in callback.cookies
    assert permissions.get_user(email) == before


@pytest.mark.parametrize("redirect", _APP_REDIRECTS)
async def test_mobile_callback_requires_original_workspace_and_never_upserts(
    db_uri: str, redirect: str
) -> None:
    email = "alice@example.com"
    permissions = SqlAlchemyPermissionStore(db_uri)
    permissions.ensure_user(email)
    transport = _transport(
        mobile_existing_accounts_only=True,
        permission_store=permissions,
        admins=frozenset({email}),
    )
    async with _client(transport) as client:
        with workspace_scope(7):
            start = await _start(client, redirect)
        denied = _app_query(await _callback(client, *start), redirect)
        assert denied["error"] == "access_denied"
        assert not permissions.is_admin(email)

        with patch.object(permissions, "ensure_user", wraps=permissions.ensure_user) as upsert:
            start = await _start(client, redirect)
            allowed = _app_query(await _callback(client, *start), redirect)
            assert "code" in allowed
            upsert.assert_not_called()
        assert permissions.is_admin(email)


@pytest.mark.parametrize("redirect", _APP_REDIRECTS)
@pytest.mark.parametrize("change", ["deleted", "replaced", "workspace", "unavailable", "domain"])
async def test_mobile_exchange_rechecks_membership_and_burns_code(
    db_uri: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, redirect: str, change: str
) -> None:
    email = "alice@example.com"
    permissions = SqlAlchemyPermissionStore(db_uri)
    permissions.ensure_user(email)
    transport = _transport(
        mobile_existing_accounts_only=True,
        permission_store=permissions,
        device_grant_store=DeviceGrantStore(db_uri),
    )
    async with _client(transport) as client:
        start = await _start(client, redirect)
        callback = await _callback(client, *start)
        code = _app_query(callback, redirect)["code"]
        form = {"code": code, "code_verifier": _VERIFIER, "redirect_uri": redirect}
        if change in {"deleted", "replaced"}:
            accounts = SqlAlchemyAccountStore(db_uri)
            assert accounts.delete_user(email)
            if change == "replaced":
                accounts.create_user_with_password(email, "synthetic-hash")
        elif change == "domain":
            (tmp_path / "domains").write_text("corp.example\n")
        elif change == "workspace":
            with workspace_scope(7):
                permissions.ensure_user(email)
        elif change == "unavailable":
            monkeypatch.setattr(permissions, "get_user", MagicMock(side_effect=OSError))

        with workspace_scope(7 if change == "workspace" else 0):
            denied = await _exchange(client, **form)
        retry = await _exchange(client, **form)

    for response in (denied, retry):
        assert response.status_code == 400
        assert response.json() == {"error": "invalid_grant"}
        assert response.headers["cache-control"] == "no-store"


@pytest.mark.parametrize(
    "redirect",
    [
        "io.github.mrstrenggeheim.triune.ios://oauth/callback",
        "io.github.mrstrenggeheim.triune.ios:/oauth/callback/",
        "io.github.mrstrenggeheim.triune.ios:/oauth/other",
        "io.github.mrstrenggeheim.triune.ios:/oauth/callback?x=1",
        "io.github.mrstrenggeheim.triune.ios:/oauth/callback#x",
        "io.github.mrstrenggeheim.triune.ios://user@localhost/oauth/callback",
        "io.github.mrstrenggeheim.triune.ios:/oauth/callback ",
        "IO.GITHUB.MRSTRENGGEHEIM.TRIUNE.IOS:/oauth/callback",
        "io.github.mrstrenggeheim.triune.ios:/OAuth/Callback",
        "io.github.mrstrenggeheim.triune.ios.evil:/oauth/callback",
        "io.github.mrstrenggeheim.triune.android://oauth/callback",
        "io.github.mrstrenggeheim.triune.android:/oauth/callback/",
        "io.github.mrstrenggeheim.triune.android:/oauth/callback?x=1",
        "IO.GITHUB.MRSTRENGGEHEIM.TRIUNE.ANDROID:/oauth/callback",
        "io.github.mrstrenggeheim.triune.android.evil:/oauth/callback",
        "io.github.mrstrenggeheim.triune.android://mobile-redirect",
        "com.example.evil:/oauth/callback",
        "triune://oauth/callback",
        "triune:/oauth/callback",
    ],
)
async def test_login_rejects_near_miss_app_redirects(redirect: str) -> None:
    """Only the exact allowlisted app redirect is accepted, never another scheme."""
    async with _client(_transport()) as client:
        resp = await client.get("/auth/login", params=_native_params(native_redirect_uri=redirect))

    assert resp.status_code == 400
    assert resp.json() == {"error": "Invalid native sign-in parameters"}


@pytest.mark.parametrize("redirect", _APP_REDIRECTS)
async def test_app_callback_reports_admission_denial_to_app_scheme(redirect: str) -> None:
    async with _client(_transport(allowed_domains=frozenset({"corp.example"}))) as client:
        idp_state, state_cookie = await _start(client, redirect)
        query = _app_query(await _callback(client, idp_state, state_cookie), redirect)

    assert query["error"] == "access_denied"
    assert (
        query["error_description"] == "Email domain 'example.com' is not permitted on this server"
    )
    assert query["state"] == _NATIVE_STATE
    assert "code" not in query


@pytest.mark.parametrize(
    ("issued_to", "exchanged_with"),
    [
        (_IOS_REDIRECT, _REDIRECT),
        (_IOS_REDIRECT, "io.github.mrstrenggeheim.triune.ios://oauth/callback"),
        (_REDIRECT, _IOS_REDIRECT),
        (_ANDROID_REDIRECT, _IOS_REDIRECT),
        (_IOS_REDIRECT, _ANDROID_REDIRECT),
        (_ANDROID_REDIRECT, _REDIRECT),
    ],
)
async def test_native_exchange_requires_the_exact_redirect_uri(
    issued_to: str, exchanged_with: str
) -> None:
    async with _client(_transport()) as client:
        idp_state, state_cookie = await _start(client, issued_to)
        callback = await _callback(client, idp_state, state_cookie)
        query = (
            _loopback_query(callback)
            if issued_to == _REDIRECT
            else _app_query(callback, issued_to)
        )
        resp = await _exchange(
            client, code=query["code"], code_verifier=_VERIFIER, redirect_uri=exchanged_with
        )

    assert resp.status_code == 400
    assert resp.json() == {"error": "invalid_grant"}
