# Modified for Triune.
from __future__ import annotations

import asyncio
from pathlib import Path

import httpx
import pytest
import respx
from cryptography.fernet import Fernet
from triune_slack.auth_manager import AuthManager, slack_client_id
from triune_slack.tokens import EncryptedTokenStore, TokenStore

_BASE = "http://triune.test"


async def _manager(tmp_path: Path) -> tuple[AuthManager, TokenStore]:
    store = EncryptedTokenStore(tmp_path / "t.sqlite3", Fernet.generate_key().decode())
    await store.initialize()
    return AuthManager(store), store


async def _wait_for(filled: list[object], *, timeout: float = 30.0) -> None:
    """
    Wait until a background login task appends to *filled*.

    The budget is deliberately far larger than any poll interval these tests
    mock: a loaded CI runner must not turn "the callback hasn't fired yet"
    into a failure. The assertion on *filled* after the wait is what proves
    the behaviour, so a generous timeout costs nothing on the happy path.
    """
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while not filled and loop.time() < deadline:
        await asyncio.sleep(0.01)


def test_slack_client_id_format() -> None:
    assert slack_client_id("Acme Corp") == "Slack-Triune-Acme Corp"
    # Missing/blank workspace name falls back to the bare label.
    assert slack_client_id("") == "Slack-Triune"
    assert slack_client_id("  ") == "Slack-Triune"


async def test_disabled_without_key() -> None:
    mgr = AuthManager(None)
    assert mgr.enabled is False
    assert await mgr.resolve_auth(_BASE, "T1:U1") is None


def _mock_authorize() -> None:
    # Device-grant path: /v1/me → accounts mode, then the device authorize.
    respx.get(_BASE + "/v1/me").mock(
        return_value=httpx.Response(401, json={"login_url": "/login"})
    )
    respx.post(_BASE + "/oauth/device/authorize").mock(
        return_value=httpx.Response(
            200,
            json={
                "device_code": "dc",
                "user_code": "ABCD-2345",
                "verification_uri": _BASE + "/oauth/device",
                "verification_uri_complete": _BASE + "/oauth/device?user_code=ABCD-2345",
                "expires_in": 600,
                "interval": 0,
            },
        )
    )


@respx.mock
async def test_authorize_returns_link_and_await_persists_on_approval(tmp_path: Path) -> None:
    _mock_authorize()
    respx.post(_BASE + "/oauth/token").mock(
        return_value=httpx.Response(
            200, json={"access_token": "at", "refresh_token": "rt", "expires_in": 3600}
        )
    )
    mgr, store = await _manager(tmp_path)

    pending = await mgr.authorize(server_url=_BASE, client_id="Slack-Triune-Test")
    assert "ABCD-2345" in pending.verification_url

    succeeded: list[bool] = []

    async def on_success() -> None:
        succeeded.append(True)

    async def on_failure(reason: str) -> None:
        raise AssertionError(f"unexpected failure: {reason}")

    mgr.await_authorization_in_background(
        pending=pending,
        team_id="T1",
        user_id="U1",
        server_url=_BASE,
        on_success=on_success,
        on_failure=on_failure,
    )
    await _wait_for(succeeded)

    assert succeeded == [True]
    rec = await store.get("T1", "U1", _BASE)
    assert rec is not None and rec.access_token == "at"


@respx.mock
async def test_await_authorization_denied_calls_on_failure(tmp_path: Path) -> None:
    _mock_authorize()
    respx.post(_BASE + "/oauth/token").mock(
        return_value=httpx.Response(400, json={"error": "access_denied"})
    )
    mgr, store = await _manager(tmp_path)
    pending = await mgr.authorize(server_url=_BASE, client_id="Slack-Triune-Test")

    failures: list[str] = []

    async def on_success() -> None:
        raise AssertionError("should not succeed")

    async def on_failure(reason: str) -> None:
        failures.append(reason)

    mgr.await_authorization_in_background(
        pending=pending,
        team_id="T1",
        user_id="U1",
        server_url=_BASE,
        on_success=on_success,
        on_failure=on_failure,
    )
    await _wait_for(failures)

    assert failures and "denied" in failures[0].lower()
    assert await store.get("T1", "U1", _BASE) is None


@respx.mock
async def test_login_fires_token_changed_hook(tmp_path: Path) -> None:
    """On successful login the hook fires so the pool drops its stale client."""
    _mock_authorize()
    respx.post(_BASE + "/oauth/token").mock(
        return_value=httpx.Response(
            200, json={"access_token": "at", "refresh_token": "rt", "expires_in": 3600}
        )
    )
    store = EncryptedTokenStore(tmp_path / "t.sqlite3", Fernet.generate_key().decode())
    await store.initialize()
    changed: list[tuple[str, str, str]] = []

    async def hook(team_id: str, user_id: str, server_url: str) -> None:
        changed.append((team_id, user_id, server_url))

    mgr = AuthManager(store, on_token_changed=hook)
    pending = await mgr.authorize(server_url=_BASE, client_id="Slack-Triune-Test")

    async def _noop() -> None:
        return None

    async def _noop_fail(reason: str) -> None:
        return None

    mgr.await_authorization_in_background(
        pending=pending,
        team_id="T1",
        user_id="U1",
        server_url=_BASE,
        on_success=_noop,
        on_failure=_noop_fail,
    )
    await _wait_for(changed)
    assert changed == [("T1", "U1", _BASE)]


@respx.mock
async def test_logout_revokes_and_deletes(tmp_path: Path) -> None:
    revoked = respx.post(_BASE + "/oauth/revoke").mock(return_value=httpx.Response(200))
    mgr, store = await _manager(tmp_path)
    await store.put("T1", "U1", _BASE, access_token="at", refresh_token="rt")

    await mgr.logout("T1", "U1", _BASE)

    assert revoked.called
    assert await store.get("T1", "U1", _BASE) is None


@respx.mock
async def test_logout_all_revokes_only_on_configured_server(tmp_path: Path) -> None:
    """Old database rows must never redirect client credentials."""
    other = _BASE + "/other"
    revoke_a = respx.post(_BASE + "/oauth/revoke").mock(return_value=httpx.Response(200))
    revoke_b = respx.post(other + "/oauth/revoke").mock(return_value=httpx.Response(200))
    _, store = await _manager(tmp_path)
    mgr = AuthManager(store, client_secret="private")
    await store.put("T1", "U1", _BASE, access_token="a", refresh_token="ra")
    await store.put("T1", "U1", other, access_token="b", refresh_token="rb")
    # A different user's token must be left untouched.
    await store.put("T1", "U2", _BASE, access_token="c", refresh_token="rc")

    count = await mgr.logout_all("T1", "U1", server_url=_BASE)

    assert count == 2
    assert revoke_a.calls.last.request.headers["X-Triune-Client-Secret"] == "private"
    assert not revoke_b.called
    assert await store.get("T1", "U1", _BASE) is None
    assert await store.get("T1", "U1", other) is None
    assert await store.get("T1", "U2", _BASE) is not None


@respx.mock
async def test_logout_all_deletes_even_if_revoke_fails(tmp_path: Path) -> None:
    """A failed server revoke still clears the local token (no leftover)."""
    respx.post(_BASE + "/oauth/revoke").mock(return_value=httpx.Response(500))
    mgr, store = await _manager(tmp_path)
    await store.put("T1", "U1", _BASE, access_token="a", refresh_token="ra")

    count = await mgr.logout_all("T1", "U1", server_url=_BASE)

    assert count == 1
    assert await store.get("T1", "U1", _BASE) is None


@respx.mock
async def test_resolve_auth_refresh_drops_dead_grant(tmp_path: Path) -> None:
    """A refresh that fails (revoked grant) clears the stored token."""
    respx.post(_BASE + "/oauth/token").mock(
        return_value=httpx.Response(400, json={"error": "invalid_grant"})
    )
    mgr, store = await _manager(tmp_path)
    await store.put("T1", "U1", _BASE, access_token="at", refresh_token="rt")

    auth = await mgr.resolve_auth(_BASE, "T1:U1")
    assert auth is not None
    # Refresh fails → returns None and deletes the dead token.
    assert await auth.refresh(auth.access_token) is None
    assert await store.get("T1", "U1", _BASE) is None


@respx.mock
async def test_oidc_login_stores_session_jwt_no_refresh(tmp_path: Path) -> None:
    """OIDC mode uses the cli-ticket flow and stores a refreshless session JWT."""
    respx.get(_BASE + "/v1/me").mock(
        return_value=httpx.Response(401, json={"login_url": "/auth/login"})
    )
    respx.post(_BASE + "/auth/cli-login").mock(
        return_value=httpx.Response(
            200,
            json={
                "ticket": "T1",
                "login_url": "/auth/login?ticket=T1&reauth=1",
                "user_code": "ABCD-2345",
            },
        )
    )
    respx.get(_BASE + "/auth/cli-poll").mock(
        return_value=httpx.Response(
            200,
            json={
                "token": "sess",
                "user_id": "a@x",
                "expires_in": 60,
                "refresh_token": "first-party-only",
            },
        )
    )
    mgr, store = await _manager(tmp_path)

    pending = await mgr.authorize(server_url=_BASE, client_id="Slack-Triune-Test")
    assert "ticket=T1" in pending.verification_url
    assert pending.user_code == "ABCD-2345"

    done: list[bool] = []

    async def on_success() -> None:
        done.append(True)

    async def on_failure(reason: str) -> None:
        raise AssertionError(f"unexpected failure: {reason}")

    mgr.await_authorization_in_background(
        pending=pending,
        team_id="T1",
        user_id="U1",
        server_url=_BASE,
        on_success=on_success,
        on_failure=on_failure,
    )
    await _wait_for(done)

    assert done == [True]
    rec = await store.get("T1", "U1", _BASE)
    assert rec is not None
    assert rec.access_token == "sess"
    assert rec.refresh_token == ""
    assert "access_token" not in repr(rec)


async def test_resolve_auth_no_refresh_token_drops_on_expiry(tmp_path: Path) -> None:
    """A stored session JWT with no refresh token can't refresh — it's dropped."""
    mgr, store = await _manager(tmp_path)
    await store.put("T1", "U1", _BASE, access_token="sess", refresh_token="")

    auth = await mgr.resolve_auth(_BASE, "T1:U1")
    assert auth is not None
    # No refresh token → refresh is a no-op returning None, and the dead
    # token is cleared so the next turn prompts a fresh login.
    assert await auth.refresh(auth.access_token) is None
    assert await store.get("T1", "U1", _BASE) is None


@pytest.mark.parametrize("status", [401, 429, 503])
@respx.mock
async def test_transient_refresh_failure_keeps_grant(tmp_path: Path, status: int) -> None:
    from triune_slack.triune import TokenRefreshTransientError

    route = respx.post(_BASE + "/oauth/token").mock(
        side_effect=[
            httpx.Response(status, json={"error": "invalid_client"}),
            httpx.Response(200, json={"access_token": "new", "refresh_token": "rotated"}),
        ]
    )
    mgr, store = await _manager(tmp_path)
    await store.put("T1", "U1", _BASE, access_token="at", refresh_token="rt")
    auth = await mgr.resolve_auth(_BASE, "T1:U1")
    assert auth is not None
    with pytest.raises(TokenRefreshTransientError):
        await auth.refresh("at")
    assert auth.access_token == "at"
    assert await auth.refresh("at") == "new"
    assert route.call_count == 2
    record = await store.get("T1", "U1", _BASE)
    assert record is not None and record.refresh_token == "rotated"


async def test_login_supersedes_only_matching_team_user_and_server(tmp_path: Path) -> None:
    from triune_slack.oauth import PendingLogin, TokenResult

    mgr, store = await _manager(tmp_path)
    release = asyncio.Event()
    closed: list[str] = []
    completed: list[str] = []

    async def failure(reason: str) -> None:
        raise AssertionError(reason)

    async def begin(team: str, user: str, server: str, token: str) -> None:
        started = asyncio.Event()

        async def poll() -> TokenResult:
            started.set()
            await release.wait()
            return TokenResult(token, "", 60)

        async def close() -> None:
            closed.append(token)

        async def success() -> None:
            completed.append(token)

        mgr.await_authorization_in_background(
            pending=PendingLogin(server, "ABCD-2345", poll, close),
            team_id=team,
            user_id=user,
            server_url=server,
            on_success=success,
            on_failure=failure,
        )
        await asyncio.wait_for(started.wait(), timeout=5)

    try:
        await begin("T1", "U1", _BASE, "old")
        await begin("T2", "U1", _BASE, "other-team")
        await begin("T1", "U2", _BASE, "other-user")
        await begin("T1", "U1", _BASE + "/b", "other-server")
        await begin("T1", "U1", _BASE + "/", "new")
        assert closed == ["old"]
        release.set()
        await asyncio.wait_for(asyncio.gather(*mgr._login_tasks), timeout=5)
        assert not mgr._login_polls
        assert sorted(completed) == ["new", "other-server", "other-team", "other-user"]
        record = await store.get("T1", "U1", _BASE)
        assert record is not None and record.access_token == "new"
        release.clear()
        await begin("T1", "U1", _BASE, "signed-out")
        await mgr.logout_all("T1", "U1", server_url=_BASE)
        assert closed[-1] == "signed-out"
        assert await store.get("T1", "U1", _BASE) is None
        assert await store.get("T2", "U1", _BASE) is not None
        await begin("T1", "U1", _BASE, "pending")
    finally:
        await mgr.shutdown()
    assert closed[-1] == "pending"
    assert "pending" not in completed
