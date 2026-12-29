# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Check a local preview using Chromium and save one full-page image per route."""

import argparse
from functools import partial
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import urlsplit

from build_site import main as build
from playwright.sync_api import Browser, Page, Route, sync_playwright

from tests._helpers.browser import user_page

CAPTURES = {"privacy": (1280, "light"), "support": (390, "dark"), "deletion": (390, "light")}


class PreviewHandler(SimpleHTTPRequestHandler):
    def log_request(self, code="-", size="-"):
        if code != HTTPStatus.OK:
            super().log_request(code, size)


def exercise(page: Page, origin: str, folder: Path, width: int, theme: str) -> None:
    errors = []

    def local_only(route: Route) -> None:
        if route.request.url.startswith(origin + "/triune/"):
            route.continue_()
        else:
            errors.append("Unexpected request outside the project")
            route.abort()

    page.route("**/*", local_only)
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.on("requestfailed", lambda request: errors.append(request.url))
    page.on("response", lambda response: None if response.ok else errors.append(response.url))
    page.set_default_timeout(4000)
    for slug, capture in CAPTURES.items():
        path = f"/triune/{slug}/"
        page.mouse.move(0, 0)
        page.goto(origin + path)
        assert page.get_by_role("heading", level=1).count() == 1
        assert page.locator("meta[name=robots]").get_attribute("content") == "noindex"
        assert page.locator("a[href^='mailto:'], script, form").count() == 0
        assert page.locator("img").evaluate("img => img.naturalWidth > 0")
        nav = page.get_by_role("navigation")
        assert nav.locator("a[aria-current=page]").get_attribute("href") == path
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        assert nav.evaluate("nav => [...nav.children].every(a => a.offsetHeight >= 44)")
        if width == 320:
            page.evaluate("document.documentElement.style.fontSize = '200%'")
            assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
            page.evaluate("document.documentElement.style.fontSize = ''")
        if capture == (width, theme):
            page.screenshot(path=folder / f"{slug}.png", full_page=True)
        page.keyboard.press("Tab")
        assert page.locator(":focus").get_attribute("href") == "#main"
        page.keyboard.press("Enter")
        assert page.locator("main:focus").count() == 1
        links = page.locator("a").evaluate_all("links => links.map(a => a.href)")
        for href in links:
            assert href.startswith(origin + "/triune/")
            target = urlsplit(href)
            assert (folder / "preview" / target.path.lstrip("/")).exists()
            if target.fragment:
                page.goto(href)
                assert page.locator(f"#{target.fragment}").count() == 1
        page.goto(origin + path)
        page.reload()
        page.keyboard.press("Tab")
        page.keyboard.press("Tab")
        assert nav.locator("a:focus").evaluate("a => getComputedStyle(a).outlineStyle === 'solid'")
        page.keyboard.press("Enter")
        page.wait_for_url(origin + "/triune/privacy/")
        nav.get_by_role("link", name="Support").click()
        page.wait_for_url(origin + "/triune/support/")
    assert not errors, errors
    print(f"Checked all pages at {width}px in {theme} mode")


def review(browser: Browser, origin: str, folder: Path) -> None:
    for width in (320, 390, 1280):
        for theme in ("light", "dark"):
            with user_page(
                browser,
                headers={},
                viewport={"width": width, "height": 844},
                color_scheme=theme,
                has_touch=width < 600,
            ) as page:
                exercise(page, origin, folder, width, theme)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path, help="New directory for preview and screenshots")
    folder = parser.parse_args().folder
    folder.mkdir(parents=True, exist_ok=False)
    build(["preview", str(folder / "preview")])
    handler = partial(PreviewHandler, directory=str(folder / "preview"))
    with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
        thread = Thread(target=server.serve_forever)
        thread.start()
        try:
            with sync_playwright() as playwright:
                browser = playwright.chromium.launch()
                review(browser, f"http://127.0.0.1:{server.server_port}", folder)
                browser.close()
        finally:
            server.shutdown()
            thread.join()
