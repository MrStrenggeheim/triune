"""Measure the production drop stroke in Chromium with the workspace theme and no backend."""

from io import BytesIO
from pathlib import Path
from subprocess import PIPE, Popen

from PIL import Image, ImageChops
from playwright.sync_api import expect, sync_playwright


def main():
    web = Path(__file__).resolve().parents[1]
    # The Storybook config supplies the production aliases and Tailwind without an API proxy.
    launch = """import {createServer} from 'vite';
    const server = await createServer({configFile:'vite.storybook.config.ts',logLevel:'error',
      cacheDir:'node_modules/.cache/drop-target-radius',
      optimizeDeps:{entries:['scripts/fixtures/drop-target-radius.html']},
      server:{host:'127.0.0.1',port:0,open:false}});
    await server.listen();
    console.log(server.resolvedUrls.local[0]);"""
    with Popen(
        ["node", "--input-type=module", "-e", launch], cwd=web, stdout=PIPE, text=True
    ) as server:
        try:
            url = server.stdout.readline().strip()
            if not url.startswith("http://127.0.0.1:"):
                raise RuntimeError(f"Vite failed to provide a loopback URL: {url!r}")
            with sync_playwright() as pw:
                browser = pw.chromium.launch()
                page = browser.new_page(reduced_motion="reduce")
                page.goto(url + "scripts/fixtures/drop-target-radius.html")
                for name, reference in [
                    ("folder-row", "folder-row"),
                    ("folder-group", "folder-row"),
                    ("view", "view-reference"),
                    ("session", "session"),
                    ("project", "project"),
                    ("sessions-section", "sessions-section"),
                ]:
                    host = page.locator("#" + name)
                    cue = host.locator("[data-drop-feedback]")
                    if name in {"session", "project", "sessions-section"}:
                        cue = page.locator(
                            f'[data-sidebar-outline-for="{name}"] [data-drop-feedback]'
                        )
                    stroke = cue.locator(".border-dashed")
                    expected = page.locator("#" + reference).evaluate(
                        "e => getComputedStyle(e).borderRadius"
                    )
                    assert expected != "0px", (name, expected)
                    expect(stroke).to_have_css("border-radius", expected)
                    expect(stroke).to_have_css("border-top-style", "dashed")
                    expect(stroke).to_have_css("border-top-width", "2px")
                    assert stroke.bounding_box() == host.bounding_box(), name
                    painted = Image.open(BytesIO(host.screenshot())).convert("RGB")
                    stroke.evaluate("e => e.style.visibility = 'hidden'")
                    background = Image.open(BytesIO(host.screenshot())).convert("RGB")
                    delta = ImageChops.difference(painted, background)
                    width, height = delta.size
                    assert delta.getbbox() == (0, 0, width, height), name
                    for x in (0, width - 1):
                        for y in (0, height - 1):
                            assert delta.getpixel((x, y)) == (0, 0, 0), (name, x, y)
                    print(f"{name}: {expected}, full bounds, four clear corner pixels")
                expect(page.locator("#folder-group")).to_have_css("border-radius", "0px")
                browser.close()
        finally:
            server.terminate()


if __name__ == "__main__":
    main()
