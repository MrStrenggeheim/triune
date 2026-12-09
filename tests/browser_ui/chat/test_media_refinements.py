# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Compiled media geometry and controls with the existing chat wire fixture."""

from __future__ import annotations

import io
import re
from pathlib import Path

import pytest
from PIL import Image
from playwright.sync_api import Page, expect

from tests.browser_ui.chat.session_contract import ChatSessionContract, message_item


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


@pytest.mark.parametrize("width", [1440, 320], ids=["desktop", "phone"])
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
    heights = {}
    for density in ("comfortable", "compact"):
        page.locator("html").evaluate(
            "(node, density) => node.dataset.listDensity = density", density
        )
        heights[density] = footer.evaluate("node => node.getBoundingClientRect().height")
        padding = "8px" if density == "comfortable" else "4px"
        for card_footer in batch.locator(".chat-attachment-footer").all():
            expect(card_footer).to_have_css("padding", padding)
            controls = card_footer.get_by_role("button").all()
            assert len(controls) == 3
            boxes = [control.bounding_box() for control in controls]
            assert all(box and box["width"] > 0 for box in boxes)
            centers = [box["y"] + box["height"] / 2 for box in boxes]
            assert max(centers) - min(centers) <= 1
            assert card_footer.evaluate("node => node.scrollWidth <= node.clientWidth + 1")
        expect(footer.get_by_role("button", name="Download first.png")).to_be_enabled()
    expect(cards.nth(1).locator(".chat-attachment-media-details")).to_be_hidden()
    expect(cards.nth(1).locator(".chat-attachment-media-size")).to_be_hidden()
    expect(footer.locator(".chat-attachment-media-size")).to_be_visible()
    if width == 1440:
        expect(footer.locator(".chat-attachment-media-details")).to_be_visible()
        page.set_viewport_size({"width": 320, "height": 900})
        expect(footer.locator(".chat-attachment-media-details")).to_be_hidden()
        assert batch.evaluate("node => node.scrollWidth <= node.clientWidth + 1")
        page.set_viewport_size({"width": width, "height": 900})
        expect(footer.locator(".chat-attachment-media-details")).to_be_visible()
    else:
        expect(footer.locator(".chat-attachment-media-details")).to_be_hidden()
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
            # The shared close button owns its own narrow viewport minimum.
            size = 44 if width == 390 and name == "Close" else target_size
            expect(control).to_have_css("width", f"{size}px")
            expect(control).to_have_css("height", f"{size}px")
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
    expect(reset).to_have_text("100%")
    artifacts = Path(output_path)
    artifacts.mkdir(parents=True, exist_ok=True)
    page.screenshot(path=str(artifacts / "gallery-controls.png"))
    stage.click(position={"x": 4, "y": 60})
    expect(dialog).to_have_count(0)
