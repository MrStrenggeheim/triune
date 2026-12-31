# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Exercise iOS discovery offline and through a loopback TLS proxy with synthetic data."""

import io
import json
import socket
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread

import pytest

from scripts import check_mobile_server as check
from tests._helpers.https_server import enable_https
from tests._helpers.providers import isolate_provider_resolution

ROOT = "/.well-known/triune.json"
MOUNT = "/team/triune"
INFO = MOUNT + "/v1/info"
CALLBACK = "io.github.mrstrenggeheim.triune.ios:/oauth/callback"
PROFILE = {
    "version": 1.0,
    "operator": "Example Studio",
    "recipients": ["Example AI"],
    "privacy_url": "https://studio.example/privacy",
    "revision": "a0" * 32,
}
MANIFEST = {
    "manifest_version": 2,
    "auth": {"mode": "accounts"},
    "mobile_companion": PROFILE,
}
WORKSPACE = {
    "accounts_enabled": True,
    "needs_setup": False,
    "single_user": False,
    "sharing_mode": "off",
    "public_sharing_enabled": False,
    "mobile_companion": PROFILE,
}


@pytest.mark.parametrize(
    "server",
    [
        "http://localhost",
        "beta.test",
        "https:///mount",
        "https://@beta.test",
        "https://user:private@beta.test",
        "https://beta.test:0",
        "https://beta.test:65536",
        "https://beta.test:",
        "https://[::1]other",
        "https://b\neta.test",
        "https://beta.test\\@example.test",
        "https://beta.test/?",
        "https://beta.test/#",
        "https://beta.test/team?ticket=private",
        "https://beta.test/team#private",
        "https://beta.test//elsewhere",
        "https://beta.test/a/../outside",
        "https://beta.test/a/%2e%2e",
        "https://beta.test/a%2Fb",
        "https://beta.test/a%255Cb",
        "https://beta.test/a%00b",
        "https://beta.test/v1/info",
        "https://beta.test/c/private",
    ],
)
def test_invalid_address_never_contacts_or_echoes(server, monkeypatch, capsys):
    monkeypatch.setattr(socket, "getaddrinfo", lambda *_a, **_kw: pytest.fail("unexpected DNS"))
    assert check.main(["--live", server]) == 1
    result = capsys.readouterr()
    assert "FAIL Server" in result.err and "private" not in result.err + result.out


def test_real_mount_rules():
    from triune.server.app import (
        _WEB_UI_API_FALLBACK_PREFIXES,
        _WEB_UI_ROUTE_PREFIXES,
        _normalize_base_path,
    )

    assert check.RESERVED == _WEB_UI_API_FALLBACK_PREFIXES | _WEB_UI_ROUTE_PREFIXES
    for path in ["", "/", "/team_1/a-b.2~3/", MOUNT + "//"]:
        url = check.server_url("https://[::1]:8443" + path)
        assert (url.hostname, url.port, url.path) == ("::1", 8443, _normalize_base_path(path))


def test_default_https_port_preserves_ipv6_literal(monkeypatch, capsys):
    def unavailable(host, port, *_args, **_kwargs):
        assert (host, port) == ("::1", 443)
        raise OSError("private")

    monkeypatch.setattr(socket, "getaddrinfo", unavailable)
    assert check.main(["--live", "https://[::1]/team"]) == 1
    assert "private" not in capsys.readouterr().err


@pytest.mark.parametrize("version", [True, False, None, "1", 0, -1, 1.5, [], float("inf")])
def test_positive_integer_envelope(version):
    with pytest.raises(check.CheckError, match="manifest_version"):
        check.check_manifest({**MANIFEST, "manifest_version": version})


@pytest.mark.parametrize("cookie", ["ap_session", "__Host-ap_session"])
def test_ios_oidc_does_not_need_android_or_a_login_url(cookie):
    auth = {"mode": "oidc", "session_cookie": cookie, "native_redirect_uris": [7, CALLBACK]}
    profile = {
        **PROFILE,
        "recipients": ["AI"] * 24,
        "operator": "😀" * 100,
        "privacy_url": "https://xn--mnich-kva.example.:8443/privacy/",
        "demo": False,
        "future_field": True,
    }
    manifest = {**MANIFEST, "auth": auth, "mobile_companion": profile}
    info = {**WORKSPACE, "accounts_enabled": False, "mobile_companion": profile}
    check.check_info(info, *check.check_manifest(manifest))


@pytest.mark.parametrize(
    "auth",
    [
        None,
        {"mode": "header"},
        {"mode": "custom"},
        {"mode": "none"},
        {"mode": "oidc", "native_redirect_uris": [CALLBACK]},
        {"mode": "oidc", "session_cookie": "unknown", "native_redirect_uris": [CALLBACK]},
        {"mode": "oidc", "session_cookie": "ap_session", "native_redirect_uris": CALLBACK},
        {"mode": "oidc", "session_cookie": "ap_session", "native_redirect_uris": ["other"]},
    ],
)
def test_unsupported_auth(auth):
    with pytest.raises(check.CheckError, match=r"[Aa]uthentication"):
        check.check_manifest({**MANIFEST, "auth": auth})


@pytest.mark.parametrize(
    "change",
    [{"version": version} for version in [True, "1", 2, None]]
    + [{"demo": demo} for demo in [True, 0, "false", None]]
    + [{"operator": name} for name in [" \xa0", "A\nB", "\u202e", "\u2028", "\ue000", "é" * 51]]
    + [{"recipients": names} for names in ["AI", [], ["AI", 1], ["AI"] * 25]]
    + [{"revision": rev} for rev in [None, "A" * 64, "z" * 64, "a" * 63, "a" * 64 + "\n"]],
)
def test_bad_disclosure_on_either_route(change):
    changed = {"mobile_companion": {**PROFILE, **change}}
    with pytest.raises(check.CheckError, match="Disclosure"):
        check.check_manifest({**MANIFEST, **changed})
    with pytest.raises(check.CheckError, match="Disclosure"):
        check.check_info({**WORKSPACE, **changed}, "accounts", PROFILE)


@pytest.mark.parametrize(
    "policy",
    [
        "/privacy/",
        "http://studio.example",
        "https://user@studio.example",
        "https://studio.example:99999/",
        "https://studio.example/?",
        "https://studio.example/#",
        "https://studio.example\\path",
        "https://localhost/",
        "https://127.0.0.1/",
        "https://[::1]/",
        "https://0x7f.0x1/",
        "https://studio.123/",
        "https://a..example/",
        "https://-a.example/",
        "https://" + "a" * 64 + ".example/",
        *[
            f"https://a.{tld}./"
            for tld in ["LOCAL", "localhost", "internal", "lan", "home", "invalid", "test", "arpa"]
        ],
    ],
)
def test_public_policy_syntax(policy):
    with pytest.raises(check.CheckError, match="privacy_url"):
        check.check_manifest({**MANIFEST, "mobile_companion": {**PROFILE, "privacy_url": policy}})


@pytest.mark.parametrize(
    "change",
    [
        {"accounts_enabled": False},
        {"accounts_enabled": 1},
        {"single_user": True},
        {"needs_setup": True},
        {"sharing_mode": "read_only"},
        {"public_sharing_enabled": 0},
        {"mobile_companion": None},
        {"mobile_companion": {**PROFILE, "operator": "Another operator"}},
        {"mobile_companion": {**PROFILE, "revision": "b" * 64}},
    ],
)
def test_workspace_requires_explicit_private_settings_and_identical_disclosure(change):
    with pytest.raises(check.CheckError):
        check.check_info({**WORKSPACE, **change}, "accounts", PROFILE)
    with pytest.raises(check.CheckError):
        missing = {key: value for key, value in WORKSPACE.items() if key not in change}
        check.check_info(missing, "accounts", PROFILE)


def test_offline_cli_no_network_or_sensitive_diagnostics(monkeypatch, capsys):
    monkeypatch.setattr(socket, "getaddrinfo", lambda *_a, **_kw: pytest.fail("unexpected DNS"))
    url = "https://beta.test/team"
    with pytest.raises(SystemExit) as exc:
        check.main([url, "--live", "--private=value"])
    assert exc.value.code == 2 and "private" not in capsys.readouterr().err
    valid = json.dumps({"manifest": MANIFEST, "info": WORKSPACE}).encode()
    for raw in [valid, b"private", b'{"a":1,"a":2}', b'{"a":NaN}', b"[" * 1500, b"\xff"]:
        monkeypatch.setattr(sys, "stdin", io.TextIOWrapper(io.BytesIO(raw)))
        assert check.main(["--offline", url]) == (0 if raw == valid else 1)
        result = capsys.readouterr()
        assert "Offline" in result.out and "private" not in result.err
        assert ("Manual" in result.out) == (raw == valid)


@pytest.fixture
def proxy(tmp_path, monkeypatch):
    """Rehearse routing, TLS, redirects and credentials at a single verified origin."""
    routes = {}
    seen = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            seen.append((self.path, self.headers))
            status, mime, body = routes.get(self.path, (404, "text/plain", b"private"))
            self.send_response(status)
            self.send_header("Content-Type", mime)
            self.send_header("Set-Cookie", "session=private; Path=/")
            if status == 302:
                self.send_header("Location", "/login?token=private")
            self.end_headers()
            self.wfile.write(body)

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        resolve = socket.getaddrinfo

        def loopback(host, port, *args, **kwargs):
            assert host in ("localhost", "127.0.0.1") and port == server.server_port
            return resolve("127.0.0.1", port, *args, **kwargs)

        monkeypatch.setattr(socket, "getaddrinfo", loopback)
        trust = enable_https(server, tmp_path / "ca")
        monkeypatch.setenv("SSL_CERT_FILE", trust["SSL_CERT_FILE"])
        monkeypatch.setenv("HTTPS_PROXY", "http://127.0.0.1:1")
        monkeypatch.setenv("NO_PROXY", "")
        thread = Thread(target=server.serve_forever, args=(0.02,))
        thread.start()
        try:
            yield f"https://localhost:{server.server_port}", routes, seen
        finally:
            server.shutdown()
            thread.join()


def test_tls_host_mismatch_stops_before_get(proxy, capsys):
    origin, _, seen = proxy
    assert check.main(["--live", origin.replace("localhost", "127.0.0.1")]) == 1
    assert "TLS certificate" in capsys.readouterr().err
    assert not seen


def test_origin_404_redirect_and_invalid_responses_stop_discovery(proxy, capsys):
    origin, routes, seen = proxy
    for status, mime, body, expected in [
        (404, "text/plain", b"private", "origin root"),
        (302, "text/html", b"private", "redirect refused"),
        (401, "application/json", b"private", "HTTP 401"),
        (200, "text/html", json.dumps(MANIFEST).encode(), "application/json"),
        (200, "application/json", b"private", "Invalid"),
        (200, "application/json", b" " * (check.LIMIT + 1), "limit"),
    ]:
        routes[ROOT] = status, mime, body
        assert check.main(["--live", origin + MOUNT]) == 1
        output = capsys.readouterr()
        assert expected in output.err and "private" not in output.out + output.err
        assert [path for path, _ in seen] == [ROOT]
        seen.clear()

    routes[ROOT] = 201, "Application/JSON; charset=utf-8", json.dumps(MANIFEST).encode()
    routes["/v1/info"] = 302, "text/html", b"private"
    assert check.main(["--live", origin]) == 1
    assert "redirect refused" in capsys.readouterr().err
    assert [path for path, _ in seen] == [ROOT, "/v1/info"]


def test_verified_https_with_mounted_real_accounts_responses(proxy, tmp_path, monkeypatch, capsys):
    from tests.server.routes.test_mobile_companion import CONFIG
    from tests.server.test_accounts import _build_accounts_app

    isolate_provider_resolution(monkeypatch, tmp_path / "config")
    monkeypatch.setenv("TRIUNE_WEB_BASE_PATH", MOUNT)
    monkeypatch.setenv("TRIUNE_LOCAL_SINGLE_USER", "0")
    monkeypatch.setenv("TRIUNE_MOBILE_COMPANION", json.dumps(CONFIG))
    for name in ["SHARING_MODE", "PUBLIC_SHARING", "DEFAULT_PUBLIC_SESSIONS"]:
        monkeypatch.setenv("TRIUNE_" + name, "off")

    origin, routes, seen = proxy
    for client in _build_accounts_app(tmp_path, monkeypatch, init_admin_password="synthetic-only"):
        for path in [ROOT, INFO]:
            response = client.get(path, follow_redirects=False)
            routes[path] = response.status_code, response.headers["content-type"], response.content
        args = ["--live", origin + MOUNT + "/"]
        assert check.main(args) == 0
        assert [path for path, _ in seen] == [ROOT, INFO]
        for _, headers in seen:
            assert headers["Accept"] == "application/json"
            assert not {"authorization", "cookie", "proxy-authorization"} & {
                name.lower() for name in headers
            }
        output = capsys.readouterr().out
        assert "accounts" in output and "Manual" in output
        assert "Example Studio" not in output and "reports.example" not in output

        # A mounted deployment can withdraw consent support after root discovery.
        monkeypatch.setattr(client.app.state, "public_sharing", lambda: True)
        changed = client.get(INFO)
        assert changed.json()["mobile_companion"] is None
        routes[INFO] = 200, "application/json", changed.content
        assert check.main(args) == 1
        assert "public_sharing_enabled" in capsys.readouterr().err
