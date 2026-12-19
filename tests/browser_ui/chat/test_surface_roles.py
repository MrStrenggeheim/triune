# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Compare parent-relative paints on the real chat and sidebar surfaces."""

from __future__ import annotations

import json
from typing import Literal
from urllib.parse import quote

import pytest
from playwright.sync_api import Locator, Page, expect

from tests.browser_ui.chat.session_contract import ChatSessionContract, list_payload, message_item


def _paint(
    face: Locator, percent: int = 0, *, toward_canvas: bool = False
) -> tuple[list[int], list[int]]:
    """Return the visible face and its enclosing surface with an optional reference tint."""
    # Sample the resolved paint and composite it over the actual enclosing backgrounds.
    # A globally opaque chip color cannot satisfy this check on differently tinted parents.
    actual, expected = face.evaluate(
        """(node, {percent, towardCanvas}) => {
            const canvas = document.createElement('canvas');
            canvas.width = canvas.height = 1;
            const context = canvas.getContext('2d');
            const sample = (...layers) => {
                context.clearRect(0, 0, 1, 1);
                for (const layer of layers) {
                    context.fillStyle = layer;
                    context.fillRect(0, 0, 1, 1);
                }
                return Array.from(context.getImageData(0, 0, 1, 1).data).slice(0, 3);
            };
            const backgrounds = [];
            for (let parent = node.parentElement; parent; parent = parent.parentElement) {
                backgrounds.unshift(getComputedStyle(parent).backgroundColor);
            }
            const actual = sample(...backgrounds, getComputedStyle(node).backgroundColor);
            if (!percent) return [actual, sample(...backgrounds)];
            const probe = document.createElement('span');
            probe.style.color = towardCanvas
                ? 'var(--workspace-paper, var(--workspace-content))' : 'var(--foreground)';
            node.parentElement.append(probe);
            const ink = sample(getComputedStyle(probe).color);
            probe.remove();
            return [
                actual,
                sample(...backgrounds, `rgba(${ink.join(',')}, ${percent / 100})`),
            ];
        }""",
        {"percent": percent, "towardCanvas": toward_canvas},
    )
    return actual, expected


def _expect_paint(face: Locator, percent: int, *, name: str, toward_canvas: bool = False) -> None:
    actual, expected = _paint(face, percent, toward_canvas=toward_canvas)
    assert actual == pytest.approx(expected, abs=1), name


def _expect_row_hover(row: Locator, title: Locator, action: Locator) -> None:
    title.hover()
    highlight, panel = _paint(row)
    assert highlight != panel
    expect(action).to_be_visible()
    assert _paint(action)[0] == highlight
    action.hover()
    assert _paint(row) == (highlight, panel)
    assert _paint(action)[0] == panel, action.get_attribute("aria-label")


def _expect_tab_controls(page: Page) -> None:
    page.get_by_role("button", name="Add view to pane", exact=True).click()
    page.get_by_role("menuitem", name="New Session", exact=True).click()
    pane = page.locator('.dock-pane[data-focused="true"]')
    selected = pane.get_by_role("tab", selected=True)
    other = pane.get_by_role("tab", selected=False)
    other.hover()
    # Read the two real tab surfaces together before moving onto either control.
    content = _paint(selected.locator(".."))[0]
    highlight, strip = _paint(other.locator(".."))
    assert content == strip
    assert highlight != content
    for tab, background, inverse in ((selected, content, highlight), (other, highlight, content)):
        tab.hover()
        group = tab.locator("..")
        pin = group.locator(".dock-tab-pin")
        close = group.locator(".dock-tab-close")
        expect(pin).to_have_css("opacity", "1")
        for action, face in ((pin, pin), (close, close.locator("[data-header-action-surface]"))):
            assert _paint(face)[0] == background
            action.hover()
            assert _paint(group)[0] == background
            assert _paint(face)[0] == inverse, action.get_attribute("aria-label")
            expect(selected.locator("..")).not_to_have_css("box-shadow", "none")


def _exercise_action(
    page: Page,
    name: str,
    action: Locator,
    face: Locator,
    *,
    surface: Literal["ghost", "chip", "sent-reference"] = "ghost",
    file_label: Locator | None = None,
) -> None:
    rest, hover, press = {
        "ghost": (0, 6, 10),
        "chip": (8, 14, 20),
        "sent-reference": (60, 80, 100),
    }[surface]

    def check(percent: int, state: str) -> None:
        _expect_paint(
            face, percent, name=f"{name} {state}", toward_canvas=surface == "sent-reference"
        )
        if file_label is not None:
            foreground = page.locator("body").evaluate("node => getComputedStyle(node).color")
            expect(file_label).to_have_css("color", foreground)

    page.mouse.move(0, 0)
    expect(action).to_be_visible()
    check(rest, "at rest")
    action.hover()
    check(hover, "on hover")
    page.mouse.down()
    try:
        check(press, "while held")
    finally:
        page.mouse.move(0, 0)
        page.mouse.up()


@pytest.mark.parametrize("palette", ["violet", "github", "custom"])
@pytest.mark.parametrize("mode", ["light", "dark"])
def test_parent_relative_chat_and_chrome_surfaces(
    page: Page, chat_session_contract: ChatSessionContract, palette: str, mode: str
) -> None:
    chat = chat_session_contract
    chat.update_session(has_sidebar_children=True)
    chat.contract.json(
        f"/v1/hosts/{chat.host_id}/filesystem", {"available": True, **list_payload([])}
    )
    project = {"id": "test-project", "name": "Surface project"}
    chat.contract.json("/v1/sessions/projects", [project])
    chat.contract.json("/v1/projects/test-project", project)
    chat.reject_uploads = False
    chat.emit_busy()
    pasted_url = f"{chat.contract.base_url}/c/source"
    upload = f"/v1/sessions/{chat.session_id}/resources/files/notes"
    chat.contract.json(upload, {"name": "sample.py", "metadata": {"bytes": 12}})
    chat.set_items(
        [
            message_item(
                "file-answer",
                "assistant",
                "Workspace · [Original](src/sample.py)  \n"
                f"Attachment · [Copy]({upload}/content)  \n"
                "See [documentation](https://example.org/).",
                response_id="surface-turn",
            ),
            message_item(
                "sent-quote",
                "user",
                "> [Sent source](</c/source?message=anchor&quote=1>)\n"
                "> \n> Complete quotation.\n\nSee [Sent reference](</c/source>).\n\n"
                f"{pasted_url}",
                response_id="surface-turn",
            ),
        ]
    )
    api = f"/v1/sessions/{chat.session_id}"
    chat.contract.json(
        f"{api}/attachments/references/file-answer/metadata",
        {
            "kind": "file",
            "path": "src/sample.py",
            "bytes": 12,
            "workspace": {"id": "browser-workspace", "root": "/browser-workspace"},
        },
    )
    chat.contract.json(
        "/v1/sessions/source/items",
        list_payload(
            [message_item("anchor", "assistant", "Source quotation.", response_id="source-turn")]
        ),
    )
    chat.contract.json(
        "/v1/sessions",
        lambda _: list_payload(
            [
                chat.session_snapshot(),
                {
                    **chat.session_snapshot(),
                    "id": "source",
                    "title": "Source chat",
                    "status": "idle",
                },
            ]
        ),
    )

    reference = {
        "version": 2,
        "source_id": "source",
        "source_title": "Draft reference",
        "url": "/c/source",
    }
    marker = (
        "\ufffc"
        + quote(
            json.dumps({"path": "Draft reference", "isDir": False, "reference": reference}),
            safe="",
        )
        + "\ufffc"
    )
    draft = {
        "text": "> [Draft source](</c/source?message=anchor&quote=1>)\n> \n> Draft quotation.\n\n"
        + marker,
        "replyDraft": {
            "version": 1,
            "quotes": [
                {
                    "before": "",
                    "text": "Draft quotation.",
                    "source": {
                        "conversationId": "source",
                        "itemId": "anchor",
                        "title": "Draft source",
                    },
                }
            ],
            "text": marker,
        },
    }
    custom = {
        "basePalette": "nord",
        "accent": "#8f320f",
        "darkAccent": "#bfb2f5",
        "tint": "#e9c8b9",
        "darkTint": "#35404f",
        "background": "#fdeee8",
        "darkBackground": "#202938",
        "contrast": 70,
    }
    storage = {
        "omnigent:ui-theme-palette": json.dumps(palette),
        "omnigent:custom-theme": json.dumps(custom),
        "web-theme": mode,
    }
    # Seed the durable draft for the fixture's standalone local identity before boot.
    setup_url = f"{chat.base_url}/surface-fixture"
    page.route(
        setup_url, lambda route: route.fulfill(body="<!doctype html>", content_type="text/html")
    )
    page.goto(setup_url)
    page.evaluate(
        """({storage, drafts}) => new Promise((resolve, reject) => {
            for (const [key, value] of Object.entries(storage))
                localStorage.setItem(key, value);
            const open = indexedDB.open('omnigent-message-queues', 1);
            open.onupgradeneeded = () => open.result.createObjectStore('queues');
            open.onerror = () => reject(open.error);
            open.onsuccess = () => {
                const db = open.result;
                const tx = db.transaction('queues', 'readwrite');
                const scope = JSON.stringify([location.origin, '', 'local']);
                tx.objectStore('queues').put({version: 1, drafts}, `composer:${scope}`);
                tx.oncomplete = () => { db.close(); resolve(); };
                tx.onerror = () => { db.close(); reject(tx.error); };
            };
        })""",
        {"storage": storage, "drafts": {chat.session_id: {**draft, "files": []}}},
    )
    page.set_viewport_size({"width": 1440, "height": 1000})
    page.emulate_media(reduced_motion="reduce")
    page.goto(chat.url)
    chat.wait_for_stream()
    # Read each pointer state before advancing, independently of paint easing.
    page.add_style_tag(content="* { transition-duration: 0s !important; }")
    root = page.locator("html")
    expect(root).to_have_attribute("data-theme", palette)
    assert root.evaluate("(node) => node.classList.contains('dark')") == (mode == "dark")

    draft_quote = page.get_by_test_id("composer-reply-quote")
    sent_quote = page.locator("[data-quote-band]").filter(has_text="Complete quotation.")
    expect(draft_quote).to_be_visible()
    expect(sent_quote).to_be_visible()
    _expect_paint(draft_quote, 6, name="Draft quote")
    _expect_paint(sent_quote, 60, name="Sent quote", toward_canvas=True)
    bubble = sent_quote.locator("xpath=ancestor::*[@data-slot='message-content'][1]")
    # Collaborator bubbles may supply their own translucent tint.
    bubble.evaluate(
        "(node, tint) => node.style.backgroundColor = tint",
        "color-mix(in srgb, var(--primary) 25%, transparent)",
    )
    _expect_paint(sent_quote, 60, name="Sent quote over a tinted bubble", toward_canvas=True)
    bubble.evaluate("(node) => node.style.removeProperty('background-color')")

    for label in ("Draft source", "Sent source", "Draft reference"):
        link = page.get_by_role("link", name=label, exact=True)
        chip = link.locator("xpath=ancestor::*[@data-inline-reference-pill][1]")
        _exercise_action(page, label, link, chip, surface="chip")

    for label in ("Sent reference", pasted_url):
        link = bubble.get_by_role("link", name=label, exact=True)
        chip = link.locator("xpath=ancestor::*[@data-inline-reference-pill][1]")
        _exercise_action(page, label, link, chip, surface="sent-reference")

    remove = page.get_by_role("button", name="Remove Draft reference")
    chip = remove.locator("xpath=ancestor::*[@data-inline-reference-pill][1]")
    _exercise_action(page, "Remove mention", remove, remove)
    remove.hover()
    _expect_paint(chip, 8, name="Chip under hovered remove action")
    page.mouse.down()
    try:
        _expect_paint(chip, 8, name="Chip under held remove action")
    finally:
        page.mouse.move(0, 0)
        page.mouse.up()

    foreground = page.locator("body").evaluate("node => getComputedStyle(node).color")
    link = page.get_by_role("link", name="documentation")
    expect(link).not_to_have_css("color", foreground)
    for caption in ("Original", "Copy"):
        file_link = page.get_by_test_id("chat-attachment").get_by_role(
            "button", name=caption, exact=True
        )
        label_text = file_link.get_by_text(caption, exact=True)
        _exercise_action(
            page, caption, file_link, file_link, surface="chip", file_label=label_text
        )
        if caption == "Original":
            # Live workspace links also carry Streamdown's link marker.
            file_link.evaluate("node => node.dataset.streamdown = 'link'")
            expect(label_text).to_have_css("color", foreground)

    move = draft_quote.get_by_role("button", name="Move quote 1")
    _exercise_action(page, "Move quote", move, move)
    close = draft_quote.get_by_role("button", name="Remove quote")
    _exercise_action(page, "Remove quote", close, close.locator("[data-header-action-surface]"))

    file_input = page.locator('form.chat-composer-form input[type="file"]')
    file_input.set_input_files({"name": "note.txt", "mimeType": "text/plain", "buffer": b"Note"})
    page.get_by_role("button", name="Send", exact=True).click()
    queue = page.get_by_test_id("composer-queued-strip")
    queue_quote = queue.locator("[data-quote-band]")
    attachment = queue.get_by_test_id("queued-message-attachments")
    expect(queue_quote).to_be_visible()
    expect(attachment).to_be_visible()
    _expect_paint(queue_quote, 6, name="Queue quote")
    _expect_paint(attachment, 6, name="Queue attachment")
    edit = queue.get_by_role("button", name="Edit queued message")
    _exercise_action(page, "Queue action", edit, edit)

    # Keep the trigger measurable while its modal menu hides the banner from AT.
    header_menu = page.locator('.workbench-app-bar [aria-label="Layout presets"]')
    header_face = header_menu.locator("[data-header-action-surface]")
    page.mouse.move(0, 0)
    _expect_paint(header_face, 0, name="App header action at rest")
    header_menu.hover()
    _expect_paint(header_face, 6, name="App header action on hover")
    page.mouse.down()
    try:
        _expect_paint(header_face, 10, name="App header action while held")
    finally:
        page.mouse.up()
    expect(header_menu).to_have_attribute("aria-expanded", "true")
    _expect_paint(header_face, 14, name="Open header action")
    page.keyboard.press("Escape")
    expect(header_menu).to_be_focused()
    assert header_menu.evaluate("(node) => node.matches(':focus-visible')")

    for session, title in (("source", "Source chat"), (chat.session_id, "Browser chat session")):
        row = page.locator(f'[data-sidebar-session-id="{session}"]')
        row_link = row.get_by_role("link", name=title)
        if session == chat.session_id:
            expect(row_link).to_have_attribute("aria-current", "page")
        else:
            expect(row_link).not_to_have_attribute("aria-current", "page")
        surface = row.locator(".sidebar-row-surface")
        archive = row.get_by_role("button", name="Archive conversation", exact=True)
        _expect_row_hover(surface, row_link, row.get_by_test_id("conversation-actions"))
        _expect_row_hover(surface, row_link, row.locator(".sidebar-session-children button"))
        _expect_row_hover(surface, row_link, archive)
        page.mouse.down()
        try:
            _expect_paint(archive, 10, name=f"{title} sidebar action while held")
        finally:
            page.mouse.move(0, 0)
            page.mouse.up()

    _expect_tab_controls(page)
    folder = page.locator(".sidebar-row-surface").filter(
        has=page.get_by_test_id("project-actions")
    )
    toggle = folder.get_by_role("button", name=project["name"], exact=True)
    new_session = folder.get_by_test_id("project-new-session")
    expect(toggle).not_to_have_attribute("aria-current", "page")
    toggle.hover()
    # Section controls sit directly on the panel, so they take the row highlight.
    highlight, panel = _paint(folder)
    for control in (
        page.get_by_test_id("session-filter"),
        page.get_by_role("button", name="Filter projects", exact=True),
    ):
        control.hover()
        assert _paint(control.locator("[data-header-action-surface]")) == (highlight, panel)

    for selected in (False, True):
        if selected:
            new_session.click()
            expect(toggle).to_have_attribute("aria-current", "page")
        for action in (folder.get_by_test_id("project-actions"), new_session):
            _expect_row_hover(folder, toggle, action)
            expect(folder.locator(".sidebar-folder-chevron")).to_be_visible()
