# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Exercise the private Unix TUI relay with Unix and loopback TCP upstreams."""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import stat
import tempfile
from collections.abc import AsyncIterator, Iterator
from pathlib import Path
from typing import Any

import pytest
from websockets.frames import Frame, Opcode
from websockets.utils import accept_key

from omnigent.harnesses.codex_native.tui_relay import (
    CodexTuiRelay,
    CodexTuiRelayEvent,
    open_codex_tui_relay,
)

_KEY = "dGhlIHNhbXBsZSBub25jZQ=="
_REQUEST = (
    "GET /rpc HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n"
    f"Sec-WebSocket-Key: {_KEY}\r\nSec-WebSocket-Version: 13\r\n\r\n"
).encode()
_RESPONSE = (
    "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n"
    f"Sec-WebSocket-Accept: {accept_key(_KEY)}\r\n\r\n"
).encode()


@pytest.fixture
def socket_root() -> Iterator[Path]:
    # Keep both Unix socket paths within the OS limit, independent of pytest's base temp path.
    with tempfile.TemporaryDirectory(prefix="codex-relay-") as directory:
        yield Path(directory)


@pytest.fixture(params=["unix", "tcp"])
def upstream_transport(request: pytest.FixtureRequest) -> str:
    return request.param


class WirePeer:
    def __init__(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        self.reader = reader
        self.writer = writer

    async def send(self, data: bytes) -> None:
        self.writer.write(data)
        await self.writer.drain()

    async def receive(self, expected: bytes) -> None:
        assert await self.reader.readexactly(len(expected)) == expected

    async def close(self) -> None:
        self.writer.close()
        with contextlib.suppress(OSError):
            await self.writer.wait_closed()


@contextlib.asynccontextmanager
async def wire_app_server(
    root: Path, upstream_transport: str
) -> AsyncIterator[tuple[Path | tuple[str, int], asyncio.Queue[WirePeer]]]:
    upstream_socket: Path | tuple[str, int]
    upstream_connections: asyncio.Queue[WirePeer] = asyncio.Queue()

    def accept(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        upstream_connections.put_nowait(WirePeer(reader, writer))

    if upstream_transport == "unix":
        upstream_socket = root / "app.sock"
        server = await asyncio.start_unix_server(accept, upstream_socket)
    else:
        server = await asyncio.start_server(accept, "127.0.0.1", 0)
        upstream_socket = server.sockets[0].getsockname()

    async with server:
        yield upstream_socket, upstream_connections


@contextlib.asynccontextmanager
async def relay_pair(
    root: Path, upstream_transport: str, **relay_options: Any
) -> AsyncIterator[
    tuple[CodexTuiRelay, WirePeer, WirePeer, asyncio.Queue[WirePeer], Path | tuple[str, int]]
]:
    async with (
        asyncio.timeout(5),
        wire_app_server(root, upstream_transport) as (upstream_socket, upstream_connections),
        open_codex_tui_relay(upstream_socket, socket_root=root, **relay_options) as relay,
    ):
        tui = WirePeer(*(await asyncio.open_unix_connection(relay.socket_path)))
        upstream = await upstream_connections.get()
        try:
            yield relay, tui, upstream, upstream_connections, upstream_socket
        finally:
            await tui.close()
            await upstream.close()


async def upgrade(tui: WirePeer, upstream: WirePeer, *, key: str = _KEY) -> None:
    request = _REQUEST.replace(_KEY.encode(), key.encode())
    response = _RESPONSE.replace(accept_key(_KEY).encode(), accept_key(key).encode())
    await tui.send(request[:12])
    await upstream.receive(request[:12])
    await tui.send(request[12:])
    await upstream.receive(request[12:])
    await upstream.send(response)
    await tui.receive(response)


async def disconnect(tui: WirePeer, upstream: WirePeer) -> None:
    tui.writer.write_eof()
    assert await upstream.reader.read() == b""
    upstream.writer.write_eof()
    assert await tui.reader.read() == b""


def frame(message: dict[str, Any], *, mask: bool = False) -> bytes:
    return Frame(Opcode.TEXT, json.dumps(message).encode()).serialize(mask=mask)


def fork(request_id: str | int, parent: str = "parent") -> dict[str, Any]:
    return {
        "id": request_id,
        "method": "thread/fork",
        "params": {"threadId": parent, "ephemeral": True, "threadSource": "user"},
    }


def forked(request_id: str | int, child: str = "child", parent: str = "parent") -> dict[str, Any]:
    return {
        "id": request_id,
        "result": {
            "thread": {
                "id": child,
                "forkedFromId": parent,
                "ephemeral": True,
                "threadSource": "user",
            }
        },
    }


def notification(method: str, thread_id: str = "child", **params: Any) -> dict[str, Any]:
    return {"method": method, "params": {"threadId": thread_id, **params}}


def registration(child: str = "child") -> dict[str, Any]:
    return {
        "method": "thread/started",
        "params": {
            "thread": {
                "id": child,
                "ephemeral": True,
                "forkedFromId": "parent",
                "threadSource": "user",
                "source": "vscode",
            }
        },
    }


async def test_exact_wire_forwarding_and_child_projection(
    socket_root: Path, upstream_transport: str
) -> None:
    async with relay_pair(socket_root, upstream_transport) as (relay, tui, upstream, _, _):
        assert relay.remote_url == f"unix://{relay.socket_path}"
        assert stat.S_IMODE(relay.socket_path.parent.stat().st_mode) == 0o700
        await upgrade(tui, upstream)
        start = frame({"id": 1, "method": "thread/start", "params": {}}, mask=True)
        await tui.send(start)
        await upstream.receive(start)
        parent = forked(1, child="parent")
        parent["result"]["thread"]["ephemeral"] = False
        await upstream.send(frame(parent))
        await tui.receive(frame(parent))

        payload = json.dumps(fork("side")).encode()
        client_wire = b"".join(
            piece.serialize(mask=True)
            for piece in (
                Frame(Opcode.TEXT, payload[:22], fin=False),
                Frame(Opcode.PING, b"native ping"),
                Frame(Opcode.CONT, payload[22:]),
                Frame(Opcode.BINARY, b"\x00\xff"),
            )
        )
        await tui.send(client_wire)
        await upstream.receive(client_wire)
        started = notification("turn/started", turn={"id": "turn", "status": "inProgress"})
        user = notification(
            "item/completed",
            turnId="turn",
            item={
                "id": "question",
                "type": "userMessage",
                "content": [
                    {"type": "text", "text": "Question", "text_elements": ["metadata"]},
                    {"type": "image", "url": "private-image"},
                ],
            },
        )
        tool = notification(
            "item/completed",
            turnId="turn",
            item={"id": "tool", "type": "commandExecution", "aggregatedOutput": "private"},
        )
        delta = notification(
            "item/agentMessage/delta", turnId="turn", itemId="answer", delta="réply"
        )
        delta_bytes = json.dumps(delta, ensure_ascii=False).encode()
        split = delta_bytes.index("é".encode()) + 1
        completed = notification(
            "turn/completed",
            turn={"id": "turn", "status": "interrupted", "items": ["private"]},
        )
        server_wire = b"".join(
            [
                frame(
                    {
                        "id": "side",
                        "result": {
                            "thread": {
                                **forked("side")["result"]["thread"],
                                "turns": ["private inherited history"],
                                "path": "private path",
                            }
                        },
                    }
                ),
                frame(started),
                frame(user),
                frame(tool),
                Frame(Opcode.TEXT, delta_bytes[:split], fin=False).serialize(mask=False),
                Frame(Opcode.PONG, b"native ping").serialize(mask=False),
                Frame(Opcode.CONT, delta_bytes[split:]).serialize(mask=False),
                frame(completed),
                frame(delta),  # A late delta after completion must stay off the mirror.
                Frame(Opcode.CLOSE, b"\x03\xe8finished").serialize(mask=False),
            ]
        )
        await upstream.send(server_wire)
        await tui.receive(server_wire)
        assert [relay.events.get_nowait().event for _ in range(relay.events.qsize())] == [
            registration(),
            started,
            notification(
                "item/completed",
                turnId="turn",
                item={
                    "id": "question",
                    "type": "userMessage",
                    "content": [{"type": "text", "text": "Question"}],
                },
            ),
            delta,
            notification("turn/completed", turn={"id": "turn", "status": "interrupted"}),
        ]
        assert not relay.observation_lost


async def test_only_owned_matching_fork_can_authorize_child(
    socket_root: Path, upstream_transport: str
) -> None:
    async with relay_pair(socket_root, upstream_transport, parent_thread_id="parent") as (
        relay,
        tui,
        upstream,
        seen,
        upstream_socket,
    ):
        await upgrade(tui, upstream)
        stranger = WirePeer(*(await asyncio.open_unix_connection(relay.socket_path)))
        try:
            assert await stranger.reader.read() == b""
            assert seen.empty()
        finally:
            await stranger.close()

        if isinstance(upstream_socket, Path):
            direct = WirePeer(*(await asyncio.open_unix_connection(upstream_socket)))
        else:
            direct = WirePeer(*(await asyncio.open_connection(*upstream_socket)))
        direct_upstream = await seen.get()
        try:
            await upgrade(direct, direct_upstream)
            other_client = frame(fork("side"), mask=True)
            await direct.send(other_client)
            await direct_upstream.receive(other_client)
            await direct_upstream.send(frame(forked("side", "foreign")))
            await direct.receive(frame(forked("side", "foreign")))
        finally:
            await direct.close()
            await direct_upstream.close()

        outgoing = b"".join(
            frame(message, mask=True)
            for message in (
                fork(7),
                fork(8, parent="other-parent"),
                fork(9),
                fork("side"),
                fork("duplicate-child"),
            )
        )
        await tui.send(outgoing)
        await upstream.receive(outgoing)

        def turn(child: str) -> dict[str, Any]:
            return notification("turn/started", child, turn={"id": "turn", "status": "inProgress"})

        incoming = b"".join(
            frame(message)
            for message in (
                notification("thread/started", "foreign", thread=forked("side", "foreign")),
                turn("foreign"),
                forked("7", "wrong-id-type"),
                turn("wrong-id-type"),
                forked(7, "wrong-parent", parent="other-parent"),
                turn("wrong-parent"),
                forked(8, "wrong-request"),
                turn("wrong-request"),
                {"id": 9, "error": {"code": -32600, "message": "refused"}},
                forked(9, "failed-request"),
                turn("failed-request"),
                turn("parent"),
                {"id": "side", "method": "item/tool/requestUserInput", "params": {}},
                forked("side"),
                notification("thread/started", thread=registration()["params"]["thread"]),
                forked("duplicate-child"),
                turn("child"),
            )
        )
        await upstream.send(incoming)
        await tui.receive(incoming)
        assert relay.events.get_nowait().event == registration()
        assert relay.events.get_nowait().event == turn("child")
        assert relay.events.empty()
        assert not relay.observation_lost


@pytest.mark.parametrize("from_tui", [True, False])
async def test_half_close_preserves_surviving_direction(
    socket_root: Path, upstream_transport: str, from_tui: bool
) -> None:
    async with relay_pair(socket_root, upstream_transport) as (relay, tui, upstream, _, _):
        await upgrade(tui, upstream)
        closing, surviving = (tui, upstream) if from_tui else (upstream, tui)
        closing.writer.write_eof()
        assert await surviving.reader.read() == b""
        assert not relay.disconnected.is_set()
        trailing = Frame(Opcode.TEXT, b"trailing").serialize(mask=not from_tui)
        await surviving.send(trailing)
        await closing.receive(trailing)
        surviving.writer.write_eof()
        assert await closing.reader.read() == b""
        await relay.disconnected.wait()
        assert not relay.observation_lost
        connection = await relay.wait_for_connection()
        assert connection is not None
        assert connection.last_enqueued_sequence == 0


async def test_sequential_connections_reset_handshake_and_fork_ownership(
    socket_root: Path, upstream_transport: str
) -> None:
    async with relay_pair(socket_root, upstream_transport, parent_thread_id="parent") as (
        relay,
        tui,
        upstream,
        connections,
        _,
    ):
        address = relay.remote_url
        first = await relay.wait_for_connection()
        assert first is not None
        await upgrade(tui, upstream)
        requests = frame(fork(7), mask=True) + frame(fork(8), mask=True)
        await tui.send(requests)
        await upstream.receive(requests)
        start = notification(
            "turn/started", "old-child", turn={"id": "turn", "status": "inProgress"}
        )
        complete = notification(
            "turn/completed", "old-child", turn={"id": "turn", "status": "completed"}
        )
        response = frame(forked(7, "old-child")) + frame(start) + frame(complete)
        await upstream.send(response)
        await tui.receive(response)
        assert first.last_enqueued_sequence is None
        assert not first.observation_ended.is_set()
        await disconnect(tui, upstream)
        await first.observation_ended.wait()
        assert first.disconnected.is_set()
        assert not first.observation_lost
        assert first.last_enqueued_sequence == 3

        replacement = WirePeer(*(await asyncio.open_unix_connection(relay.socket_path)))
        next_upstream = await connections.get()
        try:
            second = await relay.wait_for_connection(after_generation=first.generation)
            assert second is not None
            assert second.generation == first.generation + 1
            assert relay.remote_url == address
            assert first.disconnected.is_set() and not second.disconnected.is_set()
            await upgrade(replacement, next_upstream, key="MDEyMzQ1Njc4OWFiY2RlZg==")

            turn = {"id": "turn", "status": "inProgress"}
            stale = (
                frame(forked(8, "old-pending"))
                + frame(notification("turn/started", "old-pending", turn=turn))
                + frame(notification("turn/started", "old-child", turn=turn))
            )
            await next_upstream.send(stale)
            await replacement.receive(stale)
            assert relay.events.qsize() == 3

            request = frame(fork(8), mask=True)
            await replacement.send(request)
            await next_upstream.receive(request)
            fresh_turn = notification("turn/started", "fresh-child", turn=turn)
            fresh = frame(forked(8, "fresh-child")) + frame(fresh_turn)
            await next_upstream.send(fresh)
            await replacement.receive(fresh)
            assert second.last_enqueued_sequence is None
            await disconnect(replacement, next_upstream)
            await second.disconnected.wait()
            assert second.last_enqueued_sequence == 2
            assert not second.observation_lost
            assert first.last_enqueued_sequence == 3
            assert [relay.events.get_nowait() for _ in range(relay.events.qsize())] == [
                CodexTuiRelayEvent(first, 1, registration("old-child")),
                CodexTuiRelayEvent(first, 2, start),
                CodexTuiRelayEvent(first, 3, complete),
                CodexTuiRelayEvent(second, 1, registration("fresh-child")),
                CodexTuiRelayEvent(second, 2, fresh_turn),
            ]
        finally:
            await replacement.close()
            await next_upstream.close()


async def test_turn_completion_overflow_signals_loss_without_blocking_wire(
    socket_root: Path, upstream_transport: str
) -> None:
    async with relay_pair(
        socket_root, upstream_transport, parent_thread_id="parent", queue_capacity=2
    ) as (
        relay,
        tui,
        upstream,
        connections,
        _,
    ):
        first = await relay.wait_for_connection()
        assert first is not None
        await upgrade(tui, upstream)
        outbound = frame(fork(1), mask=True)
        await tui.send(outbound)
        await upstream.receive(outbound)
        start = notification("turn/started", turn={"id": "turn", "status": "inProgress"})
        prefix = frame(forked(1)) + frame(start)
        await upstream.send(prefix)
        await tui.receive(prefix)
        assert relay.events.full()
        assert not relay.observation_lost
        assert first.last_enqueued_sequence is None

        completion = frame(
            notification("turn/completed", turn={"id": "turn", "status": "completed"})
        )
        await upstream.send(completion)
        await first.observation_ended.wait()
        assert first.last_enqueued_sequence == 2
        assert first.observation_lost
        assert not first.disconnected.is_set()
        await tui.receive(completion)
        assert relay.events.full()
        assert relay.events.get_nowait() == CodexTuiRelayEvent(first, 1, registration())
        assert relay.events.get_nowait() == CodexTuiRelayEvent(first, 2, start)
        assert relay.events.empty()
        assert relay.dropped_events == 1
        assert relay.observation_lost
        assert not relay.disconnected.is_set()

        next_request = frame(fork(2), mask=True)
        await tui.send(next_request)
        await upstream.receive(next_request)
        next_reply = frame(forked(2, "later-child")) + frame(
            notification(
                "turn/started", "later-child", turn={"id": "later-turn", "status": "inProgress"}
            )
        )
        await upstream.send(next_reply)
        await tui.receive(next_reply)
        assert relay.events.empty()
        assert relay.dropped_events == 1

        await disconnect(tui, upstream)
        await first.disconnected.wait()
        assert first.last_enqueued_sequence == 2
        replacement = WirePeer(*(await asyncio.open_unix_connection(relay.socket_path)))
        next_upstream = await connections.get()
        try:
            second = await relay.wait_for_connection(after_generation=first.generation)
            assert second is not None
            assert first.observation_lost and first.dropped_events == 1
            assert not second.observation_lost and second.dropped_events == 0
            assert not second.disconnected.is_set()
            assert not second.observation_ended.is_set()
            assert second.last_enqueued_sequence is None
            await upgrade(replacement, next_upstream)
            request = frame(fork(1), mask=True)
            await replacement.send(request)
            await next_upstream.receive(request)
            response = frame(forked(1, "after-loss"))
            await next_upstream.send(response)
            await replacement.receive(response)
            assert relay.events.get_nowait() == CodexTuiRelayEvent(
                second, 1, registration("after-loss")
            )
        finally:
            await replacement.close()
            await next_upstream.close()


async def test_dropped_registration_suppresses_later_child_events(
    socket_root: Path, upstream_transport: str
) -> None:
    async with relay_pair(
        socket_root, upstream_transport, parent_thread_id="parent", queue_capacity=1
    ) as (relay, tui, upstream, _, _):
        await upgrade(tui, upstream)
        requests = frame(fork(1), mask=True) + frame(fork(2), mask=True)
        await tui.send(requests)
        await upstream.receive(requests)
        responses = frame(forked(1)) + frame(forked(2, "other-child"))
        await upstream.send(responses)
        await tui.receive(responses)
        await relay.wait_for_observation_loss()
        assert relay.events.get_nowait().event == registration()
        assert relay.dropped_events == 1
        assert relay.observation_lost

        child_turn = frame(
            notification(
                "turn/started", "other-child", turn={"id": "turn", "status": "inProgress"}
            )
        )
        await upstream.send(child_turn)
        await tui.receive(child_turn)
        assert relay.events.empty()


async def test_oversized_message_only_disables_observation(
    socket_root: Path, upstream_transport: str
) -> None:
    async with relay_pair(socket_root, upstream_transport, max_message_size=16) as (
        relay,
        tui,
        upstream,
        _,
        _,
    ):
        await upgrade(tui, upstream)
        oversized = Frame(Opcode.TEXT, b"x" * 17).serialize(mask=False)
        await upstream.send(oversized)
        await tui.receive(oversized)
        await relay.wait_for_observation_loss()
        trailing = Frame(Opcode.BINARY, b"trailing").serialize(mask=True)
        await tui.send(trailing)
        await upstream.receive(trailing)
        assert relay.observation_lost
        assert relay.events.empty()
        connection = await relay.wait_for_connection()
        assert connection is not None
        assert connection.last_enqueued_sequence == 0


@pytest.mark.parametrize("address", [("192.0.2.1", 80), ("localhost", 80), ("127.0.0.1", 0)])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b6c742ee9e243c"
)
async def test_tcp_upstream_requires_numeric_loopback_and_valid_port(
    socket_root: Path, address: tuple[str, int]
) -> None:
    with pytest.raises(ValueError):
        async with open_codex_tui_relay(address, socket_root=socket_root):
            pytest.fail("invalid upstream accepted")
    assert not list(socket_root.iterdir())


async def test_caller_queue_survives_sequential_leases(
    socket_root: Path, upstream_transport: str
) -> None:
    event_queue: asyncio.Queue[CodexTuiRelayEvent] = asyncio.Queue(maxsize=2)
    async with (
        asyncio.timeout(5),
        wire_app_server(socket_root, upstream_transport) as (upstream_socket, connections),
    ):
        endpoint = None
        for child in ("first-child", "second-child"):
            async with open_codex_tui_relay(
                upstream_socket,
                socket_root=socket_root,
                parent_thread_id="parent",
                event_queue=event_queue,
            ) as relay:
                assert relay.events is event_queue
                assert relay.remote_url != endpoint
                endpoint = relay.remote_url
                tui = WirePeer(*(await asyncio.open_unix_connection(relay.socket_path)))
                upstream = await connections.get()
                try:
                    await upgrade(tui, upstream)
                    request = frame(fork(1), mask=True)
                    await tui.send(request)
                    await upstream.receive(request)
                    response = frame(forked(1, child))
                    await upstream.send(response)
                    await tui.receive(response)
                    assert not relay.observation_lost
                finally:
                    await tui.close()
                    await upstream.close()
    assert [event_queue.get_nowait().event, event_queue.get_nowait().event] == [
        registration("first-child"),
        registration("second-child"),
    ]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-1dbd8089b3482d"
)
async def test_caller_queue_must_be_bounded(socket_root: Path) -> None:
    with pytest.raises(ValueError, match="observation limits must be positive"):
        async with open_codex_tui_relay(
            socket_root / "app.sock", socket_root=socket_root, event_queue=asyncio.Queue()
        ):
            pytest.fail("unbounded event queue accepted")
    assert not list(socket_root.iterdir())


async def test_listener_closure_releases_connection_waiter(socket_root: Path) -> None:
    async with asyncio.timeout(5):
        async with open_codex_tui_relay(
            socket_root / "app.sock", socket_root=socket_root
        ) as relay:
            waiter = asyncio.create_task(relay.wait_for_connection())
            await asyncio.sleep(0)
            assert not waiter.done()
        assert await waiter is None
        assert relay.disconnected.is_set() and not relay.observation_lost
