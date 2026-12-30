"""CLI-side authentication for ``triune login``.

Store account and OIDC session tokens by server URL in ``~/.triune/auth_tokens.json``.
The optional refresh grant renews a session with the same server.
See ``designs/OIDC_AUTH.md`` for the login flow.
"""

# Modified for Triune.

from __future__ import annotations

import contextlib
import json
import logging
import math
import os
import stat
import tempfile
import time
from collections.abc import Iterator
from pathlib import Path
from typing import TYPE_CHECKING, Any

from triune.process_logging import data_dir

if TYPE_CHECKING:
    import httpx

    from triune.runner.transports.ws_tunnel.event_delivery import RunnerEventDispatcher

_logger = logging.getLogger(__name__)
_TOKEN_FILE_NAME = "auth_tokens.json"

# Treat a stored token with less than this much life left as needing
# renewal. Shared by the "is it still usable" read path and the refresh
# path's already-renewed check, so a caller that decides to refresh is
# never handed back the same near-expiry token it wanted to replace.
# Comfortably longer than a WebSocket handshake, far shorter than the
# server's 1-hour access-token TTL.
REFRESH_MIN_REMAINING_SECONDS = 90.0


def _token_file_path() -> Path:
    """Return the path to the auth token storage file.

    Uses the shared Triune state directory, honoring
    ``TRIUNE_DATA_DIR``.

    :returns: Path to ``<data-dir>/auth_tokens.json``.
    """
    return data_dir() / _TOKEN_FILE_NAME


def _normalize_server_url(server_url: str) -> str:
    """Normalize a server URL for use as a dict key.

    Strips trailing slashes so ``http://localhost:6767`` and
    ``http://localhost:6767/`` resolve to the same entry.

    :param server_url: The server URL to normalize.
    :returns: Normalized URL string.
    """
    return server_url.rstrip("/")


def _safe_log_url(url: str) -> str:
    """Strip credential-bearing parts from a URL before it reaches a log.

    A URL can carry secrets in its userinfo (``https://user:token@host``) or
    query string (``?access_token=...``), so logging one verbatim risks
    leaking them. Keep the non-secret identity — scheme, host, port, path —
    and drop userinfo, query, and fragment. Server URLs here carry no
    credentials, but sanitizing at the sink keeps that guarantee local to the
    log call instead of trusting every caller.

    :param url: A server URL, e.g. ``"https://chat.example.test/team/triune"``.
    :returns: The sanitized URL, or ``"<server>"`` when it cannot be parsed.
    """
    from urllib.parse import urlsplit, urlunsplit

    try:
        parts = urlsplit(url)
        host, port = parts.hostname, parts.port
    except ValueError:
        return "<server>"
    if not parts.scheme or not host:
        return "<server>"
    netloc = host if port is None else f"{host}:{port}"
    return urlunsplit((parts.scheme, netloc, parts.path, "", ""))


def _write_tokens_file(path: Path, data: dict[str, dict[str, str | float]]) -> None:
    """Atomically write the auth-tokens file, never exposing it readable.

    The previous sequence was ``path.write_text(...)`` followed by ``os.chmod``.
    ``write_text`` creates a missing file at the process umask (``0o644`` on a
    typical box), so on the very first login — exactly when a session JWT is
    first persisted — the token sat world-readable on disk until the ``chmod``
    landed. ``clear_token`` did not ``chmod`` at all, relying on the mode of a
    file that may not have been created here.

    Mirrors ``claude_native_bridge._atomic_write_user_json``: write a
    ``0o600`` temp beside the target, ``fsync``, then ``os.replace``. The temp
    is created by :mod:`tempfile` with owner-only permissions before any bytes
    are written, and the rename means a crash mid-write can no longer truncate
    the file and lose every stored token.

    Hardens the parent to ``0o700`` first (``mkdir`` alone won't
    re-permission an existing ``0o755`` dir), so every writer routes
    through here — including ``clear_token``.

    :param path: Destination file, i.e. ``~/.triune/auth_tokens.json``.
    :param data: The full token map to serialise.
    :returns: None.
    :raises OSError: If the temp cannot be written or replaced into place.
    """
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with contextlib.suppress(OSError):
        os.chmod(path.parent, stat.S_IRWXU)

    tmp_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            "w",
            encoding="utf-8",
            dir=path.parent,
            prefix=f".{path.name}.",
            suffix=".tmp",
            delete=False,
        ) as handle:
            tmp_path = Path(handle.name)
            json.dump(data, handle, indent=2)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(tmp_path, stat.S_IRUSR | stat.S_IWUSR)
        os.replace(tmp_path, path)
        tmp_path = None
    finally:
        if tmp_path is not None:
            with contextlib.suppress(FileNotFoundError):
                tmp_path.unlink()


def _store_entry(server_url: str, entry: dict[str, str | float]) -> None:
    """Create or update a server's record in the auth-tokens file.

    Writes ``~/.triune/auth_tokens.json`` with user-only
    read/write permissions (``0o600``) — the file may hold session
    JWTs, which are sensitive.

    :param server_url: The server URL the record is keyed by, e.g.
        ``"http://localhost:6767"``.
    :param entry: The record to store, e.g.
        ``{"token": "...", "user_id": "...", "expires_at": 1750000000.0}``.
    """
    path = _token_file_path()

    data: dict[str, dict[str, str | float]] = {}
    if path.exists():
        try:
            data = json.loads(path.read_text())
        except (json.JSONDecodeError, OSError):
            data = {}

    # Corrupt token files (non-dict JSON) read as empty — never crash.
    if not isinstance(data, dict):
        data = {}

    data[_normalize_server_url(server_url)] = entry

    _write_tokens_file(path, data)


def store_token(
    server_url: str,
    token: str,
    user_id: str,
    expires_at: float,
    refresh_token: str | None = None,
) -> None:
    """Persist a session token for a server.

    :param server_url: The server URL, e.g.
        ``"http://localhost:6767"``.
    :param token: The session JWT string.
    :param user_id: The authenticated user's email, e.g.
        ``"alice@example.com"``.
    :param expires_at: Unix timestamp when the token expires.
    :param refresh_token: Login-issued refresh grant token, when the
        server handed one out. Lets :func:`refresh_stored_token` renew
        the access token past expiry without a human re-running
        ``triune login``.
    """
    entry: dict[str, str | float] = {
        "token": token,
        "user_id": user_id,
        "expires_at": expires_at,
    }
    if refresh_token is not None:
        entry["refresh_token"] = refresh_token
    _store_entry(server_url, entry)


def _load_entry(server_url: str) -> dict[str, str | float] | None:
    """Load the raw stored record for a server, if any.

    :param server_url: The server URL, e.g.
        ``"http://localhost:6767"``.
    :returns: The stored record dict, or ``None`` when the file or
        entry is missing/unreadable.
    """
    path = _token_file_path()
    if not path.exists():
        return None

    try:
        data = json.loads(path.read_text())
    except (json.JSONDecodeError, OSError):
        return None

    # A token file holding valid JSON of the wrong shape (``[]``, ``null``,
    # a bare string) is corrupt, not fatal — read as "nothing stored".
    if not isinstance(data, dict):
        return None
    entry = data.get(_normalize_server_url(server_url))
    if not isinstance(entry, dict):
        return None
    # A previous login may have depended on a workspace selector or a separate
    # credential provider. Never use or renew it against the unqualified server.
    if {"auth_type", "workspace_host", "org_id"}.intersection(entry):
        return None
    expires_at = entry.get("expires_at")
    if (
        not isinstance(expires_at, (int, float))
        or isinstance(expires_at, bool)
        or not math.isfinite(expires_at)
    ):
        return None
    return entry


def load_token(server_url: str, *, min_remaining_seconds: float = 0.0) -> str | None:
    """Load a stored session token for a server.

    Returns ``None`` if no token is stored, the token has expired,
    or the file is unreadable.

    :param server_url: The server URL, e.g.
        ``"http://localhost:6767"``.
    :param min_remaining_seconds: Require at least this much remaining
        lifetime. ``0`` (the default) accepts any not-yet-expired token —
        the historical behaviour. A caller that can renew passes
        :data:`REFRESH_MIN_REMAINING_SECONDS` so a token about to lapse
        mid-handshake is refreshed instead of used.
    :returns: The session JWT string, or ``None``.
    """
    entry = _load_entry(server_url)
    if entry is None:
        return None

    token = entry.get("token")
    if not isinstance(token, str) or not token.strip():
        return None

    expires_at = entry.get("expires_at", 0)
    if isinstance(expires_at, (int, float)) and expires_at < time.time():
        _warn_expired_once(server_url, expires_at, has_refresh="refresh_token" in entry)
        return None
    # Near-expiry but still valid: decline quietly (no expiry warning — it
    # has not expired) so the caller can choose to renew.
    if (
        min_remaining_seconds > 0
        and isinstance(expires_at, (int, float))
        and expires_at - time.time() < min_remaining_seconds
    ):
        return None

    return token


# Servers already warned about an expired stored token, so a poll/retry
# loop doesn't repeat the warning every few seconds.
_warned_expired_servers: set[str] = set()


def _warn_expired_once(server_url: str, expires_at: float, *, has_refresh: bool) -> None:
    """Warn (once per process per server) that a stored token expired.

    Expiry used to be a DEBUG line, which left the host dialing
    unauthenticated into a misleading 403 with no breadcrumb — an
    operator's first actionable signal must name the cause and the
    remedy.
    """
    normalized = _normalize_server_url(server_url)
    if normalized in _warned_expired_servers:
        return
    _warned_expired_servers.add(normalized)
    expired_on = time.strftime("%Y-%m-%d %H:%M:%S UTC", time.gmtime(expires_at))
    if has_refresh:
        _logger.warning(
            "Stored login session for %s expired on %s; refresh will be "
            "attempted on the next command if possible",
            normalized,
            expired_on,
        )
    else:
        _logger.warning(
            "Stored login session for %s expired on %s and holds no refresh "
            "material. Run `triune login %s` to re-authenticate.",
            normalized,
            expired_on,
            normalized,
        )


def stored_token_status(server_url: str) -> str:
    """Classify the stored auth state for a server.

    Lets callers distinguish "never logged in" from "logged in but the
    session lapsed" — the difference between proceeding unauthenticated
    (header-mode servers accept that) and surfacing an actionable
    re-login message.

    :param server_url: The server URL.
    :returns: ``"ok"`` (valid token stored), ``"expired"`` (entry exists
        but the token lapsed), or ``"absent"`` (no usable login record).
    """
    entry = _load_entry(server_url)
    token = entry.get("token") if entry else None
    if entry is None or not isinstance(token, str) or not token.strip():
        return "absent"
    expires_at = entry.get("expires_at", 0)
    if isinstance(expires_at, (int, float)) and expires_at < time.time():
        return "expired"
    return "ok"


@contextlib.contextmanager
def _token_file_lock() -> Iterator[None]:
    """Exclusive advisory lock over token-file read-modify-write cycles.

    Serializes concurrent refreshes on one machine (host + CLI sharing
    ``auth_tokens.json``) so only one performs the network exchange and
    the other picks up its result. Best-effort on platforms without
    ``fcntl`` (Windows): the refresh still works, only the local
    serialization is lost.

    :raises OSError: If the lock file cannot be created or opened — the
        caller degrades to "cannot refresh" (a state directory we cannot
        write is one we could not persist the result to either).
    """
    lock_path = _token_file_path().with_suffix(".lock")
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    try:
        import fcntl
    except ImportError:
        yield
        return
    with open(lock_path, "w") as lock_file:
        fcntl.flock(lock_file, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(lock_file, fcntl.LOCK_UN)


def refresh_stored_token(server_url: str, *, timeout: float = 10.0) -> str | None:
    """Renew the stored access token from its login-issued refresh grant.

    POSTs ``grant_type=refresh_token`` to the server's ``/oauth/token``,
    persists the result, and returns the fresh access token. Safe to call
    opportunistically: returns ``None`` when there is nothing to refresh
    (no entry / no refresh material) or when the server refuses (grant
    revoked, past its absolute lifetime, or an older server without the
    endpoint).

    Runs under the token-file lock and re-checks state after acquiring
    it, so of two concurrent callers only one performs the network
    refresh and the other returns the already-renewed token.

    :param server_url: The server URL, e.g. ``"http://localhost:6767"``.
    :param timeout: HTTP timeout in seconds.
    :returns: A valid access token, or ``None``.
    """
    normalized = _normalize_server_url(server_url)
    # Avoid creating a lock in a read-only state directory when no grant exists.
    pre = _load_entry(server_url)
    if pre is None or not isinstance(pre.get("refresh_token"), str) or not pre["refresh_token"]:
        return None
    try:
        with _token_file_lock():
            return _refresh_locked(server_url, normalized, timeout)
    except OSError as exc:
        # Cannot lock/persist (read-only or full state dir) — a refresh we
        # could not store is worse than none, so decline and let the caller
        # fall through to its other credential sources.
        _logger.debug(
            "Token refresh for %s skipped, state dir unusable: %s",
            _safe_log_url(normalized),
            type(exc).__name__,
        )
        return None


def _refresh_locked(server_url: str, normalized: str, timeout: float) -> str | None:
    """Perform the refresh exchange; caller holds the token-file lock."""
    # Log only the sanitized URL — the raw one may embed credentials, and the
    # refresh token is never logged.
    safe = _safe_log_url(normalized)
    entry = _load_entry(server_url)
    if entry is None:
        return None
    # Another process may have refreshed while we waited on the lock. A
    # freshly minted token is far from expiry, so this cleanly separates
    # "someone already renewed" from "this is the same near-expiry token".
    expires_at = entry.get("expires_at", 0)
    token = entry.get("token")
    if (
        isinstance(token, str)
        and token.strip()
        and isinstance(expires_at, (int, float))
        and expires_at - time.time() > REFRESH_MIN_REMAINING_SECONDS
    ):
        return token
    refresh_token = entry.get("refresh_token")
    if not isinstance(refresh_token, str) or not refresh_token.strip():
        return None

    import httpx
    from triune_client._http import is_loopback_url

    from triune.util.server_url import ServerUrl

    try:
        address = ServerUrl(normalized)
    except ValueError:
        _logger.warning("Token refresh skipped for invalid address %s", safe)
        return None
    if address.api_base != normalized:
        _logger.warning("Token refresh skipped for ambiguous address %s", safe)
        return None

    loopback = is_loopback_url(normalized)
    try:
        resp = httpx.post(
            f"{normalized}/oauth/token",
            data={"grant_type": "refresh_token", "refresh_token": refresh_token},
            timeout=timeout,
            trust_env=not loopback,
            follow_redirects=False,
        )
    except httpx.HTTPError as exc:
        _logger.warning("Token refresh against %s failed: %s", safe, type(exc).__name__)
        return None
    if resp.status_code == 404:
        # No ``/oauth/token`` route: a local/header-mode dev server or an
        # older build that never issues refreshable sessions. Re-login
        # cannot add the route, so the "run `triune login`" advice below
        # is misleading. On a loopback target this is the expected case and
        # would otherwise spam a warning on every near-expiry reconnect, so
        # keep it at debug; a remote 404 (wrong URL / too-old server) still
        # warrants a visible, non-credential-blaming note.
        if loopback:
            _logger.debug(
                "Token refresh against %s skipped: server has no /oauth/token endpoint.",
                safe,
            )
        else:
            _logger.warning(
                "Token refresh against %s returned HTTP 404 — the server does not "
                "expose /oauth/token (wrong URL or a build without session refresh).",
                safe,
            )
        return None
    if resp.status_code != 200:
        _logger.warning(
            "Token refresh against %s refused (HTTP %d) — run `triune login %s` "
            "to re-authenticate.",
            safe,
            resp.status_code,
            safe,
        )
        return None
    try:
        payload = resp.json()
    except ValueError:
        _logger.warning("Token refresh against %s returned a malformed response", safe)
        return None
    if not isinstance(payload, dict):
        _logger.warning("Token refresh against %s returned a malformed response", safe)
        return None
    access_token = payload.get("access_token")
    # An omitted rotation leaves the grant unchanged. A present field must be usable.
    new_refresh = payload.get("refresh_token", refresh_token)
    # Only overwrite the stored pair with genuinely usable material —
    # a null/non-string field must never clobber a working credential.
    if not isinstance(access_token, str) or not access_token.strip():
        _logger.warning("Token refresh against %s returned no access token", safe)
        return None
    if not isinstance(new_refresh, str) or not new_refresh.strip():
        _logger.warning("Token refresh against %s returned an invalid refresh grant", safe)
        return None
    expires_in = _coerce_expires_in(payload.get("expires_in"))

    user_id = entry.get("user_id")
    store_token(
        server_url,
        token=access_token,
        user_id=user_id if isinstance(user_id, str) else "",
        expires_at=time.time() + expires_in,
        refresh_token=new_refresh,
    )
    # A fresh token means any earlier expiry warning is stale; allow
    # a new one if this credential ever lapses again.
    _warned_expired_servers.discard(normalized)
    _logger.info("Refreshed login session for %s", safe)
    return access_token


def _coerce_expires_in(raw: object) -> float:
    """Return a sane access-token lifetime in seconds from *raw*.

    Falls back to one hour for anything missing, non-numeric, or
    non-finite — ``float("NaN")``/``float("Infinity")`` parse happily but
    would yield an expiry that never compares as expired, pinning a dead
    token forever.
    """
    default = 3600.0
    try:
        value = float(raw)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return default
    if not math.isfinite(value) or value <= 0:
        return default
    return value


TRIUNE_SLICE_KEY_HEADER = "X-Triune-Slice-Key"


def server_request_headers(
    *, bearer_token: str | None = None, host_id: str | None = None
) -> dict[str, str]:
    """Build the Triune request headers shared by CLI, host and runner clients.

    :param bearer_token: Explicit session bearer for this server, if supplied.
    :param host_id: Host for replica affinity when the deployment enables it.
    :returns: The authentication, routing and permitted telemetry headers.
    """
    from triune.telemetry.request_headers import telemetry_request_headers

    headers = telemetry_request_headers()
    if bearer_token:
        headers["Authorization"] = f"Bearer {bearer_token}"
    if os.environ.get("TRIUNE_HOST_SLICE_KEY_ENABLED") != "1":
        return headers

    # A runner follows its control tunnel. CLI requests without a target
    # can use the existing machine identity but must never create one.
    if host_id is None:
        from triune.runner.identity import RUNNER_SLICE_KEY_ENV_VAR

        host_id = os.environ.get(RUNNER_SLICE_KEY_ENV_VAR)
    if host_id is None:
        from triune.host.identity import load_host_identity_if_present

        identity = load_host_identity_if_present()
        if identity is not None:
            host_id = identity.host_id
    if host_id:
        headers[TRIUNE_SLICE_KEY_HEADER] = host_id
    return headers


# Sentinel for the ``timeout`` argument of :func:`open_server_client`. ``None``
# is a meaningful httpx value ("disable timeout"), so it can't stand in for
# "unset". When the caller passes nothing we omit ``timeout`` entirely and let
# httpx apply its own default, rather than silently changing it.
_TIMEOUT_UNSET: Any = object()


def open_server_client(
    server_url: str,
    *,
    auth: httpx.Auth | None = None,
    bearer_token: str | None = None,
    headers: dict[str, str] | None = None,
    timeout: Any = _TIMEOUT_UNSET,
    follow_redirects: bool = False,
    transport: httpx.AsyncBaseTransport | None = None,
    host_id: str | None = None,
    event_dispatcher: RunnerEventDispatcher | None = None,
) -> httpx.AsyncClient:
    """Open an :class:`httpx.AsyncClient` to a Triune server, keyed for routing.

    :param server_url: The server base URL, including any deployment path.
    :param auth: Per-request authentication, if supplied.
    :param bearer_token: Static session bearer when no auth handler is required.
    :param headers: Extra request headers (e.g. the runner ``Origin`` sentinel).
        Merged *under* the routing headers, so routing always wins over a
        caller-supplied collision.
    :param timeout: An httpx timeout (``httpx.Timeout``, ``float``, or ``None``
        to disable). Omitted by default so httpx applies its own default rather
        than this factory silently overriding it.
    :param follow_redirects: Whether httpx should follow redirects. Off by default.
    :param transport: Optional transport, such as a test server.
    :param host_id: Optional host for :func:`server_request_headers`.
    :returns: A configured :class:`httpx.AsyncClient`.
    """
    import httpx
    from triune_client._http import is_loopback_url

    pinned = {
        **(headers or {}),
        **server_request_headers(bearer_token=bearer_token, host_id=host_id),
    }
    kwargs: dict[str, Any] = {}
    if timeout is not _TIMEOUT_UNSET:
        kwargs["timeout"] = timeout
    if transport is not None:
        kwargs["transport"] = transport
    if event_dispatcher is not None:
        from triune.runner.transports.ws_tunnel.event_delivery import TunnelEventClient

        return TunnelEventClient(
            event_dispatcher=event_dispatcher,
            base_url=server_url,
            headers=pinned,
            auth=auth,
            follow_redirects=follow_redirects,
            trust_env=not is_loopback_url(server_url),
            **kwargs,
        )
    return httpx.AsyncClient(
        base_url=server_url,
        headers=pinned,
        auth=auth,
        follow_redirects=follow_redirects,
        # A proxy cannot reach a loopback server, so local targets bypass it.
        trust_env=not is_loopback_url(server_url),
        **kwargs,
    )


def clear_token(server_url: str) -> None:
    """Remove a stored token for a server.

    No-op if no token is stored or the file doesn't exist.

    :param server_url: The server URL, e.g.
        ``"http://localhost:6767"``.
    """
    path = _token_file_path()
    if not path.exists():
        return

    try:
        data = json.loads(path.read_text())
    except (json.JSONDecodeError, OSError):
        return

    key = _normalize_server_url(server_url)
    if isinstance(data, dict) and key in data:
        del data[key]
        _write_tokens_file(path, data)
