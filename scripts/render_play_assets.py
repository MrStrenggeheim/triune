# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Render the two English Play listing assets from local sources using Chromium."""

import base64
from pathlib import Path

from playwright.sync_api import Route, sync_playwright

WEB = Path(__file__).resolve().parents[1] / "web"
SOURCES = WEB / "platform-assets/play"
LISTING = WEB / "android/app/src/main/play/listings/en-US/graphics"


def serve(route: Route) -> None:
    files = {
        "/feature.html": SOURCES / "feature.html",
        "/icon.html": SOURCES / "icon.html",
        "/public/triune-logo.svg": WEB / "public/triune-logo.svg",
    }
    asset = files.get(route.request.url.removeprefix("https://preview.invalid"))
    if not asset:
        route.abort()
        return
    route.fulfill(path=asset)


def main() -> None:
    """Render the checked-in design and the actual product mark without any network requests."""
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        page = browser.new_page(viewport={"width": 1024, "height": 500}, device_scale_factor=1)
        page.route("**/*", serve)
        page.goto("https://preview.invalid/feature.html")
        page.evaluate("document.fonts.ready")
        graphic = page.screenshot()
        page.goto("https://preview.invalid/icon.html")
        icon_url = page.locator("canvas[data-ready]").evaluate("canvas => canvas.toDataURL()")
        icon = base64.b64decode(icon_url.split(",", 1)[1], validate=True)
        browser.close()
    for folder, data, expected in [
        ("feature-graphic", graphic, (1024, 500, 8, 2)),
        ("icon", icon, (512, 512, 8, 6)),
    ]:
        import struct

        # PNG IHDR starts with width, height, bit depth and the PNG color type.
        if struct.unpack_from(">IIBB", data, 16) != expected or len(data) > 1024 * 1024:
            raise ValueError(f"Unexpected {folder} image format or size")
        destination = LISTING / folder / f"{folder}.png"
        destination.parent.mkdir(exist_ok=True, parents=True)
        destination.write_bytes(data)
        print(destination.relative_to(WEB.parent))


if __name__ == "__main__":
    main()
