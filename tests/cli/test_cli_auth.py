# Modified for Triune.
"""Unit tests for CLI OIDC token storage (triune/cli_auth.py).

Tests the store/load/clear lifecycle for session tokens persisted
by ``triune login``.
"""

from __future__ import annotations

import contextlib
import sys
import time

import pytest


@pytest.fixture()
def token_dir(tmp_path, monkeypatch):
    """Redirect the token file to a temp directory.

    Patches ``state_dir`` to return ``tmp_path`` so tests don't
    touch ``~/.triune``. (The machine's own host identity and the runner
    slice-key env var are isolated globally by the ``_no_ambient_host``
    autouse fixture in ``conftest.py``.)

    :param tmp_path: Pytest temp directory.
    :param monkeypatch: Pytest monkeypatch fixture.
    :returns: The temp directory path.
    """
    monkeypatch.setattr(
        "triune.cli_auth._token_file_path",
        lambda: tmp_path / "auth_tokens.json",
    )
    return tmp_path


def test_store_and_load_token(token_dir) -> None:
    """A stored token can be loaded back by server URL.

    This is the happy path: ``triune login`` stores a token,
    ``triune run --server`` loads it.
    """
    from triune.cli_auth import load_token, store_token

    store_token(
        server_url="http://localhost:8000",
        token="jwt-abc",
        user_id="alice@example.com",
        expires_at=time.time() + 3600,
    )

    result = load_token("http://localhost:8000")
    # Token must be the exact value stored.
    assert result == "jwt-abc", f"Expected 'jwt-abc', got {result!r}."


def test_load_returns_none_when_no_file(token_dir) -> None:
    """load_token returns None when no token file exists.

    The first time a user runs ``triune run --server`` without
    having run ``triune login``, there should be no crash.
    """
    from triune.cli_auth import load_token

    assert load_token("http://localhost:8000") is None


def test_load_returns_none_for_unknown_server(token_dir) -> None:
    """load_token returns None for a server with no stored token.

    A token stored for one server must not leak to another.
    """
    from triune.cli_auth import load_token, store_token

    store_token(
        server_url="http://localhost:8000",
        token="jwt-abc",
        user_id="alice@example.com",
        expires_at=time.time() + 3600,
    )

    assert load_token("http://other-server:9000") is None


def test_load_returns_none_for_expired_token(token_dir) -> None:
    """load_token returns None when the stored token has expired.

    Expired tokens must not be used — the user needs to re-run
    ``triune login``.
    """
    from triune.cli_auth import load_token, store_token

    store_token(
        server_url="http://localhost:8000",
        token="jwt-expired",
        user_id="alice@example.com",
        expires_at=time.time() - 1,  # Already expired.
    )

    assert load_token("http://localhost:8000") is None


def test_clear_token(token_dir) -> None:
    """clear_token removes a stored token for a server.

    After clearing, load_token must return None.
    """
    from triune.cli_auth import clear_token, load_token, store_token

    store_token(
        server_url="http://localhost:8000",
        token="jwt-abc",
        user_id="alice@example.com",
        expires_at=time.time() + 3600,
    )
    clear_token("http://localhost:8000")

    assert load_token("http://localhost:8000") is None


def test_trailing_slash_normalization(token_dir) -> None:
    """Server URLs are normalized (trailing slash stripped).

    ``http://localhost:8000/`` and ``http://localhost:8000`` must
    resolve to the same stored token.
    """
    from triune.cli_auth import load_token, store_token

    store_token(
        server_url="http://localhost:8000/",
        token="jwt-slash",
        user_id="alice@example.com",
        expires_at=time.time() + 3600,
    )

    # Load without trailing slash.
    assert load_token("http://localhost:8000") == "jwt-slash"


def test_file_permissions(token_dir) -> None:
    """Token file is created with 0o600 (user-only read/write).

    Tokens are sensitive — they must not be world-readable.
    """

    from triune.cli_auth import store_token

    store_token(
        server_url="http://localhost:8000",
        token="jwt-abc",
        user_id="alice@example.com",
        expires_at=time.time() + 3600,
    )

    path = token_dir / "auth_tokens.json"
    mode = path.stat().st_mode & 0o777
    # 0o600 = user read + write only.
    assert mode == 0o600, (
        f"Token file should have 0o600 permissions, got {oct(mode)}. "
        f"This means the token could be readable by other users."
    )


def test_store_overwrites_existing(token_dir) -> None:
    """Storing a token for the same server overwrites the old one.

    Re-running ``triune login`` should update the token, not
    append.
    """
    from triune.cli_auth import load_token, store_token

    store_token(
        server_url="http://localhost:8000",
        token="old-token",
        user_id="alice@example.com",
        expires_at=time.time() + 3600,
    )
    store_token(
        server_url="http://localhost:8000",
        token="new-token",
        user_id="alice@example.com",
        expires_at=time.time() + 3600,
    )

    assert load_token("http://localhost:8000") == "new-token"


def test_multiple_servers(token_dir) -> None:
    """Tokens for different servers are stored independently.

    A user may have accounts on multiple servers.
    """
    from triune.cli_auth import load_token, store_token

    store_token(
        server_url="http://localhost:8000",
        token="token-a",
        user_id="alice@example.com",
        expires_at=time.time() + 3600,
    )
    store_token(
        server_url="https://prod.example.com",
        token="token-b",
        user_id="alice@example.com",
        expires_at=time.time() + 3600,
    )

    assert load_token("http://localhost:8000") == "token-a"
    assert load_token("https://prod.example.com") == "token-b"


@pytest.mark.parametrize(
    "extra",
    [
        {"auth_type": "retired"},
        {"workspace_host": "https://old.example.test"},
        {"org_id": "42"},
        {"expires_at": "never"},
        {"expires_at": float("inf")},
    ],
)
def test_incompatible_session_requires_fresh_login(token_dir, monkeypatch, caplog, extra) -> None:
    """Never replay old provider credentials or a workspace-scoped refresh grant."""
    import json

    from triune.cli_auth import (
        load_token,
        refresh_stored_token,
        store_token,
        stored_token_status,
    )

    server = "https://server.example.test/team"
    record = {
        "token": "old-token",
        "refresh_token": "old-grant",
        "expires_at": time.time() + 3600,
        **extra,
    }
    path = token_dir / "auth_tokens.json"
    original = json.dumps({server: record})
    path.write_text(original)
    monkeypatch.setattr("httpx.post", lambda *a, **kw: pytest.fail("unexpected refresh"))
    assert load_token(server) is None
    assert stored_token_status(server) == "absent"
    assert refresh_stored_token(server) is None
    assert path.read_text() == original
    assert "expired" not in caplog.text

    store_token(server, token="new", user_id="person", expires_at=time.time() + 3600)
    assert load_token(server) == "new"
    assert set(json.loads(path.read_text())[server]) == {"token", "user_id", "expires_at"}


def test_expired_session_token_still_warns(token_dir, monkeypatch, caplog) -> None:
    """A genuinely lapsed session JWT keeps its actionable expiry warning.

    Silencing pointer records must not also silence real expiry — the
    warning is an operator's first breadcrumb before a misleading 403.
    """
    import logging
    import time as time_mod

    from triune.cli_auth import load_token, store_token

    monkeypatch.setattr("triune.cli_auth._warned_expired_servers", set())

    store_token(
        server_url="http://localhost:8000",
        token="jwt-lapsed",
        user_id="alice@example.com",
        expires_at=time_mod.time() - 10,
    )

    with caplog.at_level(logging.WARNING, logger="triune.cli_auth"):
        assert load_token("http://localhost:8000") is None

    assert any("expired" in r.getMessage() for r in caplog.records), (
        "Expected the expiry warning for a real lapsed session token."
    )


def test_server_request_headers_without_routing(token_dir, monkeypatch) -> None:
    from triune.cli_auth import server_request_headers

    monkeypatch.delenv("TRIUNE_HOST_SLICE_KEY_ENABLED", raising=False)
    monkeypatch.setattr(
        "triune.host.identity.load_host_identity_if_present",
        lambda: pytest.fail("routing is disabled"),
    )
    assert server_request_headers() == {}
    assert server_request_headers(bearer_token="session", host_id="remote") == {
        "Authorization": "Bearer session"
    }


def test_oss_host_routing_opt_in(token_dir, monkeypatch: pytest.MonkeyPatch) -> None:
    """An OSS host and its spawned runner send the same routing key when enabled."""
    from triune.cli_auth import server_request_headers
    from triune.host.identity import HostIdentity
    from triune.runner.identity import RUNNER_SLICE_KEY_ENV_VAR

    monkeypatch.setenv("TRIUNE_HOST_SLICE_KEY_ENABLED", "1")
    assert server_request_headers(host_id="host_explicit") == {
        "X-Triune-Slice-Key": "host_explicit"
    }
    monkeypatch.setenv(RUNNER_SLICE_KEY_ENV_VAR, "host_runner")
    assert server_request_headers() == {"X-Triune-Slice-Key": "host_runner"}
    assert server_request_headers(host_id="host_explicit") == {
        "X-Triune-Slice-Key": "host_explicit"
    }
    monkeypatch.delenv(RUNNER_SLICE_KEY_ENV_VAR)
    monkeypatch.setattr(
        "triune.host.identity.load_host_identity_if_present",
        lambda: HostIdentity(host_id="host_saved", name="saved-host"),
    )
    assert server_request_headers() == {"X-Triune-Slice-Key": "host_saved"}
    monkeypatch.setenv("TRIUNE_HOST_SLICE_KEY_ENABLED", "true")
    assert server_request_headers(host_id="host_explicit") == {}
    monkeypatch.setenv("TRIUNE_HOST_SLICE_KEY_ENABLED", "0")
    assert server_request_headers(host_id="host_explicit") == {}


# ── Login-issued refresh grants (client side) ─────────────────────


def test_store_token_persists_refresh_material(token_dir) -> None:
    """A refresh token stored at login survives the round trip."""
    import json

    from triune.cli_auth import store_token

    store_token(
        "http://localhost:6767",
        token="jwt",
        user_id="a@x",
        expires_at=time.time() + 3600,
        refresh_token="refresh-1",
    )
    data = json.loads((token_dir / "auth_tokens.json").read_text())
    assert data["http://localhost:6767"]["refresh_token"] == "refresh-1"


def test_stored_token_status_classification(token_dir) -> None:
    """absent / expired / ok are distinguished — the host uses this to say
    "your login expired" instead of dialing into a misleading 403."""
    from triune.cli_auth import store_token, stored_token_status

    assert stored_token_status("http://localhost:6767") == "absent"
    store_token("http://localhost:6767", token="jwt", user_id="a@x", expires_at=time.time() - 10)
    assert stored_token_status("http://localhost:6767") == "expired"
    store_token("http://localhost:6767", token="jwt", user_id="a@x", expires_at=time.time() + 3600)
    assert stored_token_status("http://localhost:6767") == "ok"


def test_refresh_stored_token_renews_and_rotates(token_dir, monkeypatch) -> None:
    """An expired entry with refresh material renews via /oauth/token and
    persists the rotated pair."""
    import json

    import httpx

    from triune.cli_auth import load_token, refresh_stored_token, store_token

    store_token(
        "http://localhost:6767",
        token="stale",
        user_id="a@x",
        expires_at=time.time() - 10,
        refresh_token="refresh-1",
    )
    assert load_token("http://localhost:6767") is None  # expired

    posted: dict[str, object] = {}

    def _fake_post(url, *, data=None, timeout=None, trust_env, follow_redirects):
        assert trust_env is False
        assert follow_redirects is False
        posted["url"] = url
        posted["data"] = data
        return httpx.Response(
            200,
            json={
                "access_token": "fresh",
                "refresh_token": "refresh-2",
                "token_type": "Bearer",
                "expires_in": 3600,
            },
            request=httpx.Request("POST", url),
        )

    monkeypatch.setattr(httpx, "post", _fake_post)
    assert refresh_stored_token("http://localhost:6767") == "fresh"
    assert posted["url"] == "http://localhost:6767/oauth/token"
    assert posted["data"] == {"grant_type": "refresh_token", "refresh_token": "refresh-1"}
    # Rotated pair persisted; the fresh token now loads normally.
    data = json.loads((token_dir / "auth_tokens.json").read_text())
    entry = data["http://localhost:6767"]
    assert entry["token"] == "fresh" and entry["refresh_token"] == "refresh-2"
    assert load_token("http://localhost:6767") == "fresh"


def test_refresh_stored_token_no_material_is_none(token_dir) -> None:
    """Nothing to refresh (no entry, or no refresh token) → None, no I/O."""
    from triune.cli_auth import refresh_stored_token, store_token

    assert refresh_stored_token("http://localhost:6767") is None
    store_token("http://localhost:6767", token="jwt", user_id="a@x", expires_at=time.time() - 10)
    assert refresh_stored_token("http://localhost:6767") is None


def test_refresh_stored_token_refused_leaves_entry(token_dir, monkeypatch) -> None:
    """A server refusal (revoked / aged-out grant / old server 404) returns
    None and leaves the stored entry untouched."""
    import json

    import httpx

    from triune.cli_auth import refresh_stored_token, store_token

    store_token(
        "http://localhost:6767",
        token="stale",
        user_id="a@x",
        expires_at=time.time() - 10,
        refresh_token="refresh-1",
    )

    def _fake_post(url, *, data=None, timeout=None, trust_env, follow_redirects):
        return httpx.Response(
            400, json={"error": "invalid_grant"}, request=httpx.Request("POST", url)
        )

    monkeypatch.setattr(httpx, "post", _fake_post)
    assert refresh_stored_token("http://localhost:6767") is None
    entry = json.loads((token_dir / "auth_tokens.json").read_text())["http://localhost:6767"]
    assert entry["refresh_token"] == "refresh-1"


def test_refresh_404_on_loopback_is_quiet(token_dir, monkeypatch, caplog) -> None:
    """A loopback server without /oauth/token is expected and must stay quiet.

    A local/header-mode dev server has no refresh route, so a near-expiry
    token would 404 on every reconnect. That case logs at debug (no warning,
    no misleading "run triune login" advice) so it doesn't spam the host
    daemon's reconnect loop.
    """
    import logging

    import httpx

    from triune.cli_auth import refresh_stored_token, store_token

    store_token(
        "http://localhost:6767",
        token="stale",
        user_id="a@x",
        expires_at=time.time() - 10,
        refresh_token="refresh-1",
    )

    def _fake_post(url, *, data=None, timeout=None, trust_env, follow_redirects):
        return httpx.Response(404, request=httpx.Request("POST", url))

    monkeypatch.setattr(httpx, "post", _fake_post)
    with caplog.at_level(logging.DEBUG, logger="triune.cli_auth"):
        assert refresh_stored_token("http://localhost:6767") is None
    assert not any(r.levelno >= logging.WARNING for r in caplog.records)
    assert any(
        r.levelno == logging.DEBUG and "no /oauth/token" in r.getMessage() for r in caplog.records
    )


def test_refresh_404_on_remote_warns_without_relogin_advice(
    token_dir, monkeypatch, caplog
) -> None:
    """A remote 404 is still surfaced, but not blamed on credentials.

    A missing /oauth/token route on a real server (wrong URL, or a build
    without session refresh) is not fixed by re-login, so the warning must
    not tell the user to run `triune login`.
    """
    import logging

    import httpx

    from triune.cli_auth import refresh_stored_token, store_token

    url = "https://triune.example.com"
    store_token(
        url,
        token="stale",
        user_id="a@x",
        expires_at=time.time() - 10,
        refresh_token="refresh-1",
    )

    def _fake_post(u, *, data=None, timeout=None, trust_env, follow_redirects):
        return httpx.Response(404, request=httpx.Request("POST", u))

    monkeypatch.setattr(httpx, "post", _fake_post)
    with caplog.at_level(logging.WARNING, logger="triune.cli_auth"):
        assert refresh_stored_token(url) is None
    warnings = [r.getMessage() for r in caplog.records if r.levelno >= logging.WARNING]
    assert any("404" in m for m in warnings)
    assert not any("triune login" in m for m in warnings)


def test_safe_log_url_strips_userinfo_and_query() -> None:
    """The log sanitizer drops credential-bearing URL parts, keeps identity."""
    from triune.cli_auth import _safe_log_url

    # Userinfo and query (both can carry secrets) are removed; scheme, host,
    # port, and path (the useful, non-secret identity) are kept.
    assert (
        _safe_log_url("https://user:s3cr3t@chat.example.test/team/triune?access_token=leak")
        == "https://chat.example.test/team/triune"
    )
    assert _safe_log_url("http://127.0.0.1:6767") == "http://127.0.0.1:6767"
    # Unparseable input degrades to a placeholder rather than leaking.
    assert _safe_log_url("not a url") == "<server>"


def test_refresh_refusal_log_redacts_url_credentials(token_dir, monkeypatch, caplog) -> None:
    """A refusal must log the sanitized URL, never embedded credentials."""
    import logging

    import httpx

    from triune.cli_auth import refresh_stored_token, store_token

    url = "https://user:s3cr3t@triune.example.com/api?access_token=leak"
    store_token(
        url,
        token="stale",
        user_id="a@x",
        expires_at=time.time() - 10,
        refresh_token="refresh-1",
    )

    monkeypatch.setattr(httpx, "post", lambda *a, **k: pytest.fail("invalid URL contacted"))
    with caplog.at_level(logging.WARNING, logger="triune.cli_auth"):
        assert refresh_stored_token(url) is None
    messages = " ".join(r.getMessage() for r in caplog.records)
    assert "s3cr3t" not in messages and "leak" not in messages
    assert "triune.example.com" in messages


def test_refresh_stored_token_skips_when_already_fresh(token_dir, monkeypatch) -> None:
    """A concurrent refresher already renewed → return the valid token
    without a network call (the lock-then-recheck path)."""
    import httpx

    from triune.cli_auth import refresh_stored_token, store_token

    store_token(
        "http://localhost:6767",
        token="already-fresh",
        user_id="a@x",
        expires_at=time.time() + 3600,
        refresh_token="refresh-1",
    )

    def _boom(*args, **kwargs):
        raise AssertionError("no network call expected")

    monkeypatch.setattr(httpx, "post", _boom)
    assert refresh_stored_token("http://localhost:6767") == "already-fresh"


def test_refresh_no_material_does_not_touch_lock_file(token_dir, monkeypatch) -> None:
    """With no refresh material, the refresh must not create a lock file.

    Creating a lock would fail on a read-only state directory.
    """
    from triune.cli_auth import refresh_stored_token, store_token

    store_token("http://localhost:6767", token="jwt", user_id="a@x", expires_at=time.time() - 10)

    def _boom(*_a, **_kw):
        raise AssertionError("lock file must not be created when nothing to refresh")

    monkeypatch.setattr("builtins.open", _boom)
    assert refresh_stored_token("http://localhost:6767") is None
    assert not (token_dir / "auth_tokens.lock").exists()


def test_refresh_survives_unwritable_state_dir(token_dir, monkeypatch) -> None:
    """A lock/persist failure degrades to None instead of raising, so the
    caller can still fall back to its other credential sources."""
    import triune.cli_auth as ca

    ca.store_token(
        "http://localhost:6767",
        token="stale",
        user_id="a@x",
        expires_at=time.time() - 10,
        refresh_token="refresh-1",
    )

    @contextlib.contextmanager
    def _unwritable():
        raise OSError("read-only file system")
        yield  # pragma: no cover

    monkeypatch.setattr(ca, "_token_file_lock", _unwritable)
    assert ca.refresh_stored_token("http://localhost:6767") is None


def test_load_token_min_remaining_declines_near_expiry(token_dir) -> None:
    """A token inside the renewal window reads as unusable so the caller
    refreshes instead of sending one that lapses mid-handshake."""
    from triune.cli_auth import REFRESH_MIN_REMAINING_SECONDS, load_token, store_token

    store_token(
        "http://localhost:6767",
        token="jwt",
        user_id="a@x",
        expires_at=time.time() + (REFRESH_MIN_REMAINING_SECONDS / 2),
    )
    # Default (0) still accepts a not-yet-expired token — unchanged behaviour.
    assert load_token("http://localhost:6767") == "jwt"
    # The renewal-aware caller declines it.
    assert (
        load_token("http://localhost:6767", min_remaining_seconds=REFRESH_MIN_REMAINING_SECONDS)
        is None
    )


def test_load_entry_tolerates_wrong_shaped_json(token_dir) -> None:
    """A token file holding valid JSON of the wrong shape reads as empty
    rather than raising AttributeError into the caller."""
    from triune.cli_auth import load_token, stored_token_status

    for bad in ("[]", "null", '"a string"'):
        (token_dir / "auth_tokens.json").write_text(bad)
        assert load_token("http://localhost:6767") is None
        assert stored_token_status("http://localhost:6767") == "absent"


def test_refresh_rejects_unusable_response_fields(token_dir, monkeypatch) -> None:
    """A 200 with null/non-string tokens or a non-finite expires_in must not
    clobber the working stored credential."""
    import json

    import httpx

    from triune.cli_auth import refresh_stored_token, store_token

    def _seed():
        store_token(
            "http://localhost:6767",
            token="stale",
            user_id="a@x",
            expires_at=time.time() - 10,
            refresh_token="refresh-1",
        )

    # null access_token → decline, stored pair untouched.
    _seed()
    monkeypatch.setattr(
        httpx,
        "post",
        lambda url, **_kw: httpx.Response(
            200,
            json={"access_token": None, "refresh_token": "r2"},
            request=httpx.Request("POST", url),
        ),
    )
    assert refresh_stored_token("http://localhost:6767") is None
    entry = json.loads((token_dir / "auth_tokens.json").read_text())["http://localhost:6767"]
    assert entry["token"] == "stale" and entry["refresh_token"] == "refresh-1"

    # Non-finite expires_in → falls back to a sane lifetime, not "never expires".
    _seed()
    monkeypatch.setattr(
        httpx,
        "post",
        lambda url, **_kw: httpx.Response(
            200,
            json={"access_token": "fresh", "refresh_token": "r2", "expires_in": "NaN"},
            request=httpx.Request("POST", url),
        ),
    )
    assert refresh_stored_token("http://localhost:6767") == "fresh"
    entry = json.loads((token_dir / "auth_tokens.json").read_text())["http://localhost:6767"]
    assert entry["expires_at"] < time.time() + 4000


@pytest.mark.parametrize(
    ("address", "trust_proxy"),
    [
        ("http://127.0.0.1:6767/team", False),
        ("http://localhost:6767/team", False),
        ("http://[::1]:6767/team", False),
        ("https://chat.example.test/team", True),
    ],
)
def test_refresh_preserves_destination_and_unrotated_grant(
    token_dir, monkeypatch, address, trust_proxy
):
    import json

    import httpx

    from triune.cli_auth import refresh_stored_token, store_token

    store_token(address, "expired", "user", time.time() - 10, "original")

    def renew(url, *, data, timeout, trust_env, follow_redirects):
        assert url == address + "/oauth/token"
        assert trust_env is trust_proxy
        assert follow_redirects is False
        assert data["refresh_token"] == "original"
        return httpx.Response(200, json={"access_token": "fresh"})

    monkeypatch.setattr(httpx, "post", renew)
    assert refresh_stored_token(address) == "fresh"
    assert (
        json.loads((token_dir / "auth_tokens.json").read_text())[address]["refresh_token"]
        == "original"
    )


@pytest.mark.parametrize(
    "reply",
    [
        {"access_token": "  ", "refresh_token": "new"},
        {"access_token": "valid", "refresh_token": "  "},
        {"access_token": "valid", "refresh_token": None},
        {"access_token": "valid", "refresh_token": 42},
        {"access_token": "valid", "refresh_token": ""},
    ],
)
def test_malformed_rotation_preserves_the_saved_pair(token_dir, monkeypatch, reply):
    import httpx

    from triune.cli_auth import refresh_stored_token, store_token

    address = "https://chat.example.test/team"
    store_token(address, "near-expiry", "user", time.time() + 10, "original")
    before = (token_dir / "auth_tokens.json").read_bytes()
    monkeypatch.setattr(httpx, "post", lambda *a, **k: httpx.Response(200, json=reply))
    assert refresh_stored_token(address) is None
    assert (token_dir / "auth_tokens.json").read_bytes() == before


def _purge_tui_sdk_modules() -> None:
    """Drop loaded ``triune_ui_sdk`` modules so the no-import assertions
    below hold regardless of what earlier tests imported."""
    for mod_name in list(sys.modules):
        if mod_name == "triune_ui_sdk" or mod_name.startswith("triune_ui_sdk."):
            sys.modules.pop(mod_name, None)


def test_token_file_path_honors_data_dir_without_tui_sdk(tmp_path, monkeypatch) -> None:
    """The token-path lookup must not import the prompt_toolkit-laden TUI SDK.

    Every CLI startup that touches auth calls this; routing it through
    ``triune_ui_sdk.terminal`` (-> prompt_toolkit -> XML parsing ->
    pyexpat) crashed the CLI outright on interpreters whose ``pyexpat``
    extension cannot load.
    """
    from triune.cli_auth import _token_file_path

    monkeypatch.setenv("TRIUNE_DATA_DIR", str(tmp_path))
    _purge_tui_sdk_modules()

    assert _token_file_path() == tmp_path / "auth_tokens.json"
    assert "triune_ui_sdk.terminal" not in sys.modules, (
        "computing the auth token path imported the TUI SDK"
    )


def test_token_file_path_defaults_to_home_state_dir(tmp_path, monkeypatch) -> None:
    """Without ``TRIUNE_DATA_DIR`` the token file lives under ``~/.triune``."""
    from triune.cli_auth import _token_file_path

    monkeypatch.delenv("TRIUNE_DATA_DIR", raising=False)
    monkeypatch.setenv("HOME", str(tmp_path))
    _purge_tui_sdk_modules()

    assert _token_file_path() == tmp_path / ".triune" / "auth_tokens.json"
    assert "triune_ui_sdk.terminal" not in sys.modules, (
        "computing the auth token path imported the TUI SDK"
    )
