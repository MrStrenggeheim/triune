"""Persistent background local Triune server lifecycle.

When ``run`` / ``claude`` / ``codex`` are invoked without a
``--server`` URL, the work happens against a server that lives on *this*
machine. Rather than a command-scoped server torn down on exit, that
server is detached, shared, and reused across invocations — tracked by a
pidfile like the connect daemon — so the Web UI stays reachable after the
command exits and a second invocation reuses the same server + state.

These helpers live under ``triune/host/`` (not ``cli.py``) so the
connect daemon can import and own the server's lifecycle: the daemon is
the only process that starts the local server, and the CLI discovers its
URL via the pidfile this module writes. The module deliberately avoids
importing ``cli.py`` to keep that dependency direction clean.
"""

# Modified for Triune.

from __future__ import annotations

import contextlib
import json
import logging
import os
import re
import secrets
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING

import click
import psutil  # type: ignore[import-untyped]

from triune.config import global_config_path
from triune.inner import _proc
from triune.process_logging import (
    PROCESS_LOG_FILE_ENV_VAR,
    child_logging_popen_kwargs,
    open_process_log_file,
    read_raw_log_tail,
)

if TYPE_CHECKING:
    from triune.host.tailscale_serve import ServePlan

_logger = logging.getLogger(__name__)

_LOCAL_SERVER_READY_TIMEOUT_SECONDS = 45.0

# Hard cap on waiting for a server that outlived the ready timeout with its
# process still alive. A first boot (cold imports + DB migrations) has taken
# ~40s in the wild; adopting a slow boot beats failing a server that is
# seconds from healthy — and then leaking it.
_LOCAL_SERVER_BOOT_CEILING_SECONDS = 120.0

# Max seconds to wait for a bind-race-doomed server child's natural
# EADDRINUSE exit before the terminate backstop. Matches the readiness
# budget, which a full child boot (cold imports + DB migrations + bind)
# is known to fit inside.
_DOOMED_CHILD_EXIT_GRACE_S = _LOCAL_SERVER_READY_TIMEOUT_SECONDS


class LocalServerStartupError(click.ClickException):
    """
    The background local Triune server failed to start or become ready.

    A dedicated :class:`click.ClickException` subclass so the top-level CLI
    can tell a server-startup failure apart from a stale-host tunnel
    rejection: the real cause (a missing dependency, a port conflict, a
    schema mismatch) lives in the server log, and ``triune stop`` cannot
    fix it. The class-level marker (read by
    :func:`triune.cli_diagnostics.suppresses_recovery_hint`) suppresses
    the otherwise-misleading stale-host recovery hint. Kept a
    ``ClickException`` so existing ``except click.ClickException`` handlers
    (e.g. in :func:`ensure_local_triune_server`) still catch it and its
    exit-code / ``show()`` behavior is unchanged.
    """

    #: Read duck-typed by ``cli_diagnostics.suppresses_recovery_hint`` — see
    #: ``cli_diagnostics.SUPPRESS_RECOVERY_HINT_ATTR``.
    triune_suppress_recovery_hint = True


def _local_data_dir() -> Path:
    """Return the local runtime data dir (db, artifacts, logs, pidfile).

    Honors ``TRIUNE_DATA_DIR`` (the purpose-built data-isolation knob),
    else ``~/.triune``. This lets a checkout/worktree isolate its local
    runtime DB: two worktrees otherwise share ``~/.triune/chat.db``, and
    if their Alembic heads have diverged the shared DB can't migrate and the
    daemon-backed local server fails to boot ("schema is out of date").

    Must stay in lock-step with :func:`triune.chat._triune_persistent_dir`:
    the local server's DB lives here and ``triune run`` resolves the
    resume DB there, so the two MUST agree. ``TRIUNE_CONFIG_HOME`` is
    deliberately NOT consulted — it isolates *config* (``config.yaml``) only;
    overloading it to move the DB breaks HOME-based data isolation (e.g. the
    resumption e2e tests, which set ``HOME`` to control the DB while
    inheriting a shared ``TRIUNE_CONFIG_HOME``).

    :returns: The data directory path (callers create it lazily).
    """
    value = os.environ.get("TRIUNE_DATA_DIR")
    if value:
        return Path(value).expanduser()
    return Path.home() / ".triune"


# Pidfile carrying the background local server's PID + port (two lines).
# Read back by the CLI to discover the daemon-started server's URL.
_LOCAL_SERVER_PID_PATH = _local_data_dir() / "local_server.pid"

# Sidecar carrying the config signature (resolved auth source) the
# running local server was spawned under. Reuse is gated on this so a
# config change (e.g. flipping TRIUNE_AUTH_ENABLED) respawns the
# server instead of silently reusing one in the old auth mode.
_LOCAL_SERVER_SIG_PATH = _local_data_dir() / "local_server.sig"

# Sidecar carrying the absolute path of the background server's captured
# stdout/stderr log file (one line). Lets `server --background` / `server status`
# point at the exact ``logs/server/server-*.log`` even when reusing a
# server this invocation didn't spawn. Absent for a foreground
# ``triune server`` (its logs stream to the terminal, not a file).
_LOCAL_SERVER_LOG_REF_PATH = _local_data_dir() / "local_server.logpath"

# Sidecar carrying the normalized base path (one line, "" for root) the
# running local server was spawned under. Unlike the other signature inputs,
# this one is also read back on its own: `TRIUNE_WEB_BASE_PATH` is set only
# by the specific invocation that chose it, so a later unrelated command
# (`triune run`, `connect`, ...) has no opinion on it and must fall back to
# this value rather than defaulting to root (see `_resolve_effective_base_path`).
_LOCAL_SERVER_BASE_PATH_PATH = _local_data_dir() / "local_server.base_path"


def _read_local_server_base_path() -> str:
    """Last resolved base path the running local server was spawned with.

    :returns: Normalized base path (``""`` or ``"/proxy/6767"``), or ``""``
        if the sidecar is absent (legacy server, root deployment, or no
        server) or unreadable.
    """
    try:
        return _LOCAL_SERVER_BASE_PATH_PATH.read_text().strip()
    except OSError:
        return ""


def _resolve_effective_base_path() -> str:
    """Resolve the base path this invocation implies, falling back to
    whatever the running server currently carries when unset.

    ``TRIUNE_WEB_BASE_PATH`` is set only by the specific ``server
    --background --base-path`` (or foreground ``--base-path``) invocation
    that chose it. Every later, unrelated command has no opinion on it, so
    treating "unset" as "root" would make :func:`server_config_signature`
    see false drift on every such command and silently respawn a configured
    subpath server back to the origin root. Only an *explicit* different
    value should trigger a respawn.

    :returns: Normalized base path (``""`` or ``"/proxy/6767"``).
    """
    raw = os.environ.get("TRIUNE_WEB_BASE_PATH")
    if raw is not None:
        return raw.strip().rstrip("/")
    return _read_local_server_base_path()


def managed_server_auth() -> tuple[str, bool]:
    """Resolve the managed loopback server's auth source and local identity fallback."""
    from triune.server.auth import AuthConfigurationError, resolve_auth_source

    try:
        source = resolve_auth_source()
    except AuthConfigurationError as exc:
        raise LocalServerStartupError(str(exc)) from None
    marker = os.environ.get("TRIUNE_LOCAL_SINGLE_USER", "1").strip().lower()
    if marker not in ("1", "true", "yes", "0", "false", "no"):
        raise LocalServerStartupError(
            "TRIUNE_LOCAL_SINGLE_USER must be 1, true, yes, 0, false or no."
        )
    # The marker also permits host ownership changes. An inherited marker
    # must never override a trusted proxy or an authenticated deployment.
    implicit_header = source == "header" and not os.environ.get("TRIUNE_AUTH_PROVIDER", "").strip()
    return source, implicit_header and marker in ("1", "true", "yes")


def _managed_server_config() -> tuple[Path | None, dict[str, object]]:
    """Use one validated operator file for signature checks and child startup."""
    from triune.server.server_config import ServerConfigError, load_server_config

    explicit = os.environ.get("TRIUNE_CONFIG")
    if explicit is not None and not explicit.strip():
        raise LocalServerStartupError("TRIUNE_CONFIG must specify a path or be unset.")
    path = Path(explicit.strip()) if explicit is not None else global_config_path()
    try:
        path.lstat()
    except FileNotFoundError:
        if explicit is None:
            return None, {}
        raise LocalServerStartupError(f"Cannot read server config {path}.") from None
    except OSError:
        raise LocalServerStartupError(f"Cannot inspect server config {path}.") from None
    try:
        return path.absolute(), load_server_config(path)
    except ServerConfigError as exc:
        raise LocalServerStartupError(str(exc)) from None


def _access_settings(source: str) -> dict[str, str]:
    """Include nonsecret identity and admission settings in the reuse decision."""
    keys = ["ADMIN_LIST_PATH", "ADMIN_CREDENTIALS_PATH"]
    if source == "header":
        keys += ["AUTH_HEADER", "AUTH_HEADER_STRIP_PREFIX"]
    elif source == "oidc":
        keys += [
            "OIDC_ISSUER",
            "OIDC_CLIENT_ID",
            "OIDC_ALLOWED_DOMAINS",
            "OIDC_ALLOWED_DOMAINS_PATH",
            "OIDC_ALLOW_INVITES",
            "OIDC_EMAIL_CLAIM",
            "OIDC_SKIP_EMAIL_VERIFICATION",
            "OIDC_AUTHORIZATION_ENDPOINT",
            "OIDC_TOKEN_ENDPOINT",
            "OIDC_JWKS_URI",
            "OIDC_TOKEN_ENDPOINT_AUTH_METHOD",
            "OIDC_REDIRECT_URI",
            "DOMAIN",
        ]
    return {key: os.environ.get(f"TRIUNE_{key}", "").strip() for key in keys}


_LOCAL_IDENTITY_PREFIX = "local:"


def server_config_signature(*, include_features: bool = True) -> str:
    """
    Compute a signature of the server-affecting config for one invocation.

    The daemon (in local mode) spawns the Triune server once and never
    re-reads its spawn config, so a reused server silently keeps the auth
    mode — and the *code* — it was born with. Stamping this signature lets
    reuse detect when a later invocation wants a *different* server (e.g.
    the user flips ``TRIUNE_AUTH_ENABLED``, or upgrades the package) and
    respawn instead of serving the stale one.

    Covers the inputs that change server behavior at spawn time:

    * the resolved auth source, local identity fallback and access policy;
    * the enabled release-feature set — features are snapshotted at boot; and
    * custom session-title instructions — title metadata is configured at boot;
      and
    * the installed package version — a running server holds its code in
      memory, so after ``triune upgrade`` (or a manual ``uv tool upgrade``)
      the old process keeps serving pre-upgrade code until it is cycled.
      Folding the version in makes the next CLI command notice the drift
      and respawn the server on the new code through the existing
      config-drift path in :func:`ensure_local_triune_server` — no
      explicit restart required; and
    * the public base path (``TRIUNE_WEB_BASE_PATH``): the mount prefix is
      baked into the served HTML and the strip middleware at boot, so a change
      (e.g. ``server --background --base-path``) must respawn to take effect.
      An invocation with no opinion on it (the env var unset) falls back to
      whatever the running server currently carries rather than root — see
      :func:`_resolve_effective_base_path` — so an unrelated command (a plain
      ``triune run``, ``connect``, ...) never looks like drift back to the
      origin root and silently drops a configured subpath.

    Deliberately narrow otherwise, so unrelated env churn does not force
    needless restarts.

    :param include_features: Include server release features. Remote host
        daemons connect to a separately managed server, so their signatures
        exclude local server features.
    :returns: A short digest, prefixed with ``local:`` only for local identity servers.
    """
    import hashlib

    from triune.server.feature_flags import resolve_feature_flags
    from triune.server.server_config import session_title_instructions
    from triune.version import installed_version

    local_settings: dict[str, object] = {}
    prefix = ""
    if include_features:
        source, single_user = managed_server_auth()
        if single_user:
            prefix = _LOCAL_IDENTITY_PREFIX
        path, config = _managed_server_config()
        local_settings = {
            "auth": source,
            "single_user": single_user,
            "access": _access_settings(source),
            "operator_file": str(path) if "TRIUNE_CONFIG" in os.environ else None,
            "admins": config.get("admins"),
            "allowed_domains": config.get("allowed_domains"),
            "session_title_instructions": session_title_instructions(config),
        }

    version = installed_version()

    base_path = _resolve_effective_base_path()

    payload = json.dumps(
        {
            **local_settings,
            "base_path": base_path,
            "features": (resolve_feature_flags().enabled_names() if include_features else ()),
            "version": version,
        },
        sort_keys=True,
    )
    return prefix + hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]


def check_local_server_replacement() -> None:
    """Do not restart a protected or unclassified live server with a shared local identity."""
    _, single_user = managed_server_auth()
    if single_user and not (_read_local_server_sig() or "").startswith(_LOCAL_IDENTITY_PREFIX):
        raise LocalServerStartupError(
            "The running server is not marked for local single-user access. "
            "Keep its authentication settings or stop it explicitly with triune server stop "
            "before switching to a shared local identity."
        )


def _pid_alive(pid: int) -> bool:
    """Check whether a process with the given PID is running.

    A zombie (exited but not yet reaped) process still exists in the
    process table but has already terminated and can never be signalled,
    so it is reported as dead here. Otherwise a daemon whose parent never
    reaps it blocks ``host`` startup with "already running" and makes
    ``host stop --force`` fail forever.

    :param pid: Process ID to check.
    :returns: ``True`` if the process exists and is not a zombie.
    """
    try:
        return bool(psutil.Process(pid).status() != psutil.STATUS_ZOMBIE)
    except psutil.NoSuchProcess:
        # Includes psutil.ZombieProcess (a NoSuchProcess subclass), raised
        # on platforms where a zombie's status cannot be queried at all.
        return False
    except psutil.AccessDenied:
        # The process exists but belongs to another user.
        return True


def _read_local_server_pid_file() -> tuple[int, int] | None:
    """Read the local server pidfile (two lines: PID and port).

    :returns: ``(pid, port)`` if well-formed, ``None`` otherwise.
    """
    if not _LOCAL_SERVER_PID_PATH.exists():
        return None
    try:
        lines = _LOCAL_SERVER_PID_PATH.read_text().strip().splitlines()
        if len(lines) < 2:
            return None
        return int(lines[0]), int(lines[1])
    except (ValueError, OSError):
        return None


def local_server_url_if_healthy() -> str | None:
    """Return the URL of a live, reused local server, else ``None``.

    A pidfile alone is not trusted: the recorded PID must still be alive
    AND the server must answer ``/health`` on the recorded port. A stale
    or half-dead entry returns ``None`` so the caller spawns a fresh one.

    This is config-agnostic on purpose — it answers "is a local server
    reachable?" for URL discovery. Config-signature gating lives in
    :func:`ensure_local_triune_server`, the one place that decides reuse.

    :returns: ``"http://127.0.0.1:<port>"`` when reusable, else ``None``.
    """
    import httpx

    existing = _read_local_server_pid_file()
    if existing is None:
        return None
    pid, port = existing
    if not _pid_alive(pid):
        return None
    base_url = f"http://127.0.0.1:{port}"
    try:
        resp = httpx.get(f"{base_url}/health", timeout=2.0, trust_env=False)
    except httpx.HTTPError:
        return None
    if resp.status_code == 200:
        return base_url
    return None


def local_server_base_path(server_url: str) -> str:
    """Base path our local managed server serves under, or ``""``.

    Returns the configured prefix (e.g. ``"/proxy/6767"``) only when
    *server_url* is this machine's local managed server (loopback host on the
    port recorded in the pidfile); ``""`` for a remote ``--server`` (whose own
    prefix is unknown here and must not inherit this machine's sidecar value)
    or an unconfigured/root local server.

    Browser-facing URLs for the local server must carry this prefix: the SPA
    (and its BrowserRouter basename) is served under it, so opening the bare
    root loads a shell whose router matches nothing and renders blank.

    Probe-free by design (reads only the pidfile and the env/sidecar): safe to
    call on hot paths such as ``conversation_url`` per printed/opened link.

    :param server_url: The server the CLI is about to open, e.g.
        ``"http://127.0.0.1:6767"`` or a remote ``--server`` URL.
    :returns: The prefix to append to a browser URL, or ``""``.
    """
    from urllib.parse import urlsplit

    existing = _read_local_server_pid_file()
    if existing is None:
        return ""
    _pid, port = existing
    parsed = urlsplit(server_url)
    if parsed.hostname in ("127.0.0.1", "localhost", "::1") and parsed.port == port:
        return _resolve_effective_base_path()
    return ""


def _write_local_server_record(
    pid: int, port: int, sig: str, base_path: str, log_path: Path | None = None
) -> None:
    """Write the pidfile + config-signature sidecars for the canonical server.

    The single writer for all four files so the daemon-spawn and foreground
    (``triune server``) registration paths stay symmetric: a server
    that advertises itself in the pidfile ALWAYS stamps a matching sig,
    so reuse-matching in :func:`ensure_local_triune_server` can't spuriously
    fail and respawn. Stamp the sig first; the pidfile is what reuse keys
    on, so it must never exist without its sig.

    :param pid: PID to record as the canonical local server.
    :param port: Loopback port the server bound, e.g. ``6767``.
    :param sig: Config signature from :func:`server_config_signature`.
    :param base_path: Normalized base path this spawn resolved to (from
        :func:`_resolve_effective_base_path`), persisted so a later
        invocation with no opinion of its own falls back to it instead of
        assuming root.
    :param log_path: Absolute path of the spawned server's captured log file,
        e.g. ``Path("/Users/alice/.triune/logs/server/server-ab12cd.log")``.
        ``None`` for a foreground server whose logs stream to the terminal —
        any stale log-ref sidecar is then removed so status never reports a
        log file that doesn't apply to the running server.
    """
    _LOCAL_SERVER_PID_PATH.parent.mkdir(parents=True, exist_ok=True)
    # Write each file atomically (temp + os.replace) so a concurrent
    # connect/run reader never observes a half-written record — a torn read
    # would parse as malformed and trigger a needless respawn. Sig first:
    # both replaces are individually atomic, so once the pidfile (what reuse
    # keys on) appears, its sig is already fully in place.
    _atomic_write(_LOCAL_SERVER_SIG_PATH, f"{sig}\n")
    _atomic_write(_LOCAL_SERVER_BASE_PATH_PATH, f"{base_path}\n")
    if log_path is not None:
        _atomic_write(_LOCAL_SERVER_LOG_REF_PATH, f"{log_path}\n")
    else:
        with contextlib.suppress(OSError):
            _LOCAL_SERVER_LOG_REF_PATH.unlink()
    _atomic_write(_LOCAL_SERVER_PID_PATH, f"{pid}\n{port}\n")


def _read_local_server_log_path() -> Path | None:
    """Read the running local server's captured-log path from its sidecar.

    :returns: The absolute log path the background server writes to, e.g.
        ``Path("/Users/alice/.triune/logs/server/server-ab12cd.log")``, or
        ``None`` when the sidecar is absent (foreground server, legacy
        record, or no server) or unreadable.
    """
    try:
        text = _LOCAL_SERVER_LOG_REF_PATH.read_text().strip()
    except OSError:
        return None
    return Path(text) if text else None


def _atomic_write(path: Path, text: str) -> None:
    """Write ``text`` to ``path`` atomically via a same-dir temp + replace.

    :param path: Destination file, e.g. ``~/.triune/local_server.pid``.
    :param text: Full file contents to write.
    """
    fd, tmp_name = tempfile.mkstemp(dir=str(path.parent), prefix=f".{path.name}.")
    try:
        fh = os.fdopen(fd, "w", encoding="utf-8")
    except BaseException:
        # fdopen didn't take ownership of the fd — close it ourselves. (Once
        # fdopen succeeds, the `with` below owns and closes it; closing here
        # too would risk a double-close of a reused fd in this multithreaded
        # process.)
        os.close(fd)
        with contextlib.suppress(OSError):
            os.unlink(tmp_name)
        raise
    try:
        with fh:
            fh.write(text)
        os.replace(tmp_name, path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp_name)
        raise


def _read_local_server_sig() -> str | None:
    """Read the running local server's config signature sidecar.

    :returns: The stored signature, e.g. ``"3f9a1c2b4d5e6f70"``, or
        ``None`` if the sidecar is absent (legacy server) or unreadable.
    """
    try:
        sig = _LOCAL_SERVER_SIG_PATH.read_text().strip()
    except OSError:
        return None
    return sig or None


_STOP_GRACE_S = 10.0
"""Seconds to wait for the server process to exit after SIGTERM before
escalating to SIGKILL.  Must be long enough for the lifespan shutdown
(harness subprocess cleanup, MCP pool drain) to complete under normal
conditions."""

_STOP_POLL_INTERVAL_S = 0.1
"""Polling interval while waiting for the server process to exit."""


def _terminate_pid(pid: int, *, verified_process: psutil.Process | None = None) -> None:
    """SIGTERM a pid, wait up to the grace period, then SIGKILL if needed.

    Shared by :func:`stop_local_triune_server` (the pidfile-tracked server) and
    :func:`stop_untracked_local_server` (an orphan whose pidfile was lost).
    Waits for the process to exit so the listening socket is released and the
    port becomes immediately re-bindable. Best-effort: a dead pid is a no-op.

    :param pid: Process id to terminate, e.g. ``93359``.
    :returns: None.
    """
    import signal

    def still_running() -> bool:
        if verified_process is None:
            return _pid_alive(pid)
        try:
            return (
                verified_process.is_running() and verified_process.status() != psutil.STATUS_ZOMBIE
            )
        except psutil.NoSuchProcess:
            return False
        except (psutil.AccessDenied, OSError) as exc:
            raise click.ClickException(f"Cannot confirm shutdown of server PID {pid}.") from exc

    def send(signum: int) -> None:
        if verified_process is None:
            with contextlib.suppress(OSError, psutil.NoSuchProcess, psutil.AccessDenied):
                os.kill(pid, signum)
            return
        try:
            verified_process.send_signal(signum)
        except (ProcessLookupError, psutil.NoSuchProcess):
            return
        except (psutil.AccessDenied, OSError) as exc:
            raise click.ClickException(
                f"Cannot signal server PID {pid}. Check permissions."
            ) from exc

    if not still_running():
        return
    send(signal.SIGTERM)
    deadline = time.monotonic() + _STOP_GRACE_S
    while time.monotonic() < deadline:
        if not still_running():
            return
        time.sleep(_STOP_POLL_INTERVAL_S)
    # Grace period expired — force-kill so the port is freed. Windows has no
    # SIGKILL; os.kill with SIGTERM there maps to TerminateProcess (forceful).
    send(getattr(signal, "SIGKILL", signal.SIGTERM))
    # Brief wait for the kernel to reap after SIGKILL.
    deadline = time.monotonic() + 2.0
    while time.monotonic() < deadline:
        if not still_running():
            return
        time.sleep(_STOP_POLL_INTERVAL_S)
    if verified_process is not None and still_running():
        raise click.ClickException(f"Server PID {pid} did not exit.")


def stop_local_triune_server(*, verify_installation: bool = False) -> bool:
    """Stop the daemon-owned background local server and clear its files.

    Sends ``SIGTERM`` to the recorded server PID (if alive), waits up to
    :data:`_STOP_GRACE_S` for it to exit (so the listening socket is
    released and the port becomes immediately re-bindable), then escalates
    to ``SIGKILL`` if necessary. Removes the pidfile, config-signature
    sidecar, and log-path sidecar so a subsequent
    :func:`ensure_local_triune_server` spawns a fresh
    server rather than reusing the stopped one. Best-effort: a missing or
    dead server is a no-op.

    This is pidfile-scoped by design. An orphan whose pidfile was lost is
    NOT visible here — :func:`stop_untracked_local_server` covers that, and
    the off-switch (``triune stop`` / ``server stop``) calls both.

    :returns: Whether a matching live server was selected for shutdown.
    """
    existing = _read_local_server_pid_file()
    stopped = False
    if existing is not None:
        pid, port = existing
        if verify_installation:
            stopped = stop_untracked_local_server(port, recorded_pid=pid) is not None
            if not stopped and systemd_stop_hint(pid):
                return False
            if _read_local_server_pid_file() != existing:
                return stopped
        elif not _report_systemd_server(pid):
            stopped = _pid_alive(pid)
            _terminate_pid(pid)
        else:
            return False
    with contextlib.suppress(OSError):
        _LOCAL_SERVER_PID_PATH.unlink()
    with contextlib.suppress(OSError):
        _LOCAL_SERVER_SIG_PATH.unlink()
    with contextlib.suppress(OSError):
        _LOCAL_SERVER_BASE_PATH_PATH.unlink()
    with contextlib.suppress(OSError):
        _LOCAL_SERVER_LOG_REF_PATH.unlink()
    return stopped


@dataclass(frozen=True)
class LocalServerInfo:
    """Status of the detached background local server.

    :param running: ``True`` only when the recorded PID is alive AND the
        server answers ``/health`` on the recorded port.
    :param pid: Recorded server PID, or ``None`` when no pidfile exists.
    :param port: Recorded server port, or ``None`` when no pidfile exists.
    :param url: Base URL when running, e.g. ``"http://127.0.0.1:8123"``;
        ``None`` when not running.
    :param log_path: Absolute path of the background server's captured log
        file, e.g. ``Path("/Users/alice/.triune/logs/server/server-ab12cd.log")``.
        ``None`` for a foreground server (logs stream to its terminal) or a
        legacy record without the log-path sidecar.
    """

    running: bool
    pid: int | None
    port: int | None
    url: str | None
    log_path: Path | None = None


def local_server_status() -> LocalServerInfo:
    """Report the detached background local server's status.

    Reads ``~/.triune/local_server.pid`` for the recorded pid/port and
    probes ``/health`` to decide ``running``. A stale pidfile (PID dead or
    health failing) reports ``running=False`` while still surfacing the
    recorded pid/port for diagnostics.

    :returns: A :class:`LocalServerInfo` describing the background server.
    """
    existing = _read_local_server_pid_file()
    url = local_server_url_if_healthy()
    log_path = _read_local_server_log_path()
    if existing is None:
        return LocalServerInfo(
            running=url is not None, pid=None, port=None, url=url, log_path=log_path
        )
    pid, port = existing
    return LocalServerInfo(running=url is not None, pid=pid, port=port, url=url, log_path=log_path)


@dataclass(frozen=True)
class LocalServerStartup:
    """Outcome of :func:`ensure_local_triune_server`.

    :param url: Base URL of the running server, e.g.
        ``"http://127.0.0.1:8123"``.
    :param spawned: ``True`` when this call started a NEW detached server
        process; ``False`` when it reused an already-running healthy server
        (one started earlier by ``triune server`` or by a prior
        ``connect`` / ``run`` daemon). Callers that own teardown — notably
        the connect Ctrl-C stop-server prompt — gate on this so they only
        offer to stop a server they actually brought up, never one the user
        started independently.
    :param log_path: Absolute path of the background server's captured log
        file, e.g. ``Path("/Users/alice/.triune/logs/server/server-ab12cd.log")``
        — surfaced so callers (``server --background``) can point the user at the
        exact log. For a spawned server this is the freshly created log; for
        a reused one it is read back from the log-path sidecar, and may be
        ``None`` when the running server is a foreground ``triune server``
        (logs stream to its terminal) or a legacy record without the sidecar.
    """

    url: str
    spawned: bool
    log_path: Path | None = None


def _port_forwarded(port: int) -> bool:
    """Inspect only proxies targeting this backend, independent of HTTPS eligibility."""
    from triune.host import tailscale_serve

    if not tailscale_serve.available():
        return False
    try:
        return tailscale_serve.backend_in_use(port)
    except tailscale_serve.ServeError as exc:
        # A logged-out client may have no Serve configuration to report.
        # An unreadable status alone cannot establish that it is logged out.
        with contextlib.suppress(tailscale_serve.ServeError):
            status = tailscale_serve._status(tailscale_serve._executable())
            if status.get("BackendState") == "NeedsLogin":
                return False
        raise LocalServerStartupError(
            f"Cannot verify private access on port {port}. Check tailscale serve status."
        ) from exc


def serve_receipt_path(pid: int) -> Path:
    """Return the guided sharing receipt for one local server process."""
    return _LOCAL_SERVER_PID_PATH.with_suffix(f".{pid}.serve")


def check_private_access(url: str | None = None) -> None:
    """Reject sharing before reusing a managed server or reporting a local or SSH link."""
    if url is None:
        url = local_server_url_if_healthy()
        if url is None:
            return

    from triune.host.tailscale_serve import ServeError, _target_port

    try:
        port = _target_port(url)
    except ServeError as exc:
        raise LocalServerStartupError(str(exc)) from exc

    # The supervisor creates this receipt before Serve starts and removes it
    # after teardown. The CLI may have disappeared from PATH in the meantime.
    record = _read_local_server_pid_file()
    if record and record[1] == port:
        receipt = serve_receipt_path(record[0])
        try:
            receipt.lstat()
        except FileNotFoundError:
            pass
        except OSError as exc:
            raise LocalServerStartupError(
                "Cannot verify the current Tailscale share. Run triune stop before retrying."
            ) from exc
        else:
            raise LocalServerStartupError(
                "This server may still be shared on Tailscale. Run triune stop before retrying."
            )
    if _port_forwarded(port):
        raise LocalServerStartupError(
            f"Tailscale forwards to the running server on port {port}. "
            "Check tailscale serve status or run triune stop before retrying."
        )


def ensure_local_triune_server(
    *, share: ServePlan | None = None, guarded: bool = False
) -> LocalServerStartup:
    """Ensure a persistent background local Triune server is running.

    Reuses a healthy server recorded in the pidfile; otherwise spawns a
    detached ``triune server`` on a free loopback port, backed by the
    persistent ``~/.triune`` data store so conversations survive across
    invocations (designs/RUN_TRIUNE_SESSION_RESUMPTION.md). Only the implicit
    loopback header mode defaults to a local user.

    The server runs without a pre-bound tunnel token: runners are launched
    on demand by the connect daemon and authenticate as token-bound
    loopback runners, matching the deployed server posture.

    :param share: An approved HTTPS route for a fresh personal server only.
    :param guarded: Keep explicit local and SSH launches off forwarded ports.
    :returns: A :class:`LocalServerStartup` carrying the server URL and
        whether this call spawned it (``spawned=True``) or reused an
        already-running one (``spawned=False``). A config-drift respawn
        (stop stale + start fresh) counts as ``spawned=True`` — the fresh
        server is ours.
    :raises click.ClickException: If the server does not become healthy
        within the startup timeout, or if port contention persists after
        a free-port respawn.
    """
    desired_sig = server_config_signature()
    desired_base_path = _resolve_effective_base_path()
    reused = local_server_url_if_healthy()
    if share and (reused or desired_base_path or not managed_server_auth()[1]):
        raise LocalServerStartupError("Sharing needs a new personal server at the root path.")
    if reused is not None:
        if guarded:
            check_private_access(reused)
        if _read_local_server_sig() == desired_sig:
            return LocalServerStartup(
                url=reused, spawned=False, log_path=_read_local_server_log_path()
            )
        # Config drift: the running server was spawned under a different
        # auth source and cannot be reconfigured in place (auth
        # mode, cookie secret, etc. are baked at boot). Stop it and spawn
        # a fresh one below so the invocation's intent takes effect.
        check_local_server_replacement()
        stop_local_triune_server()

    # Prefer the stable :6767 so the daemon-spawned server lands on the
    # same URL as a manual `triune server` (and reuse via the pidfile
    # keeps them from ever both running); fall back to a free port if
    # taken.
    port = pick_local_port()
    retried = False
    while True:
        if share:
            from triune.host.tailscale_serve import ServeError, backend_in_use, plan_share

            try:
                if plan_share() != share or backend_in_use(port):
                    raise LocalServerStartupError(
                        "A Tailscale route changed or already forwards to this port. Check access."
                    )
            except ServeError as exc:
                raise LocalServerStartupError(str(exc)) from exc
            spawned = _spawn_local_server(port, desired_base_path, share_origin=share.origin)
        else:
            if guarded and _port_forwarded(port):
                port = _find_free_local_port()
                if _port_forwarded(port):
                    raise LocalServerStartupError(
                        "Tailscale forwards to both candidate ports. "
                        "Check tailscale serve status before retrying."
                    )
            spawned = _spawn_local_server(port, desired_base_path)
        startup_error: click.ClickException | None = None
        try:
            _wait_for_local_triune_server(spawned.base_url, spawned.proc, spawned.log_path)
        except click.ClickException as exc:
            startup_error = exc
        foreign_owner = _foreign_port_owner(port, spawned.proc.pid)
        if foreign_owner is None:
            if startup_error is not None:
                raise startup_error
            # Advertise the server ONLY now that it is healthy AND provably
            # ours. Writing the record any earlier publishes a port we may
            # abandon: concurrent discoverers (the CLI's daemon-wait loop
            # polls local_server_url_if_healthy every 0.2s) would adopt the
            # contended port while a foreign server answers its /health,
            # then lose it when that server's owner stops it.
            _write_local_server_record(
                spawned.proc.pid,
                port,
                desired_sig,
                desired_base_path,
                log_path=spawned.log_path,
            )
            return LocalServerStartup(
                url=spawned.base_url, spawned=True, log_path=spawned.log_path
            )
        # A DIFFERENT process owns the port. The stable-port preference
        # means two concurrent spawners (another HOME on this box, a
        # parallel test worker) can both pick the preferred port between
        # the bind probe and the child's actual bind; the loser's child
        # dies EADDRINUSE while the winner's server answers our /health
        # probe, so without this check the CLI silently adopts a server
        # it does not own (wrong owner, wrong DB) that can vanish at the
        # owner's whim. Never adopt it: let our doomed child run to its
        # natural EADDRINUSE exit, then respawn once on an OS-assigned
        # free port, which concurrent spawners never prefer.
        _await_doomed_child_exit(spawned.proc)
        if retried:
            _record_server_startup_failure(spawned.log_path)
            raise LocalServerStartupError(
                f"Local server port contention persists: port {port} is owned by "
                f"pid {foreign_owner} even after a free-port respawn. "
                f"Server log: {spawned.log_path}"
            )
        retried = True
        port = _find_free_local_port()


@dataclass(frozen=True)
class _SpawnedLocalServer:
    """A just-spawned detached server subprocess, before readiness.

    :param proc: The ``triune server`` subprocess handle.
    :param log_path: File capturing the child's stdout/stderr, e.g.
        ``Path("~/.triune/logs/server/server-ab12cd.log")``.
    :param base_url: Loopback URL the child was asked to bind, e.g.
        ``"http://127.0.0.1:6767"``.
    """

    proc: subprocess.Popen[bytes]
    log_path: Path
    base_url: str


def _await_doomed_child_exit(proc: subprocess.Popen[bytes]) -> None:
    """Wait for a bind-race-doomed server child to exit on its own.

    The loser of a port bind race reaches its EADDRINUSE death only AFTER
    boot-time DB migrations complete (uvicorn binds last). SIGTERMing it
    mid-migration leaves a half-migrated sqlite DB (DDL committed, alembic
    version not yet stamped) that breaks the free-port respawn's own
    migration with "table agents already exists". Letting the child run to
    its natural exit leaves a fully-migrated DB the respawn reuses cleanly.
    A terminate backstop (after :data:`_DOOMED_CHILD_EXIT_GRACE_S`) covers
    a child that somehow never exits.

    :param proc: The doomed server subprocess.
    """
    deadline = time.monotonic() + _DOOMED_CHILD_EXIT_GRACE_S
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            return
        time.sleep(_STOP_POLL_INTERVAL_S)
    _terminate_pid(proc.pid)


def _foreign_port_owner(port: int, own_pid: int) -> int | None:
    """Return the pid of a foreign process listening on *port*, if any.

    Best-effort via ``lsof`` (:func:`_pid_listening_on_port`): when ``lsof``
    is missing or reports nothing, ownership cannot be disproven and the
    caller proceeds, matching the pre-existing degraded behavior of
    :func:`stop_untracked_local_server`.

    :param port: Loopback TCP port the child was asked to bind, e.g. ``6767``.
    :param own_pid: Our spawned child's pid.
    :returns: The listening pid when it is NOT *own_pid*, else ``None``.
    """
    owner = _pid_listening_on_port(port)
    if owner is None or owner == own_pid:
        return None
    return owner


def _spawn_local_server(
    port: int, base_path: str, *, share_origin: str | None = None
) -> _SpawnedLocalServer:
    """Spawn the detached background server subprocess on *port*.

    Deliberately does NOT write the pidfile record: the caller
    (:func:`ensure_local_triune_server`) records the server only after it
    is healthy and provably owns its port, so concurrent discoverers never
    observe a record for a port this spawn may abandon.

    :param port: Loopback TCP port for the child to bind, e.g. ``6767``.
    :param base_path: Resolved base path from :func:`_resolve_effective_base_path`
        — explicitly injected rather than left to the child's inherited
        environment, since the invocation triggering this spawn (a crash
        recovery, a version-drift respawn, ...) may have no
        ``TRIUNE_WEB_BASE_PATH`` opinion of its own; without this, the
        child would boot at root while the sidecar record (stamped from the
        same resolution) claims the configured prefix.
    :returns: The spawned subprocess plus its log path and base URL; the
        caller awaits readiness via :func:`_wait_for_local_triune_server`.
    """
    source, single_user = managed_server_auth()
    config_path, _ = _managed_server_config()
    data_dir = _local_data_dir()
    data_dir.mkdir(parents=True, exist_ok=True)
    (data_dir / "artifacts").mkdir(exist_ok=True)
    db_path = data_dir / "chat.db"
    artifact_path = data_dir / "artifacts"
    # An explicit TRIUNE_DATABASE_URI wins over the per-data-dir sqlite
    # file (e.g. to point a worktree at its own Postgres). Defaults to the
    # isolated sqlite db under the runtime data dir.
    db_uri = os.environ.get("TRIUNE_DATABASE_URI") or f"sqlite:///{db_path}"
    if db_uri.startswith(("postgres://", "postgresql://")):
        # Canonicalize to the psycopg 3 dialect like the Docker entrypoint
        # does; an explicit +psycopg2 dialect is respected as user intent.
        # Imported lazily: db.utils pulls SQLAlchemy onto the CLI path.
        from triune.db.utils import normalize_database_url

        db_uri = normalize_database_url(db_uri)

    # Preserve the local runtime's provider credentials and privacy controls.
    #
    # Accounts mode: when the parent env selects accounts mode
    # (TRIUNE_AUTH_ENABLED=1 without OIDC config, or an explicit
    # TRIUNE_AUTH_PROVIDER=accounts), inject the per-spawn
    # cookie secret + base URL. Persisted via
    # load_or_generate_cookie_secret so daemon restarts don't
    # invalidate every existing browser session. From the user's
    # POV, `triune run` (no --server) in accounts mode gets
    # "browser auto-opens signed in + TUI auto-signed in" once
    # the spawned server's bootstrap fires.
    child_env = {
        **os.environ,
        "TRIUNE_LOCAL_SINGLE_USER": "1" if single_user else "0",
        "TRIUNE_WEB_BASE_PATH": base_path,
    }
    # Guided trust expires with Serve. Keep the operator's allowlist independent.
    if share_origin and single_user:
        child_env["TRIUNE_GUIDED_ORIGIN"] = share_origin
    else:
        child_env.pop("TRIUNE_GUIDED_ORIGIN", None)
    if source == "accounts":
        if "TRIUNE_ACCOUNTS_COOKIE_SECRET" not in os.environ:
            from triune.server.accounts_secret import (
                load_or_generate_cookie_secret,
            )

            child_env["TRIUNE_ACCOUNTS_COOKIE_SECRET"] = load_or_generate_cookie_secret(data_dir)
        # Always override BASE_URL — the parent's value (if any)
        # almost certainly points at a different port than the
        # freshly picked one.
        child_env["TRIUNE_ACCOUNTS_BASE_URL"] = f"http://127.0.0.1:{port}"

    log_path, log_fh = open_process_log_file("server", root=data_dir / "logs")
    child_env[PROCESS_LOG_FILE_ENV_VAR] = str(log_path)
    try:
        with child_logging_popen_kwargs(child_env) as logging_kwargs:
            proc: subprocess.Popen[bytes] = subprocess.Popen(
                [
                    sys.executable,
                    # Keep the selected installation, including editable installs,
                    # without adding the workspace to the startup import path.
                    "-P",
                    "-m",
                    "triune.cli",
                    "server",
                    "--host",
                    "127.0.0.1",
                    "--port",
                    str(port),
                    "--database-uri",
                    db_uri,
                    "--artifact-location",
                    str(artifact_path),
                    *(["--config", str(config_path)] if config_path is not None else []),
                ],
                env=child_env,
                stdout=log_fh,
                stderr=log_fh,
                **_proc.spawn_kwargs(),
                **logging_kwargs,
            )
    finally:
        log_fh.close()

    return _SpawnedLocalServer(proc=proc, log_path=log_path, base_url=f"http://127.0.0.1:{port}")


def _find_free_local_port() -> int:
    """Find a free loopback TCP port for the background local server.

    :returns: An available port number on ``127.0.0.1``.
    """
    import socket

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


# Deliberately uncommon: 8000 is the default for FastAPI/uvicorn (and many
# other dev servers), so it was frequently already taken and the local server
# kept landing on a random fallback port — breaking bookmarked URLs.
# Deployments such as Docker pin their own port (typically 8000,
# the platform convention) and do NOT read this constant.
_DEFAULT_LOCAL_PORT = 6767


def pick_local_port(preferred: int = _DEFAULT_LOCAL_PORT) -> int:
    """Return ``preferred`` if it's bindable on loopback, else a free port.

    The local server prefers a stable, predictable port (6767) so the
    URL is the same across ``triune server`` and daemon spawns —
    but falls back to a free port when 6767 is already taken (another
    app, a second OS user on a shared box). Reuse of an existing
    triune server happens via the pidfile (:func:`register_local_server`
    / :func:`local_server_url_if_healthy`), NOT by assuming the port, so
    the fallback never breaks discovery.

    :param preferred: The port to try first, e.g. ``6767``.
    :returns: ``preferred`` if free, otherwise an OS-assigned free port.
    """
    import socket

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        # SO_REUSEADDR mirrors what uvicorn sets when it binds.  Without
        # it, a fast server restart sees EADDRINUSE on macOS/BSD because
        # recently closed connections are still in TIME_WAIT even though
        # the listening socket is gone and uvicorn could successfully bind.
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            s.bind(("127.0.0.1", preferred))
        except OSError:
            return _find_free_local_port()
        return preferred


def _pid_listening_on_port(port: int, *, loopback_only: bool = False) -> int | None:
    """Return the PID listening on loopback *port*, via ``lsof``.

    Used to find an untracked local server (one whose pidfile was lost) so
    the off-switch can stop it. Cross-platform across macOS + Linux where
    ``lsof`` is present; returns ``None`` when ``lsof`` is missing, errors,
    or nothing is listening. Startup checks for contention on any interface.

    :param port: Loopback TCP port, e.g. ``6767``.
    :param loopback_only: Restrict shutdown lookup to the health probe address.
    :returns: The first listening PID, or ``None``.
    """
    address = "@127.0.0.1" if loopback_only else ""
    try:
        out = subprocess.run(
            ["lsof", f"-tiTCP{address}:{port}", "-sTCP:LISTEN"],
            capture_output=True,
            text=True,
            check=False,
            timeout=5.0,
        ).stdout
    except (FileNotFoundError, OSError, subprocess.SubprocessError):
        return None
    listener = None
    for line in out.split():
        with contextlib.suppress(ValueError):
            pid = int(line)
            if not loopback_only:
                return pid
            if listener is not None and pid != listener:
                raise click.ClickException(
                    f"Cannot verify a single listener on 127.0.0.1:{port}. No signal sent."
                )
            listener = pid
    return listener


def _local_server_health(base_url: str) -> dict[str, object]:
    """Return the loopback server's health facts for shutdown verification.

    Confirms a listener is actually a Triune server (``GET /health`` →
    200 with ``{"status": "ok"}``) before the off-switch stops it, so we
    never kill an unrelated process that happens to hold the port.

    :param base_url: Loopback URL, e.g. ``"http://127.0.0.1:6767"``.
    :returns: An object from a successful health response, or an empty object.
    """
    import httpx

    try:
        resp = httpx.get(f"{base_url}/health", timeout=2.0, trust_env=False)
    except httpx.HTTPError:
        return {}
    if resp.status_code != 200:
        return {}
    try:
        body = resp.json()
    except ValueError:
        return {}
    return body if isinstance(body, dict) and body.get("status") == "ok" else {}


def _installation_id(state_dir: Path | None = None) -> str | None:
    path = (state_dir or _LOCAL_SERVER_PID_PATH.parent) / "local_server.instance"
    try:
        value = path.read_text(encoding="utf-8").strip()
    except (OSError, UnicodeError):
        return None
    return value if re.fullmatch(r"[0-9a-f]{32}", value) else None


def initialize_local_server_identity() -> str | None:
    """Persist an installation identity without changing an existing server's stamp."""
    current = _installation_id()
    if current is not None:
        return current
    path = _LOCAL_SERVER_PID_PATH.with_suffix(".instance")
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=path.parent, mode="w", encoding="utf-8") as temporary:
            temporary.write(secrets.token_hex(16) + "\n")
            temporary.flush()
            with contextlib.suppress(FileExistsError):
                os.link(temporary.name, path)
    except OSError:
        _logger.debug("Could not persist local server identity", exc_info=True)
    return _installation_id()


def systemd_stop_hint(pid: int) -> str | None:
    """Return the owning systemd unit's stop command on Linux."""
    try:
        membership = Path(f"/proc/{pid}/cgroup").read_text(encoding="utf-8")
    except OSError:
        return None
    for line in membership.splitlines():
        parts = line.split(":", 2)[-1].split("/")
        unit = next(
            (part for part in reversed(parts) if re.fullmatch(r"[\w@.\\-]+\.service", part)),
            None,
        )
        if unit is None or unit.startswith("user@"):
            continue
        user_flag = " --user" if "user.slice" in parts else ""
        return f"systemctl{user_flag} stop {unit}"
    return None


def _report_systemd_server(pid: int) -> bool:
    hint = systemd_stop_hint(pid)
    if hint is None:
        return False
    click.echo(f"A server is managed by systemd (pid {pid}). Use {hint}.", err=True)
    return True


def _owns_loopback_listener(process: psutil.Process, port: int) -> bool:
    """Verify the candidate's own TCP socket when lsof cannot identify a listener."""
    connections = getattr(process, "net_connections", None)
    if connections is None:
        connections = process.connections  # psutil 5.9
    return any(
        conn.status == psutil.CONN_LISTEN
        and conn.laddr
        and conn.laddr.ip == "127.0.0.1"
        and conn.laddr.port == port
        for conn in connections(kind="tcp")
    )


def stop_untracked_local_server(
    port: int = _DEFAULT_LOCAL_PORT, *, recorded_pid: int | None = None
) -> int | None:
    """Verify and stop this installation's loopback server on *port*.

    Both stop commands check the registered port first, then sweep the
    default port for an orphan. Raise before clearing a matching registration
    if the listener's ownership cannot be verified.

    :param port: Canonical loopback port to sweep, e.g. ``6767``.
    :param recorded_pid: Require the same PID when stopping a tracked server.
    :returns: The PID stopped, or ``None`` if there was nothing to stop.
    :raises click.ClickException: A matching server could not be verified.
    """
    base_url = f"http://127.0.0.1:{port}"
    health = _local_server_health(base_url)
    if not health:
        return None
    expected = _installation_id()
    pid = health.get("pid")
    if expected is None or health.get("installation_id") != expected:
        listener = _pid_listening_on_port(port)
        if listener is not None:
            _report_systemd_server(listener)
        return None
    unverified = click.ClickException(
        f"Cannot verify the Triune server listening on 127.0.0.1:{port}. "
        "No signal sent. Check the listener and retry shutdown."
    )
    if type(pid) is not int or not 1 < pid <= 2**31 - 1:
        raise unverified
    if recorded_pid is not None and recorded_pid != pid:
        raise unverified
    try:
        # Pin the process before listener inspection. is_running and send_signal
        # check its creation time so a reused PID cannot inherit authorization.
        process = psutil.Process(pid)
        if process.pid != pid:
            raise unverified
        if hasattr(os, "getuid"):
            if process.uids().real != os.getuid():
                raise unverified
        elif process.username() != psutil.Process().username():
            raise unverified
        if _report_systemd_server(pid):
            return None
        listener = _pid_listening_on_port(port, loopback_only=True)
        if listener is None:
            if not _owns_loopback_listener(process, port):
                raise unverified
        elif listener != pid:
            raise unverified
        current = _local_server_health(base_url)
        if (
            current.get("installation_id") != expected
            or type(current.get("pid")) is not int
            or current["pid"] != pid
            or not process.is_running()
        ):
            raise unverified
    except (psutil.Error, OSError, AttributeError, NotImplementedError) as exc:
        raise unverified from exc
    _terminate_pid(pid, verified_process=process)
    return pid


def register_local_server(port: int) -> None:
    """Record THIS process as the canonical local server in the pidfile.

    Lets a foreground ``triune server`` advertise itself in the same
    ``local_server.pid`` the daemon reads, so ``triune run`` /
    ``connect`` reuse it instead of spawning a competitor.

    Stamps the config-signature sidecar alongside the pidfile (same writer
    as the daemon-spawn path). Without it, a foreground server presents no
    sig and reuse-matching in :func:`ensure_local_triune_server` always sees
    ``None != desired`` — silently stopping and respawning a perfectly good
    foreground server on the next ``connect`` / ``run``.

    :param port: The port this server bound, e.g. ``6767``.
    """
    _write_local_server_record(
        os.getpid(), port, server_config_signature(), _resolve_effective_base_path()
    )


def clear_local_server_record() -> None:
    """Remove the pidfile + sidecars if they still point at THIS process.

    Called on ``triune server`` shutdown so a clean exit doesn't
    leave a stale record. Guarded on the recorded pid matching ours so
    we never delete a daemon-spawned server's record. The pidfile, sig,
    base-path, and log-path sidecars are written together by
    :func:`_write_local_server_record`, so they must be cleared together
    too — leaving one behind would contradict its meaning ("state of the
    running server").
    """
    existing = _read_local_server_pid_file()
    if existing is not None and existing[0] == os.getpid():
        with contextlib.suppress(OSError):
            _LOCAL_SERVER_PID_PATH.unlink()
        with contextlib.suppress(OSError):
            _LOCAL_SERVER_SIG_PATH.unlink()
        with contextlib.suppress(OSError):
            _LOCAL_SERVER_BASE_PATH_PATH.unlink()
        with contextlib.suppress(OSError):
            _LOCAL_SERVER_LOG_REF_PATH.unlink()


def _wait_for_local_triune_server(
    base_url: str,
    proc: subprocess.Popen[bytes],
    log_path: Path,
    timeout: float = _LOCAL_SERVER_READY_TIMEOUT_SECONDS,
    boot_ceiling: float = _LOCAL_SERVER_BOOT_CEILING_SECONDS,
) -> None:
    """Poll the background local server's ``/health`` until ready.

    A server that outlives *timeout* with its process still alive is treated
    as a slow boot and adopted by waiting up to *boot_ceiling* total, instead
    of failing a server that is seconds from healthy. On final failure the
    spawned child is stopped before raising — a raise here must never leave a
    running server behind that nothing tracks anymore (the failure path
    clears the pidfile record).

    :param base_url: Loopback server URL, e.g. ``"http://127.0.0.1:8123"``.
    :param proc: The server subprocess; early exit is detected via
        ``proc.poll()`` so we fail fast instead of waiting the full timeout.
    :param log_path: Captured stdout/stderr log surfaced on failure so the
        underlying traceback (spec parse error, port clash, import failure)
        is visible.
    :param timeout: Seconds to wait before considering the boot slow.
    :param boot_ceiling: Cap on the total wait for a slow-but-alive boot.
    :raises click.ClickException: If the server exits or never answers.
    """
    import time

    import httpx

    deadline = time.monotonic() + timeout
    ceiling = time.monotonic() + max(timeout, boot_ceiling)
    slow_boot_logged = False
    while time.monotonic() < ceiling:
        if proc.poll() is not None:
            _raise_local_server_failed(base_url, log_path)
        if not slow_boot_logged and time.monotonic() >= deadline:
            slow_boot_logged = True
            _logger.info(
                "Local server (pid %d) not ready after %.0fs but still "
                "running — likely a slow boot; waiting up to %.0fs total",
                proc.pid,
                timeout,
                max(timeout, boot_ceiling),
            )
        try:
            resp = httpx.get(f"{base_url}/health", timeout=2.0, trust_env=False)
            if resp.status_code == 200:
                return
        except httpx.TransportError:
            # Catch the whole transport family, not just ConnectError: a
            # slow-starting server also surfaces ConnectTimeout / ReadTimeout
            # (both TransportError, not ConnectError), which are transient
            # "not ready yet" conditions we want to keep polling through
            # rather than crash on.
            pass
        time.sleep(0.2)
    # The child never became healthy: stop it before reporting failure so the
    # raise does not strand a running, untracked server. Popen-reap it too —
    # this process spawned it, so an unreaped kill would leave a zombie.
    if proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=_STOP_GRACE_S)
        except subprocess.TimeoutExpired:
            proc.kill()
            with contextlib.suppress(subprocess.TimeoutExpired):
                proc.wait(timeout=5.0)
    _raise_local_server_failed(base_url, log_path)


def _raise_local_server_failed(base_url: str, log_path: Path) -> None:
    """Raise a descriptive error for a failed background-server startup.

    Also records the failing log's path in a sidecar (see
    :func:`consume_failed_server_log_tail`): this function usually runs inside
    the *daemon*, whose exception never reaches the user's terminal — the
    sidecar is how the foreground CLI later finds the exact log of the spawn
    that just failed, rather than guessing by mtime.

    :param base_url: The loopback URL the server was meant to bind.
    :param log_path: Captured stdout/stderr log file.
    :raises LocalServerStartupError: Always.
    """
    tail = _read_log_tail(log_path)
    _record_server_startup_failure(log_path)
    # A failed spawn leaves a misleading pidfile; clear it (and its sidecars)
    # so the next invocation does not try to reuse a dead entry.
    with contextlib.suppress(OSError):
        _LOCAL_SERVER_PID_PATH.unlink()
    with contextlib.suppress(OSError):
        _LOCAL_SERVER_SIG_PATH.unlink()
    with contextlib.suppress(OSError):
        _LOCAL_SERVER_BASE_PATH_PATH.unlink()
    raise LocalServerStartupError(
        f"Background local server failed to start ({base_url}).\n"
        f"  Server log: {log_path}\n"
        f"\n  Last 50 lines:\n{tail}"
    )


# Max age (seconds) for a failure record's log: the failing spawn happened
# within this CLI invocation's discovery window, so older ones are stale.
_SERVER_LOG_FRESHNESS_S = 300.0

# Tail reads take the last block only — server logs can be hundreds of MB.
_TAIL_MAX_BYTES = 65536


def _server_failure_record_path() -> Path:
    """Return the sidecar path recording the last failed server spawn's log.

    Counterpart to ``_LOCAL_SERVER_LOG_REF_PATH`` (which records a *running*
    server's log): that sidecar is only written once a spawn is healthy, so a
    failed spawn's log path would otherwise be known solely to the daemon
    that just died.
    """
    return _local_data_dir() / "local_server_failed.logpath"


def _record_server_startup_failure(log_path: Path) -> None:
    """Best-effort: persist which server log the failing spawn wrote.

    Two lines: the log path and this process's PID. The PID is what lets
    :func:`consume_failed_server_log_tail` attribute the record to the exact
    daemon attempt the reading CLI was waiting on — the writer is the daemon
    (or a foreground ``ensure_local_triune_server`` caller), so a record
    from any other attempt fails the match and is dropped, never displayed.

    :param log_path: The failed spawn's captured stdout/stderr log.
    """
    with contextlib.suppress(OSError):
        _atomic_write(_server_failure_record_path(), f"{log_path}\n{os.getpid()}\n")


def _read_log_tail(log_path: Path, max_lines: int = 50) -> str:
    """Return the sanitized last *max_lines* lines of *log_path*.

    Reads at most :data:`_TAIL_MAX_BYTES` from the end of the file (never the
    whole log), strips terminal escape/control sequences, and redacts
    secret-shaped substrings — including URL userinfo such as
    ``postgresql+psycopg://user:password@host`` from a migration error's
    copy-pasteable command — because this text is displayed on terminals and
    routinely ends up pasted into bug reports.

    When the byte window starts mid-file, the chopped first line is discarded
    rather than surfaced: a fragment whose ``scheme://`` prefix fell outside
    the window would evade the URL-userinfo redaction and could leak
    ``user:password@host``.

    :param log_path: Log file to tail.
    :param max_lines: How many trailing lines to keep, e.g. ``50``.
    :returns: The sanitized tail, or a short placeholder when the file is
        empty/unreadable (never raises).
    """
    from triune.cli_diagnostics import redact_secrets

    try:
        raw = read_raw_log_tail(log_path, max_bytes=_TAIL_MAX_BYTES)
    except OSError as exc:
        return f"(could not read log file: {exc})"
    if raw is None:
        return "(log tail suppressed: last line exceeds the tail read window)"
    lines = raw.splitlines()
    if not lines:
        return "(empty log file)"
    return redact_secrets("\n".join(lines[-max_lines:]))


def consume_failed_server_log_tail(
    daemon_pid: int | None, max_lines: int = 50
) -> tuple[Path, str] | None:
    """Return (and clear) the failed server spawn's log tail, if attributable.

    In the daemon-owned startup path the server crashes in a subprocess of
    the daemon, so the CLI process never held the failing log's path — but
    the daemon recorded it (with its own PID) via
    :func:`_record_server_startup_failure` just before dying. The record is
    surfaced only when it is *attributable to the attempt the caller was
    waiting on*: the recorded PID must equal *daemon_pid*, and the log's own
    mtime must fall within :data:`_SERVER_LOG_FRESHNESS_S`. Freshness alone
    is not correlation — a record from an earlier failure or a concurrent
    foreground ``triune server`` must never be presented as this attempt's
    cause. The record is consumed on read regardless of match, so it can
    never resurface later.

    :param daemon_pid: PID of the daemon this CLI attempt was waiting on,
        or ``None`` when unknown — then nothing can be attributed and the
        result is always ``None``.
    :param max_lines: How many trailing lines to return, e.g. ``50``.
    :returns: ``(log_path, sanitized_tail)``, or ``None`` when there is no
        attributable fresh record (never raises).
    """
    record_path = _server_failure_record_path()
    try:
        lines = record_path.read_text().splitlines()
    except OSError:
        return None
    with contextlib.suppress(OSError):
        record_path.unlink()
    if daemon_pid is None or len(lines) < 2:
        return None
    try:
        recorded_pid = int(lines[1].strip())
    except ValueError:
        return None
    if recorded_pid != daemon_pid or not lines[0].strip():
        return None
    log_path = Path(lines[0].strip())
    try:
        mtime = log_path.stat().st_mtime
    except OSError:
        return None
    if time.time() - mtime > _SERVER_LOG_FRESHNESS_S:
        return None
    return log_path, _read_log_tail(log_path, max_lines)
