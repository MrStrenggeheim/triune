# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Exercise the host lease with private local IPC and mocked network transports."""

from __future__ import annotations

import multiprocessing
import os
import signal
import socket
import subprocess
import sys
import threading
import time
from contextlib import nullcontext
from multiprocessing.connection import Connection
from pathlib import Path
from unittest.mock import MagicMock, Mock, call

import httpx
import pytest

from tests._helpers.polling import poll_until
from triune.host import local_server
from triune.host import tailscale_session as session
from triune.host.tailscale_serve import ServeError, ServePlan

PLAN = ServePlan("work.example.ts.net", 8443, "node")
TARGET = "http://127.0.0.1:39147"
HEALTH = {"status": "ok", "pid": 7351, "installation_id": "a" * 32}
SCRIPT = "/assets/index-ABCD_123.js"
HTML = f'<script type="module" crossorigin src="{SCRIPT}"></script><div id="root"></div>'


def _asset(content: bytes = b"startApp();") -> httpx.Response:
    return httpx.Response(
        206,
        headers={"content-type": "text/javascript", "content-range": "bytes 0-10/11"},
        content=content,
    )


@pytest.fixture
def share(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> MagicMock:
    fake = MagicMock()
    fake.record.return_value = (7351, 39147)
    fake.installation.return_value = HEALTH["installation_id"]
    fake.alive.return_value = True
    fake.health.return_value = httpx.Response(200, json=HEALTH)
    fake.responses = {
        origin + path: response
        for origin in (TARGET, PLAN.origin, f"https://{PLAN.hostname}")
        for path, response in (
            ("/v1/info", httpx.Response(200, json={"single_user": True})),
            ("/", httpx.Response(200, html=HTML)),
            (SCRIPT, _asset()),
        )
    }

    def get(url: str, **kwargs: object) -> httpx.Response:
        return fake.health(url) if url.endswith("/health") else fake.responses[url]

    fake.get.side_effect = get
    fake.stream.side_effect = lambda method, url, **kwargs: nullcontext(fake.responses[url])
    fake.connect.return_value.__enter__.return_value = fake.socket
    fake.socket.recv.return_value = '{"type":"capabilities","transcript_stream":1}'
    fake.matches.return_value = True
    fake.start.return_value = fake.child
    fake.child.poll.return_value = None
    fake.stopped = threading.Event()
    fake.child.wait.side_effect = lambda **kwargs: fake.stopped.set()
    monkeypatch.setattr(local_server, "_LOCAL_SERVER_PID_PATH", tmp_path / "local_server.pid")
    fake.receipt = tmp_path / "local_server.7351.serve"
    monkeypatch.setattr(local_server, "_read_local_server_pid_file", fake.record)
    monkeypatch.setattr(local_server, "_installation_id", fake.installation)
    monkeypatch.setattr(local_server, "_pid_alive", fake.alive)
    monkeypatch.setattr(httpx, "get", fake.get)
    monkeypatch.setattr(httpx, "stream", fake.stream)
    monkeypatch.setattr(session, "connect", fake.connect)
    monkeypatch.setattr(session, "route_matches", fake.matches)
    monkeypatch.setattr(session, "start_share", fake.start)

    # Emulate spawn with a thread and the host's pipe EOF with an event.
    fake.eof = threading.Event()
    fake.reader.poll.side_effect = lambda timeout=0: fake.eof.wait(timeout)
    fake.writer.close.side_effect = fake.eof.set
    fake.context.Pipe.return_value = (fake.reader, fake.writer)
    fake.context.Process.side_effect = threading.Thread
    monkeypatch.setattr(
        session, "multiprocessing", Mock(get_context=Mock(return_value=fake.context))
    )
    monkeypatch.setattr(session, "os", Mock(wraps=os))
    monkeypatch.setattr(session, "_POLL_SECONDS", 0.002)
    monkeypatch.setattr(session, "_RETRY_SECONDS", 0.005)
    monkeypatch.setattr(session, "_MONITOR_SECONDS", 0.01)
    monkeypatch.setattr(session, "_ROUTE_RECHECK_SECONDS", 0.05)
    monkeypatch.setattr(session, "_CLI_READY_SECONDS", 2)
    return fake


@pytest.mark.parametrize("port", [443, 8443])
def test_verified_workspace_after_delayed_route(
    share: MagicMock, monkeypatch: pytest.MonkeyPatch, port: int
) -> None:
    plan = ServePlan(PLAN.hostname, port, PLAN.node_id)
    monkeypatch.setenv("HTTPS_PROXY", "http://user:private@proxy.invalid")
    monkeypatch.setenv("TRIUNE_TOKEN", "private")
    share.matches.side_effect = lambda *_: share.matches.call_count > 1
    with session.serve_for_host(plan, TARGET):
        assert session.verify_share(plan, TARGET) == plan.origin
        assert share.receipt.read_bytes() == b"R1"
        with pytest.raises(ServeError):
            session.verify_share(plan, TARGET)
        assert share.receipt.read_bytes() == b"R1"
    assert share.matches.call_args_list[:3] == [call(plan, TARGET)] * 3
    assert share.health.call_args_list.count(call(plan.origin + "/health")) == 1
    assert share.health.call_args_list[-1] == call(TARGET + "/health")
    tls = next(c for c in share.get.call_args_list if c.args == (plan.origin + "/health",))
    assert tls.kwargs["timeout"].connect >= 60
    for _, kwargs in share.get.call_args_list + share.stream.call_args_list:
        assert kwargs["trust_env"] is False
        assert not kwargs.get("follow_redirects")
        assert not kwargs.keys() & {"auth", "cookies", "proxy"}
        assert set(kwargs.get("headers", {})) <= {"Range", "Accept-Encoding"}
    assert [args[1] for args, _ in share.stream.call_args_list] == [
        TARGET + SCRIPT,
        plan.origin + SCRIPT,
    ]
    assert share.stream.call_args.kwargs["headers"]["Range"] == "bytes=0-4095"
    ws = plan.origin.replace("https:", "wss:") + "/v1/sessions/updates"
    assert share.connect.call_args.args == (ws,)
    assert share.connect.call_args.kwargs["origin"] == plan.origin
    assert "additional_headers" not in share.connect.call_args.kwargs
    share.socket.recv.assert_called_once()
    share.socket.send.assert_not_called()
    assert not share.receipt.exists()


def test_websocket_does_not_use_environment_proxies(
    share: MagicMock, monkeypatch: pytest.MonkeyPatch
) -> None:
    from websockets.sync.client import connect

    for scheme in ("HTTPS", "WSS", "ALL"):
        monkeypatch.setenv(scheme + "_PROXY", "http://user:private@proxy.invalid")
    open_socket = Mock(side_effect=OSError("no network"))
    monkeypatch.setattr(socket, "create_connection", open_socket)
    monkeypatch.setattr(session, "connect", connect)
    with session.serve_for_host(PLAN, TARGET):
        with pytest.raises(ServeError):
            session.verify_share(PLAN, TARGET)
        assert share.stopped.wait(1)
    open_socket.assert_called_once()
    assert open_socket.call_args.args == ((PLAN.hostname, PLAN.port),)


def test_long_temporary_path_uses_private_short_socket(
    share: MagicMock, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    long_dir = tmp_path / ("t" * 100)
    long_dir.mkdir()
    monkeypatch.setattr(session.tempfile, "tempdir", str(long_dir))
    with session.serve_for_host(PLAN, TARGET):
        poll_until(lambda: share.receipt.stat().st_size, timeout_s=1, interval_s=0.005)
        _, address = share.receipt.read_bytes().split(b" ", 1)
        private_dir = Path(os.fsdecode(address)).parent
        assert private_dir.parent == Path("/tmp")
        assert private_dir.stat().st_mode & 0o077 == 0
        assert session.verify_share(PLAN, TARGET) == PLAN.origin
        assert not private_dir.exists()


async def test_built_workspace_entry_and_served_range(
    share: MagicMock, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import anyio.to_thread

    from triune.server.app import _SPAStaticFiles

    # Keep Starlette's file operations on this test loop in socket-free sandboxes.
    async def inline(function, *args, **kwargs):
        return function(*args)

    monkeypatch.setattr(anyio.to_thread, "run_sync", inline)

    dist = os.environ.get("TRIUNE_WEB_UI_DIST")
    root = Path(dist) if dist else tmp_path
    if not dist:
        (root / "assets").mkdir()
        (root / "index.html").write_text(HTML.replace(SCRIPT, "." + SCRIPT))
        (root / SCRIPT.lstrip("/")).write_bytes(b"startApp();" * 1000)
    raw = (root / "index.html").read_text()
    entry = session._Entry()
    entry.feed(raw)
    assert entry.script and entry.script.startswith("/assets/")
    app = _SPAStaticFiles(directory=root, html=True)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url=TARGET, trust_env=False
    ) as client:
        shell = await client.get("/")
        assert entry.script in shell.text
        assert shell.content == (await client.get("/")).content
        asset = await client.get(entry.script, headers={"Range": "bytes=0-4095"})
        assert asset.status_code == 206 and len(asset.content) == 4096
    for origin in (TARGET, PLAN.origin):
        share.responses[origin + "/"] = shell
        share.responses[origin + entry.script] = asset
    with session.serve_for_host(PLAN, TARGET):
        assert session.verify_share(PLAN, TARGET) == PLAN.origin
    share.responses[TARGET + "/"] = httpx.Response(200, html=raw)
    assert session._workspace(TARGET)[2] == asset.content


def test_replaced_receipt_belongs_to_another_launch(share: MagicMock) -> None:
    def replace(*args: object, **kwargs: object) -> Mock:
        local_server._atomic_write(share.receipt, "other")
        return share.child

    share.start.side_effect = replace
    with session.serve_for_host(PLAN, TARGET):
        with pytest.raises(ServeError):
            session.verify_share(PLAN, TARGET)
        assert share.stopped.wait(1)
    assert share.receipt.read_text() == "other"


@pytest.mark.parametrize(
    "response",
    [
        httpx.Response(302, headers={"location": "https://private.invalid"}, json=HEALTH),
        httpx.Response(200, json={**HEALTH, "pid": 7352}),
        httpx.Response(200, json={**HEALTH, "installation_id": "private"}),
        httpx.Response(200, json={**HEALTH, "status": "error"}),
        httpx.Response(200, text="private"),
        httpx.ConnectError("private"),
    ],
)
def test_unverified_https_is_safe_and_bounded(
    share: MagicMock, response: httpx.Response | Exception, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(session, "_CLI_READY_SECONDS", 1)

    def get(url: str, **kwargs: object) -> httpx.Response:
        if url == TARGET + "/health":
            return httpx.Response(200, json=HEALTH)
        if isinstance(response, Exception):
            raise response
        return response

    share.health.side_effect = get
    with session.serve_for_host(PLAN, TARGET):
        with pytest.raises(ServeError, match="Check") as error:
            session.verify_share(PLAN, TARGET)
        assert share.stopped.wait(1)
    assert "private" not in str(error.value)
    assert call(PLAN.origin + "/health") in share.health.call_args_list


@pytest.mark.parametrize(
    ("path", "response"),
    [
        ("/v1/info", httpx.Response(404)),
        ("/v1/info", httpx.Response(200, json={"single_user": 1})),
        ("/v1/info", httpx.Response(200, json={"single_user": False})),
        ("/", httpx.Response(200, html="")),
        ("/", httpx.Response(200, html=HTML + "private")),
        ("/", httpx.Response(200, html=HTML.replace(SCRIPT, "//private.invalid/app.js"))),
        (SCRIPT, httpx.Response(404)),
        (SCRIPT, httpx.Response(200, html=HTML)),
        (SCRIPT, _asset(b"")),
        (SCRIPT, _asset(b"otherApp();")),
    ],
)
def test_health_alone_cannot_keep_a_broken_workspace_shared(
    share: MagicMock, path: str, response: httpx.Response
) -> None:
    share.responses[PLAN.origin + path] = response
    with session.serve_for_host(PLAN, TARGET):
        with pytest.raises(ServeError, match="web app"):
            session.verify_share(PLAN, TARGET)
        assert share.stopped.wait(1)
    share.child.terminate.assert_called_once_with()
    share.connect.assert_not_called()
    assert share.stream.call_count <= 2


@pytest.mark.parametrize("path", ["/v1/info", "/", SCRIPT])
def test_missing_local_app_never_starts_serve(share: MagicMock, path: str) -> None:
    share.responses[TARGET + path] = httpx.Response(404)
    with session.serve_for_host(PLAN, TARGET):
        with pytest.raises(ServeError, match="web app"):
            session.verify_share(PLAN, TARGET)
    share.start.assert_not_called()
    share.matches.assert_not_called()
    assert not share.receipt.exists()


@pytest.mark.parametrize("failure", ["origin", "wrong frame", "stale route", "final check"])
def test_failed_browser_handshake_or_changed_route_closes_share(
    share: MagicMock,
    failure: str,
    caplog: pytest.LogCaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(session, "_MONITOR_SECONDS", 5)
    if failure == "origin":
        share.connect.side_effect = session.WebSocketException("private")
    elif failure == "wrong frame":
        share.socket.recv.return_value = '{"type":"private"}'
    elif failure == "final check":
        share.matches.side_effect = [True, True, False]
    else:
        share.matches.side_effect = [True, False]
    with session.serve_for_host(PLAN, TARGET):
        with pytest.raises(ServeError) as error:
            session.verify_share(PLAN, TARGET)
        assert share.stopped.wait(1)
    assert "private" not in str(error.value) + caplog.text
    share.socket.send.assert_not_called()


@pytest.mark.parametrize(
    "change",
    ["no record", "wrong port", "dead", "no installation", "other installation", "other pid"],
)
def test_keeps_host_local_without_ownership(share: MagicMock, change: str) -> None:
    if change == "no record":
        share.record.return_value = None
    elif change == "wrong port":
        share.record.return_value = (7351, 6767)
    elif change == "dead":
        share.alive.return_value = False
    elif change == "no installation":
        share.installation.return_value = None
    elif change == "other installation":
        share.installation.return_value = "b" * 32
    else:
        share.health.return_value = httpx.Response(200, json={**HEALTH, "pid": 7352})
    with session.serve_for_host(PLAN, TARGET):
        share.context.Process.assert_not_called()
    with pytest.raises(ServeError, match="local Triune server"):
        session.verify_share(PLAN, TARGET)
    share.start.assert_not_called()
    share.matches.assert_not_called()


def test_rejects_replacement_during_https_check(share: MagicMock) -> None:
    def replace(url: str) -> httpx.Response:
        if url == PLAN.origin + "/health":
            share.record.return_value = (7352, 39147)
        return httpx.Response(200, json=HEALTH)

    share.health.side_effect = replace
    with session.serve_for_host(PLAN, TARGET):
        with pytest.raises(ServeError, match="local Triune server"):
            session.verify_share(PLAN, TARGET)
        assert share.stopped.wait(1)


@pytest.mark.parametrize(
    "stop", ["exit", "host death", "dead server", "new server", "listener", "route"]
)
def test_share_lifetime(share: MagicMock, stop: str) -> None:
    with session.serve_for_host(PLAN, TARGET):
        assert session.verify_share(PLAN, TARGET) == PLAN.origin
        share.start.assert_called_once()
        assert share.start.call_args.args == (PLAN, TARGET)
        assert callable(share.start.call_args.kwargs["cancelled"])
        share.child.terminate.assert_not_called()
        if stop == "host death":
            share.eof.set()
        elif stop == "dead server":
            share.alive.return_value = False
        elif stop == "new server":
            share.record.return_value = (7352, 39147)
            share.health.return_value = httpx.Response(200, json={**HEALTH, "pid": 7352})
        elif stop == "listener":
            share.health.return_value = httpx.Response(
                200, json={**HEALTH, "installation_id": "b"}
            )
        elif stop == "route":
            share.matches.return_value = False
        if stop != "exit":
            assert share.stopped.wait(1)
    share.child.terminate.assert_called_once_with()
    share.child.wait.assert_called_once_with(timeout=1)
    share.child.kill.assert_not_called()
    assert not share.receipt.exists()


@pytest.mark.parametrize("loss", ["owner", "host", "route timeout"])
def test_slow_route_check_cannot_block_teardown(
    share: MagicMock, monkeypatch: pytest.MonkeyPatch, loss: str
) -> None:
    entered = threading.Event()
    release = threading.Event()
    owner_checks: list[threading.Thread] = []

    def owner(*args: object) -> httpx.Response:
        owner_checks.append(threading.current_thread())
        return httpx.Response(200, json=HEALTH)

    def route(*args: object) -> bool:
        entered.set()
        return release.wait(2)

    monkeypatch.setattr(session, "_ROUTE_RECHECK_SECONDS", 0.15)
    if loss == "route timeout":
        monkeypatch.setattr(session, "_ROUTE_SECONDS", 0.25)
    with session.serve_for_host(PLAN, TARGET):
        assert session.verify_share(PLAN, TARGET) == PLAN.origin
        share.health.side_effect = owner
        share.matches.side_effect = route
        try:
            assert entered.wait(1)
            assert len(owner_checks) >= 2 and len(set(owner_checks)) == 1
            if loss == "owner":
                share.alive.return_value = False
            elif loss == "host":
                share.eof.set()
            assert share.stopped.wait(1)
        finally:
            release.set()
    share.child.terminate.assert_called_once_with()


def _request(receipt: Path) -> socket.socket:
    poll_until(lambda: receipt.stat().st_size, timeout_s=1, interval_s=0.002)
    _, address = receipt.read_bytes().split(b" ", 1)
    client = socket.socket(socket.AF_UNIX)
    client.settimeout(1)
    client.connect(os.fsdecode(address))
    client.sendall(b"?")
    return client


@pytest.mark.parametrize(
    "reply", ["missing", "disconnect", "reject", "route changed", "owner changed", "verified"]
)
def test_cli_confirmation_scopes_the_route(
    share: MagicMock, monkeypatch: pytest.MonkeyPatch, reply: str
) -> None:
    # Cross the readiness deadline between R and 1 without delaying the monitor.
    clock = Mock(wraps=time)
    clock.monotonic.return_value = 10.0
    monkeypatch.setattr(session, "time", clock)
    monkeypatch.setattr(session, "_CONFIRM_SECONDS", 0.1)
    with session.serve_for_host(PLAN, TARGET), _request(share.receipt) as client:
        assert client.recv(1) == b"R"
        clock.monotonic.return_value += session._READY_SECONDS
        if reply == "verified":
            client.sendall(b"1")
            assert client.recv(1) == b"1"
            assert share.receipt.read_bytes() == b"R1"
            assert not share.stopped.wait(0.15)
        else:
            if reply == "disconnect":
                client.close()
            elif reply == "reject":
                client.sendall(b"0")
            elif reply.endswith("changed"):
                if reply == "route changed":
                    share.matches.return_value = False
                else:
                    share.alive.return_value = False
                client.sendall(b"1")
                assert client.recv(1) != b"1"
            assert share.stopped.wait(1)
    assert not share.receipt.exists()


@pytest.mark.parametrize("case", ["missing", "other port", "other node"])
def test_no_matching_cli_never_starts_serve(
    share: MagicMock, monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    monkeypatch.setattr(session, "_READY_SECONDS", 0.1)
    with session.serve_for_host(PLAN, TARGET):
        if case != "missing":
            port = 443 if case == "other port" else PLAN.port
            node = "other" if case == "other node" else PLAN.node_id
            with pytest.raises(ServeError):
                session.verify_share(ServePlan(PLAN.hostname, port, node), TARGET)
        poll_until(lambda: not share.receipt.exists(), timeout_s=1, interval_s=0.01)
    share.start.assert_not_called()


@pytest.mark.parametrize("phase", ["owner", "workspace", "plan"])
def test_cli_abort_during_preflight_cannot_launch(
    share: MagicMock, monkeypatch: pytest.MonkeyPatch, phase: str
) -> None:
    from triune.host import tailscale_serve

    blocked = threading.Event()
    release = threading.Event()

    def stall() -> None:
        blocked.set()
        assert release.wait(1)

    def plan(*args: object) -> ServePlan:
        stall()
        return PLAN

    def workspace(*args: object, **kwargs: object):
        stall()
        return nullcontext(_asset())

    def health(*args: object) -> httpx.Response:
        stall()
        return httpx.Response(200, json=HEALTH)

    with session.serve_for_host(PLAN, TARGET):
        if phase == "owner":
            share.health.side_effect = health
        elif phase == "workspace":
            share.stream.side_effect = workspace
        else:
            monkeypatch.setattr(session, "start_share", tailscale_serve.start_share)
            monkeypatch.setattr(tailscale_serve, "_executable", lambda: "fixture")
            monkeypatch.setattr(tailscale_serve, "_plan", plan)
            monkeypatch.setattr(tailscale_serve, "subprocess", share.subprocess)
        with _request(share.receipt):
            assert blocked.wait(1)
        release.set()
        poll_until(lambda: not share.receipt.exists(), timeout_s=1, interval_s=0.005)
    share.start.assert_not_called()
    share.subprocess.Popen.assert_not_called()
    share.matches.assert_not_called()


@pytest.mark.parametrize("loss", ["host", "cli", "owner", "route", "deadline"])
def test_pending_browser_proof_does_not_block_teardown(
    share: MagicMock, monkeypatch: pytest.MonkeyPatch, loss: str
) -> None:
    started = threading.Event()
    release = threading.Event()
    finished = threading.Event()

    def handshake(*args: object, **kwargs: object) -> str:
        started.set()
        release.wait(2)
        finished.set()
        return '{"type":"capabilities"}'

    share.socket.recv.side_effect = handshake
    if loss == "deadline":
        monkeypatch.setattr(session, "_READY_SECONDS", 0.2)
    with session.serve_for_host(PLAN, TARGET), _request(share.receipt) as client:
        try:
            assert started.wait(1)
            if loss == "host":
                share.eof.set()
            elif loss == "cli":
                client.close()
            elif loss == "owner":
                share.alive.return_value = False
            elif loss == "route":
                share.matches.return_value = False
            assert share.stopped.wait(1)
            if loss != "cli":
                assert client.recv(1) != b"R"
        finally:
            release.set()
            assert finished.wait(1)
    share.child.terminate.assert_called_once_with()


def test_unverified_route_is_removed_while_host_runs(
    share: MagicMock, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(session, "_READY_SECONDS", 0.1)
    share.matches.return_value = False
    with session.serve_for_host(PLAN, TARGET):
        with pytest.raises(ServeError):
            session.verify_share(PLAN, TARGET)
        assert share.stopped.wait(1)
        assert share.matches.call_count > 1
        assert all(args[0].startswith(TARGET + "/") for args, _ in share.get.call_args_list)
    share.child.terminate.assert_called_once_with()


def test_exit_during_launch_reaps_only_owned_child(share: MagicMock) -> None:
    def start(*args: object, **kwargs: object) -> Mock:
        share.eof.set()
        return share.child

    share.start.side_effect = start
    share.child.wait.side_effect = [subprocess.TimeoutExpired("serve", 1), -9]
    with pytest.raises(KeyboardInterrupt), session.serve_for_host(PLAN, TARGET):
        with pytest.raises(ServeError):
            session.verify_share(PLAN, TARGET)
        assert share.eof.wait(1)
        raise KeyboardInterrupt
    share.matches.assert_not_called()
    share.child.terminate.assert_called_once_with()
    share.child.kill.assert_called_once_with()
    assert share.child.wait.call_count == 2


@pytest.mark.parametrize("missing", [False, True])
def test_unavailable_receipt_lock_keeps_host_local(
    share: MagicMock, monkeypatch: pytest.MonkeyPatch, missing: bool
) -> None:
    locks = Mock()
    locks.LOCK_EX, locks.LOCK_NB = 2, 4
    locks.flock.side_effect = OSError("locking unsupported")
    monkeypatch.setattr(session, "fcntl", None if missing else locks)
    with session.serve_for_host(PLAN, TARGET):
        with pytest.raises(ServeError):
            session.verify_share(PLAN, TARGET)
    assert not share.receipt.exists()
    share.start.assert_not_called()
    if not missing:
        locks.flock.assert_called_once()


@pytest.mark.parametrize("stuck", [False, True])
def test_receipt_blocks_reuse_until_child_reaped(share: MagicMock, stuck: bool) -> None:
    def wait(**kwargs: object) -> int:
        assert share.receipt.read_bytes() == b"R1"
        if stuck:
            raise subprocess.TimeoutExpired("serve", 1)
        return 0

    share.child.wait.side_effect = wait
    with session.serve_for_host(PLAN, TARGET):
        assert session.verify_share(PLAN, TARGET) == PLAN.origin
    assert share.receipt.exists() is stuck
    assert share.child.kill.called is stuck


@pytest.mark.parametrize("failed", ["spawn", "already exited", "missing CLI"])
def test_failed_share_keeps_host_local(
    share: MagicMock, failed: str, caplog: pytest.LogCaptureFixture
) -> None:
    if failed == "spawn":
        share.context.Process.side_effect = None
        share.context.Process.return_value.start.side_effect = OSError("private")
    elif failed == "already exited":
        share.child.poll.return_value = 1
    else:
        share.start.side_effect = FileNotFoundError("private")
    with session.serve_for_host(PLAN, TARGET):
        assert share.context.Process.called
        with pytest.raises(ServeError):
            session.verify_share(PLAN, TARGET)
    assert "Tailscale" in caplog.text
    assert "private" not in caplog.text
    share.child.terminate.assert_not_called()
    share.child.kill.assert_not_called()


def _isolated_guard(host: Connection, report: Connection, receipt: Path) -> None:
    """Run the actual supervisor across a spawn boundary with only local IPC."""
    child = Mock()
    child.poll.return_value = None
    child.terminate.side_effect = lambda: report.send_bytes(b"terminate")
    child.wait.side_effect = lambda **kwargs: report.send_bytes(b"wait")
    owner = (7351, "a" * 32)

    def pending(*args: object) -> None:
        report.send_bytes(b"started")
        threading.Event().wait(10)

    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(session, "_receipt", lambda _: receipt)
        patch.setattr(session, "_owner", lambda _: owner)
        patch.setattr(session, "_workspace", lambda _: (b"html", "range", b"script"))
        patch.setattr(session, "start_share", lambda *args, **kwargs: child)
        patch.setattr(session, "route_matches", lambda *_: True)
        patch.setattr(session, "_verify_browser", pending)
        session._supervise(host, PLAN, TARGET, owner, time.monotonic() + 10, receipt.stat().st_ino)


@pytest.mark.parametrize("stop", ["host eof", "SIGTERM", "SIGHUP", "SIGKILL"])
def test_supervisor_shutdown_during_pending_tls_handshake(tmp_path: Path, stop: str) -> None:
    # Keep multiprocessing's interpreter-lifetime resource tracker out of pytest.
    subprocess.run(
        [sys.executable, "-m", "tests.host.test_tailscale_session", str(tmp_path), stop],
        cwd=Path(__file__).resolve().parents[2],
        check=True,
        timeout=15,
    )


if __name__ == "__main__":
    from triune.server.ws_origin import parse_allowed_origins

    context = multiprocessing.get_context("spawn")
    local_server._LOCAL_SERVER_PID_PATH = Path(sys.argv[1]) / "local_server.pid"
    receipt = local_server.serve_receipt_path(os.getpid())
    os.environ["TRIUNE_GUIDED_ORIGIN"] = PLAN.origin
    os.environ["TRIUNE_LOCAL_SINGLE_USER"] = "1"
    os.environ.pop("TRIUNE_WS_ALLOWED_ORIGINS", None)
    receipt.touch()
    reader, writer = context.Pipe(duplex=False)
    events, report = context.Pipe(duplex=False)
    guard = context.Process(target=_isolated_guard, args=(reader, report, receipt))
    with events, writer:
        with reader, report:
            guard.start()
        try:
            poll_until(lambda: receipt.stat().st_size, timeout_s=5, interval_s=0.01)
            with _request(receipt):
                assert events.poll(5) and events.recv_bytes() == b"started"
                assert parse_allowed_origins() == {PLAN.origin}
                if sys.argv[2] == "host eof":
                    writer.close()
                else:
                    assert guard.pid and guard.is_alive()
                    os.kill(guard.pid, getattr(signal, sys.argv[2]))
                if sys.argv[2] != "SIGKILL":
                    assert events.poll(2) and events.recv_bytes() == b"terminate"
                    assert events.poll(2) and events.recv_bytes() == b"wait"
        finally:
            guard.join(timeout=3)
    if sys.argv[2] == "SIGKILL":
        assert guard.exitcode == -signal.SIGKILL
        assert receipt.stat().st_size
    else:
        assert guard.exitcode == 0
        assert not receipt.exists()
    assert not parse_allowed_origins()
