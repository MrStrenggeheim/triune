# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Follow the live tail through reader input and layout changes."""

import pytest
from playwright.sync_api import Page, expect

from tests.browser_ui.chat._geometry_helpers import (
    DESKTOP,
    PHONE,
    open_live,
    scroll_to_distance_from_bottom,
    settled_geometry,
)
from tests.browser_ui.chat.session_contract import ChatSessionContract, message_item
from tests.browser_ui.chat.test_bottom_spacing23 import record_tail_geometry
from tests.browser_ui.chat.test_recovery_activity_contract import _complete, _native_message
from tests.browser_ui.chat.test_session_navigation_history import _positioned_history
from tests.browser_ui.chat.test_transcript_motion import _finish, _record
from tests.browser_ui.chat.test_unified_workspace import WorkspaceJourney
from tests.browser_ui.chat.test_unified_workspace import workspace_journey as workspace_journey


def _append(chat: ChatSessionContract, index: int) -> None:
    chat.emit(
        {
            "event": "response.output_text.delta",
            "data": {
                "message_id": "tail",
                "index": index,
                "delta": f"Line {index}" + "  \nAnother line" * 4,
            },
        }
    )


@pytest.mark.only_browser("chromium")
@pytest.mark.browser_context_args(is_mobile=True, has_touch=True)
@pytest.mark.parametrize("position", ["earlier", "preview", "plain", "bottom"])
def test_phone_answer_commit_and_fold(
    page: Page, chat_session_contract: ChatSessionContract, position: str
) -> None:
    chat = chat_session_contract
    chat.harness = "codex-native"
    page.add_init_script("localStorage.setItem('triune:fold-assistant-narration', 'true')")
    turn = "review"
    question = message_item("question", "user", "Review the plan", response_id=turn)
    earlier = _native_message("earlier", "Earlier result.\n\n" * 24, "prior", "final_answer")
    chat.set_items([question, earlier])
    open_live(page, chat, PHONE)
    pane = page.locator(".transcript-hide-native-scrollbar")
    assert record_tail_geometry(page, scroll_to_bottom=False)["settled"]

    def read(item_id: str) -> float:
        scroll_to_distance_from_bottom(page, 180)
        settled_geometry(page)
        section = pane.locator(f'[data-search-item-id="{item_id}"]')
        expect(section).to_be_in_viewport()
        return section.evaluate("el => el.getBoundingClientRect().top")

    if position == "earlier":
        anchor = read("earlier")
    chat.emit_busy(turn)
    work = []
    if position != "plain":
        progress = _native_message("work", "Preparing the review.\n\n" * 8, turn, "commentary")
        work.append(progress)
        chat.emit({"event": "response.output_item.done", "data": {"item": progress}})
    text = "\n\n".join(f"Check {i} on the phone." for i in range(32))
    answer = _native_message("answer", text, turn, "final_answer")
    chat.emit(
        {
            "event": "response.output_text.delta",
            "data": {"message_id": answer["stream_message_id"], "index": 0, "delta": text},
        }
    )
    expect(pane.locator('[data-search-item-id="live:native-answer"]')).to_contain_text("Check 31")
    if position != "earlier":
        assert record_tail_geometry(page, scroll_to_bottom=False)["settled"]
    if position in ("preview", "plain"):
        anchor = read("live:native-answer")
    chat.set_items([answer, *work, question, earlier])
    chat.emit({"event": "response.output_item.done", "data": {"item": answer}})
    _complete(chat, turn)
    if work:
        expect(pane.get_by_test_id("turn-worked-fold")).to_have_attribute("data-state", "closed")
    expect(pane.locator('[data-search-item-id="answer"]')).to_contain_text("Check 31")
    for phase in ("fold", "next"):
        if phase == "next":
            chat.emit_busy("next")
            _append(chat, 0)
            expect(pane.locator('[data-search-item-id="live:tail"]')).to_contain_text("Line 0")
        if position == "bottom":
            assert record_tail_geometry(page, scroll_to_bottom=False)["settled"]
        else:
            settled_geometry(page)
            item_id = "earlier" if position == "earlier" else "answer"
            section = pane.locator(f'[data-search-item-id="{item_id}"]')
            assert section.evaluate("el => el.getBoundingClientRect().top") == pytest.approx(
                anchor, abs=1
            )


@pytest.mark.only_browser("chromium")
@pytest.mark.parametrize(
    "gesture",
    ["down", "up", pytest.param("tap", marks=pytest.mark.browser_context_args(has_touch=True))],
)
def test_gesture_during_streaming(
    page: Page, chat_session_contract: ChatSessionContract, output_path: str, gesture: str
) -> None:
    chat = chat_session_contract
    chat.seed_transcript(8)
    page.clock.install()
    open_live(page, chat, PHONE if gesture == "tap" else DESKTOP)
    pane = page.locator(".transcript-hide-native-scrollbar")
    chat.emit_busy()
    _append(chat, 0)
    answer = pane.locator('[data-search-item-id="live:tail"]')
    expect(answer).to_contain_text("Line 0")
    assert record_tail_geometry(page, scroll_to_bottom=False)["settled"]
    pane.hover(position={"x": 20, "y": 100})
    page.clock.pause_at(page.evaluate("Date.now() + 1000"))
    page.clock.run_for(500)
    trace = _record(pane)
    start = pane.evaluate("el => el.scrollTop")
    _append(chat, 1)
    for _ in range(60):
        page.clock.run_for(16)
        if pane.evaluate("el => el.scrollTop") > start:
            break
    before = pane.evaluate("el => [el.scrollTop, el.scrollHeight - el.clientHeight]")
    assert start < before[0] < before[1] - 30, before
    if gesture == "tap":
        rect = pane.bounding_box()
        assert rect
        page.touchscreen.tap(rect["x"] + 20, rect["y"] + 100)
    else:
        delta = 4 if gesture == "down" else -4
        page.mouse.wheel(0, delta)
        expect(pane).to_have_js_property("scrollTop", before[0] + delta, timeout=3000)
    page.clock.resume()
    _append(chat, 2)
    expect(answer).to_contain_text("Line 2")
    end = _finish(trace, output_path, gesture)[-1]
    assert end["end"] > before[1]
    if gesture == "up":
        assert end["top"] == pytest.approx(before[0] - 4, abs=1)
    else:
        assert end["end"] - end["top"] <= 1, end


@pytest.mark.parametrize("mode", ["follow", "reduced", "stay"])
def test_small_wheel_at_tail(
    page: Page, chat_session_contract: ChatSessionContract, output_path: str, mode: str
) -> None:
    chat = chat_session_contract
    chat.seed_transcript(8)
    if mode == "stay":
        page.add_init_script("localStorage.setItem('triune:chat-scroll', 'stay')")
    page.emulate_media(reduced_motion="reduce" if mode == "reduced" else "no-preference")
    open_live(page, chat)
    pane = page.locator(".transcript-hide-native-scrollbar")
    chat.emit_busy()
    _append(chat, 0)
    answer = pane.locator('[data-search-item-id="live:tail"]')
    expect(answer).to_contain_text("Line 0")
    assert record_tail_geometry(page, scroll_to_bottom=mode == "stay")["settled"]
    pane.hover(position={"x": 20, "y": 100})
    trace = _record(pane)
    # Reduced motion can return instantly before Playwright starts its next poll.
    pane.evaluate("""el => {
        const start = el.scrollTop;
        el.addEventListener("scroll", function onScroll() {
            if (start - el.scrollTop < 5) return;
            window.wheelTravel = start - el.scrollTop;
            el.removeEventListener("scroll", onScroll);
        });
    }""")
    page.mouse.wheel(0, -6)
    page.wait_for_function("window.wheelTravel >= 5", timeout=3000)
    assert page.evaluate("window.wheelTravel") == 6
    _append(chat, 1)
    expect(answer).to_contain_text("Line 1")
    frames = _finish(trace, output_path, "wheel")
    assert frames[-1]["end"] > frames[0]["end"]
    if mode == "stay":
        assert frames[-1]["top"] == frames[0]["top"] - 6
    else:
        assert frames[-1]["end"] - frames[-1]["top"] <= 1, frames[-1]


def test_follow_after_return_before_prepend(
    page: Page, chat_session_contract: ChatSessionContract, output_path: str
) -> None:
    chat = chat_session_contract
    reads = _positioned_history(chat)
    open_live(page, chat)
    pane = page.locator(".transcript-hide-native-scrollbar")
    assert record_tail_geometry(page, scroll_to_bottom=False)["settled"]
    page.evaluate("""() => {
        const fetch = window.fetch;
        const gate = new Promise(resolve => window.resumeHistory = resolve);
        window.fetch = async (...args) => {
            const response = await fetch(...args);
            if (response.url.includes('/items?') && response.url.includes('after=')) {
                window.held = true;
                await gate;
            }
            return response;
        };
    }""")
    pane.hover()
    page.mouse.wheel(0, -6000)
    page.wait_for_function("window.held", timeout=5000)
    page.mouse.wheel(0, 6000)
    assert record_tail_geometry(page, scroll_to_bottom=False)["settled"]
    trace = _record(pane)
    page.evaluate("resumeHistory()")
    expect(pane.get_by_role("status", name="Loading earlier messages")).to_have_count(0)
    after = _finish(trace, output_path, "return")[-1]
    assert len(reads) == 2
    trace = _record(pane)
    chat.emit_busy()
    _append(chat, 0)
    expect(pane.locator('[data-search-item-id="live:tail"]')).to_contain_text("Line 0")
    streamed = _finish(trace, output_path, "stream")[-1]
    assert after["end"] - after["top"] <= 1, after
    assert streamed["end"] > after["end"]
    assert streamed["end"] - streamed["top"] <= 1, streamed


@pytest.mark.parametrize("viewport", [DESKTOP, PHONE], ids=["desktop", "phone"])
def test_side_chat_returns_to_follow_after_growth(
    page: Page, workspace_journey: WorkspaceJourney, viewport: dict[str, int], output_path: str
) -> None:
    parent, chat = workspace_journey.chats
    chat.update_session(
        labels={"triune.side_chat": "1", "triune.side_chat.source_id": parent.session_id}
    )
    chat.seed_transcript(8)
    open_live(page, chat, viewport)
    pane = page.locator(".transcript-hide-native-scrollbar")
    chat.emit_busy()
    _append(chat, 0)
    answer = pane.locator('[data-search-item-id="live:tail"]')
    expect(answer).to_contain_text("Line 0")
    assert record_tail_geometry(page, scroll_to_bottom=False)["settled"]
    pane.hover(position={"x": 20, "y": 100})
    page.mouse.wheel(0, -180)
    latest = page.get_by_role("button", name="Jump to latest")
    expect(latest).to_be_visible()
    trace = _record(pane)
    _append(chat, 1)
    expect(answer).to_contain_text("Line 1")
    away = _finish(trace, output_path, "away")
    assert away[-1]["end"] > away[0]["end"]
    assert away[-1]["top"] == away[0]["top"]
    page.mouse.wheel(0, away[-1]["end"] - away[-1]["top"] - 16)
    expect(latest).to_have_count(0)
    trace = _record(pane)
    _append(chat, 2)
    expect(answer).to_contain_text("Line 2")
    composer = page.get_by_label("Message the agent", exact=True)
    composer.fill("A longer draft\n" * 8)
    assert record_tail_geometry(page, scroll_to_bottom=False)["settled"]
    composer.fill("")
    page.set_viewport_size({**viewport, "height": viewport["height"] + 90})
    assert record_tail_geometry(page, scroll_to_bottom=False)["settled"]
    page.set_viewport_size(viewport)
    _append(chat, 3)
    expect(answer).to_contain_text("Line 3")
    frames = _finish(trace, output_path, "rejoin")
    assert max(f["height"] for f in frames) - min(f["height"] for f in frames) > 90
    assert frames[-1]["end"] - frames[-1]["top"] <= 1, frames[-1]
