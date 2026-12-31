# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""HTTP and isolation checks using only synthetic inputs."""

import asyncio
import unittest
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from aiohttp import ClientPayloadError, ClientSession, CookieJar, WSMsgType
from review import Demo, serve


def event(prompt: str) -> dict:
    return {
        "type": "message",
        "data": {
            "role": "user",
            "stable_id": "a" * 32,
            "content": [{"type": "input_text", "text": prompt}],
        },
    }


class FixtureTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "assets").mkdir()
            (root / "index.html").write_text("synthetic")
            (root / "assets/index-12345678.js").write_text("// fixture")
            (root / "assets/nope-12345678.js").symlink_to(root / "index.html")
            (root / "unlisted.txt").write_text("unlisted")
            self.demo = Demo(root)
        self.url = await self.enterAsyncContext(serve(self.demo))
        self.assertTrue(self.url.startswith("http://127.0.0.1:"))
        self.origin = {"Origin": self.url}
        self.client = await self.client_context()

    async def client_context(self, url: str | None = None) -> ClientSession:
        # IP literal cookies are needed for this private loopback origin.
        return await self.enterAsyncContext(
            ClientSession(url or self.url, cookie_jar=CookieJar(unsafe=True))
        )

    async def start(self, client: ClientSession) -> str:
        page = await client.get("/")
        self.assertEqual(await page.text(), "synthetic")
        self.assertEqual(page.headers["Cache-Control"], "no-store")
        self.assertIn("connect-src 'self'", page.headers["Content-Security-Policy"])
        return "/v1/sessions/" + page.url.name

    async def test_ios_stages(self) -> None:
        output = StringIO()
        with redirect_stdout(output):
            await self.client.get("/.well-known/triune.json")
            self.assertFalse(output.getvalue())

            async with serve(self.demo, ios_client=True) as url:
                client = await self.client_context(url)
                await client.get("/.well-known/triune.json")
                self.assertFalse(self.demo.chats)
                self.assertFalse(self.demo.timers)
                base = await self.start(client)
                await client.get("/assets/index-12345678.js")
                await client.get("/unlisted.txt")
                await client.get("/c/" + "f" * 32)
                await client.get(base + "/items/extra")
                await client.get("/v1/me?ignored=private")
                await client.get("/v1/info")
                await client.get(base + "/items")
                await client.post(base + "/events", json=event("tip"), headers={"Origin": url})
                client.cookie_jar.clear()
                await client.get(base.replace("/v1/sessions/", "/c/"))
        self.assertEqual(
            output.getvalue().splitlines(),
            [
                "ios-client manifest 200",
                "ios-client root 302",
                "ios-client page 200",
                "ios-client identity 200",
                "ios-client info 200",
                "ios-client items 200",
                "ios-client send 202",
                "ios-client page 403",
            ],
        )

    async def test_capabilities_and_discarded_reports(self) -> None:
        manifest = await (await self.client.get("/.well-known/triune.json")).json()
        info = await (await self.client.get("/v1/info")).json()
        companion = manifest["mobile_companion"]
        self.assertEqual(companion, info["mobile_companion"])
        self.assertIs(type(companion["version"]), int)
        self.assertEqual(companion["version"], 1)
        self.assertIs(companion["demo"], True)
        self.assertEqual(companion["recipients"], ["Local demo simulator"])
        self.assertEqual(manifest["auth"]["mode"], "none")
        self.assertEqual(companion["privacy_url"], "/privacy/")
        notice = await self.client.get(companion["privacy_url"], allow_redirects=False)
        self.assertEqual(notice.status, 200)
        self.assertEqual(notice.content_type, "text/html")
        self.assertIn("Reports are simulated", await notice.text())
        route = "/api/mobile/reports"
        report = {"category": "unsafe", "comment": "test report"}
        post = self.client.post
        self.assertEqual((await post(route, json=report, headers=self.origin)).status, 403)
        base = await self.start(self.client)
        preferences = await self.client.get("/v1/preferences/session-orchestration")
        self.assertEqual(preferences.status, 200)
        self.assertEqual(await preferences.json(), {"enabled": False, "server_enabled": False})
        before = await (await self.client.get(base + "/items")).json()
        for body in [report, {"category": "unsafe"}, {"category": "other", "comment": "x" * 1000}]:
            response = await post(route, json=body, headers=self.origin)
            self.assertEqual(response.status, 201)
            self.assertEqual(await response.json(), {"receipt": "demo-id"})
        for body in [
            {},
            {"category": "unknown"},
            {**report, "comment": []},
            {**report, "file": 1},
            {**report, "comment": "x" * 1001},
        ]:
            self.assertEqual((await post(route, json=body, headers=self.origin)).status, 422)
        self.assertEqual(before, await (await self.client.get(base + "/items")).json())

    async def test_private_chat_and_retries(self) -> None:
        first = await self.start(self.client)
        other = await self.client_context()
        second = await self.start(other)
        self.assertNotEqual(first, second)
        self.assertEqual((await other.get(first + "/items")).status, 404)
        self.assertEqual((await other.get(first.replace("/v1/sessions/", "/c/"))).status, 404)
        for prompt, expected in [("plan", 202), ("plan", 202), ("tip", 409)]:
            response = await self.client.post(
                first + "/events", json=event(prompt), headers=self.origin
            )
            self.assertEqual(response.status, expected)
        self.assertEqual(await self.start(self.client), first)
        items = await (await self.client.get(first + "/items")).json()
        self.assertEqual(len(items["data"]), 4)
        self.assertIn("Test the glide", items["data"][0]["content"][0]["text"])
        self.assertEqual(len((await (await other.get(second + "/items")).json())["data"]), 2)

    async def test_expiry_terminates_stream(self) -> None:
        with patch("review.LIFETIME", 1):
            base = await self.start(self.client)
        stream = await self.client.get(base + "/stream")
        self.assertEqual(await stream.content.readline(), b": ready\n")
        socket = await self.client.ws_connect("/v1/sessions/updates", origin=self.url)
        async with asyncio.timeout(2):
            with self.assertRaises(ClientPayloadError):
                await stream.read()
            self.assertIn((await socket.receive()).type, (WSMsgType.CLOSED, WSMsgType.CLOSE))
        self.assertFalse(self.demo.chats)
        self.assertFalse(self.demo.timers)
        self.assertEqual((await self.client.get(base + "/items")).status, 403)
        self.assertNotEqual(await self.start(self.client), base)

    async def test_capacity_limits(self) -> None:
        base = await self.start(self.client)
        with patch("review.MAX_CLIENTS", 1):
            other = await self.client_context()
            self.assertEqual((await other.get("/")).status, 429)
        with patch("review.MAX_TURNS", 0):
            response = await self.client.post(
                base + "/events", json=event("tip"), headers=self.origin
            )
            self.assertEqual(response.status, 429)

    async def test_deny_unavailable_operations(self) -> None:
        base = await self.start(self.client)
        for path in [
            "/unlisted.txt",
            "/assets/nope-12345678.js",
            "/assets/index-12345678.js.map",
            "/auth/login",
            "/v1/unknown",
            base + "/resources/files",
        ]:
            self.assertEqual((await self.client.get(path)).status, 404, path)
        for path in ["/v1/sessions", base + "/resources/terminals", base + "/resources/files"]:
            self.assertEqual((await self.client.post(path, headers=self.origin)).status, 404)
        for headers in [
            {},
            {"Host": "invalid.test", **self.origin},
            {"Origin": "null"},
            {"Origin": "http://127.0.0.1:1"},
            {"Sec-Fetch-Site": "cross-site", **self.origin},
            {"X-Forwarded-Host": "invalid.test", **self.origin},
            {"X-Forwarded-Email": "demo", **self.origin},
        ]:
            response = await self.client.post(base + "/events", json=event("tip"), headers=headers)
            self.assertEqual(response.status, 403)
        payload = event("plan")
        payload["data"]["content"].append({"type": "file"})
        for invalid in [[], payload, {"type": "tool"}, {**event("plan"), "extra": 1}]:
            result = await self.client.post(base + "/events", json=invalid, headers=self.origin)
            self.assertEqual(result.status, 400)
        result = await self.client.post(base + "/events", json=event("other"), headers=self.origin)
        self.assertTrue((await result.json())["denied"])
        result = await self.client.post(
            base + "/events", json=event("x" * 4097), headers=self.origin
        )
        self.assertEqual(result.status, 413)
        result = await self.client.post(base + "/events", data=b"unsupported", headers=self.origin)
        self.assertEqual(result.status, 415)
        self.assertEqual(len((await (await self.client.get(base + "/items")).json())["data"]), 2)
