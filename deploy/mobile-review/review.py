# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Local synthetic chat for a trusted, compiled Triune SPA. No application imports."""

from __future__ import annotations

import argparse
import asyncio
import json
import re
import uuid
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager, suppress
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from aiohttp import web

BUILD = Path(__file__).resolve().parents[2] / "triune/server/static/web-ui"
PRIVACY_STYLE = (Path(__file__).resolve().parents[1] / "mobile-site/style.css").read_text(
    encoding="utf-8"
)
LIFETIME = 15 * 60
MAX_CLIENTS = 32
MAX_TURNS = 20
VIEWER = "synthetic-guest"
REPORT_CATEGORIES = ("unsafe", "sexual", "hate", "harassment", "spam", "other")
COMPANION = {
    "version": 1,
    "demo": True,
    "operator": "Triune demo (simulated reports only)",
    "recipients": ["Local demo simulator"],
    "privacy_url": "/privacy/",
}
REPLIES = {
    "plan": "Demo plan\n\n1. Fold a paper plane.\n2. Test the glide.\n3. Adjust the wings.",
    "tip": "Demo tip\n\nFold both wings to the same height for a straighter glide.",
}
WELCOME = (
    "**Triune demo** · Synthetic chat with scripted replies only. "
    "No AI, tools or files. Use sample text only.\n\n"
    "Send **plan** for a paper plane checklist or **tip** for a flying tip. "
    "Reports are simulated and discarded. This demo lasts 15 minutes."
)
MODEL = {"id": "scripted", "model": "scripted", "displayName": "Scripted demo", "isDefault": True}
AGENT = {
    "id": "paper-plane",
    "object": "agent",
    "name": "Paper plane demo",
    "harness": "scripted",
    "mcp_servers": [],
    "policies": [],
    "terminals": [],
}
INFO = {
    "accounts_enabled": False,
    "single_user": False,
    "login_url": None,
    "needs_setup": False,
    "server_version": "synthetic-demo",
    "managed_sandboxes_enabled": False,
    "sandbox_providers": [],
    "sandbox_provider_capabilities": {},
    "enabled_connections": [],
    "sharing_mode": "off",
    "public_sharing_enabled": False,
    "smart_routing_enabled": False,
    "smart_routing_sources": {"external": False, "oss": False},
    "features": {},
    "harness_install_enabled": False,
    "installable_harnesses": [],
    "dictation_available": False,
    "branding": {
        "app_name": None,
        "heading": None,
        "logos": {"main": None, "loading": None, "favicon": None},
        "powered_by": True,
    },
}


def collection(*rows: dict[str, Any]) -> dict[str, Any]:
    return {
        "object": "list",
        "data": rows,
        "first_id": rows[0]["id"] if rows else None,
        "last_id": rows[-1]["id"] if rows else None,
        "has_more": False,
    }


EMPTY = collection()
READS = {
    "/v1/harness-identities": {"identities": []},
    "/v1/execution-defaults": {"new_chats": {}, "agents": {}},
    "/v1/me": {"user_id": VIEWER, "is_admin": False},
    "/v1/agents": collection(AGENT),
    "/v1/hosts": {"hosts": []},
    "/v1/projects": EMPTY,
    "/v1/projects/order": {"ordered_project_ids": None, "sort_mode": "alphabetical"},
    "/v1/extensions": EMPTY,
    "/v1/harnesses": {"data": [{"id": "scripted", "name": "Scripted demo"}], "setup_steps": {}},
    "/v1/preferences/session-orchestration": {"enabled": False, "server_enabled": False},
    "/v1/sessions/projects": [],
    "/v1/skills": {"skills": []},
}
CHAT_READS = {
    "/owner": {"owner": VIEWER},
    "/permissions": {"permissions": [], "next_cursor": None},
    "/queued-messages": {"data": [], "recovered": []},
    "/workspace": {"workspace": None, "host_id": None, "runner_id": None, "can_recover": False},
    "/agent": AGENT,
    "/runtime-notices": EMPTY,
    "/vault-requests": {"requests": []},
    "/child_sessions": EMPTY,
    "/activity": {"data": [], "coverage": "complete"},
    "/resources/terminals": EMPTY,
}


@dataclass
class Chat:
    id: str = field(default_factory=lambda: uuid.uuid4().hex)
    items: list[dict[str, Any]] = field(default_factory=list)
    streams: set[asyncio.Queue[bytes]] = field(default_factory=set)
    connections: set[asyncio.Task[Any]] = field(default_factory=set)

    def __post_init__(self) -> None:
        self.append("sample", "What can I try here?", WELCOME)

    def snapshot(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "object": "conversation",
            "title": "Scripted demo · Paper planes",
            "agent_id": AGENT["id"],
            "agent_name": AGENT["name"],
            "status": "idle",
            "created_at": 1_798_761_600,
            "updated_at": 1_798_761_600 + len(self.items),
            "labels": {},
            "harness": "scripted",
            "llm_model": MODEL["id"],
            "model_options": [MODEL],
        }

    def append(self, stable_id: str, prompt: str, reply: str) -> None:
        turn = f"turn-{len(self.items) // 2}"
        user = {
            "id": stable_id,
            "response_id": turn,
            "type": "message",
            "role": "user",
            "user_authored": True,
            "status": "completed",
            "content": [{"type": "input_text", "text": prompt}],
            "position": len(self.items),
        }
        answer = {
            "id": f"answer-{turn}",
            "response_id": turn,
            "type": "message",
            "role": "assistant",
            "phase": "final_answer",
            "status": "completed",
            "content": [{"type": "output_text", "text": reply}],
            "position": len(self.items) + 1,
        }
        self.items.extend([user, answer])
        status = {"conversation_id": self.id, "response_id": turn}
        consumed = {
            "item_id": stable_id,
            "type": "message",
            "data": {**user, "stable_id": stable_id},
        }
        events = [
            ("session.status", {**status, "status": "running"}),
            ("session.input.consumed", {"type": "session.input.consumed", "data": consumed}),
            ("response.output_item.done", {"item": answer}),
            ("response.completed", {"id": turn, "status": "completed", "output": []}),
            ("session.status", {**status, "status": "idle"}),
        ]
        frame = "".join(f"event: {event}\ndata: {json.dumps(data)}\n\n" for event, data in events)
        for stream in self.streams:
            stream.put_nowait(frame.encode())

    def send(self, event: object) -> web.Response:
        if not isinstance(event, dict):
            raise web.HTTPBadRequest
        match event:
            case {
                "type": "message",
                "data": {
                    "role": "user",
                    "stable_id": str(stable_id),
                    "content": [{"type": "input_text", "text": str(prompt), **block}],
                    **data,
                },
                **extra,
            } if not (block or data or extra) and re.fullmatch("[0-9a-f]{32}", stable_id):
                pass
            case _:
                raise web.HTTPBadRequest
        if prompt not in REPLIES:
            return web.json_response({"denied": True, "queued": False})
        for item in self.items:
            if item["id"] == stable_id:
                if item["content"][0]["text"] != prompt:
                    raise web.HTTPConflict
                break
        else:
            if len(self.items) >= (MAX_TURNS + 1) * 2:
                raise web.HTTPTooManyRequests
            self.append(stable_id, prompt, REPLIES[prompt])
        return web.json_response({"queued": True, "item_id": stable_id}, status=202)

    async def connect(self, request: web.Request) -> web.StreamResponse:
        if len(self.connections) >= 8:
            raise web.HTTPTooManyRequests
        task = asyncio.current_task()
        assert task is not None
        self.connections.add(task)
        try:
            if request.path == "/v1/sessions/updates":
                socket = web.WebSocketResponse(max_msg_size=4096, compress=False)
                await socket.prepare(request)
                async for _ in socket:
                    # The SPA keeps an updates socket open. Chat events use SSE only.
                    continue
                return socket
            stream: asyncio.Queue[bytes] = asyncio.Queue()
            self.streams.add(stream)
            try:
                response = web.StreamResponse(headers={"Content-Type": "text/event-stream"})
                await response.prepare(request)
                await response.write(b": ready\n\n")
                while True:
                    try:
                        frame = await asyncio.wait_for(stream.get(), timeout=10)
                    except TimeoutError:
                        frame = b": heartbeat\n\n"
                    await response.write(frame)
            finally:
                self.streams.remove(stream)
        finally:
            self.connections.remove(task)

    def close(self) -> None:
        for task in self.connections:
            task.cancel()
        self.items.clear()


TYPES = {
    ".js": "text/javascript",
    ".css": "text/css",
    ".woff2": "font/woff2",
    ".woff": "font/woff",
    ".ttf": "font/ttf",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".webmanifest": "application/manifest+json",
    ".html": "text/html",
}


def assets(root: Path) -> dict[str, tuple[bytes, str]]:
    """Snapshot only build assets. No request path ever reaches the filesystem."""
    directory = root / "assets"
    if root.is_symlink() or directory.is_symlink() or not directory.is_dir():
        raise ValueError("Expected a compiled SPA assets directory")
    files = [
        root / name
        for name in (
            "index.html",
            "ios-home-screen.js",
            "manifest.webmanifest",
            "favicon.svg",
            "apple-touch-icon.png",
            "triune-logo.svg",
            "pwa-192.png",
            "pwa-512.png",
        )
    ]
    files.extend(
        path
        for path in directory.iterdir()
        if re.fullmatch(r"[\w.-]+-[\w-]{8,12}\.(js|css|woff2?|ttf|svg|png)", path.name)
    )
    snapshot = {
        "/" + path.relative_to(root).as_posix(): (path.read_bytes(), TYPES[path.suffix])
        for path in files
        if not path.is_symlink() and path.is_file()
    }
    if "/index.html" not in snapshot or not any(
        name.endswith(".js") and name.startswith("/assets/index-") for name in snapshot
    ):
        raise ValueError("Missing compiled SPA entry point")
    return snapshot


async def read_json(request: web.Request) -> object:
    if request.content_type != "application/json":
        raise web.HTTPUnsupportedMediaType
    try:
        async with asyncio.timeout(5):
            return json.loads(await request.read())
    except TimeoutError:
        raise web.HTTPRequestTimeout from None
    except (ValueError, RecursionError):
        raise web.HTTPBadRequest from None


def simulate_report(report: object) -> web.Response:
    if not isinstance(report, dict) or report.keys() - {"category", "comment"}:
        raise web.HTTPUnprocessableEntity
    comment = report.get("comment", "")
    if (
        report.get("category") not in REPORT_CATEGORIES
        or not isinstance(comment, str)
        or len(comment) > 1000
    ):
        raise web.HTTPUnprocessableEntity
    return web.json_response({"receipt": "demo-id"}, status=201)


def loopback_port(request: web.Request) -> int:
    transport = request.transport
    if transport is None or request.remote != "127.0.0.1":
        raise web.HTTPForbidden
    port = transport.get_extra_info("sockname")[1]
    host = f"127.0.0.1:{port}"
    origins = request.headers.getall("Origin", [])
    requires_origin = request.method != "GET" or request.path == "/v1/sessions/updates"
    if (
        request.headers.getall("Host", []) != [host]
        or ((origins or requires_origin) and origins != [f"http://{host}"])
        or request.headers.get("Sec-Fetch-Site") not in (None, "none", "same-origin")
        or any(
            name in request.headers for name in ("Authorization", "Forwarded", "Content-Encoding")
        )
        # The SPA mirrors /v1/me. Only the random cookie selects a transcript.
        or request.headers.getall("X-Forwarded-Email", []) not in ([], [VIEWER])
        or any(
            name.lower().startswith("x-forwarded-") and name.lower() != "x-forwarded-email"
            for name in request.headers
        )
        or request.rel_url.raw_path != request.path
    ):
        raise web.HTTPForbidden
    return port


class Demo:
    def __init__(self, root: Path) -> None:
        self.files = assets(root)
        self.chats: dict[str, Chat] = {}
        self.timers: dict[str, asyncio.TimerHandle] = {}

    def expire(self, key: str) -> None:
        self.timers.pop(key).cancel()
        self.chats.pop(key).close()

    async def ios_stage(self, request: web.Request, response: web.StreamResponse) -> None:
        # Match only known routes, even when the redirect arrived without its cookie.
        path = request.rel_url.raw_path
        stage = {
            "/.well-known/triune.json": "manifest",
            "/": "root",
            "/v1/info": "info",
            "/v1/me": "identity",
            "/v1/sessions": "sessions",
        }.get(path)
        if not stage and path.startswith(("/c/", "/v1/sessions/")):
            for chat in self.chats.values():
                base = f"/v1/sessions/{chat.id}"
                stage = {
                    f"/c/{chat.id}": "page",
                    base: "session",
                    base + "/items": "items",
                    base + "/stream": "stream",
                    base + "/events": "send",
                }.get(path)
                if stage:
                    break
        if stage and request.method == ("POST" if stage == "send" else "GET"):
            print(f"ios-client {stage} {response.status}", flush=True)

    async def handle(self, request: web.Request) -> web.StreamResponse:
        port = loopback_port(request)
        get = request.method == "GET"
        path = request.path
        cookie = f"triune_demo_{port}"
        key = request.cookies.get(cookie, "")
        chat = self.chats.get(key)
        if get and path == "/":
            if chat:
                raise web.HTTPFound(f"/c/{chat.id}")
            if len(self.chats) >= MAX_CLIENTS:
                raise web.HTTPTooManyRequests
            key = uuid.uuid4().hex
            chat = self.chats[key] = Chat()
            self.timers[key] = asyncio.get_running_loop().call_later(LIFETIME, self.expire, key)
            redirect = web.HTTPFound(f"/c/{chat.id}")
            redirect.set_cookie(cookie, key, httponly=True, samesite="Strict", max_age=LIFETIME)
            raise redirect
        if get and path in ("/.well-known/triune.json", "/v1/info"):
            if path == "/v1/info":
                return web.json_response({**INFO, "mobile_companion": COMPANION})
            return web.json_response(
                {
                    "manifest_version": 1,
                    "server_version": INFO["server_version"],
                    "server_name": COMPANION["operator"],
                    "min_desktop_version": None,
                    "ui": {"server_picker": "sidebar"},
                    "auth": {"mode": "none", "session_cookie": None, "native_redirect_uris": None},
                    "mobile_companion": COMPANION,
                }
            )
        if get and path == "/privacy/":
            return web.Response(
                text=(
                    '<!doctype html><html lang="en"><head><meta charset="utf-8">'
                    '<meta name="viewport" content="width=device-width, initial-scale=1">'
                    "<title>Demo privacy notice</title>"
                    f"<style>{PRIVACY_STYLE}</style></head><body>"
                    '<header><div class="brand">Triune</div></header><main>'
                    "<h1>Demo privacy notice</h1>"
                    "<p>Triune synthetic demo. Use only plan or tip. Never enter private data.</p>"
                    "<p>This local simulator keeps sample chats in memory for 15 minutes. "
                    "Reports are simulated and discarded. "
                    "No tools, AI providers or forwarding.</p>"
                    "<p>The app can save drafts here. Close your disposable browser profile.</p>"
                    '<p><a href="/">Return to demo</a></p></main></body></html>'
                ),
                content_type="text/html",
            )
        if get and path == "/health":
            sessions = {chat.id: {"runner_online": True, "host_online": True}} if chat else {}
            return web.json_response({"status": "ok", "sessions": sessions})
        if not chat:
            raise web.HTTPForbidden(text="Open the demo root to start a new session.")
        base = f"/v1/sessions/{chat.id}"
        if request.method == "POST" and path in ("/api/mobile/reports", base + "/events"):
            body = await read_json(request)
            if self.chats.get(key) is not chat:
                raise web.HTTPForbidden
            return simulate_report(body) if path == "/api/mobile/reports" else chat.send(body)
        if get:
            if path == f"/c/{chat.id}":
                path = "/index.html"
            if path in self.files:
                body, mime = self.files[path]
                return web.Response(body=body, content_type=mime)
            if path in READS:
                return web.json_response(READS[path])
            if path == "/v1/sessions":
                return web.json_response(collection(chat.snapshot()))
            if path == "/v1/sessions/updates":
                return await chat.connect(request)
        if path == base and get:
            return web.json_response(chat.snapshot())
        if path.startswith(base + "/"):
            resource = path[len(base) :]
            if get and resource in CHAT_READS:
                return web.json_response(CHAT_READS[resource])
            if get and resource == "/items":
                return web.json_response(collection(*reversed(chat.items)))
            if get and resource == "/stream":
                return await chat.connect(request)
            if request.method == "PUT" and resource == "/read-state":
                return web.Response(status=204)
        return web.json_response({"detail": "Unavailable in this synthetic demo."}, status=404)


async def headers(_request: web.Request, response: web.StreamResponse) -> None:
    response.headers.update(
        {
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
            "X-Content-Type-Options": "nosniff",
            "X-DNS-Prefetch-Control": "off",
            "Permissions-Policy": "camera=(), microphone=(), geolocation=(), display-capture=()",
            "Content-Security-Policy": (
                "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
                "font-src 'self' data:; img-src 'self' data:; connect-src 'self'; "
                "manifest-src 'self'; "
                "worker-src 'none'; frame-ancestors 'none'; form-action 'none'; base-uri 'self'; "
                "sandbox allow-scripts allow-same-origin allow-forms"
            ),
        }
    )


@asynccontextmanager
async def serve(demo: Demo, port: int = 0, *, ios_client: bool = False) -> AsyncGenerator[str]:
    app = web.Application(client_max_size=4096)
    app.router.add_route("*", "/{path:.*}", demo.handle)
    app.on_response_prepare.append(headers)
    if ios_client:
        app.on_response_prepare.append(demo.ios_stage)
    runner = web.AppRunner(app, access_log=None, auto_decompress=False, handler_cancellation=True)
    await runner.setup()
    try:
        await web.TCPSite(runner, "127.0.0.1", port).start()
        yield f"http://127.0.0.1:{runner.addresses[0][1]}"
    finally:
        for key in list(demo.chats):
            demo.expire(key)
        await runner.cleanup()


async def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--spa", type=Path, default=BUILD)
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument(
        "--ios-client",
        type=Path,
        metavar="PORT_FILE",
        help="Hand off the ephemeral port privately and report only synthetic iOS stages.",
    )
    args = parser.parse_args()
    if args.ios_client and args.port:
        parser.error("--ios-client requires an ephemeral port")
    async with serve(Demo(args.spa), args.port, ios_client=bool(args.ios_client)) as url:
        if args.ios_client:
            with args.ios_client.open("x") as handoff:
                handoff.write(str(urlsplit(url).port))
        else:
            print(
                f"Triune synthetic demo · open {url}/ in an isolated browser. Ctrl+C to stop.",
                flush=True,
            )
        await asyncio.Event().wait()


if __name__ == "__main__":
    with suppress(KeyboardInterrupt):
        asyncio.run(main())
