# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Check public iOS Release discovery and workspace admission without signing in.

Use --offline for saved JSON bodies or --live for direct HTTPS GETs to the
specified server only. Never supply credentials, server settings or private data.
"""

import argparse
import json
import math
import re
import ssl
import sys
import unicodedata
from contextlib import closing
from http.client import HTTPException, HTTPSConnection
from typing import NoReturn
from urllib.parse import SplitResult, urlsplit

MANIFEST = "/.well-known/triune.json"
INFO = "/v1/info"
CALLBACK = "io.github.mrstrenggeheim.triune.ios:/oauth/callback"
LIMIT = 1024 * 1024
LABEL = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
PRIVATE_SUFFIXES = {"local", "localhost", "internal", "lan", "home", "invalid", "test", "arpa"}
# Keep this standalone on operator machines. The test compares these with server.app.
RESERVED = {
    ".well-known",
    "api",
    "approve",
    "assets",
    "auth",
    "c",
    "canvas",
    "docs",
    "extensions",
    "health",
    "inbox",
    "login",
    "members",
    "oauth",
    "openapi.json",
    "policies",
    "redoc",
    "register",
    "settings",
    "tasks",
    "usage",
    "v1",
    "w",
}


class CheckError(Exception):
    """Only operator-safe messages, never input, response data or transport errors."""


def _https(value: str) -> SplitResult:
    # Check before urlsplit strips controls or discards empty selectors.
    if re.search(r"[\s\\?#\x00-\x1f\x7f]", value):
        raise ValueError
    url = urlsplit(value)
    if (
        url.scheme != "https"
        or not url.hostname
        or url.port == 0
        or not re.fullmatch(r"(?:[a-zA-Z0-9.-]+|\[[0-9a-fA-F:.]+\])(?::[0-9]+)?", url.netloc)
    ):
        raise ValueError
    if ":" not in url.hostname:
        labels = url.hostname.removesuffix(".").split(".")
        if not all(LABEL.fullmatch(label) for label in labels):
            raise ValueError
    return url


def server_url(value: str) -> SplitResult:
    """Accept an explicit HTTPS URL with a Triune web base path."""
    try:
        url = _https(value)
    except ValueError:
        raise CheckError(
            "Address requires HTTPS without credentials, query or fragment."
        ) from None
    # Match the character set and path boundaries of server.app._normalize_base_path.
    parts = url.path.split("/")
    if (
        url.path.startswith("//")
        or not re.fullmatch(r"[a-zA-Z0-9._~/-]*", url.path)
        or "." in parts
        or ".." in parts
        or (url.path and parts[1] in RESERVED)
    ):
        raise CheckError("Invalid deployment mount. Use the literal TRIUNE_WEB_BASE_PATH.")
    return url._replace(path=url.path.rstrip("/"))


def public_privacy_url(value: object) -> bool:
    """Mirror ServerManifest.publicPrivacyURL without resolving or fetching the URL."""
    if not isinstance(value, str):
        return False
    try:
        host = _https(value).hostname
    except ValueError:
        return False
    labels = (host or "").removesuffix(".").split(".")
    return (
        len(labels) > 1
        and ":" not in (host or "")
        and labels[-1] not in PRIVATE_SUFFIXES
        and not re.fullmatch(r"(?:[0-9]+|0x[0-9a-f]*)", labels[-1])
    )


def _name(value: object) -> bool:
    return (
        isinstance(value, str)
        and 1 <= len(value) <= 100
        and bool(value.strip())
        and all(
            category not in ("Zl", "Zp") and not category.startswith("C")
            for category in map(unicodedata.category, value)
        )
    )


def _profile(body: dict) -> dict:
    profile = body.get("mobile_companion")
    if not isinstance(profile, dict):
        raise CheckError(
            "Disclosure missing. Check TRIUNE_MOBILE_COMPANION and effective sharing settings."
        )
    version = profile.get("version")
    if (
        type(version) not in (int, float)
        or version != 1
        or profile.get("demo", False) is not False
    ):
        raise CheckError("Disclosure requires numeric version 1 and a non-demo profile.")
    recipients = profile.get("recipients")
    if not (
        _name(profile.get("operator"))
        and isinstance(recipients, list)
        and 1 <= len(recipients) <= 24
        and all(map(_name, recipients))
    ):
        raise CheckError("Disclosure requires an operator and 1–24 recipients with valid names.")
    if not public_privacy_url(profile.get("privacy_url")):
        raise CheckError("Disclosure requires a public HTTPS privacy_url without URL parameters.")
    revision = profile.get("revision")
    if not isinstance(revision, str) or not re.fullmatch("[0-9a-f]{64}", revision):
        raise CheckError("Disclosure revision must contain 64 lowercase hexadecimal characters.")
    return profile


def check_manifest(body: object) -> tuple[str, dict]:
    if not isinstance(body, dict):
        raise CheckError("Expected a manifest object.")
    version = body.get("manifest_version")
    if not (
        type(version) in (int, float)
        and version >= 1
        and (type(version) is int or (math.isfinite(version) and version.is_integer()))
    ):
        raise CheckError("Expected a positive integer manifest_version.")
    auth = body.get("auth")
    if not isinstance(auth, dict) or auth.get("mode") not in ("accounts", "oidc"):
        raise CheckError("Authentication requires accounts or native OIDC.")
    if auth["mode"] == "oidc":
        redirects = auth.get("native_redirect_uris")
        if auth.get("session_cookie") not in ("ap_session", "__Host-ap_session"):
            raise CheckError("OIDC authentication requires ap_session or __Host-ap_session.")
        if not isinstance(redirects, list) or CALLBACK not in redirects:
            raise CheckError(f"OIDC authentication requires the iOS callback {CALLBACK}.")
    return auth["mode"], _profile(body)


def check_info(body: object, mode: str, profile: dict) -> None:
    """Check the raw privateProfile fields and consistency across the two public routes."""
    if not isinstance(body, dict):
        raise CheckError("Expected a workspace info object.")
    if body.get("accounts_enabled") is not (mode == "accounts"):
        raise CheckError("Deployment authentication mismatch. Check accounts_enabled and routing.")
    if body.get("needs_setup") is not False or body.get("single_user") is not False:
        raise CheckError("Finish account setup and disable the anonymous single-user runtime.")
    if body.get("sharing_mode") != "off" or body.get("public_sharing_enabled") is not False:
        raise CheckError("Deployment requires sharing_mode off and public_sharing_enabled false.")
    current = _profile(body)
    if current["revision"] != profile["revision"]:
        raise CheckError("Disclosure revision changed. Check routing, caches and policy updates.")
    if current != profile:
        raise CheckError("Deployment mismatch. Serve identical disclosures including revision.")


def _unique(pairs: list[tuple]) -> dict:
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError
    return obj


def _number(value: str) -> float:
    number = float(value)
    if not math.isfinite(number):
        raise ValueError
    return number


def _json(raw: bytes) -> dict:
    try:
        data = json.loads(
            raw.decode("utf-8-sig"),
            object_pairs_hook=_unique,
            parse_constant=_number,
            parse_float=_number,
            parse_int=_number,
        )
    except (ValueError, RecursionError):
        raise CheckError("Invalid or ambiguous JSON.") from None
    if not isinstance(data, dict):
        raise CheckError("Expected a JSON object.")
    return data


def _get(url: SplitResult, route: str) -> dict:
    # No redirect handler, environment proxies, cookie jar, netrc or TLS key logging.
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.load_default_certs()
    path = route if route == MANIFEST else url.path + INFO
    headers = {"Accept": "application/json", "Cache-Control": "no-cache"}
    # Pass the default port explicitly so http.client never splits an IPv6 literal.
    client = HTTPSConnection(url.hostname, url.port or 443, timeout=5, context=context)
    with closing(client):
        client.request("GET", path, headers=headers)
        with client.getresponse() as response:
            status = response.status
            if not 200 <= status < 300:
                reason = "expected direct unauthenticated access"
                if 300 <= status < 400:
                    reason = "redirect refused"
                elif route == MANIFEST and status == 404:
                    reason = "route /.well-known/triune.json at the origin root"
                raise CheckError(f"HTTP {status}, {reason}.")
            if route == MANIFEST and (
                len(response.headers.get_all("Content-Type", [])) != 1
                or response.headers.get_content_type() != "application/json"
            ):
                raise CheckError(f"HTTP {status}, expected application/json.")
            raw = response.read(LIMIT + 1)
            if len(raw) > LIMIT or response.length:
                raise CheckError("Incomplete response or above the 1 MiB preflight limit.")
            location = "<mount>/v1/info" if route == INFO and url.path else route
            print(f"GET {location} returned HTTP {status}.")
            return _json(raw)


class _Parser(argparse.ArgumentParser):
    def error(self, _message: str) -> NoReturn:
        # argparse normally echoes unknown options and extra pasted arguments.
        super().error("Use --offline or --live with one HTTPS server address.")


def main(argv: list[str] | None = None) -> int:
    parser = _Parser(description=__doc__, allow_abbrev=False)
    parser.add_argument("server", help="https://host[:port][/mount]")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument(
        "--offline", action="store_true", help="read JSON with manifest and info objects on stdin"
    )
    mode.add_argument("--live", action="store_true", help="GET root manifest and mounted /v1/info")
    args = parser.parse_args(argv)
    stage = "Server"
    try:
        url = server_url(args.server)
        saved = None
        if args.offline:
            print("Offline only. TLS, HTTP status, headers and routing are unverified.")
            raw = sys.stdin.buffer.read(2 * LIMIT + 1)
            if len(raw) > 2 * LIMIT:
                raise CheckError("Input exceeds the 2 MiB preflight limit.")
            saved = _json(raw)
        stage = MANIFEST
        manifest = saved.get("manifest") if saved is not None else _get(url, MANIFEST)
        auth, profile = check_manifest(manifest)
        print(f"PASS iOS Release manifest, {auth} authentication and disclosure.")
        stage = "<mount>/v1/info" if url.path else INFO
        info = saved.get("info") if saved is not None else _get(url, INFO)
        check_info(info, auth, profile)
    except CheckError as error:
        print(f"FAIL {stage} — {error}", file=sys.stderr)
        return 1
    except ssl.SSLCertVerificationError:
        print(f"FAIL {stage} — TLS certificate or host verification failed.", file=sys.stderr)
        return 1
    except (OSError, HTTPException, ValueError):
        print(f"FAIL {stage} — check input, HTTPS connectivity and TLS trust.", file=sys.stderr)
        return 1
    print("PASS private workspace settings and matching disclosure and revision.")
    print("Manual checks remain for origin and mount pinning, login, policy, consent and reports.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
