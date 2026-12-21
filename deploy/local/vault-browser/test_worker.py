# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Disposable service check. Run with the worker's restrictions. Never install with the service."""

import os
import runpy
import socket
import traceback
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import parse_qs

from playwright.sync_api import Error, Route, sync_playwright

worker = runpy.run_path(str(Path(__file__).with_name("worker.py")))
PrivateBrowser = worker["PrivateBrowser"]
Refused = worker["Refused"]
ORIGIN = "https://login.example.test"
FORM = """<!doctype html><link rel="stylesheet" href="https://assets.example.test/site.css">
<form action="/login" method="post">
<input name="username" autocomplete="username">
<input name="password" type="password" autocomplete="current-password">
<button>Sign in</button></form>
<script>document.body.innerText="Scripts should never run"</script>"""


def verify():
    assert not os.access("/home/agent", os.R_OK)
    with socket.socket() as sock:
        sock.settimeout(1)
        assert sock.connect_ex(("127.0.0.1", 6767)) != 0
    print("Home and local API unavailable", flush=True)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(
            executable_path=os.environ["TRIUNE_VAULT_CHROMIUM"],
            chromium_sandbox=True,
            headless=True,
            args=["--enable-automation", "--no-proxy-server", "--disable-quic"],
        )
        inspector = browser.new_browser_cdp_session()
        try:
            args = inspector.send("Browser.getBrowserCommandLine")["arguments"]
        except Error:
            pid = next(
                p["id"]
                for p in inspector.send("SystemInfo.getProcessInfo")["processInfo"]
                if p["type"] == "browser"
            )
            args = Path(f"/proc/{int(pid)}/cmdline").read_bytes().decode().split("\0")
        assert "--enable-automation" in args
        assert "--no-sandbox" not in args
        assert not any(a.startswith("--remote-debugging-port") for a in args)
        print("Chromium sandbox launch with private pipe", flush=True)
        for scenario in ("success", "reflect", "login_again", "redirect_out"):
            session = PrivateBrowser(browser)
            calls = []

            def fake(route, *, scenario=scenario, calls=calls, **kwargs):
                assert kwargs["max_redirects"] == 0 and kwargs["max_retries"] == 0
                req = route.request
                assert req.resource_type == "document"
                assert req.url.startswith(ORIGIN + "/")
                if req.method == "POST":
                    assert parse_qs(req.post_data) == {
                        "username": ["fixture-user"],
                        "password": ["fixture-pass"],
                    }
                    calls.append("post")
                    target = "/home" if scenario != "redirect_out" else "https://other.invalid/"
                    return SimpleNamespace(
                        status=303,
                        headers={
                            "location": target,
                            "set-cookie": "session=sample; Secure; HttpOnly; Path=/",
                        },
                    )
                if req.url.endswith("/home"):
                    assert "session=sample" in req.all_headers().get("cookie", "")
                    calls.append("signed")
                    html = {
                        "success": "<p>Welcome</p>",
                        "reflect": "<p>fixture-pass</p>",
                        "login_again": FORM,
                    }[scenario]
                else:
                    html = FORM
                return SimpleNamespace(
                    status=200, headers={"content-type": "text/html"}, body=html
                )

            route_fulfill = Route.fulfill

            def fulfill(route, *, response=None, original=route_fulfill, **kwargs):
                if response:
                    return original(route, content_type="text/html", body=response.body)
                return original(route, **kwargs)

            patches = [patch.object(Route, "fetch", fake), patch.object(Route, "fulfill", fulfill)]
            for item in patches:
                item.start()
            try:
                session.start(ORIGIN + "/login", ORIGIN)
                assert not calls
                print("Protected preflight with page scripts disabled", scenario, flush=True)
                try:
                    frame = session.submit("fixture-user", "fixture-pass")
                except (Refused, Error):
                    if scenario == "success":
                        raise
                    assert calls.count("post") == 1
                    print("Blocked unsafe frame", scenario, flush=True)
                    continue
                assert scenario == "success" and calls == ["post", "signed"]
                assert frame["image"].startswith("data:image/jpeg;base64,")
                assert session.command({"op": "scroll", "deltaY": 50})["ok"]
                print(
                    "POST, same-origin redirect, cookie and clean screenshot verified", flush=True
                )
            finally:
                session.context.close()
                for item in reversed(patches):
                    item.stop()
        browser.close()


if __name__ == "__main__":
    try:
        verify()
    except Exception as exc:  # noqa: BLE001 — expose file and line numbers only
        # Restrict the verification unit's journal to fixed source locations.
        print(
            type(exc).__name__,
            [
                (Path(frame.filename).name, frame.lineno)
                for frame in traceback.extract_tb(exc.__traceback__)
                if frame.filename.endswith(("worker.py", "test_worker.py"))
            ],
            flush=True,
        )
        raise SystemExit(1) from None
