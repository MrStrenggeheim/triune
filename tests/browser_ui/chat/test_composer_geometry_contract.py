# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Browser-only contract for composer, transcript, and workbench geometry."""

from __future__ import annotations

import json
import os
import re
from itertools import pairwise
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import pytest
from playwright.sync_api import Locator, Page, Request, expect

from tests.browser_ui.chat._geometry_helpers import (
    DESKTOP,
    PHONE,
    TABLET,
    TOLERANCE,
    append_output_during_composer_reflow,
    append_streamed_output,
    assert_no_overlap,
    assert_primitive_inset,
    assert_row_grid,
    assert_same_vertical_center,
    assert_symmetric_insets,
    assert_within_viewport,
    border_left_px,
    box,
    drag_thumb_with_mouse,
    drag_thumb_with_touch,
    open_landing,
    open_live,
    park_at_bottom,
    right_inset,
    scroll_state,
    scroll_to_distance_from_bottom,
    scroll_with_native_touch,
    seed_items,
    seed_long_transcript,
    settled_geometry,
    tag_scroller,
)
from tests.browser_ui.chat.session_contract import (
    ChatSessionContract,
    list_payload,
    message_item,
    model_option,
)


def _settle_menu(menu: Locator) -> None:
    """Wait for a menu's open animation (and its rows') to finish before measuring."""
    menu.evaluate(
        "el => Promise.all(el.getAnimations({subtree: true}).map(a => a.finished.catch(() => {})))"
    )


def _surface(page: Page, chat: ChatSessionContract, name: str, viewport: dict[str, int]) -> None:
    if name == "landing":
        open_landing(page, chat, viewport)
    else:
        open_live(page, chat, viewport)


def _input(page: Page, surface: str):
    if surface == "landing":
        return page.get_by_test_id("new-chat-landing-input")
    return page.get_by_label("Message the agent")


def _action_row(page: Page, surface: str):
    if surface == "landing":
        return page.get_by_test_id("new-chat-landing-actions")
    return page.get_by_test_id("composer-action-row")


def _submit(page: Page, surface: str):
    if surface == "landing":
        return page.get_by_test_id("new-chat-landing-submit")
    return page.get_by_role("button", name="Send", exact=True)


def _attach(page: Page, names: list[str]) -> None:
    page.locator('input[type="file"]').first.set_input_files(
        [
            {
                "name": name,
                "mimeType": "video/mp4" if name.endswith(".mp4") else "text/plain",
                "buffer": b"geometry",
            }
            for name in names
        ]
    )


def _agents(*, skills: bool = False, picker_navigation: bool = False) -> list[dict]:
    rows = []
    for agent_id, name, display, harness in [
        ("browser-chat-agent", "browser-chat-agent", "Browser agent", "claude-native"),
        ("browser-codex-agent", "browser-codex-agent", "Codex", "codex-native"),
        (
            "browser-opencode-agent" if picker_navigation else "browser-gemini-agent",
            "browser-opencode-agent" if picker_navigation else "browser-gemini-agent",
            "OpenCode" if picker_navigation else "Gemini",
            "opencode-native" if picker_navigation else "gemini-cli",
        ),
    ]:
        rows.append(
            {
                "id": agent_id,
                "name": name,
                "display_name": display,
                "description": f"{display} agent",
                "harness": harness,
                "skills": (
                    [
                        {"name": "review-pr", "description": "Review a pull request"},
                        {"name": "cross-review", "description": "Cross-vendor review"},
                        {"name": "deslop", "description": "Remove AI slop"},
                    ]
                    if skills and agent_id == "browser-chat-agent"
                    else []
                ),
                "mcp_servers": [],
                "policies": [],
                "terminals": [],
            }
        )
    if picker_navigation:
        rows.append(
            {
                "id": "browser-custom-agent",
                "name": "custom-e2e",
                "display_name": "Custom E2E",
                "description": "Custom agent for picker geometry",
                "harness": "claude-sdk",
                "skills": [],
                "mcp_servers": [],
                "policies": [],
                "terminals": [],
                "builtin": False,
            }
        )
    return rows


@pytest.mark.parametrize("viewport", [PHONE, TABLET, DESKTOP], ids=["phone", "tablet", "desktop"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-8a2efe70411cf2"
)
def test_landing_and_live_cards_share_the_geometry_contract(
    page: Page,
    chat_session_contract: ChatSessionContract,
    viewport: dict[str, int],
) -> None:
    """Both composer surfaces remain centered, bounded, and aligned at every breakpoint."""
    chat = chat_session_contract
    chat.seed_transcript(1)
    widths = []
    for surface in ("landing", "live"):
        _surface(page, chat, surface, viewport)
        card_locator = page.locator("[data-composer-card]")
        card = box(card_locator)
        container = box(card_locator.locator(".."))
        assert_symmetric_insets(card, container)
        assert_within_viewport(card, viewport["width"])
        assert_within_viewport(box(_action_row(page, surface)), viewport["width"])
        assert_within_viewport(box(_submit(page, surface)), viewport["width"])
        assert document_width(page) <= viewport["width"]
        widths.append(card["width"])
    if viewport == DESKTOP:
        assert widths[0] == pytest.approx(widths[1], abs=TOLERANCE)
        _assert_live_card_fits_during_resize(page)


def _assert_live_card_fits_during_resize(page: Page) -> None:
    card = page.locator("[data-composer-card]")
    for width in (3200, 1920, 1024, 390, 2400):
        page.set_viewport_size({"width": width, "height": 1080})
        dimensions = card.evaluate(
            """card => {
              const frame = document.querySelector('.chat-conversation-content');
              const form = card.closest('form');
              const style = getComputedStyle(form);
              const rect = card.getBoundingClientRect();
              return {
                frame: frame.getBoundingClientRect().width,
                available: form.clientWidth
                  - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
                width: rect.width, left: rect.left, right: rect.right,
              };
            }"""
        )
        assert dimensions["width"] == pytest.approx(
            min(dimensions["frame"], dimensions["available"]), abs=TOLERANCE
        )
        assert dimensions["left"] >= 0 and dimensions["right"] <= width
        assert document_width(page) <= width


def document_width(page: Page) -> int:
    return page.evaluate("() => document.documentElement.scrollWidth")


@pytest.mark.parametrize("width", [1280, 390], ids=["desktop", "phone"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-f876ef825fb43f"
)
def test_workbench_insets_and_density(
    page: Page,
    chat_session_contract: ChatSessionContract,
    width: int,
) -> None:
    chat = chat_session_contract
    chat.seed_transcript(1)
    open_live(page, chat, {"width": width, "height": 844})
    phone = width < TABLET["width"]
    if phone:
        page.get_by_role("button", name="Open navigation", exact=True).click()
    sidebar = page.get_by_role("complementary", name="Conversations", include_hidden=True)
    expect(sidebar).to_be_visible()
    expect(sidebar).to_have_attribute("aria-hidden", "false")
    expect(sidebar).to_have_css("translate", "0px")
    expect(sidebar.locator(".sidebar-header-row")).to_have_count(0)
    nav = sidebar.locator("nav").first
    expect(nav).to_be_visible()
    expect(nav).to_have_css("padding-left", "8px")
    expect(nav).to_have_css("padding-right", "8px")
    drawer = box(sidebar)
    assert abs(drawer["x"]) <= 0.5, drawer
    assert box(nav)["x"] >= drawer["x"]
    assert page.evaluate(
        "() => document.documentElement.scrollLeft === 0 && document.body.scrollLeft === 0"
    )
    if phone:
        _assert_phone_density(page, sidebar)


def _assert_phone_density(page: Page, sidebar: Locator) -> None:
    form = page.locator(".chat-composer-form")
    card = form.locator("[data-composer-card]")
    view = form.locator("xpath=ancestor::*[@role='tabpanel'][1]")
    headers = (
        page.locator(".workbench-app-bar"),
        page.locator(".dock-pane:not([hidden]) .dock-pane-header").first,
        view.locator(".workspace-control-header"),
    )
    entry = sidebar.locator(".sidebar-row").first
    for density, height, padding in (("comfortable", 48, "6px"), ("compact", 36, "2px")):
        page.locator("html").evaluate("(el, density) => el.dataset.listDensity = density", density)
        expect(entry).to_have_css("padding-top", padding)
        for header in headers:
            assert box(header)["height"] == height
        if density == "comfortable":
            form_bottom = form.evaluate("el => el.getBoundingClientRect().bottom")
            assert form_bottom - card.evaluate("el => el.getBoundingClientRect().bottom") == 8
            assert view.evaluate("el => el.getBoundingClientRect().bottom") == form_bottom


@pytest.mark.parametrize("surface", ["landing", "live"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-0784643175b55f"
)
def test_content_and_action_controls_follow_shared_inset_lines(
    page: Page,
    chat_session_contract: ChatSessionContract,
    surface: str,
    tmp_path: Path,
) -> None:
    chat = chat_session_contract
    if surface == "landing":
        chat.harness = "claude-native"
    _surface(page, chat, surface, DESKTOP)
    valid = tmp_path / "alpha.txt"
    valid.write_text("geometry")
    oversized = tmp_path / "clip.mp4"
    with oversized.open("wb") as video:
        video.truncate(51 * 1024 * 1024)
    page.locator('input[type="file"]').first.set_input_files([valid, oversized])
    card = box(page.locator("[data-composer-card]"))
    input_box = box(_input(page, surface))
    chip = box(page.get_by_role("button", name="Remove alpha.txt").locator(".."))
    if surface == "landing":
        labels = _action_row(page, surface).locator(
            '[data-testid="new-chat-landing-workspace-chip"] [data-workspace-collapse-label], '
            '[data-testid="new-chat-landing-permission-chip"] > span.truncate, '
            '[data-testid="new-chat-landing-agent-model-value"]'
        )
        expect(labels).to_have_count(3)
        lines = labels.evaluate_all("""labels => labels.map(label => {
            const range = document.createRange();
            range.selectNodeContents(label);
            const text = range.getBoundingClientRect();
            return [label.getBoundingClientRect().height, text.top, text.height];
        })""")
        assert lines[0][0] == 20
        assert lines[0] == lines[1] == lines[2]
        error = box(page.get_by_test_id("new-chat-landing-attachment-error"))
        leading = box(page.get_by_test_id("new-chat-landing-attach"))
        controls = [
            leading,
            box(page.get_by_test_id("new-chat-landing-permission-chip")),
            box(page.get_by_test_id("new-chat-landing-agent-select")),
            box(_submit(page, surface)),
        ]
    else:
        error = box(page.get_by_text(re.compile("clip.mp4.*too large")))
        leading = box(page.get_by_test_id("composer-attach"))
        controls = [
            leading,
            box(page.get_by_test_id("composer-config-gear")),
            box(_submit(page, surface)),
        ]
    border = border_left_px(page.locator("[data-composer-card]"))
    assert input_box["x"] - card["x"] == pytest.approx(12 + border, abs=TOLERANCE)
    assert right_inset(card, input_box) == pytest.approx(12 + border, abs=TOLERANCE)
    expected_left = 8 + border
    assert chip["x"] - card["x"] == pytest.approx(expected_left, abs=TOLERANCE)
    assert error["x"] - card["x"] == pytest.approx(expected_left, abs=TOLERANCE)
    assert leading["x"] - card["x"] == pytest.approx(expected_left, abs=TOLERANCE)
    assert right_inset(card, box(_submit(page, surface))) == pytest.approx(
        8 + border, abs=TOLERANCE
    )
    for left, right in pairwise(controls):
        assert_same_vertical_center(left, right)
        assert_no_overlap(left, right)


@pytest.mark.parametrize("surface", ["landing", "live"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-79ba5ad6f2c146"
)
def test_label_collapse_preserves_submit_geometry(
    page: Page,
    chat_session_contract: ChatSessionContract,
    surface: str,
) -> None:
    chat = chat_session_contract
    if surface == "live":
        chat.set_catalog(
            harness="claude-native",
            models=[
                model_option(
                    "opus[1m]",
                    model="claude-opus-4-8[1m]",
                    display_name="Opus 4.8 (1M context)",
                    is_default=True,
                )
            ],
            selected_model="opus[1m]",
        )
    _surface(page, chat, surface, DESKTOP)
    card_locator = page.locator("[data-composer-card]")
    expanded_inset = right_inset(box(card_locator), box(_submit(page, surface)))
    # Exercise the narrowest common phone width after the mobile composer
    # adopted 24px outer gutters.
    page.set_viewport_size({"width": 320, "height": PHONE["height"]})
    expect(_action_row(page, surface)).to_have_attribute("data-labels", "collapsed")
    collapsed_inset = right_inset(box(card_locator), box(_submit(page, surface)))
    assert collapsed_inset == pytest.approx(expanded_inset, abs=TOLERANCE)
    leading = (
        page.get_by_test_id("new-chat-landing-attach")
        if surface == "landing"
        else page.get_by_test_id("composer-attach")
    )
    assert_same_vertical_center(box(leading), box(_submit(page, surface)))


@pytest.mark.parametrize("surface", ["landing", "live"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-97f23fc1ef09ba"
)
def test_attachment_chips_follow_the_row_grid(
    page: Page,
    chat_session_contract: ChatSessionContract,
    surface: str,
) -> None:
    chat = chat_session_contract
    _surface(page, chat, surface, DESKTOP)
    if surface == "live":
        rail = page.get_by_role("complementary", name="Workspace")
        if rail.is_visible():
            page.keyboard.press("Control+Alt+BracketRight")
            expect(rail).not_to_be_visible()
    names = [f"notes-{index:02}.md" for index in range(37)]
    _attach(page, names)
    chips = [
        box(page.get_by_role("button", name=f"Remove {name}").locator("..")) for name in names[:3]
    ]
    for chip in chips[1:]:
        assert chip["height"] == pytest.approx(chips[0]["height"], abs=TOLERANCE)
        assert_same_vertical_center(chips[0], chip)
    gaps = [
        chips[index + 1]["x"] - chips[index]["x"] - chips[index]["width"] for index in range(2)
    ]
    assert gaps[0] == pytest.approx(gaps[1], abs=TOLERANCE)
    assert chips[0]["x"] == pytest.approx(box(_input(page, surface))["x"], abs=TOLERANCE)
    for control in (_input(page, surface), _submit(page, surface)):
        bounds = box(control)
        assert bounds["y"] >= -TOLERANCE, bounds
        assert bounds["y"] + bounds["height"] <= DESKTOP["height"] + TOLERANCE, bounds
    if surface == "live":
        transcript = box(page.locator('[role="log"]'))
        visible = min(transcript["y"] + transcript["height"], DESKTOP["height"]) - max(
            transcript["y"], 0
        )
        assert visible >= DESKTOP["height"] / 4, transcript
    first_remove = page.get_by_role("button", name=f"Remove {names[0]}")
    expect(first_remove).to_be_in_viewport(ratio=1)
    tray = first_remove.locator("../..")
    last_remove = page.get_by_role("button", name=f"Remove {names[-1]}")
    expect(last_remove).not_to_be_in_viewport()
    tray.hover()
    page.mouse.wheel(0, 1000)
    expect(last_remove).to_be_in_viewport(ratio=1)


def _register_agents(
    chat: ChatSessionContract, *, skills: bool = False, picker_navigation: bool = False
) -> None:
    chat.contract.json(
        "/v1/agents", list_payload(_agents(skills=skills, picker_navigation=picker_navigation))
    )


@pytest.mark.parametrize("surface", ["landing", "live"])
def test_slash_rows_follow_the_row_grid(
    page: Page,
    chat_session_contract: ChatSessionContract,
    surface: str,
) -> None:
    chat = chat_session_contract
    _register_agents(chat, skills=True)
    chat.harness = "claude-native"
    _surface(page, chat, surface, DESKTOP)
    input_locator = _input(page, surface)
    input_locator.click()
    input_locator.press_sequentially("/")
    rows = page.locator("[data-testid^='slash-menu-item-']")
    expect(rows.first).to_be_visible()
    boxes = [box(rows.nth(index)) for index in range(min(rows.count(), 3))]
    assert len(boxes) >= 2
    assert_row_grid(boxes)
    hovered = rows.nth(1)
    hovered.hover()
    assert hovered.evaluate("el => getComputedStyle(el).backgroundColor") not in {
        "rgba(0, 0, 0, 0)",
        "transparent",
    }
    panel = box(hovered.locator("xpath=../.."))
    row = box(hovered)
    menu_chrome = border_left_px(hovered.locator("xpath=../..")) + 8
    left = row["x"] - panel["x"] - menu_chrome
    right = panel["x"] + panel["width"] - menu_chrome - row["x"] - row["width"]
    assert left == pytest.approx(right, abs=TOLERANCE)


def _mention_files(chat: ChatSessionContract, surface: str, names: list[str]) -> None:
    chat.harness = "claude-native"
    root = "/workspace"
    if surface == "landing":
        chat.page.add_init_script(
            "localStorage.setItem('omnigent:recent-workspaces', "
            f"JSON.stringify({{'{chat.host_id}': ['{root}']}}))"
        )
        chat.contract.json("/v1/skills", list_payload([]))
        filesystem = f"/v1/hosts/{chat.host_id}/filesystem{root}"
    else:
        environment = f"/v1/sessions/{chat.session_id}/resources/environments/default"
        chat.contract.json(environment, {"metadata": {"root": root}})
        chat.contract.json(f"{environment}/changes", list_payload([]))
        filesystem = f"{environment}/filesystem"
    entries = [
        {
            "name": entry.removesuffix("/"),
            "path": (f"{root}/{entry}" if surface == "landing" else entry).removesuffix("/"),
            "type": "directory" if entry.endswith("/") else "file",
            "bytes": 10,
            "modified_at": None,
        }
        for entry in names
    ]
    chat.contract.json(filesystem, {"available": True, **list_payload(entries)})


@pytest.mark.parametrize("surface", ["landing", "live"])
@pytest.mark.parametrize("viewport", [PHONE, DESKTOP], ids=["phone", "desktop"])
def test_mention_chips_preserve_the_text_inset(
    page: Page,
    chat_session_contract: ChatSessionContract,
    surface: str,
    viewport: dict[str, int],
) -> None:
    chat = chat_session_contract
    _mention_files(chat, surface, ["alpha.md"])
    title = "File cards and chat references"
    chat.contract.json(
        "/v1/context-references/chats",
        list_payload([{"id": "related-chat", "title": title, "parent_id": None}]),
    )
    _surface(page, chat, surface, viewport)
    card = page.locator("[data-composer-card]")
    composer = _input(page, surface)
    composer.press_sequentially("@File cards")
    inset = box(composer)["x"] - box(card)["x"]
    assert_primitive_inset(inset, border_left_px(card))
    picker = page.locator("[data-context-reference-picker]")
    choice = picker.get_by_role("button", name=title, exact=True)
    expect(choice).to_be_visible()
    if viewport == DESKTOP:
        composer.press("Enter")
    else:
        choice.click()
    expect(composer).to_be_focused()
    page.keyboard.type(" test")
    expect(composer).to_have_text(f"{title} test")

    def check_inset(leading: Locator) -> None:
        assert box(leading)["x"] - box(card)["x"] == pytest.approx(inset, abs=TOLERANCE)
        # Refocusing the native field can scroll the visible editor inside the card.
        card.locator("textarea").evaluate("field => field.focus()")
        expect(composer).to_be_focused()
        assert box(leading)["x"] - box(card)["x"] == pytest.approx(inset, abs=TOLERANCE)
        assert box(composer)["x"] - box(card)["x"] == pytest.approx(inset, abs=TOLERANCE)

    check_inset(composer.locator("[data-inline-reference-pill]"))
    composer.get_by_role("button", name=f"Remove {title}").click()
    expect(composer).to_have_value(" test")
    composer.press("ControlOrMeta+Home")
    composer.press_sequentially("@alpha")
    file_choice = picker.get_by_role("button", name="alpha.md", exact=True)
    expect(file_choice).to_be_visible()
    file_choice.click()
    file_chip = composer.get_by_role("button", name="Remove alpha.md").locator("..")
    expect(file_chip).to_be_visible()
    check_inset(file_chip)

    composer.press_sequentially("@File cards")
    choice.click()
    chat_chip = composer.locator("[data-inline-reference-pill]")
    expect(chat_chip).to_be_visible()
    file_box, chat_box = box(file_chip), box(chat_chip)
    assert chat_box["x"] > file_box["x"] + file_box["width"]
    assert_same_vertical_center(file_box, chat_box)
    assert file_box["height"] == pytest.approx(chat_box["height"], abs=TOLERANCE)

    def label_style(chip: Locator, label: str) -> dict:
        return chip.get_by_text(label, exact=True).evaluate("""label => {
            const {color, fontSize, fontWeight} = getComputedStyle(label);
            return {color, fontSize, fontWeight};
        }""")

    assert label_style(file_chip, "alpha.md") == label_style(chat_chip, title)


def test_mention_chips_follow_the_row_grid(
    page: Page,
    chat_session_contract: ChatSessionContract,
) -> None:
    chat = chat_session_contract
    names = ["alpha.md", "beta/", "gamma.md"]
    _mention_files(chat, "live", names)
    chat.contract.json(
        "/v1/context-references/chats",
        list_payload([{"id": "related-chat", "title": "Related chat", "parent_id": None}]),
    )
    open_live(page, chat, DESKTOP)
    composer = page.get_by_label("Message the agent")
    composer.fill(" tail\nsecond line\nthird line")
    height = box(composer)["height"]
    composer.press("ControlOrMeta+Home")
    for name in names:
        composer.press_sequentially("@")
        option = page.get_by_role("option", name=name)
        expect(option).to_be_visible()
        action = f"Attach whole folder {name[:-1]}" if name.endswith("/") else name
        option.get_by_role("button", name=action, exact=True).click()
    assert box(composer)["height"] == pytest.approx(height, abs=TOLERANCE)
    composer.press_sequentially(" @Related")
    page.get_by_role("button", name="Related chat", exact=True).click()
    expect(composer.get_by_role("link", name="Related chat")).to_be_visible()
    assert box(composer)["height"] == pytest.approx(height, abs=TOLERANCE)
    chips = [box(page.locator(f"span[title='{name}']").locator("..")) for name in names]
    for chip in chips[1:]:
        assert chip["height"] == pytest.approx(chips[0]["height"], abs=TOLERANCE)
        assert_same_vertical_center(chips[0], chip)
    gaps = [
        chips[index + 1]["x"] - chips[index]["x"] - chips[index]["width"] for index in range(2)
    ]
    assert min(gaps) > 0
    assert gaps[0] == pytest.approx(gaps[1], abs=TOLERANCE)
    assert chips[0]["x"] == pytest.approx(box(composer)["x"], abs=TOLERANCE)
    composer.get_by_role("button", name="Remove Related chat").click()
    composer.press("Backspace")  # Remove the space typed before the chat mention.
    composer.press_sequentially(" middle")
    # Text content omits the editor's <br> nodes. Verify the exact newlines on send.
    tail = " middle tail\nsecond line\nthird line"
    text = tail.replace("\n", "")
    expect(composer).to_have_text("".join(names) + text)
    page.reload()
    expect(composer).to_have_text("".join(names) + text)
    remove = composer.get_by_role("button", name="Remove beta")
    remove.focus()
    remove.press("Enter")
    expect(composer).to_have_text("alpha.mdgamma.md" + text)
    composer.press("Backspace")
    expect(composer).to_have_text("gamma.md" + text)
    with page.expect_request(
        lambda request: request.method == "POST" and request.url.endswith("/events")
    ) as sent:
        composer.press("Enter")
    assert sent.value.post_data_json["data"]["content"][0]["text"] == "[Attached: gamma.md]" + tail


def _matching_chats(request: Request) -> dict:
    query = parse_qs(urlparse(request.url).query).get("query", [""])[0]
    return list_payload(
        [{"id": "related-chat", "title": "Related chat", "parent_id": None}]
        if query.casefold() in "related chat"
        else []
    )


@pytest.mark.parametrize("surface", ["landing", "live"])
@pytest.mark.parametrize("viewport", [PHONE, DESKTOP], ids=["phone", "desktop"])
def test_multiword_mention_recovers_after_a_typo(
    page: Page,
    chat_session_contract: ChatSessionContract,
    surface: str,
    viewport: dict[str, int],
) -> None:
    chat = chat_session_contract
    chat.contract.json("/v1/context-references/chats", _matching_chats)
    _surface(page, chat, surface, viewport)
    composer = _input(page, surface)
    picker = page.locator("[data-context-reference-picker]")
    choice = picker.get_by_role("button", name="Related chat", exact=True)
    empty = picker.get_by_text("No matching references", exact=True)

    def correct_typo() -> None:
        composer.press_sequentially("@Related ch")
        expect(choice).to_be_visible()
        composer.press("z")
        expect(empty).to_be_visible()
        expect(picker.get_by_role("option")).to_have_count(0)
        expect(composer).not_to_have_attribute("aria-activedescendant", re.compile(".*"))
        composer.press("Backspace")
        expect(choice).to_be_visible()
        expect(empty).to_have_count(0)

    correct_typo()
    choice.click()
    expect(picker).to_have_count(0)
    expect(composer).to_be_focused()
    expect(composer.get_by_role("link", name="Related chat")).to_be_visible()
    composer.press("Space")
    correct_typo()

    composer.press("z")
    expect(empty).to_be_visible()
    composer.press("Escape")
    expect(picker).to_have_count(0)
    composer.press("Backspace")
    expect(composer).to_have_text("Related chat @Related ch")
    expect(picker).to_have_count(0)
    composer.press_sequentially(" @Related ch")
    expect(choice).to_be_visible()
    composer.press("z")
    expect(empty).to_be_visible()
    if viewport == PHONE:
        composer.press("Enter")
        page.keyboard.type("next")
        expect(page.locator("[data-composer-card] textarea")).to_have_value(
            re.compile(r" @Related chz\nnext$")
        )
    else:
        composer.press("Tab")
        expect(composer).not_to_be_focused()
    expect(picker).to_have_count(0)
    assert chat.event_posts == []


@pytest.mark.parametrize("surface", ["landing", "live"])
def test_mention_dismissal_and_caret_placement(
    page: Page, chat_session_contract: ChatSessionContract, surface: str
) -> None:
    chat = chat_session_contract
    chat.contract.json("/v1/context-references/chats", _matching_chats)
    _surface(page, chat, surface, DESKTOP)
    composer = _input(page, surface)
    picker = page.locator("[data-context-reference-picker]")
    choice = picker.get_by_role("button", name="Related chat", exact=True)

    composer.press_sequentially("@")
    expect(choice).to_be_visible()
    composer.press("Backspace")
    expect(picker).to_have_count(0)
    expect(composer).to_have_value("")

    composer.press_sequentially("@Related ")
    expect(choice).to_be_visible()
    composer.press("ArrowLeft")
    expect(picker).to_have_count(0)
    composer.press("End")
    composer.press_sequentially("ch")
    expect(picker).to_have_count(0)

    for leave in ("Escape", "Alt+Enter"):
        composer.fill("")
        composer.press_sequentially("@Related ch")
        expect(choice).to_be_visible()
        composer.press(leave)
        expect(picker).to_have_count(0)
        composer.press_sequentially("at")
        expect(picker).to_have_count(0)

    composer.fill("Read  then follow up")
    composer.press("Home")
    for _ in range(len("Read ")):
        composer.press("ArrowRight")
    composer.press_sequentially("@Related ch")
    expect(choice).to_be_visible()
    option = picker.get_by_role("option", name="Related chat")
    expect(composer).to_have_attribute("aria-activedescendant", option.get_attribute("id"))
    composer.press("Enter")
    expect(picker).to_have_count(0)
    expect(composer.get_by_role("link", name="Related chat")).to_have_attribute(
        "href", f"{chat.base_url}/c/related-chat"
    )
    expect(composer).to_have_text("Read Related chat then follow up")
    assert chat.event_posts == []


@pytest.mark.parametrize("surface", ["landing", "live"])
@pytest.mark.parametrize("viewport", [PHONE, DESKTOP], ids=["phone", "desktop"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-f14802d0324731"
)
def test_picker_rows_follow_the_row_grid(
    page: Page,
    chat_session_contract: ChatSessionContract,
    surface: str,
    viewport: dict[str, int],
) -> None:
    chat = chat_session_contract
    _register_agents(chat, picker_navigation=surface == "landing")
    if surface == "landing":
        chat.contract.json(
            "/v1/info",
            {
                "accounts_enabled": False,
                "single_user": True,
                "needs_setup": False,
                "smart_routing_enabled": True,
                "smart_routing_sources": {"external": True, "oss": False},
            },
        )
        chat.contract.json(
            "/v1/hosts",
            {
                "hosts": [
                    {
                        "host_id": chat.host_id,
                        "name": "Browser host",
                        "owner": "local",
                        "status": "online",
                        "configured_harnesses": {
                            "claude-native": True,
                            "codex-native": True,
                        },
                    }
                ]
            },
        )
    chat.set_catalog(
        harness="claude-native",
        models=[
            model_option("sonnet", model="claude-sonnet-5", display_name="Sonnet 5"),
            model_option(
                "opus[1m]",
                model="claude-opus-4-8[1m]",
                display_name="Opus 4.8 (1M context)",
                is_default=True,
            ),
            model_option("haiku", model="claude-haiku-4-5", display_name="Haiku 4.5"),
        ],
        selected_model="opus[1m]",
    )
    chat.update_session(
        labels={"omnigent.wrapper": "claude-code-native-ui"}, reasoning_effort="high"
    )
    _surface(page, chat, surface, viewport)
    if surface == "landing":
        page.get_by_test_id("new-chat-landing-agent-select").click()
        rows = page.locator(".composer-agent-menu .composer-agent-row")
        expect(rows.first).to_be_visible()
        _settle_menu(page.locator(".composer-agent-menu").first)
        values = [box(rows.nth(index)) for index in range(min(rows.count(), 3))]
        assert len(values) >= 2
        assert_row_grid(values)
        icons = [box(rows.nth(index).locator("img, svg").first) for index in range(2)]
        labels = [box(rows.nth(index).locator("span.truncate").first) for index in range(2)]
        summaries = [
            box(rows.nth(index).locator("[data-testid*='agent-summary-']")) for index in range(2)
        ]
        assert icons[0]["x"] == pytest.approx(icons[1]["x"], abs=TOLERANCE)
        assert labels[0]["x"] == pytest.approx(labels[1]["x"], abs=TOLERANCE)
        assert summaries[0]["x"] + summaries[0]["width"] == pytest.approx(
            summaries[1]["x"] + summaries[1]["width"], abs=TOLERANCE
        )
    else:
        # The session picker has one config row; its submenu holds the model and
        # effort rows, which share one grid across the section break.
        page.get_by_test_id("composer-config-gear").click()
        page.get_by_test_id("composer-agent-edit").click()
        submenu = page.get_by_test_id("composer-agent-config-menu")
        expect(submenu).to_be_visible()
        # The phone layout swaps the submenu in as a page of the menu itself, so
        # settle the menu root as well as the desktop sub-content portal.
        _settle_menu(page.locator(".composer-agent-menu").first)
        _settle_menu(submenu)
        model_rows = submenu.get_by_test_id("composer-agent-models").get_by_role(
            "menuitemcheckbox"
        )
        effort_rows = submenu.get_by_test_id("composer-agent-efforts").get_by_role(
            "menuitemcheckbox"
        )
        model_boxes = [box(model_rows.nth(index)) for index in range(model_rows.count())]
        effort_boxes = [box(effort_rows.nth(index)) for index in range(effort_rows.count())]
        assert len(model_boxes) >= 2 and len(effort_boxes) >= 2
        assert_row_grid(model_boxes)
        assert_row_grid(effort_boxes)
        for key in ("x", "width", "height"):
            assert effort_boxes[0][key] == pytest.approx(model_boxes[0][key], abs=TOLERANCE)
    if surface == "landing":
        menu = page.locator(".composer-agent-menu").first
        smart_routing = page.get_by_test_id("new-chat-landing-harness-smart-routing")
        expect(smart_routing).to_be_visible()
        headers = menu.locator("[data-harness-menu-section-label]")
        expect(headers).to_have_count(2)
        navigation_rows = [
            page.get_by_test_id("new-chat-landing-harness-more"),
            page.get_by_test_id("new-chat-landing-custom-agents"),
        ]
        navigation_labels = [
            row.locator("[data-harness-menu-navigation-label]") for row in navigation_rows
        ]
        navigation_chevrons = [row.locator("svg") for row in navigation_rows]
        for header_text, row, label, chevron in zip(
            ("Harnesses", "Agents"),
            navigation_rows,
            navigation_labels,
            navigation_chevrons,
            strict=True,
        ):
            expect(row).to_be_visible()
            expect(chevron).to_have_count(1)
            header = headers.filter(has_text=header_text)
            header_text_x = header.evaluate(
                "el => el.getBoundingClientRect().x + parseFloat(getComputedStyle(el).paddingLeft)"
            )
            label_text_x = label.evaluate(
                "el => el.getBoundingClientRect().x + parseFloat(getComputedStyle(el).paddingLeft)"
            )
            assert label_text_x == pytest.approx(header_text_x, abs=TOLERANCE)
            assert_same_vertical_center(box(row), box(label))
            assert_same_vertical_center(box(row), box(chevron))

        navigation_boxes = [box(row) for row in navigation_rows]
        assert navigation_boxes[0]["height"] == pytest.approx(
            navigation_boxes[1]["height"], abs=TOLERANCE
        )
        assert navigation_boxes[0]["height"] == pytest.approx(values[0]["height"], abs=TOLERANCE)
        assert box(navigation_chevrons[0])["x"] == pytest.approx(
            box(navigation_chevrons[1])["x"], abs=TOLERANCE
        )

        choice_labels = menu.locator("[data-harness-menu-choice-label]")
        assert choice_labels.count() >= 3
        choice_xs = [box(choice_labels.nth(index))["x"] for index in range(choice_labels.count())]
        assert max(choice_xs) - min(choice_xs) <= TOLERANCE
        assert choice_xs[0] - box(navigation_labels[0])["x"] > TOLERANCE


@pytest.mark.parametrize("surface", ["landing", "live"])
def test_workspace_controls_live_in_the_card_action_row(
    page: Page,
    chat_session_contract: ChatSessionContract,
    surface: str,
) -> None:
    chat = chat_session_contract
    path = "/work/projects/browser-workspace"
    page.add_init_script(
        "localStorage.setItem('omnigent:recent-workspaces', "
        f"JSON.stringify({{'{chat.host_id}': ['{path}']}}))"
    )
    for suffix in ("", path):
        chat.contract.json(f"/v1/hosts/{chat.host_id}/filesystem{suffix}", list_payload([]))
    chat.contract.json("/v1/skills", list_payload([]))
    chat.update_session(workspace=path)
    _surface(page, chat, surface, DESKTOP)
    chip = page.get_by_test_id(
        "new-chat-landing-workspace-chip" if surface == "landing" else "composer-workspace-dir"
    )
    actions = _action_row(page, surface)
    if surface == "live":
        expect(actions.get_by_test_id("composer-workspace-controls")).to_have_count(1)
    expect(actions.locator(".lucide-folder").first).to_be_visible()
    assert page.locator("[data-composer-card] .composer-workspace-surface").count() == 0
    expect(actions.locator("[data-workspace-collapse-label]").first).to_be_visible()
    label = chip.locator("[data-workspace-collapse-label]")
    expect(label).to_have_text("browser-workspace")
    expect(label).to_be_visible()
    expect(chip.locator(".lucide-monitor")).to_be_visible()
    assert label.evaluate("el => getComputedStyle(el).lineHeight") == "20px"
    assert actions.evaluate("el => getComputedStyle(el).paddingLeft") == "8px"
    assert_same_vertical_center(box(chip), box(_submit(page, surface)))
    chip.hover()
    expect(page.get_by_role("tooltip")).to_contain_text(path)
    chip.click()
    dialog = page.get_by_test_id("workspace-selection-dialog")
    expect(dialog).to_be_visible()
    page.keyboard.press("Escape")
    expect(dialog).to_be_hidden()
    page.set_viewport_size(PHONE)
    expect(actions).to_have_attribute("data-labels", "collapsed")
    expect(label).to_be_hidden()
    expect(chip.locator(".lucide-monitor")).to_be_hidden()
    expect(chip.locator(".lucide-chevron-down")).to_be_hidden()
    expect(chip.locator(".lucide-folder")).to_be_visible()
    chip.focus()
    chip.press("Enter")
    expect(dialog).to_be_visible()


@pytest.mark.browser_context_args(has_touch=True)
def test_composer_growth_reflows_without_covering_output(
    page: Page,
    chat_session_contract: ChatSessionContract,
) -> None:
    chat = chat_session_contract
    seed_long_transcript(chat, 20)
    page.add_init_script("localStorage.setItem('triune:chat-scroll', 'follow')")
    open_live(page, chat, {"width": 1280, "height": 720})
    composer = page.get_by_label("Message the agent")
    composer.click()
    baseline = settled_geometry(page)

    def assert_clearance(state: dict, label: str) -> None:
        assert abs(state["overlap"]) <= TOLERANCE, (label, state)
        assert state["lastMessageBottom"] <= state["composerTop"] + TOLERANCE, (label, state)
        assert state["formMarginTop"] == 0, (label, state)
        assert state["distanceFromBottom"] <= TOLERANCE, (label, state)

    def assert_reader_anchor(before: dict, after: dict, label: str) -> None:
        assert after["viewport"][2] == pytest.approx(before["viewport"][2], abs=TOLERANCE), (
            label,
            before,
            after,
        )
        assert len(after["messageTops"]) == len(before["messageTops"]), (label, before, after)
        assert after["messageTops"] == pytest.approx(before["messageTops"], abs=TOLERANCE), (
            label,
            before,
            after,
        )

    assert baseline["railTicks"], baseline
    assert_clearance(baseline, "baseline")

    page.locator('[role="log"] > div').first.hover()
    page.mouse.wheel(0, -50)
    near_bottom_escaped = settled_geometry(page)
    assert near_bottom_escaped["distanceFromBottom"] == pytest.approx(50, abs=TOLERANCE)
    for _ in range(3):
        composer.press("Shift+Enter")
    near_bottom_grown = settled_geometry(page)
    assert_reader_anchor(near_bottom_escaped, near_bottom_grown, "near-bottom escaped growth")
    assert abs(near_bottom_grown["overlap"]) <= TOLERANCE

    for _ in range(3):
        composer.press("Backspace")
    settled_geometry(page)
    scroll_to_distance_from_bottom(page, 0)
    assert_clearance(settled_geometry(page), "after near-bottom reset")

    for _ in range(3):
        composer.press("Shift+Enter")
    grown = settled_geometry(page)
    growth = grown["composerHeight"] - baseline["composerHeight"]
    assert growth > 0
    assert baseline["viewport"][0] - grown["viewport"][0] == pytest.approx(growth, abs=TOLERANCE)
    assert abs(grown["overlap"]) <= TOLERANCE
    assert grown["lastMessageBottom"] <= grown["composerTop"] + TOLERANCE
    assert grown["distanceFromBottom"] <= TOLERANCE
    composer.type("hello", delay=20)
    typed = settled_geometry(page)
    for key in (
        "messageTops",
        "composerHeight",
        "composerTop",
        "transcriptBottom",
        "viewport",
        "railTicks",
    ):
        assert typed[key] == grown[key], ("after typing", key, grown[key], typed[key])
    assert_clearance(typed, "after typing")

    for _ in range(len("hello") + 3):
        composer.press("Backspace")
    shrunk = settled_geometry(page)
    assert shrunk["composerHeight"] == baseline["composerHeight"]
    for key in ("messageTops", "composerTop", "transcriptBottom", "viewport", "railTicks"):
        assert shrunk[key] == pytest.approx(baseline[key], abs=TOLERANCE), ("after deleting", key)
    assert_clearance(shrunk, "after deleting")

    page.set_viewport_size({"width": 500, "height": 713})
    page.reload()
    expect(page.get_by_text("Turn 20 response", exact=False).first).to_be_visible()
    expect(page.get_by_label("Message the agent")).to_be_visible()
    composer = page.get_by_label("Message the agent")
    composer.click()
    touch_baseline = settled_geometry(page)
    assert_clearance(touch_baseline, "native touch baseline")
    touch = scroll_with_native_touch(page)
    assert touch["settledDistance"] > 100, touch
    assert touch["settledScrollTop"] < touch["initialScrollTop"], touch
    assert "pointercancel" in touch["events"] and "scroll" in touch["events"], touch
    assert touch["events"].index("pointercancel") < touch["events"].index("scroll"), touch
    touch_settled = settled_geometry(page)
    assert touch_settled["distanceFromBottom"] == pytest.approx(touch["settledDistance"], abs=8)
    composer.press("Shift+Enter")
    touch_grown = settled_geometry(page)
    assert_reader_anchor(touch_settled, touch_grown, "native touch composer growth")
    assert abs(touch_grown["overlap"]) <= TOLERANCE

    page.set_viewport_size({"width": 1280, "height": 720})
    composer.fill("")
    settled_geometry(page)
    scroll_to_distance_from_bottom(page, 180)
    escaped = settled_geometry(page)
    assert escaped["distanceFromBottom"] == pytest.approx(180, abs=TOLERANCE)
    appended = append_streamed_output(page, 240)
    streamed = settled_geometry(page)
    added_height = streamed["viewport"][1] - appended["before"]["scrollHeight"]
    assert added_height > 0
    assert appended["after"]["scrollTop"] == appended["before"]["scrollTop"]
    assert streamed["distanceFromBottom"] == pytest.approx(
        escaped["distanceFromBottom"] + added_height, abs=TOLERANCE
    )
    for _ in range(3):
        composer.press("Shift+Enter")
    streamed_grown = settled_geometry(page)
    assert_reader_anchor(streamed, streamed_grown, "streamed composer growth")
    assert abs(streamed_grown["overlap"]) <= TOLERANCE

    for _ in range(3):
        composer.press("Backspace")
    settled_geometry(page)
    append_streamed_output(page, 120)
    after_more_output = settled_geometry(page)
    user_distance = after_more_output["distanceFromBottom"] + 70
    scroll_to_distance_from_bottom(page, user_distance)
    after_user_scroll = settled_geometry(page)
    assert after_user_scroll["distanceFromBottom"] == pytest.approx(user_distance, abs=TOLERANCE)
    for _ in range(3):
        composer.press("Shift+Enter")
    after_user_scroll_grown = settled_geometry(page)
    assert_reader_anchor(after_user_scroll, after_user_scroll_grown, "reader composer growth")
    assert abs(after_user_scroll_grown["overlap"]) <= TOLERANCE

    for _ in range(3):
        composer.press("Backspace")
    settled_geometry(page)
    scroll_to_distance_from_bottom(page, 180)
    same_frame_escaped = settled_geometry(page)
    combined = append_output_during_composer_reflow(page, 240, 90)
    same_frame_grown = settled_geometry(page)
    assert same_frame_grown["viewport"][1] > combined["before"]["scrollHeight"]
    assert same_frame_grown["viewport"][0] < combined["before"]["clientHeight"]
    assert page.locator('[data-testid="same-frame-output-probe"]').count() == 1
    assert page.locator('[data-testid="during-reflow-output-probe"]').count() == 1
    assert_reader_anchor(same_frame_escaped, same_frame_grown, "same-frame reflow")
    assert abs(same_frame_grown["overlap"]) <= TOLERANCE

    composer.fill("")
    settled_geometry(page)
    scroll_to_distance_from_bottom(page, 400)
    button_escaped = settled_geometry(page)
    assert button_escaped["distanceFromBottom"] == pytest.approx(400, abs=TOLERANCE)
    button = page.locator('[role="log"] button:has(svg.lucide-arrow-down)')
    expect(button).to_be_visible()
    button.click()
    button_relocked = settled_geometry(page)
    assert button_relocked["distanceFromBottom"] <= TOLERANCE
    for _ in range(3):
        composer.press("Shift+Enter")
    button_relocked_grown = settled_geometry(page)
    assert button_relocked_grown["composerHeight"] > button_relocked["composerHeight"]
    assert_clearance(button_relocked_grown, "button relock growth")
    append_streamed_output(page, 80)
    assert settled_geometry(page)["distanceFromBottom"] <= TOLERANCE

    composer.fill("round-three line one\nline two\nline three")
    assert_clearance(settled_geometry(page), "before send at bottom")
    chat.event_ack = {"queued": False, "item_id": "geometry-send-item"}
    with page.expect_response(
        lambda response: response.url.endswith(f"/{chat.session_id}/events")
    ):
        page.get_by_role("button", name="Send", exact=True).click()
    assert_clearance(settled_geometry(page), "after send at bottom")
    composer.fill("next draft\nline two\nline three")
    assert_clearance(settled_geometry(page), "growth after send")
    expect(composer).to_be_focused()


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-19bc22361a2468"
)
def test_composer_growth_stays_bottom_pinned_every_frame(
    page: Page,
    chat_session_contract: ChatSessionContract,
) -> None:
    chat = chat_session_contract
    seed_long_transcript(chat, 20)
    open_live(page, chat, {"width": 1280, "height": 720})
    composer = page.get_by_label("Message the agent")
    composer.click()
    baseline = settled_geometry(page)
    assert baseline["distanceFromBottom"] <= TOLERANCE
    distances = page.evaluate(
        """async () => {
          const ta = document.querySelector('textarea[aria-label="Message the agent"]');
          const scroller = ta.closest('form').parentElement.querySelector('[role="log"] > div');
          const samples = []; let sampling = true;
          // Read after each frame's resize observers, the state that frame paints.
          const sample = () => setTimeout(() => { samples.push(
            scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop);
            if (sampling) requestAnimationFrame(sample); }, 0);
          requestAnimationFrame(sample);
          const setter = Object.getOwnPropertyDescriptor(
            HTMLTextAreaElement.prototype, 'value').set;
          for (let i = 0; i < 3; i += 1) {
            setter.call(ta, ta.value + '\\n');
            ta.dispatchEvent(new InputEvent('input', {bubbles: true}));
            await new Promise(resolve => setTimeout(resolve, 60));
          }
          sampling = false;
          await new Promise(resolve => setTimeout(resolve, 100));
          return samples;
        }"""
    )
    assert max(distances, default=0) <= TOLERANCE
    grown = settled_geometry(page)
    assert grown["composerHeight"] > baseline["composerHeight"]
    assert grown["distanceFromBottom"] <= TOLERANCE


def _single_reply(chat: ChatSessionContract, words: int) -> None:
    seed_items(
        chat,
        list(
            reversed(
                [
                    message_item("ghost-user", "user", "Summarize layout", response_id="ghost"),
                    message_item(
                        "ghost-assistant",
                        "assistant",
                        " ".join(f"word{index:04d}" for index in range(words)),
                        response_id="ghost",
                    ),
                ]
            )
        ),
    )


def _fully_visible_state(page: Page) -> dict:
    return page.evaluate(
        """() => {
          const el = document.querySelector('.transcript-hide-native-scrollbar');
          const thumb = document.querySelector('[data-testid="transcript-scrollbar-thumb"]');
          const messages = [...el.querySelectorAll('[data-role]')];
          const rect = el.getBoundingClientRect();
          return { max: el.scrollHeight - el.clientHeight, thumb: !!thumb,
            first: Math.round(messages[0].getBoundingClientRect().top),
            last: Math.round(messages.at(-1).getBoundingClientRect().bottom),
            top: Math.round(rect.top), bottom: Math.round(rect.bottom),
            width: Math.round(rect.width) };
        }"""
    )


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-a84f0348c67894"
)
def test_scrollbar_thumb_drags_by_touch(
    page: Page,
    chat_session_contract: ChatSessionContract,
) -> None:
    chat = chat_session_contract
    seed_long_transcript(chat, 30, paragraphs=6)
    open_live(page, chat, {"width": 800, "height": 1280})
    tag_scroller(page)
    expect(page.get_by_test_id("transcript-scrollbar-thumb")).to_be_visible()
    bottom = park_at_bottom(page)
    drag_thumb_with_mouse(page, -200)
    mouse_delta = bottom["scrollTop"] - scroll_state(page)["scrollTop"]
    assert mouse_delta > 200
    bottom = park_at_bottom(page)
    page.evaluate(
        """() => {
          const thumb = document.querySelector('[data-testid="transcript-scrollbar-thumb"]');
          window.__thumbEvents = [];
          for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel'])
            thumb.addEventListener(type, event => window.__thumbEvents.push(
              `${event.type}:${event.pointerType}`));
        }"""
    )
    drag_thumb_with_touch(page, -200)
    touch_delta = bottom["scrollTop"] - scroll_state(page)["scrollTop"]
    assert touch_delta > mouse_delta * 0.5, page.evaluate("() => window.__thumbEvents")


@pytest.mark.parametrize("theme,density", [("light", "comfortable"), ("dark", "compact")])
def test_project_and_session_rows_share_desktop_controls(
    page: Page, chat_session_contract: ChatSessionContract, theme: str, density: str
) -> None:
    page.set_viewport_size({"width": 1280, "height": 800})
    page.add_init_script(
        f"localStorage.setItem('web-theme', {json.dumps(theme)});"
        f"localStorage.setItem('omnigent:list-density', {json.dumps(density)});"
    )
    project = "A long project name to check title and action clearance"
    project_record = {"id": "test-project", "name": project}
    chat_session_contract.contract.json("/v1/sessions/projects", [project_record])
    chat_session_contract.contract.json("/v1/projects/test-project", project_record)
    page.goto(chat_session_contract.url)
    folder_title = page.get_by_role("button", name=project, exact=True)
    expect(folder_title).to_be_visible()
    folder = page.locator(".sidebar-row-surface").filter(
        has=page.get_by_test_id("project-actions")
    )
    shortcut = folder.get_by_test_id("project-new-session")
    more = folder.get_by_test_id("project-actions")
    disclosure = folder.locator(".sidebar-folder-chevron")
    controls = folder.locator("[data-sidebar-row-controls]")
    expect(controls).to_be_hidden()
    expect(disclosure).to_be_hidden()

    folder_title.hover()
    for action in (shortcut, more):
        action.hover()
        expect(disclosure).to_be_visible()
        expect(folder).not_to_have_css("background-color", "rgba(0, 0, 0, 0)")
        assert (
            action.bounding_box()["x"]
            >= folder_title.bounding_box()["x"] + (folder_title.bounding_box()["width"])
        )
    session = (
        page.locator("li.sidebar-row-surface")
        .filter(has=page.get_by_test_id("conversation-actions"))
        .first
    )
    session.hover()
    session_controls = session.locator("[data-sidebar-row-controls]")
    expect(session_controls).to_have_css(
        "column-gap", controls.evaluate("el => getComputedStyle(el).columnGap")
    )
    expect(more).to_be_hidden()
    page.mouse.move(1279, 0)
    page.keyboard.press("Tab")
    folder_title.focus()
    expect(folder_title).to_be_focused()
    expect(controls).to_be_visible()
    page.keyboard.press("Tab")
    expect(shortcut).to_be_focused()
    page.keyboard.press("Tab")
    expect(more).to_be_focused()
    page.keyboard.press("Enter")
    expect(page.get_by_role("menu")).to_be_visible()
    expect(disclosure).to_be_visible()
    expect(folder).not_to_have_css("background-color", "rgba(0, 0, 0, 0)")
    page.keyboard.press("Escape")
    expect(more).to_be_focused()

    session.get_by_role("link").focus()
    session_more = session.get_by_test_id("conversation-actions")
    session_more.focus()
    page.keyboard.press("Enter")
    expect(page.get_by_role("menu")).to_be_visible()
    page.keyboard.press("Escape")
    expect(session_more).to_be_focused()


@pytest.mark.browser_context_args(has_touch=True, viewport={"width": 390, "height": 844})
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-a815c7ad93ac9e"
)
def test_project_and_session_rows_keep_touch_menu_reachable(
    page: Page, chat_session_contract: ChatSessionContract
) -> None:
    project = "Touch project"
    project_record = {"id": "test-project", "name": project}
    chat_session_contract.contract.json("/v1/sessions/projects", [project_record])
    chat_session_contract.contract.json("/v1/projects/test-project", project_record)
    page.goto(chat_session_contract.url)
    page.get_by_role("button", name="Open navigation", exact=True).tap()
    folder_title = page.get_by_role("button", name=project, exact=True)
    expect(folder_title).to_be_visible()
    folder = page.locator(".sidebar-row-surface").filter(
        has=page.get_by_test_id("project-actions")
    )
    expect(folder.get_by_test_id("project-new-session")).to_be_hidden()
    more = folder.get_by_test_id("project-actions")
    expect(more).to_be_visible()
    expect(more).to_have_css("width", "44px")
    expect(page.get_by_test_id("conversation-actions").first).to_have_css("width", "44px")
    more.tap()
    expect(page.get_by_role("menuitem", name="New session", exact=True)).to_be_visible()
