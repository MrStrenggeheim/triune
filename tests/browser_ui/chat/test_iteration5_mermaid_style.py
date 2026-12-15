# Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
"""Verify shared Mermaid presentation through the compiled chat renderer."""

import os
from pathlib import Path
from xml.etree import ElementTree

import pytest
from playwright.sync_api import Locator, Page, expect

from tests.browser_ui.chat.session_contract import ChatSessionContract, message_item


def _select_label(page: Page, label: Locator) -> None:
    label.scroll_into_view_if_needed()
    box = label.bounding_box()
    assert box
    y = box["y"] + box["height"] / 2
    page.mouse.move(box["x"] + 1, y)
    page.mouse.down()
    page.mouse.move(box["x"] + box["width"] - 1, y, steps=12)
    page.mouse.up()
    assert page.evaluate("window.getSelection().toString()") == label.text_content()
    page.evaluate("window.getSelection().removeAllRanges()")


def test_native_svg_label_keeps_text_selection_and_transcript_scroll(
    page: Page, chat_session_contract: ChatSessionContract
) -> None:
    diagram = "```mermaid\nsequenceDiagram\n  Client->>Server: Request\n```"
    padding = "\n\n".join(["Surrounding text"] * 30)
    reply = f"{padding}\n\n{diagram}\n\n{padding}"
    chat_session_contract.set_items(
        [message_item("sequence", "assistant", reply, response_id="sequence")]
    )
    page.goto(chat_session_contract.url)
    frame = page.locator(".chat-mermaid")
    frame.evaluate("node => node.scrollIntoView({block: 'center'})")
    label = frame.locator("text.messageText")
    expect(label).to_have_text("Request", timeout=20_000)
    _select_label(page, label)
    label.hover()
    top = label.evaluate("node => node.getBoundingClientRect().top")
    page.mouse.wheel(0, 100)
    page.wait_for_function(
        "top => document.querySelector('text.messageText').getBoundingClientRect().top < top - 5",
        arg=top,
    )


@pytest.mark.parametrize("width", [1280, 375], ids=["desktop-light", "phone-dark"])
def test_compiled_mermaid_depth_frame_and_svg_export(
    page: Page,
    chat_session_contract: ChatSessionContract,
    output_path: str,
    width: int,
) -> None:
    page.set_viewport_size({"width": width, "height": 900})
    page.emulate_media(color_scheme="dark" if width == 375 else "light")
    diagram = """flowchart TD
subgraph Outer[Outer group]
subgraph Middle[Middle group]
subgraph Inner[Inner group]
A[Square] --> B(Rounded)
end
B --> C{Decision}
end
C --> D([Ready])
end"""
    chat = chat_session_contract
    chat.set_items(
        [
            {
                **message_item(
                    "diagram", "assistant", f"```mermaid\n{diagram}\n```", response_id="diagram"
                ),
                "phase": "final_answer",
            }
        ]
    )
    page.goto(chat.url)
    frame = page.locator(".chat-mermaid").first
    svg = frame.locator('svg[id^="mermaid-"]')
    expect(svg).to_be_visible(timeout=30_000)
    expect(frame.get_by_role("region", name="Diagram preview", exact=True)).to_be_visible()
    geometry = frame.evaluate("""element => {
      const view = element.closest('[data-chat-surface], [data-workbench-view]');
      const viewport = visualViewport;
      const bounds = view.getBoundingClientRect();
      const available = Math.min(bounds.bottom, (viewport?.offsetTop ?? 0) +
        (viewport?.height ?? innerHeight)) - Math.max(bounds.top, viewport?.offsetTop ?? 0);
      return {available, height: element.getBoundingClientRect().height,
        width: element.getBoundingClientRect().width,
        fills: [...element.querySelectorAll('.cluster > rect:first-child')]
          .map(node => getComputedStyle(node).fill),
        labels: [...element.querySelectorAll('.nodeLabel')]
          .map(node => parseFloat(getComputedStyle(node).fontSize))};
    }""")
    assert geometry["height"] <= geometry["available"] * 0.6 + 2, geometry
    assert geometry["width"] <= width, geometry
    assert len(set(geometry["fills"])) >= 2, geometry
    assert geometry["labels"] and min(geometry["labels"]) >= 14, geometry
    expect(svg.locator(".triune-heading-foreground")).to_have_count(1)
    assert svg.locator(".triune-label-background").count() >= 3
    _select_label(page, svg.locator("foreignObject p").filter(has_text="Square").first)
    frame.hover()
    frame.get_by_role("button", name="Download diagram", exact=True).click()
    with page.expect_download() as download:
        page.get_by_text("SVG", exact=True).click()
    exported = Path(download.value.path()).read_text()
    parsed = ElementTree.fromstring(exported)
    assert parsed.tag.endswith("svg")
    assert "triune-heading-foreground" in exported
    assert not any(node.tag.rsplit("}", 1)[-1] in {"script", "iframe"} for node in parsed.iter())
    frame.get_by_role("button", name="View fullscreen", exact=True).click()
    expect(page.get_by_role("button", name="Exit fullscreen", exact=True)).to_be_visible()
    page.keyboard.press("Escape")
    expect(page.get_by_role("button", name="Exit fullscreen", exact=True)).to_have_count(0)
    page.screenshot(path=str(Path(output_path) / f"mermaid-{width}.png"))


@pytest.mark.parametrize(
    ("width", "height"),
    [
        (1280, 900),
        pytest.param(375, 667, marks=pytest.mark.browser_context_args(has_touch=True)),
        (375, 360),
    ],
    ids=["desktop", "phone", "short-phone"],
)
@pytest.mark.parametrize("direction", ["LR", "TD"], ids=["wide", "tall"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-4c31b2a500825b"
)
def test_inline_mermaid_fits_and_zooms_in_fullscreen(
    page: Page, chat_session_contract: ChatSessionContract, width: int, height: int, direction: str
) -> None:
    page.set_viewport_size({"width": width, "height": height})
    page.emulate_media(color_scheme="dark" if width == 375 else "light", reduced_motion="reduce")
    labels = [
        "Get request",
        "Check format",
        "Load source",
        "Verify totals",
        "Write result",
        "Send response",
    ]
    diagram = (
        f"---\nconfig:\n  flowchart:\n    htmlLabels: false\n---\nflowchart {direction}\n"
        + " --> ".join(f"N{index}[{label}]" for index, label in enumerate(labels))
    )
    chat_session_contract.set_items(
        [
            message_item(
                "diagram", "assistant", f"```mermaid\n{diagram}\n```", response_id="diagram"
            )
        ]
    )
    page.goto(chat_session_contract.url)
    frame = page.locator(".chat-mermaid")
    svg = frame.locator('svg[id^="mermaid-"]')
    expect(svg).to_be_visible(timeout=30_000)
    controls = frame.locator('[data-streamdown="mermaid-block-actions"]')
    expand = frame.get_by_role("button", name="View fullscreen", exact=True)
    expect(frame).to_have_css("border-top-width", "0px")
    expect(frame.get_by_role("button", name="Zoom in", exact=True)).to_have_count(0)

    def assert_fit() -> dict:
        geometry = svg.evaluate("""svg => {
          const preview = svg.closest('[role="region"]');
          const rect = svg.getBoundingClientRect();
          const box = svg.viewBox.baseVal;
          const block = preview.closest('.chat-mermaid').getBoundingClientRect();
          return {
            svg: [rect.width, rect.height],
            ratio: box.width / box.height,
            width: block.width, height: preview.getBoundingClientRect().height,
            horizontalOverflow: preview.scrollWidth - preview.clientWidth,
            verticalOverflow: preview.scrollHeight - preview.clientHeight,
          };
        }""")
        svg_width, svg_height = geometry["svg"]
        assert svg_width > 0 and svg_height > 0, geometry
        assert svg_width / svg_height == pytest.approx(geometry["ratio"], rel=0.01)
        assert svg_width <= geometry["width"] + 1, geometry
        assert svg_height == pytest.approx(geometry["height"], abs=1), geometry
        assert geometry["horizontalOverflow"] <= 1 and geometry["verticalOverflow"] <= 1
        if direction == "LR":
            assert svg_width == pytest.approx(geometry["width"], abs=1), geometry
        return geometry

    initial = assert_fit()
    assert initial["ratio"] > 5 if direction == "LR" else initial["ratio"] < 1, initial
    if width == 1280:
        _select_label(page, svg.locator(".node :is(text, foreignObject p)").first)
        assert assert_fit() == initial
    if page.evaluate("matchMedia('(hover: none)').matches"):
        expect(controls).to_have_css("opacity", "1")
        diagram = svg.bounding_box()
        actions = controls.bounding_box()
        assert diagram and actions and diagram["y"] >= actions["y"] + actions["height"]
        expand.tap()
    else:
        page.mouse.move(0, 0)
        expect(controls).to_have_css("opacity", "0")
        frame.hover()
        expect(controls).to_have_css("opacity", "1")
        page.mouse.move(0, 0)
        expand.focus()
        expect(controls).to_have_css("opacity", "1")
        expand.press("Enter")

    fullscreen = page.get_by_role("dialog", name="Mermaid diagram")
    expect(fullscreen.get_by_role("heading", name="Mermaid diagram")).to_be_visible()
    expect(fullscreen.locator("header [data-close-button]")).to_be_visible()
    enlarged = fullscreen.locator('svg[id^="mermaid-"]')
    expect(enlarged).to_be_visible()
    fitted = enlarged.evaluate("svg => svg.clientWidth")
    fullscreen.get_by_role("button", name="Zoom in", exact=True).click()
    expect(enlarged.locator("..")).to_have_css("--mermaid-zoom", "1.25")
    assert enlarged.evaluate("svg => svg.clientWidth") == pytest.approx(fitted * 1.25, abs=2)
    fullscreen.get_by_role("button", name="Fit to view", exact=True).click()
    expect(enlarged).to_have_js_property("clientWidth", fitted)
    if width == 1280:
        _select_label(page, enlarged.locator(".node :is(text, foreignObject p)").first)
    page.keyboard.press("Escape")
    expect(fullscreen).to_have_count(0)
    expect(expand).to_be_focused()
    assert assert_fit() == initial

    frame.evaluate("frame => { frame.style.maxWidth = '245px'; }")
    resized = assert_fit()
    if direction == "LR":
        assert resized["svg"][0] < initial["svg"][0], resized
