# Modified for Triune.
"""Approved workspace surfaces through the built SPA with sealed API contracts."""

from __future__ import annotations

import json
import os
import re
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

import pytest
from playwright.sync_api import Locator, Page, Request, Route, expect

from tests.browser_ui.chat._geometry_helpers import assert_activity_entry, box
from tests.browser_ui.chat.session_contract import list_payload, message_item
from tests.browser_ui.chat.test_iteration6 import _close_phone_navigation, _navigation
from tests.browser_ui.chat.test_unified_workspace import (
    WorkspaceJourney,
    _capture,
    _navigate_chat,
    _open,
    _view,
)
from tests.browser_ui.chat.test_unified_workspace import (
    browser_errors as browser_errors,
)
from tests.browser_ui.chat.test_unified_workspace import (
    workspace_journey as workspace_journey,
)
from tests.browser_ui.conftest import BrowserContract


def _close_navigation(page: Page) -> None:
    close = page.get_by_role("button", name="Close navigation", exact=True)
    if close.is_visible():
        if page.viewport_size["width"] < 768:
            expect(page.get_by_test_id("sidebar-scrim")).to_have_attribute("tabindex", "0")
            _close_phone_navigation(page)
        else:
            close.click()
    expect(page.get_by_role("button", name="Open navigation", exact=True)).to_be_visible()


def _large_inline_artifact_html(padding: int = 760 * 1024) -> bytes:
    """Uploaded kit controls with a tail beyond the large-source highlighting limit."""
    head = """<!doctype html><html><head><meta charset="utf-8"></head><body>
<main class="ta-root ta-stack" data-ta-init style="padding:12px">
<h1 class="ta-heading">Uploaded local tool</h1>
<label class="ta-field">Artifact draft<input class="ta-input" value="Initial draft"></label>
<label class="ta-choice"><input type="checkbox" aria-label="Saved checkbox">Include results</label>
<label class="ta-choice">
<input type="checkbox" aria-label="Saved mixed checkbox" data-ta-mixed>Mixed results</label>
<label class="ta-field">Level
<input type="range" min="0" max="100" step="5" value="20" aria-label="Saved level"></label>
<details><summary>Local details</summary><p>Restored disclosure content</p></details>
<p class="ta-list-row">Density follows Appearance</p>
<!--"""
    tail = """-->
<button class="ta-btn" id="artifact-tail">Run tail action</button>
<output aria-label="Artifact count">0</output>
<script>
window.artifactInstance=String(Date.now())+':'+String(Math.random());
window.artifactFormEdits=0;
document.querySelector('main').addEventListener('input',()=>window.artifactFormEdits++);
const saved=window.TriuneArtifactState.get();let count=Number(saved?.count)||0;
const output=document.querySelector('output');output.textContent=String(count);
document.querySelector('#artifact-tail').addEventListener('click',()=>{
  output.textContent=String(++count);window.TriuneArtifactState.set({count});
});
</script></main></body></html>"""
    return (head + "x" * padding + tail).encode()


@pytest.mark.parametrize(
    ("width", "padding"),
    [(1440, 760 * 1024), (390, 1024)],
    ids=["desktop-large-text", "mobile-highlighted-html"],
)
def test_uploaded_artifact_fence_retains_appearance_state_and_originals(
    page: Page,
    workspace_journey: WorkspaceJourney,
    output_path: str,
    tmp_path: Path,
    browser_errors: list[str],
    width: int,
    padding: int,
) -> None:
    """Sealed upload contract, original downloads and source-chat artifact controls."""
    from tests.browser_ui.chat._geometry_helpers import TOLERANCE, box

    chat, other = workspace_journey.chats
    chat.reject_uploads = False
    file_id, filename, title = "browser-upload-1", "large-local-tool.html", "Large local tool"
    html = _large_inline_artifact_html(padding).replace(
        b'style="padding:12px"', b'style="padding:12px;min-height:1400px"'
    )
    if padding > 512 * 1024:
        assert len(html) > 740 * 1024
    evidence = Path(output_path).resolve()
    if evidence.is_relative_to(Path(__file__).resolve().parents[3]):
        evidence = tmp_path / "artifact-proof"
    evidence.mkdir(parents=True, exist_ok=True)
    metadata_reads: list[str] = []
    content_reads: list[str] = []

    def dispatched_by_author() -> bool:
        return any(
            block.get("file_id") == file_id
            for event in chat.event_posts
            for block in event["body"].get("data", {}).get("content", [])
            if isinstance(block, dict)
        )

    def file_resource(route: Route) -> None:
        path = urlparse(route.request.url).path
        content = path.endswith("/content")
        (content_reads if content else metadata_reads).append(path)
        if path.startswith(f"/v1/sessions/{other.session_id}/") or not dispatched_by_author():
            route.fulfill(status=404, json={"error": {"message": "File not found"}})
        elif content:
            route.fulfill(content_type="text/html;charset=utf-8", body=html)
        else:
            route.fulfill(
                json={
                    "id": file_id,
                    "name": filename,
                    "metadata": {"bytes": len(html), "content_type": "text/html"},
                }
            )

    for source in (chat, other):
        for suffix in ("", "/content"):
            source.contract.route(
                source.contract._matcher(
                    f"/v1/sessions/{source.session_id}/resources/files/{file_id}{suffix}"
                ),
                file_resource,
            )
    page.context.grant_permissions(["clipboard-read", "clipboard-write"])
    page.add_init_script("""
      if (window === window.top && !localStorage.getItem('triune:list-density'))
        localStorage.setItem('triune:list-density', 'comfortable');
    """)
    page.set_viewport_size({"width": width, "height": 1000})
    page.emulate_media(reduced_motion="reduce")
    page.goto(chat.url)
    chat.wait_for_stream()
    composer = _view(page, "Chat A").get_by_label("Message the agent")
    expect(composer).to_be_visible(timeout=30_000)
    _view(page, "Chat A").locator('form.chat-composer-form input[type="file"]').set_input_files(
        {"name": filename, "mimeType": "text/html", "buffer": html}
    )
    composer.fill("Use the uploaded complete local tool.")
    with page.expect_response(
        lambda response: response.url.endswith(f"/{chat.session_id}/events")
    ):
        _view(page, "Chat A").get_by_role("button", name="Send", exact=True).click()
    assert len(chat.upload_requests) == 1
    assert html in chat.upload_requests[0]["body_bytes"]
    assert dispatched_by_author(), chat.event_posts
    chat.emit_idle()
    fence = "```triune-artifact\n" + json.dumps({"file_id": file_id, "title": title}) + "\n```"
    request = message_item(
        "artifact-request", "user", "Use the uploaded local tool.", response_id="artifact-turn"
    )
    request["content"].append({"type": "input_file", "file_id": file_id, "filename": filename})
    chat.set_items(
        [
            message_item("artifact-answer", "assistant", fence, response_id="artifact-turn"),
            request,
        ]
    )
    other.set_items(
        [
            message_item(
                "foreign-artifact",
                "assistant",
                "```triune-artifact\n"
                + json.dumps({"file_id": file_id, "title": "Denied local tool"})
                + "\n```",
                response_id="foreign-artifact-turn",
            )
        ]
    )
    page.reload()
    chat.wait_for_stream()
    view = page.get_by_role("tabpanel", name="Chat A", exact=True, include_hidden=True)
    artifact = view.locator(f'[data-triune-artifact="{chat.session_id}:{file_id}"]')
    outer = artifact.get_by_title(title, exact=True)
    expect(outer).to_be_visible(timeout=30_000)
    toolbar = artifact.get_by_role("group", name=f"{title} actions")
    artifact.hover()
    expect(toolbar.get_by_role("button")).to_have_count(4)
    for label in ("Source", "Download artifact", "Expand artifact", "More"):
        expect(toolbar.get_by_role("button", name=label, exact=True)).to_be_enabled()
    for label, tooltip in (
        ("Source", "Show artifact source"),
        ("Download artifact", "Download artifact"),
    ):
        toolbar.get_by_role("button", name=label, exact=True).hover()
        expect(page.get_by_role("tooltip")).to_contain_text(tooltip)
        page.keyboard.press("Escape")
        expect(page.get_by_role("tooltip")).to_have_count(0)
    more = toolbar.get_by_role("button", name="More", exact=True)
    more.hover()
    assert more.get_attribute("title") is None
    assert more.get_attribute("aria-describedby") is None
    expect(page.get_by_role("tooltip")).to_have_count(0)
    expect(outer).to_have_attribute("sandbox", "allow-scripts")
    expect(outer).to_have_attribute("referrerpolicy", "no-referrer")
    inner = outer.content_frame.frame_locator("iframe")
    expect(inner.get_by_role("button", name="Run tail action")).to_be_visible()
    boot = inner.locator("body").evaluate("() => window.artifactInstance")
    outer_identity = outer.element_handle()
    expect(artifact.get_by_role("region", name=f"{title} preview", exact=True)).to_be_visible()
    scroll_root = inner.locator("html")
    expect(scroll_root).to_have_js_property("scrollTop", 0)

    def inline_geometry() -> dict:
        geometry = artifact.evaluate("""element => {
          const view = element.closest('[data-chat-surface], .side-chat-backdrop, ' +
            '[data-workbench-view], [data-resource-view]').getBoundingClientRect();
          const top = visualViewport?.offsetTop ?? 0;
          const height = visualViewport?.height ?? innerHeight;
          const body = element.querySelector(':scope > [role="region"]');
          return {available: Math.min(view.bottom, top + height) - Math.max(view.top, top),
            frame: element.getBoundingClientRect().toJSON(),
            body: body.getBoundingClientRect().toJSON(),
            borders: [getComputedStyle(element).borderTopWidth,
              getComputedStyle(body).borderTopWidth],
            bodyPadding: getComputedStyle(body).padding};
        }""")
        geometry.update(
            scroll_root.evaluate(
                "n => ({scrollHeight:n.scrollHeight, clientHeight:n.clientHeight})"
            )
        )
        assert geometry["frame"]["height"] == pytest.approx(
            geometry["available"] * 0.6, abs=TOLERANCE
        ), geometry
        assert geometry["borders"] == ["0px", "0px"], geometry
        assert geometry["bodyPadding"] == "0px", geometry
        assert geometry["body"]["y"] == pytest.approx(geometry["frame"]["y"], abs=TOLERANCE)
        assert geometry["scrollHeight"] > geometry["clientHeight"], geometry
        return geometry

    initial_geometry = inline_geometry()
    scroll_root.evaluate("node => { node.scrollTop = 48; }")
    page.set_viewport_size({"width": width, "height": 760})
    page.wait_for_function("""() => {
      const frame = document.querySelector('[data-inline-preview][data-triune-artifact]');
      const view = frame.closest('[data-chat-surface], [data-workbench-view]');
      return frame.getBoundingClientRect().height <= view.getBoundingClientRect().height * .6 + 1;
    }""")
    resized_geometry = inline_geometry()
    assert box(artifact)["height"] < initial_geometry["frame"]["height"]
    assert scroll_root.evaluate("node => node.scrollTop") == 48
    assert outer.evaluate("(node, original) => node === original", outer_identity)
    assert inner.locator("body").evaluate("() => window.artifactInstance") == boot
    scroll_root.evaluate("node => { node.scrollTop = 0; }")
    page.set_viewport_size({"width": width, "height": 1000})
    expect(inner.locator("main")).to_have_attribute("data-density", "comfortable")
    inner.get_by_role("button", name="Run tail action").click()
    expect(inner.get_by_label("Artifact count")).to_have_text("1")
    inner.get_by_label("Artifact draft").fill("Draft survives Appearance and reload")
    inner.get_by_label("Saved checkbox", exact=True).check()
    mixed = inner.get_by_label("Saved mixed checkbox", exact=True)
    expect(mixed).to_have_js_property("indeterminate", True)
    mixed.evaluate(
        "node => { node.checked = true; node.dispatchEvent(new Event('change', {bubbles:true})); }"
    )
    level = inner.get_by_label("Saved level", exact=True)
    level.press("End")
    level.press("ArrowLeft")
    expect(level).to_have_value("95")
    form_edits = inner.locator("body").evaluate("() => window.artifactFormEdits")
    inner.get_by_text("Local details", exact=True).click()
    expect(inner.get_by_text("Restored disclosure content")).to_be_visible()
    _capture(page, str(evidence), "artifact-uploaded-interactive-tail")

    _close_navigation(page)
    _navigation(page).get_by_test_id("settings-button").click()
    page.get_by_test_id("settings-nav-appearance").click()
    expect(outer).to_be_hidden()
    page.get_by_test_id("ui-font-family-input").fill("Georgia")
    size = page.get_by_test_id("ui-font-size-input")
    size.fill("17")
    size.press("Enter")
    page.get_by_test_id("list-density-compact").click()
    page.get_by_test_id("color-theme-select").click()
    page.get_by_role("option", name="GitHub", exact=True).click()
    page.get_by_role("radiogroup", name="Mode", exact=True).get_by_role(
        "radio", name="Dark", exact=True
    ).click()
    root = inner.locator("main")
    expect(root).to_have_attribute("data-theme", "dark")
    expect(root).to_have_attribute("data-density", "compact")
    expect(root).to_have_css("font-size", "17px")
    expect(root).to_have_css("font-family", re.compile("Georgia"))
    expect(inner.get_by_label("Saved checkbox", exact=True)).to_be_checked()
    expect(mixed).to_have_js_property("indeterminate", True)
    expect(level).to_have_value("95")
    assert inner.locator("body").evaluate("() => window.artifactFormEdits") == form_edits
    appearance = root.evaluate("""node => {
        const style = getComputedStyle(node);
        return {fontFamily: style.fontFamily, fontSize: style.fontSize,
            mode: node.dataset.theme, density: node.dataset.density,
            primary: style.getPropertyValue('--ta-primary').trim()};
    }""")
    assert outer.evaluate("(node, original) => node === original", outer_identity)
    assert inner.locator("body").evaluate("() => window.artifactInstance") == boot
    _capture(page, str(evidence), "artifact-selected-appearance")
    if width < 768:
        page.get_by_role("button", name="Open navigation", exact=True).click()
    page.get_by_role("button", name="Back", exact=True).click()
    expect(page).to_have_url(chat.url)
    if width < 768:
        _close_navigation(page)
    expect(outer).to_be_visible()
    assert inner.locator("body").evaluate("() => window.artifactInstance") == boot
    expect(inner.get_by_label("Artifact draft")).to_have_value(
        "Draft survives Appearance and reload"
    )
    _capture(page, str(evidence), "artifact-appearance-without-reset")

    source_toggle = toolbar.get_by_role("button", name="Source", exact=True)
    artifact.hover()
    source_toggle.click()
    expect(source_toggle).to_have_attribute("aria-pressed", "true")
    expect(outer).to_be_hidden()
    language = "text" if len(html) > 512 * 1024 else "html"
    source = artifact.locator(f'[data-language="{language}"]')
    expect(source.locator("pre")).to_be_visible()
    lines = source.locator("pre > code > span").all_text_contents()
    assert "\n".join(lines).encode() == html
    expect(source.locator("script, main, #artifact-tail")).to_have_count(0)
    if language == "html":
        expect(source.locator('[data-code-highlighted="true"]')).to_be_visible()
        expect(source.locator('pre code span[style*="--shiki-dark"]').first).to_be_attached()
    copy_source = toolbar.get_by_role("button", name="Copy source", exact=True)
    copy_source.click()
    assert page.evaluate("navigator.clipboard.readText()").encode() == html
    wrap = toolbar.get_by_role("button", name="Toggle word wrap", exact=True)
    expect(wrap).to_have_attribute("aria-pressed", "true")
    expect(source.locator("pre")).to_have_css("white-space", "pre-wrap")
    wrap.click()
    expect(wrap).to_have_attribute("aria-pressed", "false")
    expect(source.locator("pre")).to_have_css("white-space", "pre")
    assert page.evaluate("localStorage.getItem('triune:wrap:chat')") == "false"
    source_toggle.click()
    expect(source_toggle).to_have_attribute("aria-pressed", "false")
    assert outer.evaluate("(node, original) => node === original", outer_identity)
    assert inner.locator("body").evaluate("() => window.artifactInstance") == boot
    source_toggle.click()
    expect(wrap).to_have_attribute("aria-pressed", "false")
    _capture(page, str(evidence), "artifact-source-copy-wrap")
    source_toggle.click()
    footer = view.get_by_test_id("chat-attachment").filter(
        has=page.get_by_role("button", name=filename, exact=True)
    )
    with page.expect_download() as original_download:
        footer.get_by_role("button", name=f"Download {filename}", exact=True).click()
    original = original_download.value
    assert original.suggested_filename == filename
    assert Path(original.path()).read_bytes() == html
    original.save_as(evidence / "artifact-original.html")
    artifact.hover()
    with page.expect_download() as inline_download:
        toolbar.get_by_role("button", name="Download artifact", exact=True).click()
    assert inline_download.value.suggested_filename == filename
    assert inline_download.value.path().read_bytes() == html
    more.click()
    expect(page.get_by_role("menuitem")).to_have_count(2)
    with page.expect_popup() as opened:
        page.get_by_role("menuitem", name="Open in new window", exact=True).click()
    popup = opened.value
    expect(popup).to_have_url("about:blank")
    assert popup.evaluate("window.opener === null")
    expect(popup.locator("iframe")).to_have_attribute("sandbox", "allow-scripts")
    popup_inner = popup.frame_locator("iframe").frame_locator("iframe")
    expect(popup_inner.get_by_label("Artifact count")).to_have_text("1")
    expect(popup_inner.get_by_label("Artifact draft")).to_have_value(
        "Draft survives Appearance and reload"
    )
    expect(popup_inner.get_by_text("Restored disclosure content")).to_be_visible()
    expect(popup_inner.get_by_label("Saved checkbox", exact=True)).to_be_checked()
    expect(popup_inner.get_by_label("Saved mixed checkbox", exact=True)).to_have_js_property(
        "indeterminate", True
    )
    expect(popup_inner.get_by_label("Saved level", exact=True)).to_have_value("95")
    assert popup_inner.locator("body").evaluate("() => window.artifactFormEdits") == 0
    expect(popup_inner.locator("main")).to_have_attribute("data-theme", "dark")
    expect(popup_inner.locator("main")).to_have_attribute("data-density", "compact")
    expect(popup_inner.locator("main")).to_have_css("font-size", "17px")
    expect(popup_inner.locator("main")).to_have_css("font-family", re.compile("Georgia"))
    popup_inner.get_by_role("button", name="Run tail action").click()
    expect(popup_inner.get_by_label("Artifact count")).to_have_text("2")
    _capture(popup, str(evidence), "artifact-new-window")
    popup.close()
    artifact.hover()
    toolbar.get_by_role("button", name="Expand artifact", exact=True).click()
    expect(page.get_by_role("tab", name=filename, exact=True)).to_have_count(1)
    viewer = _view(page, filename).get_by_test_id("file-viewer")
    docked = viewer.locator("[data-triune-artifact]")
    expect(docked).to_have_attribute("data-triune-artifact", f"{chat.session_id}:{file_id}")
    expect(docked.locator(":scope > header")).to_have_count(0)
    preview_header = viewer.get_by_test_id("FILESTOOLBAR")
    expect(docked.get_by_role("button", name="Expand artifact", exact=True)).to_have_count(0)
    expect(docked).to_have_css("max-height", "none")
    docked_inner = docked.locator("iframe").content_frame.frame_locator("iframe")
    expect(docked_inner.get_by_label("Artifact count")).to_have_text("1")
    expect(docked_inner.get_by_label("Artifact draft")).to_have_value(
        "Draft survives Appearance and reload"
    )
    overflow = preview_header.get_by_role("button", name="More actions")
    if width < 768:
        overflow.click()
        page.get_by_role("menuitem", name="View mode", exact=True).click()
    else:
        preview_header.get_by_role("button", name="View mode: Preview").click()
    page.get_by_role("menuitem", name="Source", exact=True).click()
    expect(viewer.locator(".monaco-editor")).to_be_visible(timeout=15_000)
    settings = (
        overflow if width < 768 else preview_header.get_by_role("button", name="View settings")
    )
    settings.click()
    with page.expect_download() as tab_download:
        page.get_by_role("menuitem", name="Download file", exact=True).click()
    assert tab_download.value.suggested_filename == filename
    assert tab_download.value.path().read_bytes() == html
    _capture(page, str(evidence), "artifact-source-chat-preview-tab")
    page.get_by_role("button", name=f"Close {filename}", exact=True).click()
    page.get_by_role("tab", name="Chat A", exact=True).click()
    artifact.hover()
    more.click()
    page.get_by_role("menuitem", name="Open in tab", exact=True).click()
    expect(page.get_by_role("tab", name=filename, exact=True)).to_have_count(1)
    page.get_by_role("button", name=f"Close {filename}", exact=True).click()
    page.get_by_role("tab", name="Chat A", exact=True).click()
    page.reload()
    chat.wait_for_stream()
    expect(outer).to_be_visible(timeout=30_000)
    expect(inner.get_by_label("Saved checkbox", exact=True)).to_be_checked()
    expect(inner.get_by_label("Saved mixed checkbox", exact=True)).to_have_js_property(
        "indeterminate", True
    )
    expect(inner.get_by_label("Saved level", exact=True)).to_have_value("95")
    expect(inner.get_by_label("Artifact count")).to_have_text("1")
    expect(inner.get_by_label("Artifact draft")).to_have_value(
        "Draft survives Appearance and reload"
    )
    expect(inner.get_by_text("Restored disclosure content")).to_be_visible()
    expect(root).to_have_css("font-size", "17px")
    _capture(page, str(evidence), "artifact-reload-restored")
    _navigate_chat(page, other)
    denied = _view(page, "Chat B")
    expect(denied.get_by_role("alert").filter(has_text="File not found")).to_be_visible()
    expect(denied.get_by_title("Denied local tool", exact=True)).to_have_count(0)
    assert not any(f"/{other.session_id}/" in path for path in content_reads)
    assert any(f"/{other.session_id}/" in path for path in metadata_reads)
    _capture(page, str(evidence), "artifact-cross-chat-denied")
    (evidence / "artifact-proof.json").write_text(
        json.dumps(
            {
                "file_id": file_id,
                "bytes": len(html),
                "metadata_reads": metadata_reads,
                "content_reads": content_reads,
                "retained_instance": boot,
                "appearance": appearance,
                "source_language": language,
                "viewport_width": width,
                "inline_geometry": {"initial": initial_geometry, "resized": resized_geometry},
            },
            indent=2,
        )
        + "\n"
    )
    assert browser_errors == []


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-3d6b2c2e867558"
)
def test_mobile_workspace_picker_keeps_tabs_draft_and_safe_bottom(
    page: Page,
    workspace_journey: WorkspaceJourney,
    browser_contract: BrowserContract,
    output_path: str,
    browser_errors: list[str],
) -> None:
    host = workspace_journey.chats[0].host_id
    for suffix in ("", "/workspace"):
        browser_contract.json(f"/v1/hosts/{host}/filesystem{suffix}", list_payload([]))
    page.set_viewport_size({"width": 390, "height": 844})
    page.goto(workspace_journey.chats[0].url)
    chat = _view(page, "Chat A")
    composer = chat.get_by_label("Message the agent")
    expect(composer).to_be_visible()
    composer.fill("Mobile draft stays here")
    selector = chat.get_by_test_id("composer-workspace-dir")
    expect(selector).to_be_visible()
    expect(selector.locator(".workspace-selector-details")).to_be_hidden()
    expect(selector).to_have_attribute("aria-label", "Change workspace: Browser host:/workspace")
    expect(page.get_by_role("combobox", name="Open views", exact=True)).to_have_count(0)
    expect(page.get_by_role("tablist", name="Views in main")).to_be_visible()

    page.get_by_role("button", name="Open navigation", exact=True).click()
    page.get_by_test_id("sidebar-scrim").click(position={"x": 385, "y": 500})
    expect(page.get_by_role("button", name="Open navigation", exact=True)).to_be_visible()
    _capture(page, output_path, "mobile-tabs-composer")

    selector.click()
    dialog = page.get_by_role("dialog", name="Select workspace", exact=True)
    expect(dialog).to_be_visible()
    expect(dialog.get_by_text("Current folder:", exact=False)).to_have_count(0)
    _capture(page, output_path, "mobile-workspace-picker")
    page.get_by_role("button", name="Cancel", exact=True).click()
    expect(composer).to_have_value("Mobile draft stays here")

    page.evaluate("""() => {
      document.documentElement.dataset.listDensity = 'comfortable';
      document.documentElement.style.setProperty('--triune-safe-bottom', '20px');
      document.querySelector('.unified-workbench').dataset.iosNative = 'true';
    }""")
    assert (
        page.locator(".dock-workspace").evaluate(
            "el => window.innerHeight - el.getBoundingClientRect().bottom"
        )
        == 20
    )
    assert (
        chat.locator(".chat-composer-form").evaluate("el => getComputedStyle(el).paddingBottom")
        == "8px"
    )
    assert (
        chat.evaluate(
            "el => getComputedStyle(el.closest('.dock-view-slot'), '::after').borderBottomWidth"
        )
        == "0px"
    )
    assert chat.evaluate(
        """el => {
          const pane = getComputedStyle(el.closest('.dock-view-slot'));
          const shell = getComputedStyle(document.querySelector('.unified-workbench'));
          return pane.backgroundColor === shell.backgroundColor;
        }"""
    )

    page.evaluate("""() => {
      document.documentElement.style.removeProperty('--triune-safe-bottom');
      delete document.querySelector('.unified-workbench').dataset.iosNative;
    }""")
    page.set_viewport_size({"width": 1440, "height": 1000})
    expect(page.get_by_role("tablist", name="Views in main")).to_be_visible()
    expect(page.get_by_role("combobox", name="Open views", exact=True)).to_have_count(0)
    expect(composer).to_have_value("Mobile draft stays here")
    assert browser_errors == []


def _assert_picker(page: Page, host_id: str, root: str) -> Locator:
    dialog = page.get_by_role("dialog", name="Select workspace", exact=True)
    expect(dialog).to_be_visible()
    for section in ("Host", "Path"):
        region = dialog.get_by_role("region", name=section, exact=True)
        expect(region).to_be_in_viewport()
        expect(dialog.get_by_role("heading", name=section, exact=True)).to_have_count(0)
    expect(dialog.get_by_test_id(f"workspace-selection-host-{host_id}")).to_have_attribute(
        "aria-pressed", "true"
    )
    path = dialog.get_by_role("textbox", name="Current folder path", exact=True)
    expect(path).to_have_value(root)
    expect(path).to_be_focused()
    footer = dialog.get_by_test_id("workspace-selection-footer")
    expect(footer.get_by_role("button")).to_have_count(2)
    for label in ("Cancel", "Use workspace"):
        expect(dialog.get_by_role("button", name=label, exact=True)).to_have_count(1)
        expect(footer.get_by_role("button", name=label, exact=True)).to_be_in_viewport()
    header = dialog.get_by_test_id("workspace-picker-header")
    expect(header.get_by_role("button", name="Use workspace", exact=True)).to_have_count(0)
    expect(header.get_by_role("button", name="Cancel", exact=True)).to_have_count(0)
    return dialog


@pytest.mark.parametrize(
    ("width", "color_scheme"),
    [
        pytest.param(1440, "light", id="desktop"),
        pytest.param(
            390, "dark", id="phone", marks=pytest.mark.browser_context_args(has_touch=True)
        ),
    ],
)
def test_workspace_picker_shares_body_and_keeps_path_gap(
    page: Page,
    workspace_journey: WorkspaceJourney,
    width: int,
    color_scheme: str,
    output_path: str,
) -> None:
    chat = workspace_journey.chats[0]
    root, repo = "/workspace", "/workspace/repo"
    host = f"/v1/hosts/{chat.host_id}"
    chat.contract.json(f"{host}/filesystem", list_payload([]))
    chat.contract.json(
        f"{host}/filesystem{root}",
        list_payload([{"name": "repo", "path": repo, "type": "directory"}]),
    )
    chat.contract.json(
        f"{host}/filesystem{repo}",
        list_payload(
            [
                {"name": f"folder-{index}", "path": f"{repo}/folder-{index}", "type": "directory"}
                for index in range(30 if width >= 768 else 5)
            ]
        ),
    )
    worktrees = [{"path": repo, "branch": "main", "is_main": True, "detached": False}]
    worktrees.extend(
        {
            "path": f"/worktrees/feature-{index}",
            "branch": f"feature-{index}",
            "is_main": False,
            "detached": False,
        }
        for index in range(24)
    )
    chat.contract.json(
        f"{host}/worktrees",
        lambda request: {
            "data": worktrees
            if parse_qs(urlparse(request.url).query).get("path") == [repo]
            else []
        },
    )
    page.set_viewport_size({"width": width, "height": 844})
    page.emulate_media(reduced_motion="reduce", color_scheme=color_scheme)
    page.goto(chat.url)
    expect(_view(page, "Chat A").get_by_label("Message the agent")).to_be_visible()
    _close_navigation(page)
    _open(page, "Finder")
    trigger = _view(page, "Finder").get_by_role(
        "button", name=f"Select workspace: Browser host:{root}", exact=True
    )
    trigger.click()
    dialog = _assert_picker(page, chat.host_id, root)
    header = dialog.get_by_test_id("workspace-picker-header")
    listing = dialog.get_by_test_id("workspace-picker-listing")
    panel = dialog.get_by_role("complementary", name="Worktrees", exact=True)
    footer = dialog.get_by_test_id("workspace-selection-footer")

    def bottom(locator: Locator) -> float:
        bounds = box(locator)
        return bounds["y"] + bounds["height"]

    def assert_path_gap() -> None:
        assert box(listing)["y"] - bottom(header) == pytest.approx(8)

    folder = listing.get_by_role("button", name="repo", exact=True)
    expect(folder).to_be_visible()
    _capture(page, output_path, f"{width}-selector-folder")
    assert_path_gap()
    expect(panel).to_have_count(0)
    expect(dialog.get_by_text("Recent", exact=True)).to_have_count(0)
    assert bottom(listing) == pytest.approx(box(footer)["y"])
    folder.click()
    entries = listing.get_by_role("button", name="folder-0", exact=True)
    expect(entries).to_be_visible()
    choices = panel.get_by_role("radiogroup", name="Choose a worktree", exact=True)
    expect(choices.get_by_role("radio", name="Don't use", exact=True)).to_be_checked()
    assert_path_gap()
    _capture(page, output_path, f"{width}-selector-repository")
    divider = panel.get_by_test_id("workspace-picker-worktree-divider")
    if width >= 768:
        assert bottom(listing) == pytest.approx(box(footer)["y"])
        assert bottom(choices) == pytest.approx(box(footer)["y"])
        expect(panel).to_have_css("background-color", "rgba(0, 0, 0, 0)")
        assert box(divider)["width"] == pytest.approx(1)
        assert box(divider)["y"] - box(listing)["y"] == pytest.approx(8)
        assert bottom(listing) - bottom(divider) == pytest.approx(8)
        listing.evaluate("node => { node.scrollTop = node.scrollHeight; }")
        expect(listing.get_by_role("button", name="folder-29", exact=True)).to_be_in_viewport()
        expect(choices.get_by_role("radio", name="Don't use", exact=True)).to_be_in_viewport()
    else:
        assert box(divider)["height"] == pytest.approx(1)
        assert box(divider)["x"] - box(panel)["x"] == pytest.approx(8)

    last_worktree = choices.get_by_role("radio", name="Use worktree feature-23", exact=True)
    last_worktree.check()
    expect(last_worktree).to_be_checked()
    expect(footer.get_by_role("button", name="Use workspace")).to_be_in_viewport()
    _capture(page, output_path, f"{width}-selector-worktree-selected")
    page.keyboard.press("Escape")
    expect(dialog).to_be_hidden()
    trigger.click()
    _assert_picker(page, chat.host_id, root)
    expect(panel).to_have_count(0)


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-6abf0cc6dbe077"
)
def test_combined_workspace_picker_changes_explorer_requests_and_cancel_retains_root(
    page: Page,
    workspace_journey: WorkspaceJourney,
    browser_contract: BrowserContract,
    output_path: str,
    browser_errors: list[str],
) -> None:
    journey = workspace_journey
    host_id = journey.chats[0].host_id
    created: list[dict[str, Any]] = []
    filesystem_requests: list[str] = []
    candidates = {
        root: {**journey.workspace, "id": f"workspace-{name}", "root": root}
        for name, root in (("desktop", "/candidate-desktop"), ("phone", "/candidate-phone"))
    }

    def create_workspace(request: Request) -> dict[str, Any]:
        body = request.post_data_json
        created.append(body)
        assert body["host_id"] == host_id
        return candidates[body["root"]]

    browser_contract.json("/v1/workbench-workspaces", create_workspace, method="POST")
    for root in ("", "/workspace", "/cancelled", *candidates):
        path = f"/v1/hosts/{host_id}/filesystem{root}"
        browser_contract.json(
            path,
            list_payload(
                [
                    {
                        "name": "folder",
                        "path": f"{root or '/home/fixture'}/folder",
                        "type": "directory",
                    }
                ]
            ),
        )
    for workspace in candidates.values():
        base = f"/v1/workbench-workspaces/{workspace['id']}"
        environment = f"{base}/resources/environments/default"
        browser_contract.json(base, workspace)
        browser_contract.json(environment, {"metadata": {"root": workspace["root"]}})
        browser_contract.json(
            f"{environment}/git",
            {**list_payload([]), "repositories": [], "source": "git", "root_is_repository": False},
        )
        browser_contract.json(f"{environment}/changes", list_payload([]))
        listing = list_payload(
            [{"name": "candidate.txt", "path": "candidate.txt", "type": "file"}]
        )
        for suffix in ("", "/", workspace["root"]):
            browser_contract.json(f"{environment}/filesystem{suffix}", listing)

    page.on(
        "request",
        lambda request: (
            filesystem_requests.append(urlparse(request.url).path)
            if "/resources/environments/default/filesystem" in request.url
            else None
        ),
    )
    page.set_viewport_size({"width": 1440, "height": 1000})
    page.goto(journey.chats[0].url)
    expect(_view(page, "Chat A").get_by_label("Message the agent")).to_be_visible()
    _close_navigation(page)
    _open(page, "Finder")
    explorer = _view(page, "Finder")
    expect(explorer.get_by_text("notes.py", exact=True)).to_be_visible()
    root = "/workspace"
    for name, width, height, next_root in (
        ("desktop", 1440, 1000, "/candidate-desktop"),
        ("phone", 390, 844, "/candidate-phone"),
    ):
        page.set_viewport_size({"width": width, "height": height})
        selector = explorer.get_by_role(
            "button", name=f"Select workspace: Browser host:{root}", exact=True
        )
        selector.click()
        dialog = _assert_picker(page, host_id, root)
        _capture(page, output_path, f"{name}-workspace-picker")
        dialog.get_by_role("textbox", name="Current folder path").fill("/cancelled")
        dialog.get_by_role("button", name="Add host…", exact=True).click()
        setup = page.get_by_role("dialog", name="Connect a host", exact=True)
        expect(setup).to_be_visible()
        expect(setup).to_contain_text("triune host --server")
        expect(setup).to_contain_text(journey.chats[0].contract.base_url)
        _capture(page, output_path, f"{name}-add-host-instructions")
        setup.get_by_role("button", name="Close", exact=True).click()
        expect(dialog.get_by_role("textbox", name="Current folder path")).to_have_value(
            "/cancelled"
        )
        dialog.get_by_role("button", name="Cancel", exact=True).click()
        expect(dialog).to_have_count(0)
        expect(selector).to_be_visible()
        assert len(created) == (0 if name == "desktop" else 1)
        assert not any("/workspace-cancelled/" in url for url in filesystem_requests)
        selector.click()
        dialog = _assert_picker(page, host_id, root)
        dialog.get_by_role("textbox", name="Current folder path").fill(next_root)
        with page.expect_request(
            lambda request, name=name: (
                f"/workbench-workspaces/workspace-{name}/resources/" in request.url
                and "/filesystem" in request.url
            )
        ):
            dialog.get_by_role("button", name="Use workspace", exact=True).click()
        expect(dialog).to_have_count(0)
        expect(explorer.get_by_text("candidate.txt", exact=True)).to_be_visible()
        expect(
            explorer.get_by_role(
                "button", name=f"Select workspace: Browser host:{next_root}", exact=True
            )
        ).to_be_visible()
        assert created[-1] == {"host_id": host_id, "root": next_root}
        assert any(f"/workspace-{name}/resources/" in url for url in filesystem_requests)
        _capture(page, output_path, f"{name}-explorer-confirmed-root")
        root = next_root
    assert journey.writes == []
    assert browser_errors == []


def test_settings_from_closed_navigation_retains_draft_and_approved_chrome(
    page: Page,
    workspace_journey: WorkspaceJourney,
    output_path: str,
    browser_errors: list[str],
) -> None:
    chat = workspace_journey.chats[0]
    page.set_viewport_size({"width": 1440, "height": 1000})
    page.goto(chat.url)
    composer = _view(page, "Chat A").get_by_label("Message the agent")
    expect(composer).to_be_visible()
    composer.fill("Draft survives settings on desktop and phone")
    _close_navigation(page)
    tab = page.get_by_role("tab", name="Chat A", exact=True)
    expect(tab.locator("svg.lucide-message-square")).to_have_count(1)
    expect(tab).to_have_attribute("aria-selected", "true")
    appbar = page.get_by_role("banner", name="Application")
    assert tab.evaluate(
        "el => getComputedStyle(el.parentElement).backgroundColor"
    ) != appbar.evaluate("el => getComputedStyle(el).backgroundColor")
    send = _view(page, "Chat A").get_by_role("button", name="Send", exact=True)
    expect(send).to_be_enabled()
    assert send.locator("svg").evaluate("el => getComputedStyle(el).color") == "rgb(255, 255, 255)"
    assert send.evaluate("el => getComputedStyle(el).backgroundColor") == "rgb(104, 81, 139)"
    close = page.get_by_role("button", name="Close Chat A", exact=True)
    assert close.get_attribute("title") is None
    assert close.get_attribute("data-tooltip") is None
    close.hover()
    expect(page.get_by_role("tooltip")).to_have_count(0)
    _capture(page, output_path, "desktop-approved-chrome")
    for name, width, height in (("desktop", 1440, 1000), ("phone", 390, 844)):
        page.set_viewport_size({"width": width, "height": height})
        _close_navigation(page)
        sidebar = appbar.get_by_role("button", name="Open navigation", exact=True)
        if name == "phone":
            expect(appbar.get_by_role("button", name="Conversation actions")).to_be_visible()
            chat_sidebar = box(sidebar)
            chat_bar = box(appbar)
        _navigation(page).get_by_test_id("settings-button").click()
        root = f"{chat.contract.base_url}/settings"
        directory = page.get_by_role("navigation", name="Settings sections")
        detail = page.get_by_role("region", name="Settings detail")
        general = directory.get_by_role("link", name="General", exact=True)
        expect(general).to_be_in_viewport()
        expect(directory.get_by_role("link", name="Appearance", exact=True)).to_be_in_viewport()
        _capture(page, output_path, f"{name}-settings-navigation")
        if name == "phone":
            expect(page).to_have_url(root)
            expect(detail).to_be_hidden()
            expect(appbar.get_by_role("heading", name="Settings", level=1)).to_be_visible()
            assert box(sidebar) == chat_sidebar
            assert box(appbar) == chat_bar
            back = box(appbar.get_by_role("button", name="Back", exact=True))
            assert back["x"] >= chat_sidebar["x"] + chat_sidebar["width"]
            general.click()
            expect(directory).to_be_hidden()
        else:
            expect(general).to_have_attribute("aria-current", "page")
        expect(page).to_have_url(f"{root}/general")
        expect(detail.get_by_test_id("settings-group-composer")).to_be_visible()
        _capture(page, output_path, f"{name}-settings-general")
        heading_bounds = page.get_by_role("heading", name="General", level=1).bounding_box()
        appbar_bounds = appbar.bounding_box()
        (Path(output_path) / f"{name}-settings-geometry.json").write_text(
            json.dumps(
                {
                    "heading": heading_bounds,
                    "appbar": appbar_bounds,
                    "actions": box(
                        appbar.get_by_role(
                            "button", name="More" if name == "phone" else "Open view", exact=True
                        )
                    ),
                },
                indent=2,
            )
            + "\n"
        )
        assert heading_bounds and appbar_bounds
        if name == "phone":
            assert appbar_bounds == chat_bar
            assert box(sidebar) == chat_sidebar
            assert box(appbar.get_by_role("button", name="Back to Settings")) == back
            expect(appbar.get_by_role("heading", name="General", level=1)).to_be_visible()
            expect(detail.get_by_role("heading", level=1)).to_have_count(0)
            assert box(detail)["y"] == pytest.approx(appbar_bounds["y"] + appbar_bounds["height"])
            page.go_back()
            expect(page).to_have_url(root)
            expect(general).to_be_in_viewport()
            expect(detail).to_be_hidden()
        else:
            assert heading_bounds["y"] >= appbar_bounds["y"] + appbar_bounds["height"]
        page.go_back()
        expect(page).to_have_url(chat.url)
        expect(composer).to_have_value("Draft survives settings on desktop and phone")
        expect(
            page.get_by_role(
                "button",
                name="Close navigation" if name == "desktop" else "Open navigation",
                exact=True,
            )
        ).to_be_visible()
        _capture(page, output_path, f"{name}-draft-after-settings")
    assert chat.event_posts == []
    assert browser_errors == []


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-421b56cb0ec42b"
)
def test_activity_sources_group_hosts_and_chats_and_agent_cli_is_discoverable(
    page: Page,
    workspace_journey: WorkspaceJourney,
    browser_contract: BrowserContract,
    output_path: str,
    browser_errors: list[str],
) -> None:
    journey = workspace_journey
    root = journey.workspace["root"]
    host_id = journey.chats[1].host_id
    journey.chats[1].update_session(workspace=root)
    browser_contract.json(f"/v1/hosts/{host_id}/filesystem", list_payload([]))
    browser_contract.json(f"/v1/hosts/{host_id}/filesystem{root}", list_payload([]))
    browser_contract.json("/v1/workbench-workspaces", journey.workspace, method="POST")
    browser_contract.json("/v1/workbench-workspaces", list_payload([journey.workspace]))
    page.set_viewport_size({"width": 1440, "height": 1000})
    page.goto(journey.chats[0].url)
    expect(_view(page, "Chat A").get_by_label("Message the agent")).to_be_visible()
    _close_navigation(page)
    page.get_by_role("button", name="Open view", exact=True).click()
    expect(page.get_by_role("menuitem", name="Existing shells", exact=True)).to_have_count(0)
    agent_cli = page.get_by_role("menuitem", name="Agent CLI", exact=True)
    expect(agent_cli).to_be_visible()
    expect(agent_cli.locator("svg.lucide-hat-glasses")).to_have_count(1)
    _capture(page, output_path, "desktop-open-menu-agent-cli")
    page.get_by_role("menuitem", name="Orchestration", exact=True).click()
    activity = _view(page, "Orchestration")
    source = activity.get_by_role("button", name="Choose orchestration source", exact=False)
    source.click()
    dialog = page.get_by_role("dialog", name="Orchestration source", exact=True)
    for group, option in (("Source", "Host / workspace"), ("Chats", "Chat B")):
        expect(
            dialog.get_by_role("group", name=group, exact=True).get_by_role(
                "option", name=option, exact=True
            )
        ).to_be_visible()
    _capture(page, output_path, "desktop-activity-grouped-sources")
    dialog.get_by_role("option", name="Chat B", exact=True).click()
    expect(dialog).to_have_count(0)
    expect(source).to_have_accessible_name("Choose orchestration source · Chat: Chat B")
    page.set_viewport_size({"width": 390, "height": 844})
    source.click()
    host = dialog.get_by_role("option", name="Host / workspace", exact=True)
    expect(host).to_be_in_viewport()
    expect(dialog.get_by_role("option", name="Chat B", exact=True)).to_be_in_viewport()
    _capture(page, output_path, "phone-activity-grouped-sources")
    host.click()
    picker = page.get_by_role("dialog", name="Select workspace", exact=True)
    expect(picker.get_by_role("textbox", name="Current folder path")).to_have_value(root)
    picker.get_by_role("button", name="Use workspace", exact=True).click()
    expect(picker).to_have_count(0)
    expect(dialog).to_have_count(0)
    expect(source).to_have_accessible_name(
        f"Choose orchestration source · Host: Browser host · {root}"
    )
    expect(activity.get_by_role("button", name="shell · fixture", exact=True)).to_be_visible()
    assert_activity_entry(
        activity.locator("[data-resource-row]").filter(has_text="shell · fixture")
    )
    assert journey.attachments == []
    assert journey.stops == []
    assert browser_errors == []


@pytest.mark.parametrize(
    "touch",
    [False, pytest.param(True, marks=pytest.mark.browser_context_args(has_touch=True))],
    ids=["fine", "coarse"],
)
def test_orchestration_header_preserves_filter_across_overflow(
    page: Page,
    workspace_journey: WorkspaceJourney,
    output_path: str,
    browser_errors: list[str],
    touch: bool,
) -> None:
    chat = workspace_journey.chats[0]
    workspace = workspace_journey.workspace
    workspace_root = workspace["root"]
    workspace_journey.chats[1].update_session(workspace=workspace_root)
    filesystem = f"/v1/hosts/{workspace_journey.chats[1].host_id}/filesystem"
    chat.contract.json(filesystem, list_payload([]))
    chat.contract.json(f"{filesystem}{workspace_root}", list_payload([]))
    chat.contract.json("/v1/workbench-workspaces", workspace, method="POST")
    chat.contract.json("/v1/workbench-workspaces", list_payload([workspace]))
    page.set_viewport_size({"width": 1440, "height": 1000})
    page.goto(chat.url)
    expect(_view(page, "Chat A").get_by_label("Message the agent")).to_be_visible()
    _close_navigation(page)
    _open(page, "Orchestration")
    activity = _view(page, "Orchestration")
    source = activity.get_by_role("button", name=re.compile("^Choose orchestration source"))
    source.click()
    dialog = page.get_by_role("dialog", name="Orchestration source", exact=True)
    dialog.get_by_role("option", name="Chat B", exact=True).click()
    expect(source).to_have_accessible_name("Choose orchestration source · Chat: Chat B")
    agents = activity.get_by_role("button", name="Agents", exact=True)
    agents.click()
    expect(agents).to_have_attribute("aria-pressed", "true")
    _capture(page, output_path, "desktop-activity-header")

    page.set_viewport_size({"width": 280, "height": 844})
    expect(agents).to_be_hidden()
    options = activity.get_by_role("button", name="Orchestration options", exact=True)
    expect(options).to_be_in_viewport()
    surface = options.locator("[data-header-action-surface]")
    expect(surface).to_have_css("width", "28px")
    expect(surface).to_have_css("height", "28px")
    options.focus()
    options.press("Enter")
    expect(page.get_by_role("menuitemradio", name="Agents")).to_have_attribute(
        "aria-checked", "true"
    )
    page.get_by_role("menuitemradio", name="Shells").click()
    expect(options).to_be_focused()
    _capture(page, output_path, "narrow-activity-overflow")
    page.set_viewport_size({"width": 1440, "height": 1000})
    expect(activity.get_by_role("button", name="Shells", exact=True)).to_have_attribute(
        "aria-pressed", "true"
    )
    page.set_viewport_size({"width": 390, "height": 844})
    source.click()
    dialog.get_by_role("option", name="Host / workspace", exact=True).click()
    picker = page.get_by_role("dialog", name="Select workspace", exact=True)
    picker.get_by_role("button", name="Use workspace", exact=True).click()
    expect(source).to_have_accessible_name(
        f"Choose orchestration source · Host: Browser host · {workspace_root}"
    )
    refresh = activity.get_by_role("button", name="Refresh host activity", exact=True)
    expect(refresh).to_be_in_viewport()
    with page.expect_response(
        lambda response: (
            response.url.endswith("/v1/workbench-workspaces") and response.request.method == "GET"
        )
    ):
        refresh.click()
    _capture(page, output_path, "phone-activity-host")
    for width in (390, 280):
        page.set_viewport_size({"width": width, "height": 844})
        assert page.evaluate("matchMedia('(pointer: coarse)').matches") == touch
        target_size = "44px" if touch else "28px"
        for action in (refresh, options):
            expect(action).to_have_css("width", target_size)
            expect(action).to_have_css("height", target_size)
            face = action.locator("[data-header-action-surface]")
            expect(face).to_have_css("width", "28px")
            expect(face).to_have_css("height", "28px")
        hit = box(options)
        neighbor = box(refresh)
        assert hit["x"] - (neighbor["x"] + neighbor["width"]) == pytest.approx(6)
        if touch:
            page.touchscreen.tap(hit["x"] + 2, hit["y"] + 2)
            expect(page.get_by_role("menuitemradio", name="Shells")).to_be_visible()
            page.keyboard.press("Escape")
            expect(options).to_be_focused()
    assert browser_errors == []
