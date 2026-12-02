# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Relay one runner-owned Codex TUI and observe its ephemeral child notifications."""

from __future__ import annotations

import asyncio
import contextlib
import ipaddress
import json
import logging
import socket
import tempfile
from collections.abc import AsyncIterator
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from websockets.datastructures import MultipleValuesError
from websockets.exceptions import SecurityError
from websockets.frames import Frame, Opcode
from websockets.http11 import Request, Response
from websockets.protocol import Protocol, Side
from websockets.streams import StreamReader
from websockets.utils import accept_key

_READ_SIZE = 64 * 1024
_MAX_HANDSHAKE = 16 * 1024
_MAX_TRACKED_IDS = 128
# Keep wire payloads out of logs even when application-wide debug logs are enabled.
_FRAME_LOGGER = logging.Logger(__name__, level=logging.CRITICAL + 1)  # noqa: LOG001
_logger = logging.getLogger(__name__)


class CodexTuiRelayConnection:
    """Stable lifecycle signals for one connection to a relay listener."""

    def __init__(self, generation: int) -> None:
        self.generation = generation
        self.disconnected = asyncio.Event()
        self.observation_ended = asyncio.Event()
        self.dropped_events = 0
        self._observation_loss = asyncio.Event()
        self._enqueued_sequence = 0
        self._last_enqueued_sequence: int | None = None

    @property
    def observation_lost(self) -> bool:
        """Whether observation stopped after a gap on this connection."""
        return self._observation_loss.is_set()

    async def wait_for_observation_loss(self) -> None:
        """Wake on a mirror gap independently of the bounded event queue."""
        await self._observation_loss.wait()

    @property
    def last_enqueued_sequence(self) -> int | None:
        """Return the accepted prefix boundary after loss or disconnect.

        None means observation has no boundary yet. Zero means no events were accepted.
        """
        return self._last_enqueued_sequence

    def _enqueue(self, events: asyncio.Queue[CodexTuiRelayEvent], event: dict[str, Any]) -> None:
        sequence = self._enqueued_sequence + 1
        events.put_nowait(CodexTuiRelayEvent(self, sequence, event))
        self._enqueued_sequence = sequence

    def _latch_prefix(self) -> None:
        if self._last_enqueued_sequence is None:
            self._last_enqueued_sequence = self._enqueued_sequence

    def _mark_observation_lost(self) -> None:
        self._latch_prefix()
        self._observation_loss.set()
        self.observation_ended.set()

    def _mark_disconnected(self) -> None:
        self._latch_prefix()
        self.disconnected.set()
        self.observation_ended.set()


@dataclass(frozen=True, slots=True)
class CodexTuiRelayEvent:
    """Local event with its connection and one-based accepted sequence."""

    connection: CodexTuiRelayConnection
    sequence: int
    event: dict[str, Any]


class CodexTuiRelay:
    """Private listener for one active TUI connection and one event consumer.

    Keep the Unix endpoint private to the launch for the lifetime of the TUI.
    Filesystem access is the ownership boundary. Processes with the same UID can share it.
    """

    def __init__(
        self,
        socket_path: Path,
        upstream_socket: Path | tuple[str, int],
        *,
        parent_thread_id: str | None,
        queue_capacity: int,
        max_message_size: int,
        event_queue: asyncio.Queue[CodexTuiRelayEvent] | None = None,
    ) -> None:
        if isinstance(upstream_socket, tuple):
            host, port = upstream_socket
            if not ipaddress.ip_address(host).is_loopback:
                raise ValueError("Codex TUI relay TCP upstream must be a loopback IP address")
            if type(port) is not int or not 1 <= port <= 65535:
                raise ValueError("Codex TUI relay TCP upstream requires a valid port")
        self.socket_path = socket_path
        self._upstream_socket = upstream_socket
        self.events = event_queue if event_queue is not None else asyncio.Queue(queue_capacity)
        self._status = CodexTuiRelayConnection(1)
        self._accepted_once = False
        self._connection_changed = asyncio.Event()
        self._connection_task: asyncio.Task[None] | None = None
        self._writer: asyncio.StreamWriter | None = None
        self._closing = False
        self._parent_thread_id = parent_thread_id
        self._max_message_size = max_message_size

    @property
    def remote_url(self) -> str:
        """Address for the stock TUI's ``--remote`` flag."""
        return f"unix://{self.socket_path}"

    @property
    def observation_lost(self) -> bool:
        """Whether the latest connection stopped mirroring after a gap."""
        return self._status.observation_lost

    @property
    def dropped_events(self) -> int:
        """Rejected enqueues for the latest connection."""
        return self._status.dropped_events

    @property
    def disconnected(self) -> asyncio.Event:
        """Disconnect signal for the latest connection, or the first before accept."""
        return self._status.disconnected

    async def wait_for_observation_loss(self) -> None:
        """Wait on the latest connection, or the first before accept."""
        await self._status.wait_for_observation_loss()

    async def wait_for_connection(
        self, *, after_generation: int = 0
    ) -> CodexTuiRelayConnection | None:
        """Return the latest newer connection, or None when the listener closes.

        A returned handle keeps its signals across reconnects.
        The listener retains only its latest connection.
        """
        while not self._closing:
            if self._accepted_once and self._status.generation > after_generation:
                return self._status
            await self._connection_changed.wait()
        return None

    def _accept(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        if self._closing or self._connection_task is not None:
            writer.close()
            return
        if self._accepted_once:
            self._status = CodexTuiRelayConnection(self._status.generation + 1)
        self._accepted_once = True
        self._writer = writer
        observer = _OriginObserver(
            self.events, self._status, self._parent_thread_id, self._max_message_size
        )
        self._connection_task = asyncio.create_task(self._run(reader, writer, observer))
        self._connection_task.add_done_callback(self._finish_connection)
        self._connection_changed.set()
        self._connection_changed = asyncio.Event()

    def _finish_connection(self, task: asyncio.Task[None]) -> None:
        if self._writer is not None:
            self._writer.close()
            self._writer = None
        self._status._mark_disconnected()
        self._connection_task = None
        if not task.cancelled() and (error := task.exception()) is not None:
            _logger.error("Codex TUI relay connection failed (%s)", type(error).__name__)

    async def _run(
        self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter, observer: _OriginObserver
    ) -> None:
        try:
            if isinstance(self._upstream_socket, tuple):
                upstream_reader, upstream_writer = await asyncio.open_connection(
                    *self._upstream_socket, flags=socket.AI_NUMERICHOST
                )
            else:
                upstream_reader, upstream_writer = await asyncio.open_unix_connection(
                    self._upstream_socket
                )
            try:
                pumps = (
                    asyncio.create_task(
                        self._pump(reader, upstream_writer, observer, from_tui=True)
                    ),
                    asyncio.create_task(
                        self._pump(upstream_reader, writer, observer, from_tui=False)
                    ),
                )
                try:
                    await asyncio.gather(*pumps)
                finally:
                    for pump in pumps:
                        pump.cancel()
                    await asyncio.gather(*pumps, return_exceptions=True)
            finally:
                await _close_writer(upstream_writer)
        except OSError:
            # A failed dial or reset becomes a transport disconnect for the TUI.
            pass
        finally:
            try:
                await _close_writer(writer)
            finally:
                observer.stop()

    @staticmethod
    async def _pump(
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
        observer: _OriginObserver,
        *,
        from_tui: bool,
    ) -> None:
        while chunk := await reader.read(_READ_SIZE):
            writer.write(chunk)
            observer.feed(chunk, from_tui=from_tui)
            await writer.drain()
        writer.write_eof()


@contextlib.asynccontextmanager
async def open_codex_tui_relay(
    upstream_socket: Path | tuple[str, int],
    *,
    socket_root: Path,
    parent_thread_id: str | None = None,
    queue_capacity: int = 64,
    max_message_size: int = 1024 * 1024,
    event_queue: asyncio.Queue[CodexTuiRelayEvent] | None = None,
) -> AsyncIterator[CodexTuiRelay]:
    """Open a private Unix listener inside an existing, short runner-owned directory.

    The upstream is a Unix socket path or a numeric loopback ``(host, port)`` pair.
    The runner can pass ``remote_url`` to Codex and drain ``events`` independently.
    A caller-supplied bounded queue is retained across connections and replaces
    the queue otherwise allocated with ``queue_capacity``.
    A local ``thread/started`` registration precedes the eligible child's notifications.
    Overflow or unsupported framing ends observation for that connection.
    The queue retains its valid prefix.
    Each queue entry carries its connection and sequence.
    Loss and disconnect latch the accepted prefix before setting ``observation_ended``.
    """
    capacity = event_queue.maxsize if event_queue is not None else queue_capacity
    if capacity < 1 or max_message_size < 1:
        raise ValueError("Codex TUI relay observation limits must be positive")
    with tempfile.TemporaryDirectory(prefix="ct-", dir=socket_root) as directory:
        relay = CodexTuiRelay(
            Path(directory) / "tui.sock",
            upstream_socket,
            parent_thread_id=parent_thread_id,
            queue_capacity=queue_capacity,
            max_message_size=max_message_size,
            event_queue=event_queue,
        )
        server = await asyncio.start_unix_server(relay._accept, relay.socket_path)
        try:
            yield relay
        finally:
            relay._closing = True
            relay._connection_changed.set()
            server.close()
            writer = relay._writer
            try:
                if relay._connection_task is not None:
                    relay._connection_task.cancel()
                    await asyncio.gather(relay._connection_task, return_exceptions=True)
            finally:
                if writer is not None:
                    await _close_writer(writer)
                await server.wait_closed()
                relay._status._mark_disconnected()


async def _close_writer(writer: asyncio.StreamWriter) -> None:
    writer.close()
    with contextlib.suppress(OSError):
        await writer.wait_closed()


class _WebSocketDirection:
    """Decode a copy of the HTTP upgrade and frames in one direction."""

    def __init__(self, side: Side, max_message_size: int) -> None:
        self.protocol = Protocol(side, max_size=max_message_size, logger=_FRAME_LOGGER)
        self.header: bytearray | None = bytearray()
        self.text: bytearray | None = None

    def feed(self, chunk: bytes) -> tuple[Request | Response | None, list[bytes]]:
        handshake = None
        if self.header is not None:
            self.header.extend(chunk)
            separator = self.header.find(b"\r\n\r\n")
            if separator < 0:
                if len(self.header) > _MAX_HANDSHAKE:
                    raise ValueError("oversized upgrade")
                return None, []
            end = separator + 4
            if end > _MAX_HANDSHAKE:
                raise ValueError("oversized upgrade")
            reader = StreamReader()
            reader.feed_data(bytes(self.header[:end]))
            reader.feed_eof()
            chunk = bytes(self.header[end:])
            self.header = None
            if self.protocol.side is Side.SERVER:
                parser = Request.parse(reader.read_line)
            else:
                parser = Response.parse(reader.read_line, reader.read_exact, reader.read_to_eof)
            try:
                next(parser)
            except StopIteration as parsed:
                handshake = parsed.value
            else:
                raise ValueError("incomplete upgrade")

        self.protocol.receive_data(chunk)
        # Only the actual peer sends control frames on the wire.
        self.protocol.data_to_send()
        if self.protocol.parser_exc is not None:
            raise ValueError("unsupported WebSocket framing")
        messages = []
        for frame in self.protocol.events_received():
            if not isinstance(frame, Frame):
                continue
            if frame.opcode is Opcode.TEXT:
                self.text = bytearray()
            if frame.opcode in (Opcode.TEXT, Opcode.CONT) and self.text is not None:
                self.text.extend(frame.data)
                if frame.fin:
                    messages.append(bytes(self.text))
                    self.text = None
        return handshake, messages


class _OriginObserver:
    def __init__(
        self,
        events: asyncio.Queue[CodexTuiRelayEvent],
        connection: CodexTuiRelayConnection,
        parent_thread_id: str | None,
        max_message_size: int,
    ) -> None:
        self.events = events
        self.connection = connection
        self.parent = parent_thread_id
        self.directions = {
            True: _WebSocketDirection(Side.SERVER, max_message_size),
            False: _WebSocketDirection(Side.CLIENT, max_message_size),
        }
        self.upgrade_key: str | None = None
        self.upgraded = False
        self.pending: dict[str | int, tuple[str, str | None] | None] = {}
        self.children: dict[str, str | None] = {}

    def stop(self) -> None:
        self.directions.clear()
        self.pending.clear()
        self.children.clear()

    def _lose_observation(self) -> None:
        self.connection._mark_observation_lost()
        self.stop()

    def _publish(self, event: dict[str, Any]) -> bool:
        try:
            self.connection._enqueue(self.events, event)
        except asyncio.QueueFull:
            self.connection.dropped_events += 1
            self._lose_observation()
            return False
        return True

    def feed(self, chunk: bytes, *, from_tui: bool) -> None:
        direction = self.directions.get(from_tui)
        if direction is None:
            return
        try:
            handshake, messages = direction.feed(chunk)
            if isinstance(handshake, Request):
                self.upgrade_key = handshake.headers["Sec-WebSocket-Key"]
            if isinstance(handshake, Response):
                if (
                    handshake.status_code != 101
                    or not self.upgrade_key
                    or handshake.headers["Sec-WebSocket-Accept"] != accept_key(self.upgrade_key)
                    or "Sec-WebSocket-Extensions" in handshake.headers
                ):
                    raise ValueError("unsupported WebSocket upgrade")
                self.upgraded = True
            if self.upgraded:
                for message in messages:
                    self._observe(message, from_tui=from_tui)
                    if self.connection.observation_lost:
                        return
        except (
            ValueError,
            KeyError,
            EOFError,
            NotImplementedError,
            SecurityError,
            MultipleValuesError,
        ):
            self._lose_observation()

    def _observe(self, data: bytes, *, from_tui: bool) -> None:
        try:
            message = json.loads(data)
        except (ValueError, RecursionError):
            return
        if not isinstance(message, dict):
            return
        if from_tui:
            self._remember_request(message)
        elif "method" not in message and "id" in message:
            self._match_response(message)
        elif "id" not in message:
            self._observe_notification(message)

    def _remember_request(self, message: dict[str, Any]) -> None:
        request_id = message.get("id")
        method, params = message.get("method"), message.get("params")
        if (
            not isinstance(request_id, (str, int))
            or isinstance(request_id, bool)
            or not isinstance(method, str)
        ):
            return
        # An ambiguous or reused ID cannot authorize a fork response.
        if request_id in self.pending:
            raise ValueError("reused pending request ID")
        if len(self.pending) >= _MAX_TRACKED_IDS:
            raise ValueError("too many pending thread requests")
        tracked = None
        if method in ("thread/start", "thread/resume"):
            tracked = (method, None)
        elif (
            method == "thread/fork"
            and isinstance(params, dict)
            and self.parent is not None
            and params.get("threadId") == self.parent
            and params.get("ephemeral") is True
            and params.get("threadSource") == "user"
        ):
            tracked = (method, self.parent)
        self.pending[request_id] = tracked

    def _match_response(self, message: dict[str, Any]) -> None:
        request_id = message["id"]
        if not isinstance(request_id, (str, int)) or isinstance(request_id, bool):
            return
        request = self.pending.pop(request_id, None)
        result = message.get("result")
        if request is None or not isinstance(result, dict) or "error" in message:
            return
        thread = result.get("thread")
        if not isinstance(thread, dict) or not isinstance(thread.get("id"), str):
            return
        thread_id = thread["id"]
        if not thread_id:
            return
        method, parent = request
        if method in ("thread/start", "thread/resume"):
            if thread.get("ephemeral") is False and thread_id != self.parent:
                self.parent = thread_id
                self.children.clear()
                for pending_id, pending in self.pending.items():
                    if pending is not None and pending[0] == "thread/fork":
                        self.pending[pending_id] = None
        elif (
            parent is not None
            and parent == self.parent
            and thread_id != parent
            and thread.get("forkedFromId") == parent
            and thread.get("ephemeral") is True
            and thread.get("threadSource") == "user"
            and thread_id not in self.children
        ):
            if len(self.children) >= _MAX_TRACKED_IDS:
                raise ValueError("too many observed child threads")
            registered = self._publish(
                {
                    "method": "thread/started",
                    "params": {
                        "thread": {
                            "id": thread_id,
                            "ephemeral": True,
                            "forkedFromId": parent,
                            "threadSource": "user",
                            "source": "vscode",
                        }
                    },
                }
            )
            # Never enqueue child content without its matching registration.
            if registered:
                self.children[thread_id] = None

    def _observe_notification(self, message: dict[str, Any]) -> None:
        method, params = message.get("method"), message.get("params")
        if not isinstance(params, dict):
            return
        child_id = params.get("threadId")
        if not isinstance(child_id, str) or child_id not in self.children:
            return
        projected: dict[str, Any] = {"threadId": child_id}
        if method in ("turn/started", "turn/completed"):
            turn = params.get("turn")
            if not isinstance(turn, dict):
                return
            turn_id, status = turn.get("id"), turn.get("status")
            if not isinstance(turn_id, str):
                return
            if method == "turn/started" and status == "inProgress":
                self.children[child_id] = turn_id
            elif (
                method == "turn/completed"
                and status in ("completed", "interrupted", "failed")
                and self.children[child_id] == turn_id
            ):
                self.children[child_id] = None
            else:
                return
            projected["turn"] = {"id": turn_id, "status": status}
        else:
            turn_id = params.get("turnId")
            if not isinstance(turn_id, str) or self.children[child_id] != turn_id:
                return
            item = _project_item(method, params)
            if item is None:
                return
            projected.update(item, turnId=turn_id)
        self._publish({"method": method, "params": projected})


def _project_item(method: object, params: dict[str, Any]) -> dict[str, Any] | None:
    if method == "item/agentMessage/delta":
        if isinstance(params.get("itemId"), str) and isinstance(params.get("delta"), str):
            return {"itemId": params["itemId"], "delta": params["delta"]}
        return None
    if method not in ("item/started", "item/completed"):
        return None
    item = params.get("item")
    if not isinstance(item, dict) or not isinstance(item.get("id"), str):
        return None
    kind = item.get("type")
    if kind == "userMessage" and isinstance(item.get("content"), list):
        content = [
            {"type": "text", "text": part["text"]}
            for part in item["content"]
            if isinstance(part, dict)
            and part.get("type") == "text"
            and isinstance(part.get("text"), str)
        ]
        if content:
            return {"item": {"id": item["id"], "type": kind, "content": content}}
    if kind == "agentMessage" and isinstance(item.get("text"), str):
        assistant = {"id": item["id"], "type": kind, "text": item["text"]}
        if item.get("phase") in ("commentary", "final_answer"):
            assistant["phase"] = item["phase"]
        return {"item": assistant}
    return None
