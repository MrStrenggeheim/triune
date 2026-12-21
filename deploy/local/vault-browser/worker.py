# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""One owner, one private Chromium process and one sign-in per systemd socket."""

from __future__ import annotations

import base64
import json
import os
import re
import secrets
import unicodedata
from pathlib import Path
from typing import Any, BinaryIO
from urllib.parse import unquote, urljoin, urlsplit

from playwright.sync_api import Browser, Route, sync_playwright

LOGIN = Path(__file__).with_name("protected-login.js").read_text(encoding="utf-8")
MAX_FRAME = 2 * 1024 * 1024
WIDTH, HEIGHT = 1280, 800
REASONS = {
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
KEYS = {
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
HOST = re.compile(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}")


class Refused(Exception):
    """Caller must discard this session. Never send exception details to the client."""


def require(condition: object) -> None:
    if not condition:
        raise Refused


def clean(value: object, limit: int) -> bool:
    return (
        isinstance(value, str)
        and 0 < len(value) <= limit
        and all(unicodedata.category(char) not in {"Cc", "Cs"} for char in value)
    )


def same_site(url: str, origin: str) -> bool:
    if not clean(url, 8192) or "\\" in url or any(c.isspace() for c in url):
        return False
    target = urlsplit(url)
    return (
        target.scheme == "https"
        and f"https://{target.netloc}" == origin
        and HOST.fullmatch(target.netloc) is not None
        and not target.netloc.endswith((".local", ".internal", ".localhost", ".home.arpa"))
    )


class PrivateBrowser:
    def __init__(self, browser: Browser):
        self.context = browser.new_context(
            viewport={"width": WIDTH, "height": HEIGHT},
            accept_downloads=False,
            java_script_enabled=False,
            service_workers="block",
            permissions=[],
        )
        self.page = self.context.new_page()
        self.page.set_default_timeout(5000)
        self.cdp = self.context.new_cdp_session(self.page)
        self.cdp.send("Page.enable")
        self.cdp.send("Browser.setDownloadBehavior", {"behavior": "deny"})
        self.context.on("page", self._block)
        self.page.on("download", self._block)
        self.page.on("frameattached", self._block)
        self.page.on("dialog", self._block)
        self.context.route("**/*", self._guard)
        self.origin = ""
        self.url = ""
        self.loader = ""
        self.world = 0
        self.password = ""
        self.blocked = False
        self.submitted = False
        self.post_seen = False
        self.active = False
        self.redirect: str | None = None

    def _block(self, _event: Any) -> None:
        self.blocked = True

    def _guard(self, route: Route) -> None:
        request = route.request
        if request.resource_type not in {"document", "stylesheet", "font"} or (
            request.resource_type != "document" and not same_site(request.url, self.origin)
        ):
            route.abort()
            return
        try:
            require(not self.blocked and same_site(request.url, self.origin))
            require(request.frame == self.page.main_frame)
            if request.method == "POST":
                require(request.is_navigation_request() and self.submitted)
                if not self.active:
                    require(not self.post_seen)
                    self.post_seen = True
            else:
                require(request.method == "GET")
            require(
                not self.password
                or (self.password not in request.url and self.password not in unquote(request.url))
            )
            # Inspect each response before Chromium receives it. Never replay a POST.
            response = route.fetch(max_redirects=0, max_retries=0, timeout=5000)
            if 300 <= response.status < 400:
                require(request.resource_type == "document" and self.submitted)
                require(response.status in {301, 302, 303})
                location = response.headers.get("location")
                require(location)
                target = urljoin(request.url, location or "")
                require(same_site(target, self.origin))
                self.redirect = target
                # The browser context shares cookies with route.fetch. Preserve redirect cookies.
                headers = (
                    {"set-cookie": response.headers["set-cookie"]}
                    if "set-cookie" in response.headers
                    else {}
                )
                route.fulfill(
                    status=200, content_type="text/html", body="<html></html>", headers=headers
                )
                return
            if request.resource_type == "document":
                require(response.status == 200)
                require(
                    response.headers.get("content-type", "").split(";")[0].strip().lower()
                    == "text/html"
                )
                require(
                    "content-disposition" not in response.headers
                    and "refresh" not in response.headers
                )
            route.fulfill(response=response)
        except Exception:  # noqa: BLE001 — no upstream errors may escape into browser diagnostics
            self.blocked = True
            route.abort()

    def _document(self) -> dict[str, Any]:
        require(not self.blocked and len(self.context.pages) == 1 and len(self.page.frames) == 1)
        frame = self.cdp.send("Page.getFrameTree")["frameTree"]["frame"]
        require(same_site(frame["url"], self.origin) and frame["securityOrigin"] == self.origin)
        return frame

    def _login(self, params: dict[str, Any]) -> str:
        outcome = self.cdp.send(
            "Runtime.callFunctionOn",
            {
                "executionContextId": self.world,
                "functionDeclaration": "function (args) {return globalThis.triuneLogin(args)}",
                "arguments": [{"value": {"origin": self.origin, "url": self.url, **params}}],
                "returnByValue": True,
            },
        )
        require("exceptionDetails" not in outcome)
        status = outcome["result"]["value"]
        if status in REASONS:
            raise Refused(status)
        return status

    def start(self, url: str, origin: str) -> dict[str, Any]:
        require(not self.url and clean(url, 2048) and same_site(url, origin))
        require("?" not in url and "#" not in url and url.startswith(origin + "/"))
        self.url = url
        self.origin = origin
        self.page.goto(url, wait_until="domcontentloaded", timeout=12000)
        frame = self._document()
        require(self.page.url == url)
        self.loader = frame["loaderId"]
        self.world = self.cdp.send(
            "Page.createIsolatedWorld",
            {"frameId": frame["id"], "worldName": "triune-private-sign-in"},
        )["executionContextId"]
        setup = self.cdp.send("Runtime.evaluate", {"contextId": self.world, "expression": LOGIN})
        require("exceptionDetails" not in setup and self._login({"probe": True}) == "ready")
        return {"ok": True, "ready": True}

    def submit(self, username: str, password: str) -> dict[str, Any]:
        require(
            self.world and not self.submitted and clean(username, 512) and clean(password, 16384)
        )
        self.submitted = True
        require(self._document()["loaderId"] == self.loader and self.page.url == self.url)
        self.password = password
        with self.page.expect_event(
            "framenavigated", predicate=lambda f: f == self.page.main_frame, timeout=11000
        ):
            status = self._login(
                {
                    "username": username,
                    "password": password,
                    "requestId": secrets.token_hex(16),
                    "submit": True,
                }
            )
            require(status == "submit_requested")
        self.page.wait_for_load_state("domcontentloaded")
        require(self.post_seen and self._document()["loaderId"] != self.loader)
        self.active = True
        return self.frame()

    def _safe_capture(self) -> str:
        frame = self._document()
        require(self.active and self.post_seen and frame["loaderId"] != self.loader)
        require(self.page.url == frame["url"] and not self.redirect)
        snapshot = self.cdp.send("DOMSnapshot.captureSnapshot", {"computedStyles": ["content"]})
        require(len(snapshot["documents"]) == 1)
        strings = snapshot["strings"]
        require(
            all(
                self.password not in value and self.password not in unquote(value)
                for value in strings
            )
        )
        dom = snapshot["documents"][0]["nodes"]
        for i, tag in enumerate(dom["nodeName"]):
            name = strings[tag]
            require(name not in {"IFRAME", "FRAME", "OBJECT", "EMBED", "CANVAS", "VIDEO"})
            if name in {"INPUT", "TEXTAREA", "META"}:
                row = dom["attributes"][i]
                attrs = {
                    strings[k].lower(): strings[v].lower()
                    for k, v in zip(row[::2], row[1::2], strict=True)
                }
                require(attrs.get("type") != "password" and attrs.get("http-equiv") != "refresh")
                require(
                    not any(
                        term in attrs.get("autocomplete", "")
                        for term in (
                            "password",
                            "username",
                            "one-time-code",
                            "cc-number",
                            "cc-csc",
                        )
                    )
                )
        require(self.password not in self.page.locator("body").inner_text())
        return frame["loaderId"]

    def frame(self) -> dict[str, Any]:
        for _ in range(3):
            if not self.redirect:
                break
            location, self.redirect = self.redirect, None
            self.page.goto(location, wait_until="domcontentloaded")
        loader = self._safe_capture()
        image = self.page.screenshot(type="jpeg", quality=75, timeout=3500)
        require(loader == self._safe_capture())
        return {
            "ok": True,
            "image": "data:image/jpeg;base64," + base64.b64encode(image).decode("ascii"),
            "width": WIDTH,
            "height": HEIGHT,
            "origin": self.origin,
        }

    def command(self, message: dict[str, Any]) -> dict[str, Any]:
        op = message["op"]
        if op == "start":
            return self.start(message["url"], message["origin"])
        if op == "submit":
            return self.submit(message["username"], message["password"])
        require(self.active)
        self._safe_capture()
        if op == "click":
            x, y = message["x"], message["y"]
            require(type(x) is int and type(y) is int and 0 <= x < WIDTH and 0 <= y < HEIGHT)
            self.page.mouse.click(x, y)
        elif op == "scroll":
            delta = message["deltaY"]
            require(type(delta) is int and -2000 <= delta <= 2000)
            self.page.mouse.wheel(0, delta)
        elif op == "key":
            require(message["key"] in KEYS)
            self.page.keyboard.press(message["key"])
        elif op == "text":
            require(clean(message["text"], 1024))
            self.page.keyboard.insert_text(message["text"])
        else:
            require(op == "frame")
        return self.frame()


def run(reader: BinaryIO, writer: BinaryIO) -> None:
    private = None
    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(
                executable_path=os.environ["TRIUNE_VAULT_CHROMIUM"],
                chromium_sandbox=True,
                headless=True,
                timeout=14000,
                args=["--enable-automation", "--no-proxy-server", "--disable-quic"],
            )
            private = PrivateBrowser(browser)
            while line := reader.readline(MAX_FRAME + 1):
                require(len(line) <= MAX_FRAME and line.endswith(b"\n"))
                message = json.loads(line)
                if message.get("op") == "close":
                    writer.write(b'{"ok":true}\n')
                    writer.flush()
                    break
                result = private.command(message)
                del message, line
                payload = json.dumps(result, separators=(",", ":")).encode() + b"\n"
                require(len(payload) <= MAX_FRAME)
                writer.write(payload)
                writer.flush()
            browser.close()
    except Exception as exc:  # noqa: BLE001 — terminal failure without diagnostic data
        reason = "unavailable"
        if private and private.submitted:
            reason = "uncertain"
        if isinstance(exc, Refused) and exc.args and exc.args[0] in REASONS:
            reason = exc.args[0]
        writer.write(
            json.dumps({"ok": False, "reason": reason}, separators=(",", ":")).encode() + b"\n"
        )
        writer.flush()


if __name__ == "__main__":
    # Never let browser or driver diagnostics reach the owner socket.
    with os.fdopen(os.dup(0), "rb") as source, os.fdopen(os.dup(1), "wb") as sink:
        with open(os.devnull, "r+b") as null:
            for fd in (0, 1, 2):
                os.dup2(null.fileno(), fd)
        run(source, sink)
