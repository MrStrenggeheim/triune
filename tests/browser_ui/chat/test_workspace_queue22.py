# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Workspace chrome and notification geometry through the compiled SPA."""

import io
import re

import pytest
from PIL import Image, ImageChops
from playwright.sync_api import Locator, Page, expect

from tests.browser_ui.chat._geometry_helpers import box
from tests.browser_ui.chat.session_contract import ChatSessionContract, list_payload
from tests.browser_ui.chat.test_iteration6 import (
    _close_phone_navigation,
    _landing_routes,
    _navigation,
)
from tests.browser_ui.chat.test_iteration6 import appearance as appearance
from tests.browser_ui.chat.test_unified_workspace import WorkspaceJourney, _capture
from tests.browser_ui.chat.test_unified_workspace import browser_errors as browser_errors
from tests.browser_ui.chat.test_unified_workspace import workspace_journey as workspace_journey
from tests.browser_ui.conftest import BrowserContract

pytestmark = pytest.mark.timeout(90)


def _set_density(page: Page, density: str) -> None:
    """Publish the preference so shell restoration cannot race geometry measurements."""
    page.evaluate(
        """async value => {
          localStorage.setItem('omnigent:list-density', value);
          document.documentElement.dataset.listDensity = value;
          window.dispatchEvent(new Event('omnigent:list-density-change'));
          await new Promise(resolve =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)));
        }""",
        density,
    )


def _assert_toast_shadow(page: Page, scroller: Locator, card: Locator) -> None:
    bounds = box(card)
    viewport = page.viewport_size
    left = max(0, int(bounds["x"]) - 64)
    top = max(0, int(bounds["y"]) - 64)
    right = min(viewport["width"], int(bounds["x"] + bounds["width"]) + 64)
    bottom = min(viewport["height"], int(bounds["y"] + bounds["height"]) + 64)
    clip = {"x": left, "y": top, "width": right - left, "height": bottom - top}
    rendered = page.screenshot(clip=clip)
    # Use the same card, theme and background with the scroll clip removed as the reference.
    scroller.evaluate("element => element.style.overflow = 'visible'")
    reference = page.screenshot(clip=clip)
    scroller.evaluate("element => element.style.removeProperty('overflow')")
    difference = ImageChops.difference(
        Image.open(io.BytesIO(rendered)).convert("RGB"),
        Image.open(io.BytesIO(reference)).convert("RGB"),
    )
    assert max(maximum for _, maximum in difference.getextrema()) <= 1


def _assert_tall_toast_stack(page: Page, scroller: Locator, card: Locator, bell: Locator) -> None:
    bounds = box(card)
    # Repeat the rendered card to exercise scroll layout independently of notification timers.
    card.evaluate("""element => {
      for (let index = 0; index < 12; index++) {
        const copy = element.cloneNode(true);
        copy.removeAttribute('data-testid');
        copy.dataset.testStackCopy = '';
        element.parentElement.append(copy);
      }
    }""")
    assert scroller.evaluate("el => el.scrollHeight > el.clientHeight")
    assert scroller.evaluate("el => el.scrollWidth == el.clientWidth")
    assert box(card) == pytest.approx(bounds, abs=1)
    page.mouse.move(bounds["x"] + bounds["width"] / 2, bounds["y"] + bounds["height"] / 2)
    page.mouse.wheel(0, 80)
    expect(scroller).to_have_js_property("scrollTop", 80)
    scroller.evaluate("el => el.scrollTop = el.scrollHeight")
    last = box(scroller.locator("[data-test-stack-copy]").last)
    assert last["x"] == pytest.approx(bounds["x"], abs=1)
    assert last["width"] == pytest.approx(bounds["width"], abs=1)
    assert last["y"] + last["height"] == pytest.approx(page.viewport_size["height"] - 16, abs=1)
    bell.click(trial=True)
    scroller.locator("[data-test-stack-copy]").evaluate_all(
        "copies => copies.forEach(el => el.remove())"
    )
    scroller.evaluate("el => el.scrollTop = 0")


@pytest.fixture
def archive_chats(
    page: Page,
    workspace_journey: WorkspaceJourney,
    browser_contract: BrowserContract,
) -> tuple[ChatSessionContract, ChatSessionContract]:
    first, second = workspace_journey.chats
    _landing_routes(browser_contract, workspace_journey)
    for index, chat in enumerate((first, second), 1):
        chat.update_session(
            title=(
                f"Archive example {index}: a long conversation title "
                "for checking the full notification paragraph"
            )
        )
    second.update_session(
        branch={"source_conversation_id": first.session_id, "reference_only": True},
        labels={"omnigent.subchat.conversation_id": second.session_id},
    )
    first.update_session(has_sidebar_children=True)
    browser_contract.json(
        f"/v1/sessions/{first.session_id}/branch-children",
        lambda _request: list_payload([second.session_snapshot()]),
    )
    page.goto(first.url)
    expect(page.get_by_label("Message the agent").first).to_be_visible()
    return first, second


def test_footer_settings_tab_geometry(
    page: Page,
    appearance: tuple[str, str, str],
    archive_chats: tuple[ChatSessionContract, ChatSessionContract],
    browser_contract: BrowserContract,
    output_path: str,
    browser_errors: list[str],
) -> None:
    first, _ = archive_chats
    app = page.get_by_role("banner", name="Application")
    expect(app.get_by_role("button", name="Settings", exact=True)).to_have_count(0)
    expect(app.get_by_role("button", name="Open view").locator("svg")).to_have_attribute(
        "stroke-width", "2.5"
    )
    for density in ("comfortable", "compact"):
        _set_density(page, density)
        tab = page.locator(".dock-tab-group").first
        icon = box(tab.locator(".dock-tab-type-icon"))
        close = box(tab.locator(".dock-tab-close"))
        group = box(tab)
        assert icon["x"] - group["x"] == pytest.approx(
            group["x"] + group["width"] - close["x"] - close["width"], abs=1
        )
        assert icon["height"] == pytest.approx(close["height"], abs=1)
        if appearance[0] == "desktop":
            tab.hover()
            pin = box(tab.locator(".dock-tab-pin"))
            assert pin["x"] + pin["width"] / 2 == pytest.approx(
                icon["x"] + icon["width"] / 2, abs=1
            )
        _capture(page, output_path, f"tab-{density}")
    _set_density(page, appearance[2])
    navigation = _navigation(page)
    settings = navigation.get_by_test_id("settings-button")
    expect(settings).to_be_visible()
    assert not settings.evaluate("element => element.closest('nav')")
    parent_row = navigation.locator(f'[data-sidebar-session-id="{first.session_id}"]')
    expander = parent_row.get_by_role(
        "button", name="Expand subchats of " + first.session_snapshot()["title"], exact=True
    )
    if appearance[0] == "desktop":
        page.mouse.move(0, 0)
        before = box(expander)
        expect(parent_row.get_by_test_id("conversation-actions")).to_be_hidden()
        parent_row.hover()
        archive = box(parent_row.get_by_test_id("quick-archive-conversation"))
        more_action = box(parent_row.get_by_test_id("conversation-actions"))
        child_action = box(expander)
        assert archive["x"] < more_action["x"] < child_action["x"]
        assert child_action["x"] == pytest.approx(before["x"], abs=1)
        expected_gap = 8 if appearance[2] == "comfortable" else 4
        assert more_action["x"] - archive["x"] - archive["width"] == pytest.approx(
            expected_gap, abs=1
        )
    else:
        expect(parent_row.get_by_test_id("conversation-actions")).to_be_visible()
        expect(parent_row.get_by_test_id("quick-archive-conversation")).to_be_hidden()
    _capture(page, output_path, "sessions-footer")
    settings_box = box(settings)
    settings.click()
    back = _navigation(page).get_by_role("button", name="Back", exact=True)
    assert box(back) == pytest.approx(settings_box, abs=1)
    _capture(page, output_path, "settings-back")
    back.click()
    _navigation(page).get_by_test_id("settings-button").click()
    destination = "/settings" if appearance[0] == "phone" else "/settings/general"
    expect(page).to_have_url(browser_contract.base_url + destination)
    _capture(page, output_path, "sidebar-settings-navigation")
    assert browser_errors == []


def test_notification_toast_shadow_alignment_and_history(
    page: Page,
    appearance: tuple[str, str, str],
    archive_chats: tuple[ChatSessionContract, ChatSessionContract],
    output_path: str,
    browser_errors: list[str],
) -> None:
    first, second = archive_chats
    app = page.get_by_role("banner", name="Application")
    navigation = _navigation(page)
    navigation.get_by_role(
        "button", name="Expand subchats of " + first.session_snapshot()["title"], exact=True
    ).click()
    page.clock.pause_at(page.evaluate("Date.now() + 1000"))
    for chat in (second, first):
        row = navigation.locator(f'[data-sidebar-session-id="{chat.session_id}"]')
        row.hover()
        row.get_by_role("button", name="Conversation actions", exact=True).click()
        page.get_by_role("menuitem", name="Archive", exact=True).click()
        page.clock.run_for(100)
    _close_phone_navigation(page)
    page.clock.run_for(100)
    preview = page.get_by_role("region", name="Notifications", exact=True)
    card = preview.get_by_test_id("archive-undo-toast-item")
    expect(card).to_contain_text("Archived 2 chats")
    bell = app.get_by_role("button", name="Notifications", exact=True)
    bounds = box(card)
    bell_bounds = box(bell)
    assert bounds["x"] + bounds["width"] == pytest.approx(
        min(bell_bounds["x"] + bell_bounds["width"], page.viewport_size["width"] - 16), abs=1
    )
    scroller = preview.locator(".notification-toast-scroll")
    _assert_toast_shadow(page, scroller, card)
    _capture(page, output_path, "notification-shadow-space")
    _assert_tall_toast_stack(page, scroller, card, bell)
    bell.click()
    page.clock.run_for(100)
    expect(preview).to_be_hidden()
    feed = page.get_by_role("dialog", name="Notifications", exact=True)
    paragraph = feed.locator(".notification-description")
    more = paragraph.get_by_role("button", name="more", exact=True)
    expect(more).to_be_visible()
    line_height = paragraph.evaluate("element => parseFloat(getComputedStyle(element).lineHeight)")
    collapsed = box(paragraph)
    suffix = box(paragraph.locator(".notification-description-disclosure"))
    assert suffix["height"] == pytest.approx(line_height, abs=1)
    assert collapsed["height"] == pytest.approx(line_height * 2, abs=1)
    more_box = box(more)
    assert more_box["y"] >= collapsed["y"] + line_height - 1
    _capture(page, output_path, "notification-two-lines")
    more.click()
    less = paragraph.get_by_role("button", name="less", exact=True)
    expect(less).to_be_visible()
    less_box = box(less)
    expanded = box(paragraph)
    assert expanded["height"] > collapsed["height"]
    assert less_box["x"] + less_box["width"] == pytest.approx(
        more_box["x"] + more_box["width"], abs=1
    )
    assert less_box["y"] >= expanded["y"] + expanded["height"] - line_height - 1
    _capture(page, output_path, "notification-full-paragraph")
    less.press("Enter")
    expect(more).to_be_visible()
    assert box(paragraph)["height"] == pytest.approx(collapsed["height"], abs=1)
    expect(feed.get_by_role("button", name="Undo", exact=True)).to_be_visible()
    feed.get_by_role("button", name="Close notifications").click()
    page.clock.resume()
    assert browser_errors == []


def test_harness_update_in_selected_host_header(
    page: Page,
    workspace_journey: WorkspaceJourney,
    browser_contract: BrowserContract,
    appearance: tuple[str, str, str],
    output_path: str,
) -> None:
    chat = workspace_journey.chats[0]
    host = chat.host_id
    harness = "qwen-native"
    installed = {"version": "1.0.0"}
    browser_contract.json(
        "/v1/info",
        {"features": {"harness_install": True}, "installable_harnesses": [harness, "kiro-native"]},
    )
    browser_contract.json(
        "/v1/hosts",
        {
            "hosts": [
                {
                    "host_id": host,
                    "owner": "e2e",
                    "name": "Test host",
                    "status": "online",
                    "harness_update": True,
                    "configured_harnesses": {harness: True, "kiro-native": True},
                }
            ]
        },
    )
    browser_contract.json(f"/v1/hosts/{host}/harnesses/{harness}/version", installed)
    browser_contract.json(f"/v1/hosts/{host}/harnesses/kiro-native/version", {"version": "3.2.1"})

    def update(request):
        assert request.url.endswith("/install?update=true")
        installed["version"] = "1.1.0"
        return {
            "object": "harness_install",
            "harness": harness,
            "version": installed["version"],
            "configured_harnesses": {harness: True, "kiro-native": True},
            "gateway_inference": {},
        }

    browser_contract.json(f"/v1/hosts/{host}/harnesses/{harness}/install", update, method="POST")
    for slug, name, version in [(harness, "Qwen", "1.0.0"), ("kiro-native", "Kiro", "3.2.1")]:
        browser_contract.json(
            f"/v1/hosts/{host}/harnesses/{slug}/startup",
            {"command": name.lower(), "command_source": "default", "arg_count": 0},
        )
        page.goto(f"{chat.base_url}/settings/harnesses/{slug}")
        expect(
            page.get_by_role("heading", level=1, name=re.compile(rf"^{name}\b"))
        ).to_be_visible()
        title = page.get_by_role("tabpanel").get_by_role("heading", level=2).first
        button = page.get_by_role("button", name="Update", exact=True)
        label = page.get_by_text(version, exact=True)
        expect(label).to_be_visible()
        # Neither CLI reports account readiness. This host only supports the Qwen update.
        expect(label.locator("..")).to_contain_text("Installed")
        expect(label.locator("..")).not_to_contain_text("Signed in")
        for density in ("compact", "comfortable"):
            _set_density(page, density)
            title_box, button_box = box(title), box(button)
            assert title_box["x"] + title_box["width"] <= button_box["x"]
            assert abs(title_box["y"] - button_box["y"]) <= title_box["height"]
        _capture(page, output_path, f"{slug}-detail")
        button.click()
        if slug == harness:
            expect(page.get_by_text("1.1.0", exact=True)).to_be_visible()
        else:
            expect(page.get_by_role("dialog")).to_contain_text(
                "original installer or package manager"
            )


def test_completion_channels_and_embedded_preview(
    page: Page,
    browser_contract: BrowserContract,
    workspace_journey: WorkspaceJourney,
    appearance: tuple[str, str, str],
    output_path: str,
    browser_errors: list[str],
) -> None:
    _landing_routes(browser_contract, workspace_journey)
    page.add_init_script("localStorage.setItem('omnigent:completion-mode', 'tone')")
    page.goto(browser_contract.base_url + "/settings/general")

    group = page.get_by_role("group", name="Chat completion")
    system = group.get_by_role("button", name="System notification")
    tone = group.get_by_role("button", name="Soft tone")
    preview = group.get_by_role("button", name="Preview tone")
    expect(system).to_have_attribute("aria-pressed", "false")
    expect(tone).to_have_attribute("aria-pressed", "true")
    expect(group.get_by_text("Off", exact=True)).to_have_count(0)

    tone.focus()
    page.keyboard.press("Tab")
    expect(preview).to_be_focused()
    page.keyboard.press("Enter")
    expect(tone).to_have_attribute("aria-pressed", "true")
    system.click()
    expect(system).to_have_attribute("aria-pressed", "true")
    expect(tone).to_have_attribute("aria-pressed", "true")

    card = box(tone)
    speaker = box(preview)
    check = box(tone.locator("span[aria-hidden]"))
    assert check["x"] - (speaker["x"] + speaker["width"]) == pytest.approx(8, abs=1)
    assert speaker["y"] + speaker["height"] / 2 == pytest.approx(
        card["y"] + card["height"] / 2, abs=1
    )
    assert card["x"] < speaker["x"] < check["x"] < card["x"] + card["width"]
    if appearance[0] == "phone":
        assert speaker["width"] >= 44
    _capture(page, output_path, "completion-channels")

    page.reload()
    expect(system).to_have_attribute("aria-pressed", "true")
    expect(tone).to_have_attribute("aria-pressed", "true")
    system.click()
    tone.click(position={"x": 12, "y": 20})
    expect(system).to_have_attribute("aria-pressed", "false")
    expect(tone).to_have_attribute("aria-pressed", "false")
    expect(preview).to_be_enabled()
    assert browser_errors == []
