# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Keep a foreground Serve route tied to one local host and server."""

from __future__ import annotations

import hashlib
import json
import logging
import multiprocessing
import os
import re
import select
import signal
import socket
import subprocess
import tempfile
import threading
import time
from collections.abc import Callable, Iterator
from concurrent.futures import Future
from contextlib import contextmanager, suppress
from dataclasses import dataclass
from html.parser import HTMLParser
from multiprocessing.connection import Connection
from os import fstat
from pathlib import Path

import httpx
from websockets.exceptions import WebSocketException
from websockets.sync.client import connect
from websockets.typing import Origin

from triune.host import local_server
from triune.host.tailscale_serve import ServeError, ServePlan, route_matches, start_share

try:
    import fcntl
except ImportError:  # Windows has no flock.
    fcntl = None  # type: ignore[assignment]

_logger = logging.getLogger(__name__)
# Serve may spend a minute negotiating the first certificate on the TLS handshake.
_READY_SECONDS = 90.0
_CONFIRM_SECONDS = 1.0
_CLI_READY_SECONDS = _READY_SECONDS + _CONFIRM_SECONDS + 2
_ROUTE_SECONDS = 15.0
_RETRY_SECONDS = 0.25
_MONITOR_SECONDS = 1.0
_ROUTE_RECHECK_SECONDS = 5.0
_POLL_SECONDS = 0.05
_LOCAL_ERROR = "Cannot confirm the original local Triune server. Check triune host status."
_ROUTE_ERROR = "Cannot verify the Triune route. Check Tailscale Serve status and HTTPS access."
_WEB_ERROR = "Cannot verify the personal Triune web app. Check the web build or use SSH."
_Workspace = tuple[bytes, str, bytes]


def _matches(health: dict[str, object], owner: tuple[int, str]) -> bool:
    pid = health.get("pid")
    return (
        health.get("status") == "ok"
        and type(pid) is int
        and (pid, health.get("installation_id")) == owner
    )


def _owner(target: str) -> tuple[int, str]:
    record = local_server._read_local_server_pid_file()
    installation = local_server._installation_id()
    if not record or not installation:
        raise ServeError(_LOCAL_ERROR)
    pid, port = record
    if (
        not 1 < pid <= 2**31 - 1
        or not 1 <= port <= 65535
        or target != f"http://127.0.0.1:{port}"
        or not local_server._pid_alive(pid)
        or not _matches(local_server._local_server_health(target), (pid, installation))
    ):
        raise ServeError(_LOCAL_ERROR)
    return pid, installation


class _Entry(HTMLParser):
    script: str | None = None

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        attributes = dict(attrs)
        if tag == "script" and attributes.get("type") == "module":
            src = attributes.get("src")
            if src and re.fullmatch(r"\.?/assets/[\w.-]+\.js", src):
                self.script = src.removeprefix(".")


def _get(url: str, *, connect_timeout: float = 3) -> httpx.Response:
    response = httpx.get(
        url,
        trust_env=False,
        follow_redirects=False,
        timeout=httpx.Timeout(4, connect=connect_timeout),
    )
    if response.status_code != 200:
        raise ServeError(_WEB_ERROR)
    return response


def _workspace(origin: str) -> _Workspace:
    """Compare the actual shell and a bounded sample of its built entry module."""
    info = _get(origin + "/v1/info").json()
    if not isinstance(info, dict) or info.get("single_user") is not True:
        raise ServeError(_WEB_ERROR)
    page = _get(origin + "/")
    if page.headers.get("content-type", "").partition(";")[0] != "text/html":
        raise ServeError(_WEB_ERROR)
    entry = _Entry()
    entry.feed(page.text)
    if not entry.script:
        raise ServeError(_WEB_ERROR)
    with httpx.stream(
        "GET",
        origin + entry.script,
        headers={"Range": "bytes=0-4095", "Accept-Encoding": "identity"},
        trust_env=False,
        follow_redirects=False,
        timeout=4,
    ) as asset:
        mime = asset.headers.get("content-type", "").partition(";")[0]
        if asset.status_code != 206 or mime not in {"text/javascript", "application/javascript"}:
            raise ServeError(_WEB_ERROR)
        sample = next(asset.iter_bytes(4096), b"")
        content_range = asset.headers.get("content-range", "")
        if not sample.strip() or not content_range.startswith(f"bytes 0-{len(sample) - 1}/"):
            raise ServeError(_WEB_ERROR)
        return page.content, content_range, sample


def _verify_browser(plan: ServePlan, local: _Workspace, owner: tuple[int, str]) -> None:
    health = _get(plan.origin + "/health", connect_timeout=65).json()
    if not isinstance(health, dict) or not _matches(health, owner):
        raise ServeError(_ROUTE_ERROR)
    if local != _workspace(plan.origin):
        raise ServeError(_WEB_ERROR)
    # The server announces capabilities before any watch or session subscription.
    with connect(
        "wss://" + plan.origin.removeprefix("https://") + "/v1/sessions/updates",
        origin=Origin(plan.origin),
        open_timeout=4,
        close_timeout=1,
        max_size=16384,
    ) as connection:
        frame = json.loads(connection.recv(timeout=4))
        if not isinstance(frame, dict) or frame.get("type") != "capabilities":
            raise ServeError(_WEB_ERROR)


def _probe[T](check: Callable[[], T]) -> Future[T]:
    # DNS and subprocess calls can outlast the lease. Never block child cleanup on them.
    result: Future[T] = Future()

    def run() -> None:
        try:
            result.set_result(check())
        except ServeError as exc:
            result.set_exception(exc)
        except (OSError, ValueError, RuntimeError, httpx.HTTPError, WebSocketException):
            result.set_exception(ServeError(_ROUTE_ERROR))
        except BaseException as exc:  # noqa: BLE001 — relay worker failures to the supervisor
            result.set_exception(exc)

    threading.Thread(target=run, name="serve-probe", daemon=True).start()
    return result


def _identity(plan: ServePlan, target: str, owner: tuple[int, str]) -> bytes:
    # Bind the one-shot invitation to the exact approval without storing node or server IDs.
    data = json.dumps([plan.hostname, plan.port, plan.node_id, target, owner])
    return hashlib.sha256(data.encode()).hexdigest().encode()


def _remaining(deadline: float) -> float:
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise ServeError(_ROUTE_ERROR)
    return remaining


def _receipt(owner: tuple[int, str]) -> Path:
    return local_server.serve_receipt_path(owner[0])


def _release(path: Path, inode: int) -> None:
    try:
        if path.stat().st_ino == inode:
            path.unlink()
    except FileNotFoundError:
        return
    except OSError:
        _logger.warning("Could not remove the Tailscale readiness file.")


def verify_share(plan: ServePlan, target: str) -> str:
    """Confirm one supervisor's proof. Closing the socket cancels an unfinished launch."""
    if not hasattr(socket, "AF_UNIX"):
        raise ServeError(_ROUTE_ERROR)
    deadline = time.monotonic() + _CLI_READY_SECONDS
    try:
        owner = _owner(target)
        path = _receipt(owner)
        with path.open("rb", buffering=0) as receipt, socket.socket(socket.AF_UNIX) as client:
            inode = fstat(receipt.fileno()).st_ino
            while path.stat().st_ino == inode:
                invitation = receipt.read()
                if invitation:
                    break
                time.sleep(min(_POLL_SECONDS, _remaining(deadline)))
            else:
                raise ServeError(_ROUTE_ERROR)
            identity, _, address = invitation.partition(b" ")
            if identity != _identity(plan, target, owner) or not address:
                raise ServeError(_ROUTE_ERROR)
            client.settimeout(_remaining(deadline))
            client.connect(os.fsdecode(address))
            client.sendall(b"?")
            client.settimeout(_remaining(deadline))
            reply = client.recv(1)
            if reply == b"W":
                raise ServeError(_WEB_ERROR)
            if reply == b"L":
                raise ServeError(_LOCAL_ERROR)
            if reply != b"R" or path.stat().st_ino != inode:
                raise ServeError(_ROUTE_ERROR)
            client.settimeout(_remaining(deadline))
            client.sendall(b"1")
            client.settimeout(_ROUTE_SECONDS + 1)
            if client.recv(1) != b"1":
                raise ServeError(_ROUTE_ERROR)
            receipt.seek(0)
            if receipt.read(3) != b"R1" or path.stat().st_ino != inode:
                raise ServeError(_ROUTE_ERROR)
            return plan.origin
    except (OSError, ValueError, RuntimeError):
        raise ServeError(_ROUTE_ERROR) from None


def _stop(child: subprocess.Popen[bytes]) -> None:
    if child.poll() is not None:
        return
    with suppress(ProcessLookupError):
        child.terminate()
    try:
        child.wait(timeout=1)
    except subprocess.TimeoutExpired:
        with suppress(ProcessLookupError):
            child.kill()
        child.wait(timeout=1)


@dataclass
class _Lease:
    stopped: Callable[[float], bool]
    client: socket.socket
    plan: ServePlan
    target: str
    owner: tuple[int, str]
    deadline: float
    inode: int
    child: subprocess.Popen[bytes] | None = None
    confirmed: bool = False

    def cancelled(self) -> bool:
        if self.stopped(0) or _receipt(self.owner).stat().st_ino != self.inode:
            return True
        # Outside the explicit handshake any input, including EOF after a CLI crash, cancels.
        return not self.confirmed and (
            time.monotonic() >= self.deadline or bool(select.select([self.client], [], [], 0)[0])
        )

    def require_owner(self) -> None:
        if _owner(self.target) != self.owner:
            raise ServeError(_LOCAL_ERROR)

    def before_spawn(self) -> bool:
        if self.cancelled():
            return True
        self.require_owner()
        return self.cancelled()

    def active(self) -> None:
        if self.cancelled() or (self.child is not None and self.child.poll() is not None):
            raise ServeError(_ROUTE_ERROR)

    def wait[T](self, check: Callable[[], T], until: float) -> T:
        self.active()
        probe = _probe(check)
        while not probe.done():
            self.stopped(min(_POLL_SECONDS, _remaining(until)))
            self.active()
        self.active()
        _remaining(until)
        return probe.result()

    def matches(self) -> bool:
        self.require_owner()
        return route_matches(self.plan, self.target)

    def require_route(self) -> None:
        if not self.wait(self.matches, time.monotonic() + _ROUTE_SECONDS):
            raise ServeError(_ROUTE_ERROR)

    def launch(self) -> None:
        self.wait(self.require_owner, self.deadline)
        local = self.wait(lambda: _workspace(self.target), self.deadline)
        if self.before_spawn():
            raise ServeError(_ROUTE_ERROR)
        self.child = start_share(self.plan, self.target, cancelled=self.before_spawn)

        # Allow registration lag only until the approved private route first appears.
        route_deadline = min(self.deadline, time.monotonic() + _ROUTE_SECONDS)
        while not self.wait(self.matches, route_deadline):
            self.stopped(min(_RETRY_SECONDS, _remaining(route_deadline)))

        browser = _probe(lambda: _verify_browser(self.plan, local, self.owner))
        next_check = time.monotonic() + _MONITOR_SECONDS
        while not browser.done():
            self.active()
            if time.monotonic() >= next_check:
                self.require_route()
                next_check = time.monotonic() + _MONITOR_SECONDS
            self.stopped(_POLL_SECONDS)
        browser.result()
        self.require_route()

    def confirm(self) -> None:
        # A proof completed on time earns a separate bounded acknowledgement window.
        self.client.settimeout(_CONFIRM_SECONDS)
        self.client.sendall(b"R")
        if self.client.recv(1) != b"1":
            raise ServeError(_ROUTE_ERROR)
        self.deadline = time.monotonic() + _ROUTE_SECONDS
        self.require_route()
        with _receipt(self.owner).open("r+b", buffering=0) as receipt:
            if fstat(receipt.fileno()).st_ino != self.inode:
                raise ServeError(_ROUTE_ERROR)
            receipt.write(b"R1")
            receipt.truncate()
        self.active()
        self.client.sendall(b"1")
        self.confirmed = True

    def monitor(self) -> None:
        # A slow pair of status commands must not delay local owner or host-loss detection.
        done = threading.Event()
        owner_deadline = time.monotonic() + _MONITOR_SECONDS + _ROUTE_SECONDS
        route_deadline = time.monotonic() + _ROUTE_RECHECK_SECONDS + _ROUTE_SECONDS

        def watch_owner() -> None:
            nonlocal owner_deadline
            while not done.wait(_MONITOR_SECONDS):
                self.require_owner()
                owner_deadline = time.monotonic() + _MONITOR_SECONDS + _ROUTE_SECONDS

        def watch_route() -> None:
            nonlocal route_deadline
            while not done.wait(_ROUTE_RECHECK_SECONDS):
                if not route_matches(self.plan, self.target):
                    raise ServeError(_ROUTE_ERROR)
                route_deadline = time.monotonic() + _ROUTE_RECHECK_SECONDS + _ROUTE_SECONDS

        try:
            owner = _probe(watch_owner)
            route = _probe(watch_route)
            while not self.stopped(_RETRY_SECONDS):
                self.active()
                if time.monotonic() >= owner_deadline:
                    raise ServeError(_LOCAL_ERROR)
                if time.monotonic() >= route_deadline:
                    raise ServeError(_ROUTE_ERROR)
                if owner.done():
                    owner.result()
                if route.done():
                    route.result()
        finally:
            done.set()


def _supervise(
    host: Connection,
    plan: ServePlan,
    target: str,
    owner: tuple[int, str],
    deadline: float,
    inode: int,
) -> None:
    """Own only the foreground child. Host exit closes the pipe even on SIGKILL."""
    path = _receipt(owner)
    lease = None
    stopping = False

    def request_stop(_signum: int, _frame: object) -> None:
        # Never raise between Popen and assignment of our child handle.
        nonlocal stopping
        stopping = True

    def stopped(timeout: float) -> bool:
        return stopping or host.poll(timeout)

    try:
        if os.name == "posix":
            os.setsid()
            signal.signal(signal.SIGTERM, request_stop)
            signal.signal(signal.SIGHUP, request_stop)
        # Leave room for the private directory name and socket under macOS sun_path.
        parent = tempfile.gettempdir()
        if len(os.fsencode(parent)) > 70:
            parent = "/tmp"
        if fcntl is None:
            raise ServeError(_ROUTE_ERROR)
        with path.open("r+b", buffering=0) as receipt:
            if fstat(receipt.fileno()).st_ino != inode:
                return
            # The server trusts the guided origin only while this lock is held.
            # Closing the descriptor or killing the supervisor revokes that trust.
            fcntl.flock(receipt, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with (
                tempfile.TemporaryDirectory(prefix="triune-serve-", dir=parent) as directory,
                socket.socket(socket.AF_UNIX) as listener,
            ):
                address = str(Path(directory) / "verify")
                listener.bind(address)
                listener.listen(1)
                receipt.write(_identity(plan, target, owner) + b" " + os.fsencode(address))
                while not stopped(0) and path.stat().st_ino == inode:
                    listener.settimeout(min(_RETRY_SECONDS, _remaining(deadline)))
                    try:
                        client, _ = listener.accept()
                        break
                    except TimeoutError:
                        continue
                else:
                    return
            with client:
                client.settimeout(min(_CONFIRM_SECONDS, _remaining(deadline)))
                if client.recv(1) != b"?":
                    return
                lease = _Lease(stopped, client, plan, target, owner, deadline, inode)
                try:
                    lease.launch()
                    lease.confirm()
                except ServeError as exc:
                    with suppress(OSError):
                        client.sendall({_WEB_ERROR: b"W", _LOCAL_ERROR: b"L"}.get(str(exc), b"0"))
                    raise
            lease.monitor()
    except ServeError as exc:
        _logger.warning("Tailscale sharing unavailable. %s", exc)
    except (OSError, ValueError, RuntimeError, httpx.HTTPError, subprocess.SubprocessError):
        _logger.warning("Tailscale sharing failed. Check Tailscale Serve status.")
    finally:
        try:
            if lease is not None and lease.child is not None:
                _stop(lease.child)
        except (OSError, subprocess.SubprocessError):
            _logger.warning("Cannot confirm shutdown. Check Tailscale Serve status.")
        else:
            _release(path, inode)


@contextmanager
def serve_for_host(plan: ServePlan, target: str) -> Iterator[None]:
    """Run the host locally even if the optional share cannot be started."""
    # The host re-raises stop signals without unwinding Python context managers.
    # Spawn a separate owner so the host never needs to replace its signal hooks.
    try:
        owner = _owner(target)
        if fcntl is None or not hasattr(socket, "AF_UNIX"):
            raise ServeError(_ROUTE_ERROR)
        context = multiprocessing.get_context("spawn")
        reader, writer = context.Pipe(duplex=False)
    except (ServeError, OSError, ValueError):
        _logger.warning("Keeping Triune local. %s", _LOCAL_ERROR)
        yield
        return

    with writer:
        with reader:
            path = _receipt(owner)
            inode = None
            try:
                local_server._atomic_write(path, "")
                inode = path.stat().st_ino
                guard = context.Process(
                    target=_supervise,
                    args=(reader, plan, target, owner, time.monotonic() + _READY_SECONDS, inode),
                )
                guard.start()
            except (OSError, RuntimeError, ValueError):
                if inode is not None:
                    _release(path, inode)
                _logger.warning("Keeping Triune local. Could not start Tailscale supervision.")
                yield
                return
        try:
            yield
        finally:
            writer.close()
            guard.join(timeout=5)
