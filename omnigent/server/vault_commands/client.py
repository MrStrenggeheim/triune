# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Dispatch only to a protected socket created by the system service manager."""

from __future__ import annotations

import asyncio
import contextlib
import os
import socket
import stat
import struct
from pathlib import Path

from pydantic import ValidationError

from .models import MAX_PACKET, CommandError, CommandRequest, CommandResult, Operation


def _socket_path() -> Path | None:
    value = os.environ.get("TRIUNE_VAULT_COMMAND_SOCKET", "")
    if not value.startswith("/run/") or ".." in Path(value).parts:
        return None
    path = Path(value)
    try:
        for parent in path.parents:
            info = parent.lstat()
            if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
                return None
        info = path.lstat()
        if (
            stat.S_ISSOCK(info.st_mode)
            and info.st_uid == os.geteuid()
            and stat.S_IMODE(info.st_mode) == 0o600
        ):
            return path
    except OSError:
        return None
    return None


def available() -> bool:
    return _socket_path() is not None


async def execute(
    operation: Operation, token: str, *, username: str | None = None
) -> CommandResult:
    path = _socket_path()
    if path is None:
        raise CommandError("The isolated command service is unavailable.")
    try:
        operation.validate_definition()
        if operation.parameters:
            raise CommandError("The action needs resolved arguments.")
        request = CommandRequest(
            operation=Operation.model_validate(operation.model_dump()),
            token=token,
            username=username,
        )
        payload = request.model_dump_json().encode() + b"\n"
        if len(payload) > MAX_PACKET:
            raise CommandError("The command request is too large.")
        async with asyncio.timeout(22):
            reader, writer = await asyncio.open_unix_connection(str(path), limit=MAX_PACKET)
            try:
                peer = writer.get_extra_info("socket")
                _, uid, _ = struct.unpack(
                    "3i", peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12)
                )
                if uid != 0:
                    raise CommandError("The command service identity could not be verified.")
                writer.write(payload)
                await writer.drain()
                response = await reader.readuntil(b"\n")
                return CommandResult.model_validate_json(response).checked(request)
            finally:
                writer.close()
                with contextlib.suppress(OSError):
                    await writer.wait_closed()
    except (
        OSError,
        asyncio.IncompleteReadError,
        asyncio.LimitOverrunError,
        ValidationError,
        ValueError,
    ):
        raise CommandError("The approved operation could not complete safely.") from None
