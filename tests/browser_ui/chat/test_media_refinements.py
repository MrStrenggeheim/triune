# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Compiled media geometry and controls with the existing chat wire fixture."""

from __future__ import annotations

import io
import re
from itertools import pairwise
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import pytest
from PIL import Image, ImageDraw
from playwright.sync_api import Page, Route, expect

from tests.browser_ui.chat.session_contract import ChatSessionContract, message_item
from tests.browser_ui.files.test_video_rendering import recording as recording


def test_final_file_card_and_chip_share_one_read_only_tab(
    page: Page, chat_session_contract: ChatSessionContract
) -> None:
    chat = chat_session_contract
    chat.update_session(title="Review chat")
    chat.contract.json(f"/v1/sessions/{chat.session_id}/comments", [])
    filename = "notes.md"
    file = f"/v1/sessions/{chat.session_id}/resources/files/notes"
    markdown = b"# Review notes\n\nOne captured version."
    chat.contract.json(
        file,
        {"name": filename, "metadata": {"bytes": len(markdown), "content_type": "text/markdown"}},
    )
    chat.contract.route(
        chat.contract._matcher(f"{file}/content"),
        lambda route: route.fulfill(content_type="text/markdown", body=markdown),
    )
    reply = (
        "See [the notes](attachment:notes).\n\n"
        '```triune-file\n{"file_id":"notes","name":"notes.md"}\n```'
    )
    chat.set_items([message_item("files", "assistant", reply, response_id="files")])
    page.add_init_script("localStorage.setItem('triune:file-opening','same')")
    page.goto(chat.url)
    card = page.locator(".chat-attachment-footer")
    card.get_by_role("button", name=filename, exact=True).click(timeout=25_000)
    viewer = page.get_by_test_id("file-viewer")
    expect(viewer.get_by_role("heading", name="Review notes")).to_be_visible(timeout=15_000)
    expect(page.get_by_role("dialog")).to_have_count(0)
    expect(page.get_by_role("tablist")).to_have_count(1)
    header = viewer.locator(".workspace-control-header").first
    expect(header).to_contain_text("Review chat")
    header.get_by_role("button", name="View mode: Preview").click()
    expect(page.get_by_role("menuitem", name="Edit", exact=True)).to_have_count(0)
    page.get_by_role("menuitem", name="Source", exact=True).click()
    expect(viewer.locator(".monaco-editor")).to_be_visible(timeout=15_000)
    page.get_by_role("tab", name="Review chat", exact=True).click()
    page.get_by_role("button", name="the notes", exact=True).click()
    expect(page.get_by_role("tab", name=filename, exact=True)).to_have_count(1)
    expect(viewer.locator(".monaco-editor")).to_be_visible()
    header.get_by_role("button", name="View settings").click()
    with page.expect_download() as downloaded:
        page.get_by_role("menuitem", name="Download file", exact=True).click()
    assert Path(downloaded.value.path()).read_bytes() == markdown


def test_zoom_keeps_a_distant_raster_page(
    page: Page, chat_session_contract: ChatSessionContract
) -> None:
    """Exercise real PDF.js layout, cancellation and range requests with a small scan."""
    chat = chat_session_contract
    page.set_viewport_size({"width": 1366, "height": 852})
    page.emulate_media(reduced_motion="reduce")
    page.add_init_script("localStorage.setItem('triune:file-opening','same')")
    chat.contract.json(f"/v1/sessions/{chat.session_id}/comments", [])
    sheet = Image.new("L", (768, 1024), 240)
    target = Image.new("L", sheet.size, 32)
    buffer = io.BytesIO()
    sheet.save(buffer, "PDF", save_all=True, append_images=[sheet] * 37 + [target, sheet])
    pdf = buffer.getvalue()
    path = f"/v1/sessions/{chat.session_id}/resources/files/scan"
    chat.contract.json(
        path,
        {"name": "scan.pdf", "metadata": {"bytes": len(pdf), "content_type": "application/pdf"}},
    )
    reads = []

    def serve(route: Route) -> None:
        headers = route.request.headers
        match = re.fullmatch(r"bytes=(\d+)-(\d+)", headers["range"])
        assert match
        start, end = map(int, match.groups())
        end = min(end, len(pdf) - 1)
        if start:
            assert headers["if-match"] == '"scan"'
        reads.append(start)
        route.fulfill(
            status=206,
            content_type="application/pdf",
            headers={"ETag": '"scan"', "Content-Range": f"bytes {start}-{end}/{len(pdf)}"},
            body=pdf[start : end + 1],
        )

    chat.contract.route(chat.contract._matcher(path + "/content"), serve)
    item = message_item("scan", "assistant", "Review scan", response_id="scan")
    item["content"].append({"type": "output_file", "file_id": "scan", "filename": "scan.pdf"})
    chat.set_items([item])
    page.goto(chat.url)
    page.get_by_role("button", name="scan.pdf", exact=True).click(timeout=25_000)
    viewer = page.get_by_label("PDF document")
    expect(viewer.locator('[data-pdf-page="1"] canvas')).to_be_visible(timeout=15_000)
    assert reads[0] == 0 and any(reads)
    field = page.get_by_label("Page number")
    field.fill("39")
    field.press("Enter")
    canvas = viewer.locator('[data-pdf-page="39"] canvas')
    expect(canvas).to_be_visible()
    for _ in range(8):
        page.get_by_role("button", name="Zoom in", exact=True).click()
    expect(canvas).to_be_in_viewport()
    expect(canvas).to_be_visible()
    expect(field).to_have_value("39")
    assert canvas.evaluate("c => c.getContext('2d').getImageData(6,6,1,1).data[0]") < 60
    canvases = viewer.locator("canvas")
    assert canvases.count() <= 4
    assert canvases.evaluate_all("cs => cs.reduce((n,c) => n + c.width*c.height, 0)") <= 24_000_000


@pytest.mark.parametrize(
    "width",
    [
        pytest.param(1366, id="desktop"),
        pytest.param(
            390,
            marks=pytest.mark.browser_context_args(device_scale_factor=3, has_touch=True),
            id="phone",
        ),
    ],
)
def test_native_image_pixel_contrast(
    page: Page, chat_session_contract: ChatSessionContract, width: int
) -> None:
    """A half-pixel translation can blend alternating black and white columns into gray."""
    page.set_viewport_size({"width": width, "height": 844})
    page.emulate_media(reduced_motion="reduce")
    chat = chat_session_contract
    image = Image.new("L", (4097, 1025), 255)
    draw = ImageDraw.Draw(image)
    for column in range(0, image.width, 2):
        draw.line((column, 0, column, image.height), fill=0)
    buffer = io.BytesIO()
    image.save(buffer, "PNG")
    path = f"/v1/sessions/{chat.session_id}/resources/files/stripes"
    chat.contract.json(
        path,
        {"name": "stripes.png", "metadata": {"bytes": buffer.tell(), "content_type": "image/png"}},
    )
    chat.contract.route(
        chat.contract._matcher(path + "/content"),
        lambda route: route.fulfill(body=buffer.getvalue(), content_type="image/png"),
    )
    item = message_item("scan", "user", "", response_id="scan")
    item["content"].append(
        {"type": "input_image", "file_id": "stripes", "filename": "stripes.png"}
    )
    chat.set_items([item])
    page.goto(chat.url)
    page.get_by_role("button", name="Zoom image: stripes.png", exact=True).click(timeout=25_000)
    dialog = page.get_by_role("dialog")
    native = dialog.get_by_role("button", name="Native pixels")
    native.click()
    expect(native).to_have_attribute("aria-pressed", "true")
    displayed = dialog.get_by_test_id("lightbox-stage").locator("img")
    page.wait_for_function(
        "img => Math.abs(img.getBoundingClientRect().width * devicePixelRatio"
        " - img.naturalWidth) < 1",
        arg=displayed.element_handle(),
    )
    box = displayed.bounding_box()
    assert box
    assert box["width"] * page.evaluate("devicePixelRatio") == pytest.approx(image.width, abs=1)
    pixels = Image.open(io.BytesIO(page.screenshot(animations="disabled"))).convert("L")
    middle = pixels.width // 2
    row = [pixels.getpixel((x, pixels.height // 2)) for x in range(middle - 32, middle + 32)]
    assert min(abs(left - right) for left, right in pairwise(row)) >= 240


def _open_user_image_batch(
    page: Page,
    chat: ChatSessionContract,
    width: int,
    *,
    text: str,
    dimensions: tuple[tuple[int, int], tuple[int, int]],
) -> None:
    page.set_viewport_size({"width": width, "height": 900})
    page.emulate_media(reduced_motion="reduce")
    item = message_item("media-user", "user", text, response_id="media-turn")
    for name, image_size in zip(("first", "second"), dimensions, strict=True):
        buffer = io.BytesIO()
        Image.new("RGBA", image_size, (104, 81, 139, 100)).save(buffer, format="PNG")
        png = buffer.getvalue()
        route = f"/v1/sessions/{chat.session_id}/resources/files/{name}"
        chat.contract.json(
            route,
            {"name": f"{name}.png", "metadata": {"bytes": len(png), "content_type": "image/png"}},
        )
        chat.contract.route(
            chat.contract._matcher(route + "/content"),
            lambda route, _request, data=png: route.fulfill(body=data, content_type="image/png"),
        )
        item["content"].append({"type": "input_image", "file_id": name, "filename": f"{name}.png"})
    chat.set_items([item])
    page.goto(chat.url)
    expect(page.get_by_label("Message the agent")).to_be_visible(timeout=30_000)


@pytest.mark.parametrize(
    "width",
    [
        pytest.param(1440, id="desktop"),
        pytest.param(320, id="narrow"),
        pytest.param(1440, marks=pytest.mark.browser_context_args(has_touch=True), id="touch"),
    ],
)
def test_adaptive_preview_footer_density(
    page: Page, chat_session_contract: ChatSessionContract, output_path: str, width: int
) -> None:
    _open_user_image_batch(
        page,
        chat_session_contract,
        width,
        text="Compare these screenshots.",
        dimensions=((800, 400), (360, 720)),
    )
    image = page.get_by_role("img", name="first.png", exact=True)
    expect(image).to_have_js_property("naturalWidth", 800)
    expect(page.get_by_text("Compare these screenshots.", exact=True)).to_be_visible()
    batch = page.get_by_role("group", name="Media previews")
    cards = batch.get_by_test_id("chat-attachment")
    expect(cards.nth(1).get_by_role("img")).to_have_js_property("naturalWidth", 360)
    assert batch.evaluate("node => node.scrollWidth <= node.clientWidth + 1")
    first, second = [card.bounding_box() for card in cards.all()]
    assert first and second
    bubble = page.locator(
        '[data-user-message-id="media-user"] [data-slot="message-content"]'
    ).bounding_box()
    assert bubble
    left_inset = first["x"] - bubble["x"]
    bottom_inset = (
        bubble["y"]
        + bubble["height"]
        - max(card["y"] + card["height"] for card in (first, second))
    )
    assert bottom_inset == pytest.approx(left_inset, abs=1)
    if width == 1440:
        assert first["y"] == pytest.approx(second["y"], abs=1)
        assert first["x"] + first["width"] <= second["x"]
    else:
        assert first["y"] + first["height"] <= second["y"]
    footer = cards.first.locator(".chat-attachment-footer")
    large_download_target = page.evaluate(
        "matchMedia('(width < 48rem), (pointer: coarse)').matches"
    )
    heights = {}
    for density in ("comfortable", "compact"):
        page.locator("html").evaluate(
            "(node, density) => node.dataset.listDensity = density", density
        )
        heights[density] = footer.evaluate("node => node.getBoundingClientRect().height")
        padding = 4 if density == "comfortable" else 2
        for card_footer in batch.locator(".chat-attachment-footer").all():
            for side in ("block-start", "block-end", "inline-end"):
                expect(card_footer).to_have_css(f"padding-{side}", f"{padding}px")
            icon_inset = padding + 8 if large_download_target else padding
            expect(card_footer).to_have_css("padding-inline-start", f"{icon_inset}px")
            expect(card_footer.locator(".chat-attachment-file-icon")).to_be_visible()
            controls = card_footer.get_by_role("button").all()
            assert len(controls) == 2
            boxes = [control.bounding_box() for control in controls]
            assert all(box and box["width"] > 0 for box in boxes)
            centers = [box["y"] + box["height"] / 2 for box in boxes]
            assert max(centers) - min(centers) <= 1
            assert card_footer.evaluate("node => node.scrollWidth <= node.clientWidth + 1")
        expect(footer.get_by_role("button", name="Download first.png")).to_be_enabled()
    expect(cards.nth(1).locator(".chat-attachment-size")).to_be_hidden()
    expect(footer.locator(".chat-attachment-size")).to_be_visible()
    expect(footer.get_by_text("image/png")).to_have_count(0)
    download = footer.get_by_role("button", name="Download first.png")
    expect(download.locator("[data-header-action-surface]")).to_have_css("width", "28px")
    target_size = "44px" if large_download_target else "28px"
    expect(download).to_have_css("width", target_size)
    expect(download).to_have_css("height", target_size)
    if large_download_target:
        # A pane can constrain the media card below its preferred minimum width.
        restored_style = cards.first.evaluate("""card => {
            const original = card.style.cssText;
            card.style.minWidth = '0';
            card.style.width = '120px';
            return original;
        }""")
        expect(footer.locator(".chat-attachment-file-icon")).to_be_hidden()
        expect(footer.locator(".chat-attachment-size")).to_be_hidden()
        expect(footer).to_have_css("padding-inline-start", "2px")
        expect(footer.get_by_role("button", name="first.png", exact=True)).to_be_visible()
        expect(download).to_be_enabled()
        cards.first.evaluate("(card, original) => card.style.cssText = original", restored_style)
    if width == 1440:
        page.set_viewport_size({"width": 320, "height": 900})
        expect(footer.locator(".chat-attachment-size")).to_be_visible()
        assert batch.evaluate("node => node.scrollWidth <= node.clientWidth + 1")
        page.set_viewport_size({"width": width, "height": 900})
    footer.get_by_role("button", name="first.png", exact=True).click(button="right")
    menu = page.get_by_role("menu")
    placement = "Open below chat" if width <= 640 else "Open beside chat"
    expect(menu.get_by_role("menuitem", name=placement)).to_be_visible()
    expect(menu.get_by_role("menuitem", name="Open as tab")).to_be_visible()
    expect(menu.get_by_role("menuitem", name="Open in modal")).to_have_count(0)
    page.keyboard.press("Escape")
    expect(menu).to_have_count(0)
    assert heights["compact"] < heights["comfortable"]
    artifacts = Path(output_path)
    artifacts.mkdir(parents=True, exist_ok=True)
    page.screenshot(path=str(artifacts / "compact-footer.png"))


@pytest.mark.parametrize(
    ("width", "target_size", "theme"),
    [
        pytest.param(1440, 32, "light", id="desktop"),
        pytest.param(390, 40, "dark", id="narrow-mouse"),
        pytest.param(
            320, 44, "light", id="touch", marks=pytest.mark.browser_context_args(has_touch=True)
        ),
    ],
)
def test_gallery_controls(
    page: Page,
    chat_session_contract: ChatSessionContract,
    output_path: str,
    width: int,
    target_size: int,
    theme: str,
) -> None:
    page.add_init_script(f"localStorage.setItem('web-theme', '{theme}')")
    _open_user_image_batch(
        page, chat_session_contract, width, text="", dimensions=((480, 320), (480, 320))
    )
    page.get_by_role("button", name="Zoom image: first.png", exact=True).click()
    dialog = page.get_by_role("dialog")
    expect(dialog.get_by_text("1 / 2", exact=True)).to_be_visible()
    backdrop = page.locator('[data-slot="image-lightbox-backdrop"]')
    expect(backdrop).to_have_css("backdrop-filter", re.compile(r"blur\([1-9]"))
    expect(dialog).to_have_css("background-color", "rgba(0, 0, 0, 0)")
    red, green, blue, alpha = backdrop.evaluate("""node => {
        const canvas = document.createElement('canvas');
        const context = canvas.getContext('2d');
        context.fillStyle = getComputedStyle(node).backgroundColor;
        context.fillRect(0, 0, 1, 1);
        return Array.from(context.getImageData(0, 0, 1, 1).data);
    }""")
    assert (red, green, blue) == (0, 0, 0) and 0 < alpha < 128
    stage = dialog.get_by_test_id("lightbox-stage")
    image = stage.get_by_role("img", name="first.png", exact=True)
    expect(image).to_have_css("filter", "none")
    expect(image).to_have_css(
        "background-color",
        page.locator("body").evaluate("node => getComputedStyle(node).backgroundColor"),
    )
    roll = dialog.get_by_role("group", name="Chat images")
    expect(roll).to_have_css("scrollbar-width", "none")
    icon_controls = (
        "Previous image",
        "Next image",
        "Download image",
        "Close",
        "Zoom in",
        "Zoom out",
    )
    reset = dialog.get_by_role("button", name="Reset zoom", exact=True)
    for density in ("comfortable", "compact"):
        page.locator("html").evaluate(
            "(node, density) => node.dataset.listDensity = density", density
        )
        for name in icon_controls:
            control = dialog.get_by_role("button", name=name, exact=True)
            expect(control).to_have_css("width", f"{target_size}px")
            expect(control).to_have_css("height", f"{target_size}px")
        expect(reset).to_have_css("height", f"{target_size}px")

    next_image = dialog.get_by_role("button", name="Next image", exact=True)
    if width == 320:
        next_image.tap()
    else:
        next_image.click()
    expect(dialog.get_by_text("2 / 2", exact=True)).to_be_visible()
    dialog.get_by_role("button", name="Zoom in", exact=True).click()
    expect(reset).to_have_text("150%")
    reset.click()
    expect(reset).to_have_text("Fit")
    expect(dialog.get_by_role("button", name="Zoom out", exact=True)).to_be_disabled()
    artifacts = Path(output_path)
    artifacts.mkdir(parents=True, exist_ok=True)
    page.screenshot(path=str(artifacts / "gallery-controls.png"))
    stage.click(position={"x": 4, "y": 60})
    expect(dialog).to_have_count(0)


@pytest.mark.parametrize(
    ("width", "touch"),
    [
        pytest.param(1280, False, id="desktop-zoom"),
        pytest.param(
            390, True, marks=pytest.mark.browser_context_args(has_touch=True), id="touch"
        ),
    ],
)
def test_mixed_gallery_playback_and_attachment_fit(
    page: Page,
    chat_session_contract: ChatSessionContract,
    recording: bytes,
    width: int,
    touch: bool,
) -> None:
    chat = chat_session_contract
    page.set_viewport_size({"width": width, "height": 870})
    page.emulate_media(reduced_motion="reduce")
    session = f"/v1/sessions/{chat.session_id}"
    image_buffer = io.BytesIO()
    Image.new("RGB", (480, 150), "rebeccapurple").save(image_buffer, "PNG")
    for file_id, filename, mime, body in (
        ("sample-image", "sample.png", "image/png", image_buffer.getvalue()),
        ("recent-video", "recent.webm", "video/webm", recording),
        ("old-video", "old.webm", "video/webm", recording),
    ):
        route = f"{session}/resources/files/{file_id}"
        chat.contract.json(
            route, {"name": filename, "metadata": {"bytes": len(body), "content_type": mime}}
        )
        chat.contract.route(
            chat.contract._matcher(route + "/content"),
            lambda response, _request, data=body, content_type=mime: response.fulfill(
                body=data, content_type=content_type
            ),
        )

    recent = message_item("recent", "assistant", "Recent media", response_id="recent-turn")
    recent["position"] = 2
    recent["content"].extend(
        [
            {"type": "output_file", "file_id": "sample-image", "filename": "sample.png"},
            {"type": "output_file", "file_id": "recent-video", "filename": "recent.webm"},
        ]
    )
    old = message_item("old", "assistant", "Archived media", response_id="old-turn")
    old["position"] = 1
    old["content"].append({"type": "output_file", "file_id": "old-video", "filename": "old.webm"})

    def item_page(request):
        query = parse_qs(urlparse(request.url).query)
        if query.get("after") == ["recent"]:
            assert query.get("limit") == ["100"]
            return {"data": [old], "has_more": False}
        return {"data": [recent], "has_more": query.get("limit") == ["100"]}

    chat.contract.json(f"{session}/items", item_page)
    page.goto(chat.url)
    preview = page.get_by_role("button", name="Open video: recent.webm")
    expect(preview.locator("video")).to_have_js_property("videoWidth", 320)
    image = page.get_by_role("img", name="sample.png", exact=True)
    expect(image).to_have_js_property("naturalWidth", 480)
    expect(page.get_by_text("Archived media")).to_have_count(0)

    if not touch:
        cdp = page.context.new_cdp_session(page)
        for zoom, shares_row in ((1, True), (1.25, False), (1, True)):
            # Desktop page zoom reduces the CSS viewport and raises pixel density together.
            cdp.send(
                "Emulation.setDeviceMetricsOverride",
                {
                    "width": round(width / zoom),
                    "height": round(870 / zoom),
                    "deviceScaleFactor": zoom,
                    "mobile": False,
                },
            )
            page.evaluate(
                "() => new Promise(resolve => "
                "requestAnimationFrame(() => requestAnimationFrame(resolve)))"
            )
            image_size = image.bounding_box()
            stage = image.locator("xpath=../..").bounding_box()
            video_stage = preview.locator("xpath=..").bounding_box()
            assert image_size and stage and video_stage
            assert (abs(stage["y"] - video_stage["y"]) < 1) == shares_row
            assert image_size["width"] / image_size["height"] == pytest.approx(480 / 150, rel=0.01)
            assert image_size["width"] == pytest.approx(stage["width"], abs=1)
            assert image_size["height"] == pytest.approx(stage["height"], abs=1)

    if touch:
        preview.tap()
    else:
        preview.click()
    dialog = page.get_by_role("dialog")
    expect(dialog).to_have_count(1)
    expect(dialog.get_by_text("3 / 3", exact=True)).to_be_visible()
    expect(dialog.get_by_role("group", name="Chat media")).to_be_visible()
    old_thumb = dialog.get_by_role("button", name="View video 1: old.webm")
    recent_thumb = dialog.get_by_role("button", name="View video 3: recent.webm")
    expect(recent_thumb).to_have_attribute("aria-current", "true")
    for thumb in (old_thumb, recent_thumb):
        expect(thumb).to_have_attribute("aria-busy", "false")
        frame = thumb.locator("video")
        expect(frame).to_be_visible()
        expect(frame).to_have_js_property("paused", True)
        expect(frame).to_have_js_property("muted", True)
        page.wait_for_function("v => !v.seeking && v.readyState >= 2", arg=frame.element_handle())
        # Check the recording's blue background in the rendered strip.
        pixels = Image.open(io.BytesIO(frame.screenshot())).convert("RGB")
        red, green, blue = pixels.getpixel((pixels.width // 2, pixels.height // 2))
        assert blue > max(red, green) + 60
    video = dialog.get_by_test_id("lightbox-stage").locator("video")
    expect(video).to_have_attribute("aria-label", "recent.webm")
    expect(video).to_have_js_property("controls", True)
    recent_player = video.element_handle()
    video.evaluate("video => video.play()")
    page.wait_for_function("video => video.currentTime > 0.1", arg=recent_player)
    video.press("ArrowLeft")
    expect(dialog.get_by_text("3 / 3", exact=True)).to_be_visible()
    dialog.get_by_role("button", name="Previous media").click()
    assert recent_player and recent_player.evaluate("video => video.paused")
    expect(dialog.get_by_text("2 / 3", exact=True)).to_be_visible()
    expect(dialog.get_by_role("img", name="sample.png")).to_be_visible()
    dialog.get_by_role("button", name="Zoom in", exact=True).click()
    expect(dialog.get_by_role("button", name="Reset zoom")).to_have_text("150%")
    if touch:
        old_thumb.tap()
    else:
        old_thumb.click()
    expect(old_thumb).to_have_attribute("aria-current", "true")
    expect(old_thumb.locator("video")).to_be_visible()
    expect(dialog.get_by_text("1 / 3", exact=True)).to_be_visible()
    expect(video).to_have_attribute("aria-label", "old.webm")
    old_player = video.element_handle()
    video.evaluate("video => video.play()")
    page.wait_for_function("video => video.currentTime > 0.1", arg=old_player)
    with page.expect_download() as downloaded:
        dialog.get_by_role("button", name="Download video").click()
    assert downloaded.value.suggested_filename == "old.webm"
    assert downloaded.value.path().read_bytes() == recording
    dialog.get_by_role("button", name="Close", exact=True).click()
    expect(dialog).to_have_count(0)
    assert old_player and old_player.evaluate("video => video.paused")
