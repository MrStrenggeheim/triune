# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Exercise the actual release renderer and HTTP parser with no network access."""

import io
import json
import runpy
import socket
import ssl
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from scripts.mobile_site import read_site, verify_public_site

BASE = "https://studio.example.com/triune"
SLUGS = ("privacy", "support", "deletion")
BUILDER = Path(__file__).resolve().parents[2] / "deploy/mobile-site/build_site.py"


@pytest.fixture
def config(tmp_path):
    path = tmp_path / "web/platform-assets/mobile-site.json"
    path.parent.mkdir(parents=True)
    return path


def test_only_explicit_null_disables_the_site(tmp_path, config):
    with pytest.raises(OSError):
        read_site(tmp_path)
    config.write_text('{"baseURL": null}')
    assert read_site(tmp_path) is None
    config.write_text(json.dumps({"baseURL": BASE}))
    assert read_site(tmp_path) == BASE
    config.rename(tmp_path / "linked")
    config.symlink_to(tmp_path / "linked")
    with pytest.raises(OSError):
        read_site(tmp_path)


@pytest.mark.parametrize(
    "raw",
    [
        b"",
        b"{",
        b"\xff",
        b"null",
        b"[]",
        b'[["baseURL", null]]',
        b"{}",
        b'{"baseUrl": null}',
        b'{"baseURL": false}',
        b'{"baseURL": 42}',
        b'{"baseURL": ["https://studio.example.com/triune"]}',
        b'{"baseURL": "https://studio.example.com/triune", "extra": null}',
        b'{"baseURL": null, "base\\u0055RL": "https://studio.example.com/triune"}',
    ],
)
def test_malformed_settings_fail_offline(tmp_path, config, raw):
    config.write_bytes(raw)
    with pytest.raises(ValueError):
        read_site(tmp_path)


@pytest.mark.parametrize(
    "base",
    [
        "",
        BASE.replace("https:", "http:"),
        BASE + "/",
        BASE + "?",
        BASE + "#",
        BASE + "?token=private",
        BASE + "#section",
        BASE + "\n",
        " " + BASE,
        *[
            BASE.replace("/triune", suffix)
            for suffix in ("", "/Triune", "//triune", "/x/../triune", "/%74riune")
        ],
        *[
            f"https://{host}/triune"
            for host in (
                "localhost",
                "127.1",
                "127.0.0.1",
                "[::1]",
                "0x7f.0x1",
                "a.123",
                "user:private@studio.example.com",
                "studio.example.com:443",
                "x.com\\@y.com",
                "a..com",
                "a-.com",
                "-a.com",
                "x.com.",
                "a_b.com",
                "ü.com",
                "K.com",
                "a" * 64 + ".com",
                "abc." * 63 + "com",
                "a\nb.com",
                "a.local",
                "a.LOCALHOST",
                "a.internal",
                "a.lan",
                "a.home",
                "a.invalid",
                "a.test",
                "a.arpa",
                "a.example",
                "a.onion",
                "a.alt",
            )
        ],
    ],
)
def test_reject_ambiguous_or_nonpublic_site(tmp_path, config, base, transport):
    config.write_text(json.dumps({"baseURL": base}))
    with pytest.raises(ValueError) as error:
        read_site(tmp_path)
    assert "private" not in str(error.value)
    with pytest.raises(ValueError) as error:
        verify_public_site(base)
    assert "private" not in str(error.value)
    socket.getaddrinfo.assert_not_called()


def test_unset_site_cannot_be_verified(transport):
    with pytest.raises(ValueError):
        verify_public_site(None)
    socket.getaddrinfo.assert_not_called()


@pytest.fixture(scope="module")
def pages(tmp_path_factory):
    build = runpy.run_path(str(BUILDER))["main"]
    directory = tmp_path_factory.mktemp("mobile-site")
    build(["preview", str(directory / "preview")])
    build(
        [
            "release",
            str(directory / "release"),
            "--publisher",
            "Fixture & Co",
            "--support-email",
            "support+app@fixture.tld",
            "--privacy-email",
            "privacy@fixture.tld",
            "--report-retention",
            "Report retention fixture.",
            "--report-response",
            "Report response fixture.",
            "--mail-retention",
            "Mail retention fixture.",
        ]
    )
    return {
        mode: {
            slug: (directory / mode / "triune" / slug / "index.html").read_bytes()
            for slug in SLUGS
        }
        for mode in ("preview", "release")
    }


@pytest.fixture
def transport(monkeypatch):
    monkeypatch.setenv("HTTPS_PROXY", "http://proxy.invalid")
    answer = (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("203.0.114.1", 443))
    monkeypatch.setattr(socket, "getaddrinfo", MagicMock(return_value=[answer]))
    monkeypatch.setattr(socket, "create_connection", MagicMock())
    wire = MagicMock()

    def wrap(context, sock, *, server_hostname):
        assert context.check_hostname and context.verify_mode == ssl.CERT_REQUIRED
        assert server_hostname == "studio.example.com"
        return wire

    monkeypatch.setattr(ssl.SSLContext, "wrap_socket", wrap)
    return wire


def response(body, status=200, headers=b"Content-Type: text/html; charset=utf-8"):
    return io.BytesIO(f"HTTP/1.1 {status} Status\r\n".encode() + headers + b"\r\n\r\n" + body)


def test_public_release_requires_three_direct_https_gets(transport, pages):
    transport.makefile.side_effect = [response(pages["release"][slug]) for slug in SLUGS]
    assert verify_public_site(BASE) is None
    assert socket.create_connection.call_count == len(SLUGS)
    for call, slug in zip(transport.sendall.call_args_list, SLUGS, strict=True):
        assert call.args[0].splitlines() == [
            f"GET /triune/{slug}/ HTTP/1.1".encode(),
            b"Host: studio.example.com",
            b"Accept-Encoding: identity",
            b"Accept: text/html",
            b"",
        ]


def test_unreachable_ipv6_falls_back_to_public_ipv4(transport, pages):
    ipv6 = (socket.AF_INET6, socket.SOCK_STREAM, 6, "", ("2001:4860::1", 443, 0, 0))
    socket.getaddrinfo.return_value.insert(0, ipv6)
    socket.create_connection.side_effect = [OSError("unreachable"), MagicMock()] * 3
    transport.makefile.side_effect = [
        response(pages["release"][slug].replace(b"</main>", b"<p>Run a test.</p></main>"))
        for slug in SLUGS
    ]
    verify_public_site(BASE)
    assert [call.args[0] for call in socket.create_connection.call_args_list] == [
        ("2001:4860::1", 443),
        ("203.0.114.1", 443),
    ] * 3


@pytest.mark.parametrize("status", [301, 302, 303, 307, 308, 401, 404, 500])
def test_no_redirects_or_error_bodies_even_with_valid_markup(transport, pages, status):
    headers = b"Content-Type: text/html\r\nLocation: http://proxy.invalid/?token=private"
    transport.makefile.return_value = response(pages["release"]["privacy"], status, headers)
    with pytest.raises(ValueError, match="/privacy/") as error:
        verify_public_site(BASE)
    assert "private" not in str(error.value)
    transport.sendall.assert_called_once()


@pytest.mark.parametrize("address", ["127.0.0.1", "10.0.0.1", "::1", "fec0::1", "169.254.169.254"])
def test_reject_even_one_private_answer(transport, address):
    socket.getaddrinfo.return_value.append((0, 0, 0, "", (address, 443)))
    with pytest.raises(OSError):
        verify_public_site(BASE)
    socket.create_connection.assert_not_called()


def test_transport_diagnostics_hide_untrusted_data(transport):
    socket.create_connection.side_effect = TimeoutError("private")
    with pytest.raises(OSError, match="/privacy/") as error:
        verify_public_site(BASE)
    assert "private" not in str(error.value)


@pytest.mark.parametrize(
    "headers",
    [
        b"Content-Type: text/plain",
        b"Content-Type: text/html\r\nContent-Type: text/plain",
        b"Content-Type: text/html\r\nRefresh: 0",
        b"Content-Type: text/html\r\nContent-Length: 65536",
        b"",
    ],
)
def test_require_complete_html(transport, pages, headers):
    transport.makefile.return_value = response(pages["release"]["privacy"], headers=headers)
    with pytest.raises(ValueError, match="/privacy/"):
        verify_public_site(BASE)


@pytest.mark.parametrize("slug", SLUGS)
def test_preview_or_wrong_route_is_not_a_release(transport, pages, slug):
    release = pages["release"]
    for stale in (pages["preview"][slug], release[SLUGS[SLUGS.index(slug) - 1]]):
        transport.makefile.side_effect = [
            response(stale if key == slug else release[key]) for key in SLUGS
        ]
        with pytest.raises(ValueError, match=f"/{slug}/"):
            verify_public_site(BASE)


@pytest.mark.parametrize(
    "change",
    [
        lambda html: b" ",
        lambda html: html + b" " * 65537,
        lambda html: html + b"\xff",
        lambda html: html.replace(b"</html>", b""),
        lambda html: html.replace(b"Mobile support", b"Sign in"),
        lambda html: html.replace(b"Fixture &amp; Co", b"[publisher pending]"),
        lambda html: html.replace(b"Fixture &amp; Co", b"Stale Publisher"),
        lambda html: html.replace(b"support+app@", b"test@"),
        lambda html: html.replace(b"Report response fixture.", b"Preview only"),
        lambda html: html.replace(b"mailto:", b""),
        lambda html: html.replace(b"support+app@fixture.tld", b""),
        lambda html: html.replace(b"fixture.tld", b"example.org"),
        lambda html: html.replace(b"fixture.tld", b"fixture.internal"),
        lambda html: html.replace(b"privacy@", b"stale@"),
        lambda html: html.replace(b"mailto:support", b"mailto:other"),
        lambda html: html.replace(b"</head>", b'<meta http-equiv="refresh"></head>'),
    ],
)
def test_reject_incomplete_or_stale_pages(transport, pages, change):
    release = pages["release"]
    transport.makefile.side_effect = [
        response(release["privacy"]),
        response(change(release["support"])),
        response(release["deletion"]),
    ]
    with pytest.raises(ValueError, match="/support/"):
        verify_public_site(BASE)
