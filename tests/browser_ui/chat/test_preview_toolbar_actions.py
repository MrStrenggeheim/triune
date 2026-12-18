# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Compare owned and Streamdown actions in one rendered assistant reply."""

import json
from pathlib import Path

import pytest
from playwright.sync_api import Locator, Page, expect

from tests.browser_ui.chat.session_contract import ChatSessionContract, message_item


def _button_style(button: Locator) -> dict:
    return button.evaluate("""button => {
        const face = button.querySelector('[data-header-action-surface]');
        const paint = face ? getComputedStyle(face) : getComputedStyle(button, '::before');
        const style = getComputedStyle(button);
        const icon = button.querySelector('svg');
        return {
            target: [style.width, style.height],
            face: [paint.width, paint.height],
            radius: paint.borderRadius,
            fill: paint.backgroundColor,
            ring: [paint.outlineStyle, paint.outlineWidth, paint.outlineOffset],
            ink: style.color,
            type: [style.fontFamily, style.fontSize, style.fontWeight, style.lineHeight],
            glyph: [icon.clientWidth, icon.clientHeight, icon.getAttribute('stroke-width')],
        };
    }""")


@pytest.mark.parametrize(
    "touch",
    [
        False,
        pytest.param(True, marks=pytest.mark.browser_context_args(has_touch=True, is_mobile=True)),
    ],
    ids=["desktop-light", "phone-dark"],
)
def test_preview_toolbar_actions_share_button_style(
    page: Page, chat_session_contract: ChatSessionContract, output_path: str, touch: bool
) -> None:
    page.set_viewport_size({"width": 390 if touch else 1280, "height": 900})
    page.emulate_media(color_scheme="dark" if touch else "light", reduced_motion="reduce")
    page.context.grant_permissions(["clipboard-read", "clipboard-write"])
    chat = chat_session_contract
    html = "<!doctype html><h2>Uploaded preview</h2>"
    resource = f"/v1/sessions/{chat.session_id}/resources/files/toolbar-fixture"
    chat.contract.json(
        resource,
        {
            "id": "toolbar-fixture",
            "name": "toolbar.html",
            "metadata": {"bytes": len(html), "content_type": "text/html"},
        },
    )
    chat.contract.route(
        chat.contract._matcher(f"{resource}/content"),
        lambda route: route.fulfill(content_type="text/html", body=html),
    )
    fences = [
        ("triune-svg", '<svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="8"/></svg>'),
        (
            "vega-lite",
            '{"mark":"point","data":{"values":[{"x":1}]},'
            '"encoding":{"x":{"field":"x","type":"quantitative"}}}',
        ),
        (
            "triune-figure",
            '{"v":1,"kind":"rows","title":"Toolbar figure","rows":[{"label":"Count","value":4}]}',
        ),
        ("triune-artifact", '{"file_id":"toolbar-fixture","title":"Uploaded toolbar"}'),
        ("mermaid", "flowchart LR\nA --> B"),
        ("typescript", "const toolbar = true;"),
    ]
    reply = "\n\n".join(f"```{language}\n{body}\n```" for language, body in fences)
    reply += "\n\n| Measure | Value |\n| --- | --- |\n| Count | 4 |"
    chat.set_items([message_item("toolbar", "assistant", reply, response_id="toolbar")])
    page.goto(chat.url)

    artifact_selector = "[data-triune-artifact][data-inline-preview]"
    artifacts = page.locator(artifact_selector)
    expect(artifacts.locator("iframe")).to_have_count(4, timeout=30_000)
    mermaid = page.locator(".chat-mermaid")
    expect(mermaid.locator('svg[id^="mermaid-"]')).to_be_visible(timeout=30_000)
    code = page.locator(".chat-code-block")
    wrap = code.get_by_role("button", name="Toggle word wrap", exact=True)
    code_copy = code.get_by_role("button", name="Copy Code", exact=True)
    code_download = code.get_by_role("button", name="Download file", exact=True)
    header = code.locator('[data-streamdown="code-block-header"]')
    header_box = header.bounding_box()
    assert header_box
    header_center = header_box["y"] + header_box["height"] / 2
    previous_end = header_box["x"]
    for action in (wrap, code_copy, code_download):
        bounds = action.bounding_box()
        assert bounds
        assert bounds["y"] + bounds["height"] / 2 == pytest.approx(header_center, abs=1)
        assert bounds["x"] >= previous_end
        previous_end = bounds["x"] + bounds["width"]
    table = page.get_by_role("group", name="Table actions")
    more = artifacts.first.get_by_role("button", name="More", exact=True)
    artifact_names = ["More"]
    if not touch:
        artifact_names += ["Source", "Download artifact", "Expand artifact"]
    cases = [(artifacts.nth(index), artifact_names) for index in range(4)] + [
        (mermaid, ["Download diagram", "Copy Code", "View fullscreen"]),
        (code, ["Copy Code", "Download file"]),
        (table, ["Copy table", "Download table", "View fullscreen"]),
    ]
    page.mouse.move(0, 0)
    reference = _button_style(more)
    target = "44px" if touch else "24px"
    assert reference["target"] == [target, target]
    assert reference["face"] == ["24px", "24px"]
    assert reference["glyph"] == [16, 16, "2"]
    measurements = {"rest": reference}
    for group, names in cases:
        for name in names:
            button = group.get_by_role("button", name=name, exact=True)
            assert _button_style(button) == reference, (name, _button_style(button), reference)

    # Compare the complete toolbar surface, including Streamdown-owned rows.
    rows = [
        *[artifact.locator(".chat-preview-actions") for artifact in artifacts.all()],
        mermaid.locator('[data-streamdown="mermaid-block-actions"]'),
        code.locator('[data-streamdown="code-block-actions"]'),
        table,
    ]
    reference_row = None
    for row in rows:
        host = row.locator("xpath=ancestor::*[@data-chat-preview][1]")
        host.scroll_into_view_if_needed()
        page.mouse.move(0, 0)
        expect(row).to_have_css("opacity", "1" if touch else "0")
        before = host.bounding_box()
        assert before
        if not touch:
            host.hover()
            expect(row).to_have_css("opacity", "1")
            assert host.bounding_box() == pytest.approx(before, abs=1)
        surface = row.evaluate("""row => {
            const css = getComputedStyle(row);
            const box = row.getBoundingClientRect();
            const parent = row.closest('[data-chat-preview]').getBoundingClientRect();
            return {
                top: box.top - parent.top, end: parent.right - box.right,
                height: box.height, gap: css.gap, padding: css.padding, radius: css.borderRadius,
                background: css.backgroundColor, shadow: css.boxShadow,
                transition: css.transitionProperty,
            };
        }""")
        assert surface.pop("end") == pytest.approx(4, abs=0.5), surface
        assert surface.pop("top") == pytest.approx(4, abs=0.5), surface
        assert surface["shadow"] != "none"
        assert surface["transition"] == "none"
        assert surface["height"] == (48 if touch else 28)
        if reference_row is None:
            reference_row = surface
        assert surface == reference_row
        if not touch:
            page.mouse.move(0, 0)
            expect(row).to_have_css("opacity", "0")
            page.keyboard.press("Tab")
            row.locator("button:visible").first.focus()
            expect(row).to_have_css("opacity", "1")
            page.evaluate("document.activeElement.blur()")
    measurements["surface"] = reference_row

    uploaded = artifacts.last
    if touch:
        expect(uploaded.get_by_role("button", name="Source", include_hidden=True)).to_be_hidden()
        uploaded.get_by_role("button", name="More", exact=True).tap()
        page.get_by_role("menuitem", name="Show source", exact=True).tap()
    else:
        actions = uploaded.get_by_role("group", name="Uploaded toolbar actions")
        source = actions.get_by_role("button", name="Source", exact=True)
        expect(actions).to_have_css("opacity", "0")
        hover_styles = []
        for button in (source, code_download):
            if button == source:
                uploaded.hover()
            else:
                code.hover()
            button.hover()
            hover = _button_style(button)
            page.mouse.down()
            active = _button_style(button)
            page.mouse.move(0, 0)
            page.mouse.up()
            page.keyboard.press("Tab")
            button.focus()
            focus = _button_style(button)
            hover_styles.append((hover["fill"], hover["ink"], active["fill"], focus["ring"]))
        assert hover_styles[0] == hover_styles[1]
        hover, ink, active, focus = hover_styles[0]
        assert len({reference["fill"], hover, active}) == 3
        assert ink != reference["ink"] and focus == ["solid", "2px", "-2px"] != reference["ring"]
        measurements.update(hover=hover, pressed=active, focus=focus)
        source.press("Enter")

    source_copy = uploaded.locator(".chat-preview-actions").get_by_role(
        "button", name="Copy source", exact=True
    )
    expect(source_copy).to_be_visible()
    if not touch:
        uploaded.hover()
    source_copy.click()
    expect(source_copy.locator("svg.lucide-check")).to_have_count(1)
    assert page.evaluate("navigator.clipboard.readText()") == html
    if not touch:
        code.hover()
    code_copy.click()
    expect(code_copy.locator("svg.lucide-check")).to_have_count(1)
    assert page.evaluate("navigator.clipboard.readText()") == "const toolbar = true;\n"
    code.screenshot(path=str(Path(output_path) / f"toolbar-code-{target}.png"))
    (Path(output_path) / "toolbar-styles.json").write_text(json.dumps(measurements, indent=2))

    expand = mermaid.get_by_role("button", name="View fullscreen", exact=True)
    if touch:
        expand.tap()
    else:
        expand.press("Enter")
    dialog = page.get_by_role("dialog", name="Mermaid diagram")
    expect(dialog.locator('svg[id^="mermaid-"]')).to_be_visible()
    fit = dialog.get_by_role("button", name="Fit to view", exact=True)
    assert _button_style(fit)["target"] == [target, target]
    page.keyboard.press("Escape")
    expect(dialog).to_have_count(0)
    expect(expand).to_be_focused()
