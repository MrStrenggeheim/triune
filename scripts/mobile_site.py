# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Read the mobile help site setting offline and optionally check its published pages."""

import json
import re
import socket
import ssl
from contextlib import closing
from html.parser import HTMLParser
from http.client import HTTPException, HTTPSConnection
from ipaddress import IPv6Address, ip_address
from pathlib import Path

_EXCLUDED = re.compile(r"alt|arpa|example|home|internal|invalid|lan|local|localhost|onion|test")
_DNS = re.compile(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}", re.I | re.ASCII)
_HEADINGS = {
    "privacy": "Mobile privacy policy",
    "support": "Mobile support",
    "deletion": "Account and data deletion",
}
_LIMIT = 64 * 1024
_DRAFT = re.compile(
    r"noindex|preview only|pending\]|undecided|\b(tbd|todo|placeholder)\b|\$[a-z_]+", re.I
)
_PLACEHOLDER = re.compile(
    r"\b(tbd|todo|pending|unknown|undecided|placeholder|preview|example|sample|test|unconfirmed)\b",
    re.I,
)


def _public_name(host: str) -> bool:
    suffix = host.rsplit(".", 1)[-1].lower()
    return len(host) <= 253 and not _EXCLUDED.fullmatch(suffix) and bool(_DNS.fullmatch(host))


def _host(base: object) -> str:
    match = isinstance(base, str) and re.fullmatch(r"https://([^/]+)/triune", base)
    if not match or not _public_name(match[1]):
        raise ValueError("Expected a public HTTPS baseURL ending in /triune")
    return match[1]


def read_site(root: Path) -> str | None:
    """Only an explicit null baseURL means the publisher has left the site unset."""
    path = root / "web/platform-assets/mobile-site.json"
    try:
        parts = (path.parent.parent, path.parent, path)
        if any(part.is_symlink() for part in parts) or not path.is_file():
            raise OSError
        # Preserve duplicate keys and distinguish objects from JSON arrays.
        pairs = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=tuple)
    except OSError:
        raise OSError("Expected a readable mobile-site.json file without symlinks") from None
    except (ValueError, RecursionError):
        raise ValueError("Invalid mobile-site.json") from None
    if not isinstance(pairs, tuple) or len(pairs) != 1 or pairs[0][0] != "baseURL":
        raise ValueError("Expected exactly one baseURL setting")
    base = pairs[0][1]
    if base is not None:
        _host(base)
    return base


class _Page(HTMLParser):
    """Check the markup emitted by deploy/mobile-site/build_site.py."""

    def __init__(self) -> None:
        super().__init__()
        self.tag = self.href = ""
        self.current: list[str] = []
        self.text: dict[str, list[str]] = {"title": [], "h1": [], "bdi": []}
        self.contacts: list[str] = []

    def handle_starttag(self, tag, attrs):
        attributes = dict(attrs)
        self.tag = tag
        self.href = attributes.get("href") or ""
        if tag == "a" and attributes.get("aria-current") == "page":
            self.current.append(self.href)
        if tag == "meta" and (attributes.get("http-equiv") or "").lower() == "refresh":
            raise ValueError("Unexpected redirect")

    def handle_endtag(self, _tag):
        self.tag = self.href = ""

    def handle_data(self, data):
        if self.tag in self.text:
            self.text[self.tag].append(data.strip())
        if self.tag == "a" and self.href.startswith("mailto:"):
            address = self.href[7:]
            local, _, domain = address.partition("@")
            if (
                address != data
                or not re.fullmatch(r"[\w+-]+(?:\.[\w+-]+)*", local, re.ASCII)
                or not _public_name(domain)
                or _PLACEHOLDER.search(address)
            ):
                raise ValueError("Invalid contact")
            self.contacts.append(address)

    def check(self, html: str, slug: str) -> tuple[str, str]:
        self.feed(html)
        self.close()
        publishers = self.text["bdi"]
        if (
            self.text["title"] != [f"{slug.title()} · Triune mobile"]
            or self.text["h1"] != [_HEADINGS[slug]]
            or self.current != [f"/triune/{slug}/"]
            or len(set(publishers)) != 1
            or not publishers[0]
            or _PLACEHOLDER.search(publishers[0])
            or len(self.contacts) != (2 if slug == "support" else 1)
            or not html.rstrip().endswith("</html>")
            or _DRAFT.search(html)
        ):
            raise ValueError("Expected a published Triune help page")
        return publishers[0], self.contacts[-1]


def _connect(host: str) -> socket.socket:
    # Pin a public address while keeping the DNS name for TLS and the HTTP Host header.
    answers = socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)
    addresses = [ip_address(answer[4][0]) for answer in answers]
    for ip in addresses:
        site_local = isinstance(ip, IPv6Address) and ip.is_site_local
        if not ip.is_global or ip.is_multicast or ip.is_reserved or site_local:
            raise OSError("Expected public DNS answers")
    for ip in addresses:
        try:
            return socket.create_connection((str(ip), 443), timeout=5)
        except OSError:
            continue
    raise OSError("No reachable public address")


def _get(host: str, path: str) -> str:
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.load_default_certs()
    # http.client uses no ambient proxies, cookies, credentials or redirect handlers.
    with _connect(host) as sock, closing(HTTPSConnection(host, context=context)) as client:
        client.sock = context.wrap_socket(sock, server_hostname=host)
        client.request("GET", path, headers={"Accept": "text/html"})
        with client.getresponse() as response:
            if (
                response.status != 200
                or len(response.headers.get_all("Content-Type", [])) != 1
                or response.headers.get_content_type() != "text/html"
                or "Refresh" in response.headers
            ):
                raise ValueError("Expected a direct HTML response")
            body = response.read(_LIMIT + 1)
            if len(body) > _LIMIT or response.length:
                raise ValueError("Oversized or incomplete response")
            return body.decode("utf-8")


def verify_public_site(base: str | None) -> None:
    """Check each release page without exposing server or configuration data in errors."""
    host = _host(base)
    identity = None
    for slug in _HEADINGS:
        path = f"/triune/{slug}/"
        try:
            page_identity = _Page().check(_get(host, path), slug)
        except (OSError, HTTPException):
            raise OSError(f"{path} HTTPS request failed") from None
        except (ValueError, AssertionError):
            raise ValueError(f"{path} expected a published Triune page and contacts") from None
        if identity is not None and identity != page_identity:
            raise ValueError(f"{path} inconsistent publisher or privacy contact")
        identity = page_identity
