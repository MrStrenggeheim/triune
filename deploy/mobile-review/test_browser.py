# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Exercise the compiled app and the fixture together, without a live backend."""

import os
import unittest
from pathlib import Path
from urllib.parse import urlsplit

from playwright.async_api import Page, Response, Route, WebSocketRoute, async_playwright, expect
from review import BUILD, Demo, serve

from tests._helpers.browser import async_user_page


async def visit_privacy_notice(page: Page, url: str) -> None:
    privacy = page.get_by_role("link", name="Privacy policy")
    await expect(privacy).to_have_attribute("href", "/privacy/")
    async with page.expect_response(url + "/privacy/") as notice:
        await privacy.click()
    assert (await notice.value).status == 200
    await expect(page).to_have_url(url + "/privacy/")
    await expect(page.get_by_role("heading", name="Demo privacy notice")).to_be_visible()
    await expect(
        page.get_by_text("Reports are simulated and discarded.", exact=False)
    ).to_be_visible()
    await page.get_by_role("link", name="Return to demo").click()
    await expect(page.get_by_role("heading", name="Allow demo chat?")).to_be_visible()


async def exercise(page: Page, url: str, *, shell: str | None = None) -> None:
    blocked: list[str] = []
    errors: list[str] = []
    session_reads: list[str] = []

    async def limit_http(route: Route) -> None:
        if route.request.url.startswith(url + "/"):
            if urlsplit(route.request.url).path.startswith("/v1/sessions"):
                session_reads.append(route.request.method)
            await route.continue_()
        else:
            blocked.append(urlsplit(route.request.url).netloc)
            await route.abort()

    async def limit_socket(socket: WebSocketRoute) -> None:
        if socket.url.split("?")[0] == url.replace("http:", "ws:") + "/v1/sessions/updates":
            socket.connect_to_server()
        else:
            blocked.append(urlsplit(socket.url).netloc)
            await socket.close()

    def check_response(response: Response) -> None:
        if response.status < 400:
            return
        path = urlsplit(response.url).path
        if response.status == 404 and (
            path == "/v1/workbench-workspaces/resolve" or path.endswith("/resources/github")
        ):
            return  # The unmodified app probes for optional workspace capabilities.
        errors.append(f"{response.status} {path}")

    await page.context.route("**/*", limit_http)
    page.set_default_timeout(7000)
    await page.context.route_web_socket("**/*", limit_socket)
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.on("response", check_response)
    if shell:
        # Only the native shell marker. No native methods or device capabilities.
        await page.add_init_script(
            f"window.triuneNative = {{kind: '{shell}', storeRelease: true}}"
        )
    await page.goto(url + "/")
    allow = page.get_by_role("button", name="Allow for this launch")
    if shell:
        await expect(page.get_by_text("Local demo simulator")).to_be_visible(timeout=12_000)
        await visit_privacy_notice(page, url)
        await page.get_by_role("button", name="Don’t allow").click()
        await expect(
            page.get_by_text("Chat is paused on this device.", exact=False)
        ).to_be_visible()
        assert not session_reads, session_reads
        await allow.click()
    welcome = page.get_by_text("Synthetic chat with scripted replies", exact=False)
    await expect(welcome).to_be_visible(timeout=12_000)
    await expect(page.get_by_text("Test the glide.", exact=True)).to_have_count(0)
    composer = page.get_by_label("Message the agent", exact=True)
    send = page.get_by_role("button", name="Send", exact=True)
    for prompt, reply in [("plan", "Test the glide."), ("tip", "Fold both wings")]:
        await composer.fill(prompt, timeout=5000)
        async with page.expect_response("**/events", timeout=6000) as response:
            await send.click(timeout=5000)
        assert (await response.value).status == 202
        await expect(page.get_by_text(reply, exact=False)).to_be_visible(timeout=6000)
    if shell:
        await page.get_by_role("button", name="Report", exact=True).last.click()
        dialog = page.get_by_role("dialog")
        await expect(dialog).to_contain_text("simulated reports only")
        await dialog.get_by_label("Category").click()
        await page.get_by_role("option", name="Unsafe content").click()
        await dialog.get_by_role("textbox").fill("Sample only")
        async with page.expect_response("**/api/mobile/reports") as report:
            await dialog.get_by_role("button", name="Simulate report").click()
        receipt = await report.value
        assert receipt.request.post_data_json == {"category": "unsafe", "comment": "Sample only"}
        assert receipt.status == 201 and await receipt.json() == {"receipt": "demo-id"}
        await expect(dialog).to_contain_text("Simulation complete")
        await dialog.get_by_role("button", name="Done").click()
        await expect(page.get_by_text("Fold both wings", exact=False)).to_be_visible()
    await page.reload()
    if shell:
        await allow.click(timeout=12_000)
    await expect(page.get_by_text("Test the glide.", exact=True)).to_be_visible(timeout=12_000)
    await expect(page.get_by_text("Fold both wings", exact=False)).to_be_visible()
    if shell:
        await page.get_by_role("button", name="Open navigation", exact=True).click()
        await page.get_by_role("link", name="Settings", exact=True).click()
        directory = page.get_by_role("navigation", name="Settings sections")
        await directory.get_by_role("link", name="General", exact=True).click()
        await expect(page.get_by_role("button", name="Withdraw permission")).to_be_visible()
        await visit_privacy_notice(page, url)
        await allow.click()
        await expect(page.get_by_text("Fold both wings", exact=False)).to_be_visible()
    assert not blocked, blocked
    assert not errors, errors


class BrowserTest(unittest.IsolatedAsyncioTestCase):
    async def test_chat(self) -> None:
        await self.check_viewports([(390, 844, None), (1280, 900, None)])

    async def test_mobile_consent(self) -> None:
        await self.check_viewports([(390, 844, "ios"), (412, 915, "android")])

    async def check_viewports(self, views: list[tuple[int, int, str | None]]) -> None:
        demo = Demo(Path(os.getenv("TRIUNE_REVIEW_SPA", str(BUILD))))
        async with serve(demo) as url, async_playwright() as playwright:
            browser = await playwright.chromium.launch(env={"PATH": os.defpath})
            try:
                for width, height, shell in views:
                    with self.subTest(width=width, shell=shell):
                        async with async_user_page(
                            browser,
                            headers={},
                            viewport={"width": width, "height": height},
                            is_mobile=width < 600,
                            has_touch=width < 600,
                            service_workers="block",
                        ) as page:
                            await exercise(page, url, shell=shell)
            finally:
                await browser.close()
