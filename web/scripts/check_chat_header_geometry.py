"""Check production chat header geometry in Chromium against synthetic quota data."""

import re
from contextlib import ExitStack
from pathlib import Path
from select import select
from subprocess import PIPE, Popen
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

FIXTURE = "scripts/fixtures/chat-header-geometry.html"
SESSION = re.compile(r"/v1/sessions/(header-geometry-fixture-([012]))(/runtime-notices)?")
QUOTAS = [
    {
        "id": window,
        "provider": "codex",
        "window": window,
        "used_percent": percent,
        "observed_at": 1,
        "source_kind": "native",
    }
    for window, percent in [("five_hour", 25), ("seven_day", 82)]
]


def center(box):
    return box["x"] + box["width"] / 2, box["y"] + box["height"] / 2


def check_hits(control, points, context, *, expected=True):
    hits = control.evaluate(
        """(button, points) => points.map(([x, y]) =>
            button.contains(document.elementFromPoint(x, y)))""",
        points,
    )
    assert hits == [expected] * len(points), (context, points, hits, expected)


def load_fixture(page, url):
    def route_request(route):
        request = urlsplit(route.request.url)
        if not route.request.url.startswith(url):
            route.abort()
            return
        if request.path == "/v1/me":
            route.fulfill(json={"user_id": "local"})
            return
        match = SESSION.fullmatch(request.path)
        if not match:
            route.continue_()
            return
        session_id, count, notices = match.groups()
        if notices:
            route.fulfill(json={"data": [], "quotas": QUOTAS[: int(count)]})
        else:
            route.fulfill(json={"id": session_id, "total_cost_usd": 1.25})

    page.route("**/*", route_request)
    page.on("pageerror", lambda error: print(f"Fixture page error: {error}", flush=True))
    with ExitStack() as pending:
        for count in range(3):
            path = f"v1/sessions/header-geometry-fixture-{count}/runtime-notices"
            pending.enter_context(page.expect_response(url + path, timeout=15000))
        page.goto(url + FIXTURE, wait_until="domcontentloaded")
    expect(page.locator(".chat-header")).to_have_count(3, timeout=15000)
    page.evaluate("document.fonts.ready")


def check_header(page, width, touch, meter_count):
    context = f"{width}px, {'touch' if touch else 'mouse'}, {meter_count} meters"
    header = page.locator(f"#header-{meter_count} .chat-header")
    usage = header.get_by_role("button", name="Usage", exact=True)
    assert page.evaluate("matchMedia('(pointer: coarse)').matches") == touch, context
    # Desktop adds the menu when the session loads, independently of the quota response.
    if width >= 768:
        menu = header.get_by_role("button", name="Conversation actions", exact=True)
        expect(menu).to_be_visible()
    expect(usage).to_be_visible()
    if meter_count:
        expect(usage.get_by_text("5h", exact=True)).to_be_visible()
    if meter_count == 2:
        expect(usage.get_by_text("7d", exact=True)).to_be_visible()
    else:
        expect(usage.get_by_text("7d", exact=True)).to_have_count(0)
    if meter_count == 0:
        expect(usage.locator("svg")).to_be_visible()

    face = usage.locator("[data-header-action-surface]")
    face_box = (face if face.count() else usage).bounding_box()
    assert abs(face_box["height"] - 28) < 0.1, (context, face_box)
    if meter_count == 0:
        assert abs(face_box["width"] - 28) < 0.1, (context, face_box)
    x, y = center(face_box)

    names = ["Session actions", "Notifications"] if width < 768 else ["Notifications"]
    usage_right = x + max(face_box["width"], 44 if touch else 0) / 2
    for name in names:
        neighbor = header.get_by_role("button", name=name, exact=True)
        neighbor_face = neighbor.locator("[data-header-action-surface]")
        neighbor_box = neighbor.bounding_box()
        assert abs(center(neighbor_face.bounding_box())[1] - y) < 0.5, (context, name, face_box)
        assert usage_right <= neighbor_box["x"] + 0.1, (context, name, face_box, neighbor_box)
        check_hits(neighbor, [(neighbor_box["x"] + 1, y), center(neighbor_box)], (context, name))

    if touch:
        # Stay one CSS pixel inside the target so hit testing cannot round onto its neighbor.
        points = [(x + dx, y + dy) for dx in (-21, 0, 21) for dy in (-21, 0, 21)]
        check_hits(usage, points, context)
        page.touchscreen.tap(x, y - 20)
    else:
        assert abs(usage.bounding_box()["height"] - 28) < 0.1, context
        check_hits(usage, [(x, y - 15), (x, y + 15)], context, expected=False)
        usage.click()

    dialog = page.get_by_role("dialog", name="Conversation usage")
    expect(dialog).to_be_visible()
    expect(dialog.get_by_role("progressbar")).to_have_count(meter_count)
    page.keyboard.press("Escape")
    expect(dialog).to_be_hidden()
    target = "44px minimum hit area" if touch else "compact hit area"
    print(f"{context}: 28px face, aligned controls, {target}, Usage opens", flush=True)
    return face_box["x"], face_box["width"]


def main():
    web = Path(__file__).resolve().parents[1]
    # Use the same production CSS and aliases as the drop-target fixture.
    launch = """import {createServer} from 'vite';
    const [cacheDir, fixture] = process.argv.slice(1);
    const server = await createServer({configFile:'vite.storybook.config.ts',
      logLevel:'error', appType:'mpa', cacheDir,
      optimizeDeps:{entries:[fixture]},
      server:{host:'127.0.0.1',port:0,open:false,watch:null,ws:false,
        fs:{allow:[process.cwd(), cacheDir]}}});
    await server.listen();
    console.log(server.resolvedUrls.local[0]);"""
    with (
        TemporaryDirectory(prefix="triune-header-geometry-") as cache,
        Popen(
            ["node", "--input-type=module", "-e", launch, cache, FIXTURE],
            cwd=web,
            stdout=PIPE,
            text=True,
        ) as server,
    ):
        try:
            if not select([server.stdout], [], [], 30)[0]:
                raise RuntimeError("Timed out waiting for fixture Vite server")
            url = server.stdout.readline().strip()
            if not url.startswith("http://127.0.0.1:"):
                raise RuntimeError(f"Vite failed to provide a loopback URL: {url!r}")
            with sync_playwright() as pw:
                browser = pw.chromium.launch()
                for width, touch in [(1280, False), (360, False), (360, True), (900, True)]:
                    page = browser.new_page(
                        viewport={"width": width, "height": 800},
                        has_touch=touch,
                        is_mobile=width < 768 and touch,
                        reduced_motion="reduce",
                        service_workers="block",
                    )
                    try:
                        load_fixture(page, url)
                        faces = [check_header(page, width, touch, count) for count in range(3)]
                    finally:
                        page.close()
                    assert faces[1] == faces[2], (width, touch, faces[1], faces[2])
                browser.close()
        finally:
            server.terminate()


if __name__ == "__main__":
    main()
