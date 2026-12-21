# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""One authenticated browser socket owns one disposable private worker."""

import asyncio
import base64
import contextlib
import json
import os
import re
import stat
import time
from typing import Any
from urllib.parse import urlsplit

from fastapi import APIRouter, HTTPException, Request, Response, WebSocket, WebSocketDisconnect
from starlette.requests import HTTPConnection

from omnigent.server.auth import AuthProvider
from omnigent.server.routes._auth_helpers import require_user
from omnigent.vault import VaultStore

_LIMIT = 2 * 1024 * 1024
_IMAGE = "data:image/jpeg;base64,"
_REASONS = frozenset(
    {
        "manual",
        "unavailable",
        "unsafe_action",
        "incomplete",
        "stale",
        "wrong_origin",
        "not_login",
        "ambiguous",
        "uncertain",
    }
)
_KEYS = frozenset(
    {
        "Tab",
        "Enter",
        "Escape",
        "Backspace",
        "Delete",
        "ArrowUp",
        "ArrowDown",
        "ArrowLeft",
        "ArrowRight",
        "Home",
        "End",
    }
)
_LABEL = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")


def _configured(request: HTTPConnection) -> str | None:
    path = os.environ.get("TRIUNE_VAULT_BROWSER_SOCKET", "")
    origin = os.environ.get("PREVIEW_ORIGIN", "")
    if not path.startswith("/") or not origin.startswith("https://"):
        return None
    expected = urlsplit(origin)
    if (
        not expected.hostname
        or origin != f"https://{expected.netloc}"
        or expected.username is not None
    ):
        return None
    host = request.headers.get("host")
    # Vite changes the upstream Host to the loopback API address.
    server = request.scope.get("server")
    if host != expected.netloc and not (
        server and server[0] == "127.0.0.1" and host == f"127.0.0.1:{server[1]}"
    ):
        return None
    if request.headers.get("sec-fetch-site") not in {None, "same-origin"}:
        return None
    if request.headers.get("origin") != origin and (
        request.scope["type"] == "websocket" or request.headers.get("origin")
    ):
        return None
    try:
        info = os.stat(path, follow_symlinks=False)
    except OSError:
        return None
    if (
        not stat.S_ISSOCK(info.st_mode)
        or info.st_uid != os.geteuid()
        or stat.S_IMODE(info.st_mode) != 0o600
    ):
        return None
    return path


def _destination(start: dict[str, Any]) -> str:
    if set(start) != {"op", "origin", "url", "revision", "binding"} or start["op"] != "start":
        raise ValueError
    if (
        type(start["revision"]) is not int
        or start["revision"] < 1
        or not isinstance(start["binding"], str)
    ):
        raise ValueError
    url = start["url"]
    if (
        not isinstance(url, str)
        or len(url) > 2048
        or not url.isascii()
        or re.search(r"[\\?#\s\x00-\x1f\x7f]", url)
    ):
        raise ValueError
    parsed = urlsplit(url)
    host = parsed.hostname or ""
    origin = f"https://{host}"
    labels = host.split(".")
    if (
        len(labels) < 2
        or labels[-1] in {"localhost", "local", "internal"}
        or labels[-1].isdigit()
        or any(not _LABEL.fullmatch(label) for label in labels)
        or parsed.netloc != host
        or start["origin"] != origin
        or not url.startswith(origin + "/")
        or any(part.lower().replace("%2e", ".") in {".", ".."} for part in parsed.path.split("/"))
    ):
        raise ValueError
    return origin


def _command_valid(data: dict[str, Any], *, submit: bool) -> bool:
    if submit:
        return (
            set(data) == {"op", "username", "password"}
            and data["op"] == "submit"
            and isinstance(data["username"], str)
            and 0 < len(data["username"]) <= 512
            and isinstance(data["password"], str)
            and 0 < len(data["password"]) <= 16384
        )
    match data:
        case {"op": "frame"} if len(data) == 1:
            return True
        case {"op": "click", "x": x, "y": y} if len(data) == 3:
            return type(x) is int and type(y) is int and 0 <= x < 1280 and 0 <= y < 800
        case {"op": "key", "key": str(key)} if len(data) == 2:
            return key in _KEYS
        case {"op": "scroll", "deltaY": delta} if len(data) == 2:
            return type(delta) is int and -2000 <= delta <= 2000
        case {"op": "text", "text": str(value)} if len(data) == 2:
            return 0 < len(value) <= 1024 and all(ch.isprintable() for ch in value)
    return False


async def _receive(ws: WebSocket) -> dict[str, Any]:
    raw = await ws.receive_bytes()
    if len(raw) > 128 * 1024:
        raise ValueError
    data = json.loads(raw)
    if not isinstance(data, dict):
        raise ValueError
    return data


async def _exchange(
    reader: asyncio.StreamReader,
    writer: asyncio.StreamWriter,
    command: dict[str, Any],
    timeout: int,
) -> dict[str, Any]:
    async with asyncio.timeout(timeout):
        writer.write(
            json.dumps(command, ensure_ascii=False, separators=(",", ":")).encode() + b"\n"
        )
        await writer.drain()
        raw = await reader.readuntil(b"\n")
        response = json.loads(raw)
        if not isinstance(response, dict):
            raise ValueError
        return response


async def _reply(ws: WebSocket, response: dict[str, Any], origin: str, *, preflight: bool) -> bool:
    if response.get("ok") is False:
        reason = response.get("reason")
        await ws.send_json(
            {"ok": False, "reason": reason if reason in _REASONS else "unavailable"}
        )
        return False
    if response.get("ok") is not True:
        raise ValueError
    if preflight:
        if set(response) != {"ok", "ready"} or response["ready"] is not True:
            raise ValueError
    else:
        if (
            set(response) != {"ok", "image", "width", "height", "origin"}
            or response["origin"] != origin
            or response["width"] != 1280
            or response["height"] != 800
            or not isinstance(response["image"], str)
            or not response["image"].startswith(_IMAGE)
        ):
            raise ValueError
        image = base64.b64decode(response["image"][len(_IMAGE) :], validate=True)
        if not image.startswith(b"\xff\xd8") or not image.endswith(b"\xff\xd9"):
            raise ValueError
    await ws.send_json(response)
    return True


def create_vault_browser_router(
    store: VaultStore, auth_provider: AuthProvider | None
) -> APIRouter:
    router = APIRouter()
    slot = asyncio.Semaphore(1)

    @router.get("/browser")
    async def availability(request: Request, response: Response) -> dict[str, bool]:
        require_user(request, auth_provider)
        response.headers["Cache-Control"] = "private, no-store"
        if not _configured(request):
            raise HTTPException(404, "Private browser is unavailable")
        return {"available": True}

    @router.websocket("/browser")
    async def browser(ws: WebSocket) -> None:
        path = _configured(ws)
        user = auth_provider.get_user_id(ws) if auth_provider else None
        if not path or (auth_provider and not user) or slot.locked() or ws.url.query:
            await ws.close(code=1008)
            return
        async with slot:
            await ws.accept()
            writer = None
            submitting = False
            try:
                async with asyncio.timeout(300):
                    start = await asyncio.wait_for(_receive(ws), 5)
                    origin = _destination(start)

                    async def authorize() -> None:
                        current = await asyncio.to_thread(store.read_vault, user_id=user)
                        if (
                            not current.envelope
                            or current.binding != start["binding"]
                            or current.revision != start["revision"]
                        ):
                            raise ValueError

                    await authorize()
                    reader, writer = await asyncio.wait_for(
                        asyncio.open_unix_connection(path, limit=_LIMIT), 3
                    )
                    response = await _exchange(
                        reader, writer, {"op": "start", "url": start["url"], "origin": origin}, 30
                    )
                    if not await _reply(ws, response, origin, preflight=True):
                        return
                    submit = True
                    deadline = time.monotonic() + 10
                    while True:
                        data = await asyncio.wait_for(_receive(ws), deadline - time.monotonic())
                        if not _command_valid(data, submit=submit):
                            raise ValueError
                        await authorize()
                        submitting = submit
                        response = await _exchange(reader, writer, data, 25 if submit else 10)
                        if data["op"] != "frame":
                            deadline = time.monotonic() + 60
                        del data
                        submit = False
                        if not await _reply(ws, response, origin, preflight=False):
                            return
                        submitting = False
            except WebSocketDisconnect:
                return
            except Exception:  # noqa: BLE001 — no upstream content or secrets in diagnostics
                with contextlib.suppress(RuntimeError, OSError):
                    await ws.send_json(
                        {"ok": False, "reason": "uncertain" if submitting else "unavailable"}
                    )
            finally:
                if writer is not None:
                    writer.close()
                with contextlib.suppress(RuntimeError, OSError):
                    await ws.close()

    return router
