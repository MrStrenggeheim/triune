# Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
"""Verify shared Mermaid presentation through the compiled chat renderer."""

import os
from pathlib import Path
from xml.etree import ElementTree

import pytest
from playwright.sync_api import Page, expect

from tests.browser_ui.chat.session_contract import ChatSessionContract, message_item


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
    [(1280, 900), (375, 667), (375, 360)],
    ids=["desktop", "phone", "short-phone"],
)
@pytest.mark.parametrize("direction", ["LR", "TD"], ids=["wide", "tall"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-4c31b2a500825b"
)
def test_inline_mermaid_fits_and_resets(
    page: Page, chat_session_contract: ChatSessionContract, width: int, height: int, direction: str
) -> None:
    page.set_viewport_size({"width": width, "height": height})
    page.emulate_media(color_scheme="dark" if width == 375 else "light")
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
    canvas = frame.locator('[data-streamdown="mermaid"] > div')
    transform = frame.get_by_role("application")
    reset = frame.get_by_role("button", name="Reset zoom and pan", exact=True)
    expect(svg).to_be_visible(timeout=30_000)

    def assert_fit() -> dict:
        geometry = svg.evaluate("""svg => {
          const preview = svg.closest('[role="region"]');
          const canvas = svg.closest('[data-streamdown="mermaid"]').firstElementChild;
          const toolbar = canvas.querySelector('button').parentElement.getBoundingClientRect();
          const area = svg.closest('[role="application"]').getBoundingClientRect();
          const rect = svg.getBoundingClientRect();
          const body = preview.getBoundingClientRect();
          const box = svg.viewBox.baseVal;
          const block = preview.closest('.chat-mermaid');
          const cap = parseFloat(getComputedStyle(block).maxHeight);
          const scale = Math.min(1, area.width / box.width, area.height / box.height);
          return {
            svg: [rect.width, rect.height], expected: [box.width * scale, box.height * scale],
            ratio: box.width / box.height,
            gaps: [rect.left - body.left, body.right - rect.right, rect.top - body.top,
              body.bottom - rect.bottom, rect.left - toolbar.right],
            toolbarGaps: [toolbar.top - body.top, body.bottom - toolbar.bottom],
            body: body.height, frame: block.getBoundingClientRect().height, cap,
            scroll: [canvas.scrollLeft, canvas.scrollTop, preview.scrollLeft, preview.scrollTop],
          };
        }""")
        assert geometry["svg"] == pytest.approx(geometry["expected"], abs=0.1), geometry
        assert min(geometry["svg"]) > 0, geometry
        assert min(geometry["gaps"] + geometry["toolbarGaps"]) >= -0.1, geometry
        assert geometry["frame"] <= geometry["cap"] + 0.1, geometry
        assert geometry["scroll"] == [0, 0, 0, 0], geometry
        return geometry

    initial = assert_fit()
    assert initial["ratio"] > 5 if direction == "LR" else initial["ratio"] < 1, initial
    if height == 360:
        assert initial["body"] < 160, initial
    elif direction == "LR":
        assert initial["body"] == 160, initial
    zoom_in = frame.get_by_role("button", name="Zoom in", exact=True)
    zoom_out = frame.get_by_role("button", name="Zoom out", exact=True)
    zoom_out.click()
    expect(transform).to_have_css("transform", "matrix(0.9, 0, 0, 0.9, 0, 0)")
    zoom_in.click()
    zoom_in.click()
    expect(transform).to_have_css("transform", "matrix(1.1, 0, 0, 1.1, 0, 0)")
    bounds = transform.bounding_box()
    assert bounds is not None
    page.mouse.move(bounds["x"] + bounds["width"] / 2, bounds["y"] + bounds["height"] / 2)
    page.mouse.down()
    page.mouse.move(
        bounds["x"] + bounds["width"] / 2 + 20, bounds["y"] + bounds["height"] / 2 + 20, steps=4
    )
    page.mouse.up()
    expect(transform).to_have_css("transform", "matrix(1.1, 0, 0, 1.1, 20, 20)")
    reset.evaluate("button => button.focus({preventScroll: true})")
    assert canvas.evaluate("""canvas => {
      canvas.scrollLeft = 12;
      canvas.scrollTop = 12;
      return canvas.scrollLeft > 0 && canvas.scrollTop > 0;
    }""")
    page.keyboard.press("Enter")
    expect(transform).to_have_css("transform", "matrix(1, 0, 0, 1, 0, 0)")
    assert_fit()

    frame.evaluate("frame => { frame.style.maxWidth = '245px'; }")
    resized = assert_fit()
    if direction == "LR":
        assert resized["svg"][0] < initial["svg"][0], resized
