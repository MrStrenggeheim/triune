"""CLI login, stored accounts, browser tickets and server URL validation."""

# Modified for Triune.

from __future__ import annotations

import base64
import hashlib
import json
from dataclasses import dataclass, field
from pathlib import Path

import httpx
import pytest
import respx
from click.testing import CliRunner

import triune.cli as cli_mod

cli_group = cli_mod.cli


@pytest.mark.parametrize("user_id", [None, "", "   ", False, 7, ["user"]])
def test_header_login_requires_confirmed_identity(monkeypatch, token_dir, user_id):
    existing = "https://previous.example.test"
    cli_mod._save_global_config({"server": existing})
    fake = _FakeHttpx(responses=[_response(200, body={"user_id": user_id})])
    monkeypatch.setattr(httpx, "get", fake.get)
    result = CliRunner().invoke(cli_group, ["login", "https://chat.example.test"])
    assert result.exit_code == 1
    assert "did not confirm your identity" in result.output
    assert cli_mod._load_global_config()["server"] == existing
    assert not (token_dir / "auth_tokens.json").exists()


def test_explicit_local_user_can_log_in(monkeypatch, token_dir):
    server = "http://127.0.0.1:6767"
    fake = _FakeHttpx(responses=[_response(200, body={"user_id": "local"})])
    monkeypatch.setattr(httpx, "get", fake.get)
    result = CliRunner().invoke(cli_group, ["login", server])
    assert result.exit_code == 0
    assert cli_mod._load_global_config()["server"] == server


@dataclass
class _FakeHttpx:
    """Scripted ``httpx.get`` replacement returning real Responses.

    :param responses: Queue of responses returned in call order.
    :param requests: URLs and Authorization headers seen, in order.
    """

    responses: list[httpx.Response]
    requests: list[dict[str, object]] = field(default_factory=list)

    def get(self, url: str, **kwargs: object) -> httpx.Response:
        """Pop and return the next scripted response.

        :param url: The requested URL.
        :param kwargs: httpx.get kwargs (headers, timeout).
        :returns: The next scripted :class:`httpx.Response`.
        """
        headers = kwargs.get("headers")
        auth = headers.get("Authorization") if isinstance(headers, dict) else None
        verifier = headers.get("X-Triune-Code-Verifier") if isinstance(headers, dict) else None
        self.requests.append(
            {
                "url": url,
                "authorization": auth,
                "params": kwargs.get("params"),
                "verifier": verifier,
            }
        )
        return self.responses.pop(0)


def _response(
    status: int,
    *,
    headers: dict[str, str] | None = None,
    body: dict[str, object] | None = None,
) -> httpx.Response:
    """Build a real httpx.Response for the scripted transport.

    :param status: HTTP status code, e.g. ``302``.
    :param headers: Response headers, e.g. ``{"location": "https://..."}``.
    :param body: Optional JSON body.
    :returns: A real :class:`httpx.Response` (so header/json parsing in
        production runs for real).
    """
    return httpx.Response(
        status,
        headers=headers or {},
        content=json.dumps(body).encode() if body is not None else b"",
        request=httpx.Request("GET", "https://probe.invalid/v1/me"),
    )


@pytest.fixture(autouse=True)
def token_dir(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """Redirect auth_tokens.json and the global config to a temp dir.

    Logging in stores an auth record (auth_tokens.json, same seam as
    test_cli_auth) and, on success, persists the just-logged-in server as
    the user-level default (config.yaml, via TRIUNE_CONFIG_HOME). Both
    are redirected here so tests never touch the developer's real
    ``~/.triune``.

    :param tmp_path: Pytest temp directory.
    :param monkeypatch: Pytest monkeypatch fixture.
    :returns: The temp directory path.
    """
    monkeypatch.setattr(
        "triune.cli_auth._token_file_path",
        lambda: tmp_path / "auth_tokens.json",
    )
    monkeypatch.setenv("TRIUNE_CONFIG_HOME", str(tmp_path))
    return tmp_path


@pytest.mark.parametrize(
    "address",
    [
        "proxy.example/team?o=123",
        "https://proxy.example/team/c/123?o=secret",
        "https://user:secret@proxy.example/team",
        "https://proxy.example:secret",
        "https://[broken",
        "file:///tmp/secret",
    ],
)
def test_invalid_server_fails_before_network_or_config_change(
    monkeypatch: pytest.MonkeyPatch, token_dir: Path, address: str
) -> None:
    cli_mod._save_global_config({"server": "https://existing.example.com"})
    monkeypatch.setattr(httpx, "get", lambda *a, **k: pytest.fail("unexpected probe"))
    result = CliRunner().invoke(cli_group, ["login", address])
    assert result.exit_code == 1
    assert "Invalid server URL" in result.output
    assert "secret" not in result.output
    assert cli_mod._load_global_config()["server"] == "https://existing.example.com"
    assert not (token_dir / "auth_tokens.json").exists()


def test_config_set_rejects_selector_before_writing(token_dir: Path) -> None:
    result = CliRunner().invoke(
        cli_group, ["config", "set", "--global", "server=https://example.com/team?o=123"]
    )
    assert result.exit_code == 1
    assert "Invalid server URL" in result.output
    assert not (token_dir / "config.yaml").exists()


@respx.mock
def test_host_control_uses_current_session_and_opt_in_affinity(
    monkeypatch: pytest.MonkeyPatch, token_dir: Path
) -> None:
    import time

    from triune.cli_auth import store_token

    monkeypatch.delenv("TRIUNE_REMOTE_AUTH_TOKEN", raising=False)
    monkeypatch.delenv("TRIUNE_PROXY_BEARER_FILE", raising=False)
    monkeypatch.setenv("TRIUNE_DISABLE_TELEMETRY", "1")
    server = "https://proxy.example/team"
    path = "/v1/hosts/host_test"
    route = respx.get(server + path).respond(200, json={"status": "online"})
    for token in ("first", "second"):
        store_token(server, token, "alice", time.time() + 600)
        if token == "second":
            monkeypatch.setenv("TRIUNE_HOST_SLICE_KEY_ENABLED", "1")
        response = cli_mod._host_http_json(
            base_url=server, method="GET", path=path, host_id="host_test"
        )
        assert response.status_code == 200
        headers = route.calls.last.request.headers
        assert headers["Authorization"] == f"Bearer {token}"
        assert headers.get("X-Triune-Slice-Key") == ("host_test" if token == "second" else None)
        assert "X-Triune-Installation-Id" not in headers


def test_cloud_does_not_drop_expired_credentials(
    monkeypatch: pytest.MonkeyPatch, token_dir: Path
) -> None:
    from triune.cli_auth import store_token

    server = "https://proxy.example/team"
    store_token(server, "expired", "alice", 1)
    monkeypatch.delenv("TRIUNE_PROXY_BEARER_FILE", raising=False)
    monkeypatch.setattr(
        "triune.configuration_commands.open_server_client",
        lambda *args, **kwargs: pytest.fail("unexpected anonymous request"),
    )
    result = CliRunner().invoke(cli_group, ["config", "cloud", "--server", server, "show"])
    assert result.exit_code == 1, result.output
    assert f"triune login {server}" in result.output


def test_login_header_mode_sets_default_server(
    monkeypatch: pytest.MonkeyPatch, token_dir: Path
) -> None:
    """A trusted proxy supplies the identity without a password."""
    fake = _FakeHttpx(responses=[_response(200, body={"user_id": "proxied"})])
    monkeypatch.setattr(httpx, "get", fake.get)

    result = CliRunner().invoke(cli_group, ["login", "http://proxy.internal:6767"])

    assert result.exit_code == 0, result.output
    assert "header-auth mode" in result.output
    assert cli_mod._load_global_config().get("server") == "http://proxy.internal:6767"


def test_login_accounts_mode_sets_default_server(
    monkeypatch: pytest.MonkeyPatch, token_dir: Path
) -> None:
    """Account login saves a renewable token scoped to the exact API base."""
    from triune.cli_auth import load_token, refresh_stored_token

    server = "https://accounts.example.com/proxy/team"
    fake = _FakeHttpx(responses=[_response(401, body={"login_url": "/login"})])
    monkeypatch.setattr(httpx, "get", fake.get)

    def post(url: str, **kwargs: object) -> httpx.Response:
        if url == f"{server}/oauth/token":
            assert kwargs["data"] == {"grant_type": "refresh_token", "refresh_token": "renew"}
            return _response(200, body={"access_token": "fresh", "expires_in": 3600})
        assert url == f"{server}/auth/login"
        assert kwargs["json"] == {"username": "alice", "password": "pass", "issue_refresh": True}
        return _response(
            200,
            body={
                "token": "jwt",
                "user": {"id": "alice"},
                "refresh_token": "renew",
                "expires_in": 60,
            },
        )

    monkeypatch.setattr(httpx, "post", post)
    result = CliRunner().invoke(cli_group, ["login", server + "/"], input="alice\npass\n")

    assert result.exit_code == 0, result.output
    assert fake.requests[0]["url"] == f"{server}/v1/me"
    assert cli_mod._load_global_config()["server"] == server
    assert load_token(server) == "jwt"
    assert load_token("https://accounts.example.com/proxy") is None
    assert refresh_stored_token(server) == "fresh"
    assert load_token(server) == "fresh"
    saved = json.loads((token_dir / "auth_tokens.json").read_text())
    assert saved[server]["refresh_token"] == "renew"


@pytest.mark.parametrize(
    "mode,reply",
    [
        ("/login", {"token": "", "user": {"id": "alice"}}),
        ("/login", {"token": "new", "user": {"id": "alice"}, "expires_in": -1}),
        ("/auth/login", {"ticket": "t", "login_url": "@other.invalid/login"}),
        ("/auth/login", {"ticket": "", "login_url": "/auth/login"}),
    ],
)
def test_malformed_login_reply_preserves_existing_session(
    monkeypatch: pytest.MonkeyPatch, token_dir: Path, mode: str, reply: dict[str, object]
) -> None:
    import time
    import webbrowser

    from triune.cli_auth import store_token

    server = "https://server.example/team"
    store_token(server, "original", "alice", time.time() + 600)
    original = (token_dir / "auth_tokens.json").read_bytes()
    monkeypatch.setattr(httpx, "get", lambda *a, **k: _response(401, body={"login_url": mode}))
    monkeypatch.setattr(httpx, "post", lambda *a, **k: _response(200, body=reply))
    monkeypatch.setattr(webbrowser, "open", lambda *a: pytest.fail("untrusted browser path"))
    result = CliRunner().invoke(cli_group, ["login", server], input="alice\npass\n")
    assert result.exit_code == 1
    assert "Invalid login" in result.output
    assert (token_dir / "auth_tokens.json").read_bytes() == original
    assert not (token_dir / "config.yaml").exists()


def test_login_oidc_mode_sets_default_server(
    monkeypatch: pytest.MonkeyPatch, token_dir: Path
) -> None:
    """The browser ticket binds the poll to the original verifier."""
    import time
    import webbrowser

    server = "https://oidc.example.com/team"
    fake = _FakeHttpx(
        responses=[
            # Probe: OIDC 401 (login_url present but not "/login").
            _response(401, body={"login_url": "/auth/login"}),
            # Poll: the browser flow completed and the ticket is fulfilled.
            _response(200, body={"token": "jwt", "user_id": "alice", "expires_in": 3600}),
        ]
    )
    monkeypatch.setattr(httpx, "get", fake.get)
    post_calls: list[dict[str, object]] = []

    def _post(url: str, **kwargs: object) -> httpx.Response:
        assert url == f"{server}/auth/cli-login"
        post_calls.append(kwargs)
        return _response(
            200,
            body={"ticket": "t", "login_url": "/auth/go", "user_code": "ABCD-2345"},
        )

    monkeypatch.setattr(httpx, "post", _post)
    opened: list[str] = []
    monkeypatch.setattr(webbrowser, "open", opened.append)
    monkeypatch.setattr(time, "sleep", lambda seconds: None)

    result = CliRunner().invoke(cli_group, ["login", server])

    assert result.exit_code == 0, result.output
    assert cli_mod._load_global_config().get("server") == server
    assert opened == [f"{server}/auth/go"]
    assert "ABCD-2345" in result.output
    assert fake.requests[-1]["url"] == f"{server}/auth/cli-poll"
    body = post_calls[0]["json"]
    assert isinstance(body, dict)
    challenge = body["code_challenge"]
    assert body["code_challenge_method"] == "S256"
    params = fake.requests[-1]["params"]
    assert params == {"ticket": "t"}
    verifier = fake.requests[-1]["verifier"]
    assert isinstance(verifier, str)
    expected = (
        base64.urlsafe_b64encode(hashlib.sha256(verifier.encode("ascii")).digest())
        .rstrip(b"=")
        .decode("ascii")
    )
    assert challenge == expected


@pytest.mark.parametrize("stage,status", [("create", 400), ("poll", 403), ("poll", 410)])
def test_login_oidc_failure_leaves_default_server_unchanged(
    monkeypatch: pytest.MonkeyPatch, token_dir: Path, stage: str, status: int
) -> None:
    import time
    import webbrowser

    server = "http://triune-oidc.internal:6767"
    cli_mod._save_global_config({"server": "https://existing.example.com"})
    error = "Login request rejected"
    responses = [_response(401, body={"login_url": "/auth/login"})]
    if stage == "poll":
        responses.append(_response(status, body={"error": error}))
    fake = _FakeHttpx(responses=responses)
    monkeypatch.setattr(httpx, "get", fake.get)
    creation = (
        _response(status, body={"error": error})
        if stage == "create"
        else _response(200, body={"ticket": "t", "login_url": "/auth/go"})
    )
    monkeypatch.setattr(httpx, "post", lambda *args, **kwargs: creation)
    monkeypatch.setattr(webbrowser, "open", lambda url: True)
    monkeypatch.setattr(time, "sleep", lambda seconds: None)

    result = CliRunner().invoke(cli_group, ["login", server])

    assert result.exit_code != 0
    assert error in result.output
    assert cli_mod._load_global_config().get("server") == "https://existing.example.com"
    assert len(fake.requests) == (1 if stage == "create" else 2)


@pytest.mark.parametrize("status", [200, 302, 403])
def test_login_failure_leaves_default_server_unchanged(
    monkeypatch: pytest.MonkeyPatch, token_dir: Path, status: int
) -> None:
    """A proxy page or redirect is insufficient proof of a trusted login."""
    cli_mod._save_global_config({"server": "https://existing.example.com"})
    fake = _FakeHttpx(responses=[_response(status, headers={"location": "https://other.invalid"})])
    monkeypatch.setattr(httpx, "get", fake.get)
    monkeypatch.setattr(httpx, "post", lambda *a, **k: pytest.fail("unexpected login"))

    result = CliRunner().invoke(cli_group, ["login", "https://proxy.example.com"])

    assert result.exit_code == 1
    assert "Unexpected response" in result.output
    assert cli_mod._load_global_config()["server"] == "https://existing.example.com"
    assert len(fake.requests) == 1
    assert not (token_dir / "auth_tokens.json").exists()


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("example.com/team", "https://example.com/team"),
        # Loopback hosts stay http — local dev servers are plain http.
        ("localhost:6767", "http://localhost:6767"),
        ("127.0.0.1:6767", "http://127.0.0.1:6767"),
        ("[::1]:6767", "http://[::1]:6767"),
        # An explicit scheme is always preserved (even http to a remote host).
        ("http://localhost:6767", "http://localhost:6767"),
        ("https://example.com", "https://example.com"),
        ("http://example.com", "http://example.com"),
    ],
)
def test_with_default_scheme(raw: str, expected: str) -> None:
    assert cli_mod._with_default_scheme(raw) == expected


def test_login_defaults_scheme_to_https(monkeypatch: pytest.MonkeyPatch, token_dir: Path) -> None:
    fake = _FakeHttpx(responses=[_response(200, body={"user_id": "proxied"})])
    monkeypatch.setattr(httpx, "get", fake.get)
    result = CliRunner().invoke(cli_group, ["login", "example.com/team"])
    assert result.exit_code == 0, result.output
    assert fake.requests[0]["url"] == "https://example.com/team/v1/me"
    assert cli_mod._load_global_config()["server"] == "https://example.com/team"
