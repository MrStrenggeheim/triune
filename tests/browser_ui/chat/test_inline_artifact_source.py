# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Original artifact actions and live assistant SVGs in the built chat."""

import json
import re
from pathlib import Path

import pytest
from playwright.sync_api import Locator, Page, expect

from tests.browser_ui.chat._geometry_helpers import open_live
from tests.browser_ui.chat.session_contract import ChatSessionContract, message_item

_SVG = '<svg viewBox="0 0 20 10"><g><g fill="red"><rect width="10" height="10"/>'
_END = "</g></g></svg>\n"


def _assert_source(preview: Locator, source: str) -> None:
    lines = preview.locator("pre > code > span")
    expect(lines.first).to_be_visible()
    # CodeBlock represents each empty line with a newline inside its own span.
    assert lines.all_text_contents() == [line or "\n" for line in source.split("\n")]


@pytest.mark.only_browser("chromium")
@pytest.mark.parametrize(
    ("language", "source", "filename"),
    [
        ("triune-svg", _SVG + _END, "Figure.svg"),
        (
            "vega-lite",
            '  {"mark":"point", "title":"Δ", "data":{"values":[{"x":2}]},\n'
            ' "encoding":{"x":{"field":"x","type":"quantitative"}}}\n',
            "Chart.vl.json",
        ),
        pytest.param(
            "triune-artifact",
            '<!doctype html>\n<main class="ta-root">Test Δ</main>',
            "Uploaded file.html",
            marks=pytest.mark.browser_context_args(has_touch=True),
        ),
    ],
    ids=["svg", "vega-lite", "touch-html"],
)
def test_original_artifact_actions(
    page: Page,
    chat_session_contract: ChatSessionContract,
    language: str,
    source: str,
    filename: str,
) -> None:
    chat = chat_session_contract
    page.context.grant_permissions(["clipboard-read", "clipboard-write"])
    touch = language == "triune-artifact"
    body = source
    original = source.encode()
    if touch:
        page.set_viewport_size({"width": 390, "height": 844})
        body = '{"file_id":"browser-upload-1","title":"Display name"}\n'
        # A UTF-8 signature distinguishes the original upload from a re-encoded preview.
        original = source.encode("utf-8-sig")
        base = f"/v1/sessions/{chat.session_id}/resources/files/browser-upload-1"
        chat.contract.json(base, {"name": filename, "metadata": {"bytes": len(original)}})
        chat.contract.route(
            chat.contract._matcher(f"{base}/content"),
            lambda route: route.fulfill(content_type="text/html", body=original),
        )
    reply = f"```{language}\n{body}```"
    chat.set_items([message_item("drawing", "assistant", reply, response_id="turn")])
    page.goto(chat.url)
    artifact = page.locator("[data-inline-preview]")
    expect(artifact.locator("iframe")).to_be_visible()
    if language == "triune-svg":
        # Native Copy image needs intrinsic SVG dimensions even when CSS fills the preview.
        image = artifact.frame_locator("iframe").frame_locator("iframe").locator("img")
        dimensions = image.evaluate("""async img => {
            await img.decode();
            const svg = new DOMParser().parseFromString(
                decodeURIComponent(img.currentSrc.split(",")[1]), "image/svg+xml"
            ).documentElement;
            return [svg.localName, Number(svg.getAttribute("width")),
                Number(svg.getAttribute("height")), img.naturalWidth, img.naturalHeight];
        }""")
        assert dimensions == ["svg", 1024, 512, 1024, 512]
    if touch:
        more = artifact.get_by_role("button", name="More", exact=True)
        more.tap()
        page.get_by_role("menuitem", name="Show source").tap()
    else:
        artifact.hover()
        artifact.get_by_role("button", name="Source", exact=True).click()
    _assert_source(artifact, source)
    if not touch:
        # A short source view can move the toolbar out from under the pointer.
        artifact.hover()
    artifact.get_by_role("button", name="Copy source").click()
    assert page.evaluate("navigator.clipboard.readText()") == source
    with page.expect_download() as download:
        if touch:
            more.tap()
            page.get_by_role("menuitem", name="Download artifact").tap()
        else:
            artifact.get_by_role("button", name="Download artifact").click()
    assert download.value.suggested_filename == filename
    assert download.value.path().read_bytes() == original


@pytest.mark.only_browser("chromium")
def test_mermaid_source_actions(page: Page, chat_session_contract: ChatSessionContract) -> None:
    chat = chat_session_contract
    page.context.grant_permissions(["clipboard-read", "clipboard-write"])
    source = "flowchart LR\n  A --> B  \n"
    reply = f"```mermaid\n{source}```"
    chat.set_items([message_item("diagram", "assistant", reply, response_id="turn")])
    page.goto(chat.url)
    diagram = page.locator(".chat-mermaid")
    expect(diagram.locator('svg[id^="mermaid-"]')).to_be_visible(timeout=15_000)
    diagram.hover()
    diagram.get_by_role("button", name="Copy Code").click()
    assert page.evaluate("navigator.clipboard.readText()") == source
    diagram.get_by_role("button", name="Download diagram").click()
    with page.expect_download() as download:
        page.get_by_role("button", name="MMD", exact=True).click()
    assert download.value.suggested_filename == "diagram.mmd"
    assert download.value.path().read_bytes() == source.encode()


def test_streaming_svg_draws_nested_groups(
    page: Page, chat_session_contract: ChatSessionContract, output_path: str
) -> None:
    chat = chat_session_contract
    open_live(page, chat)
    chat.emit_busy()

    def append(index: int, delta: str) -> None:
        chat.emit(
            {
                "event": "response.output_text.delta",
                "data": {"message_id": "drawing", "index": index, "delta": delta},
            }
        )

    live = page.locator('[data-search-item-id="live:drawing"]')
    append(0, f'```triune-svg\n{_SVG}<circle cx="15" cy="')
    image = live.locator("[data-inline-preview][data-streaming-svg] img")
    expect(image).to_be_visible()
    initial = image.bounding_box()
    assert initial and initial["width"] > 100
    expect(live.locator("pre, iframe")).to_have_count(0)
    original = image.element_handle()
    # Sample actual pixels to distinguish a successful decode from a blank preview.
    pixels = """async img => {
        await img.decode();
        const ctx = document.createElement('canvas').getContext('2d');
        ctx.drawImage(img, 0, 0, 20, 10);
        return [5, 15].map(x => ctx.getImageData(x, 5, 1, 1).data[3]);
    }"""
    assert image.evaluate(pixels) == [255, 0]
    append(1, '5" r="4"/>')
    expect(image).to_have_attribute("src", re.compile("circle"))
    assert image.evaluate("(img, original) => img === original", original)
    assert image.evaluate(pixels) == [255, 255]
    updated = image.bounding_box()
    assert updated and updated["height"] == pytest.approx(initial["height"], abs=1)
    expect(live.locator("pre, iframe")).to_have_count(0)
    append(2, _END + "```")
    frame = live.locator("[data-triune-artifact] iframe")
    expect(frame).to_have_attribute("sandbox", "allow-scripts")
    final = frame.content_frame.frame_locator("iframe").locator("img")
    assert final.evaluate(pixels) == [255, 255]
    expect(live.locator("pre, [data-streaming-svg]")).to_have_count(0)
    expect(frame).to_have_js_property("clientHeight", round(initial["height"]))
    evidence = Path(output_path)
    evidence.mkdir(parents=True, exist_ok=True)
    (evidence / "svg-geometry.json").write_text(
        json.dumps({"initial": initial, "updated": updated, "final": frame.bounding_box()})
    )
    live.hover()
    live.get_by_role("button", name="Source", exact=True).click()
    _assert_source(live, _SVG + '<circle cx="15" cy="5" r="4"/>' + _END)


def test_interrupted_and_user_svg(page: Page, chat_session_contract: ChatSessionContract) -> None:
    chat = chat_session_contract
    partial = f"```triune-svg\n{_SVG}"
    interrupted = message_item("stopped", "assistant", partial, response_id="turn")
    interrupted["status"] = "incomplete"
    source = _SVG + _END
    ordinary = f"```svg\n{source}```"
    examples = f"```triune-svg\n{source}```\n\n{ordinary}"
    reply = f"```triune-unknown\n{source}```\n\n{ordinary}"
    chat.set_items(
        [
            interrupted,
            message_item("reply", "assistant", reply, response_id="examples"),
            message_item("examples", "user", examples, response_id="examples"),
        ]
    )
    page.goto(chat.url)
    transcript = page.get_by_role("log")
    expect(transcript.locator("pre")).to_have_text([source, source, source, source, _SVG])
    expect(transcript.locator("[data-streaming-svg], [data-inline-preview]")).to_have_count(0)
