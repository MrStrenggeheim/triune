# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Jump to latest while the transcript is still moving."""

import pytest
from playwright.sync_api import Page, expect

from tests.browser_ui.chat._geometry_helpers import DESKTOP, PHONE, open_live
from tests.browser_ui.chat.session_contract import ChatSessionContract
from tests.browser_ui.chat.test_bottom_spacing23 import record_tail_geometry
from tests.browser_ui.chat.test_iteration6 import _evidence
from tests.browser_ui.chat.test_session_navigation_history import _positioned_history
from tests.browser_ui.chat.test_transcript_motion import _finish, _record


@pytest.mark.only_browser("chromium")
@pytest.mark.parametrize(
    "gesture",
    ["wheel", pytest.param("touch", marks=pytest.mark.browser_context_args(has_touch=True))],
)
def test_jump_during_fling(
    page: Page, chat_session_contract: ChatSessionContract, output_path: str, gesture: str
) -> None:
    chat_session_contract.seed_transcript(10)
    if gesture == "wheel":
        page.clock.install()
    open_live(page, chat_session_contract, PHONE if gesture == "touch" else DESKTOP)
    pane = page.locator(".transcript-hide-native-scrollbar")
    latest = page.get_by_role("button", name="Jump to latest")
    assert record_tail_geometry(page, scroll_to_bottom=False)["settled"]
    if gesture == "wheel":
        pane.hover()
        page.mouse.wheel(0, -350)
        expect(latest).to_be_visible()
        latest.focus()
        # Keep the decaying wheel stream contiguous on busy browser hosts.
        page.clock.pause_at(page.evaluate("Date.now() + 1000"))
        trace = _record(pane)
        pane.evaluate("""el => {
            window.tick = new Promise(r =>
                el.addEventListener('wheel', () => r(), {once:true, passive:true}));
        }""")
        page.mouse.wheel(0, -120)
        page.evaluate("window.tick")
        page.keyboard.press("Enter")
        for delta in (-80, -55, -34, -18, -8, -3):
            page.clock.run_for(32)
            page.mouse.wheel(0, delta)
        page.clock.resume()
        expect(pane).to_be_focused()
    else:
        trace = _record(pane)
        rect = pane.bounding_box()
        assert rect
        cdp = page.context.new_cdp_session(page)
        start = page.evaluate("Date.now()/1000")
        for i, offset in enumerate((0, 40, 95, 155, 220, 290)):
            cdp.send(
                "Input.dispatchTouchEvent",
                {
                    "type": "touchMove" if offset else "touchStart",
                    "timestamp": start + i * 0.016,
                    "touchPoints": [{"x": rect["x"] + 85, "y": rect["y"] + 110 + offset}],
                },
            )
        # Measure before lift so Playwright does not wait out the fling.
        target = latest.bounding_box(timeout=3000)
        assert target
        cdp.send(
            "Input.dispatchTouchEvent",
            {"type": "touchEnd", "timestamp": start + 0.1, "touchPoints": []},
        )
        page.touchscreen.tap(target["x"] + target["width"] / 2, target["y"] + target["height"] / 2)
        cdp.detach()
    frames = _finish(trace, output_path, gesture)
    assert frames[-1]["end"] - frames[-1]["top"] <= 1
    expect(latest).to_have_count(0)


@pytest.mark.parametrize("preference", ["follow", "stay"])
def test_jump_before_prepend(
    page: Page, chat_session_contract: ChatSessionContract, output_path: str, preference: str
) -> None:
    reads = _positioned_history(chat_session_contract)
    page.add_init_script(f"localStorage.setItem('triune:chat-scroll', '{preference}')")
    open_live(page, chat_session_contract)
    pane = page.locator(".transcript-hide-native-scrollbar")
    latest = page.get_by_role("button", name="Jump to latest")
    assert record_tail_geometry(page)["settled"]
    last = pane.locator('[data-message-id="browser-response-59"]')
    expect(last).to_be_in_viewport()
    page.evaluate("""() => {
        const fetch = window.fetch;
        const gate = new Promise(resolve => window.resumeHistory = resolve);
        window.fetch = async (...args) => {
            const response = await fetch(...args);
            if (response.url.includes('/items?') && response.url.includes('after=')) {
                window.historyRead = 'held';
                await gate;
                const signal = args[1]?.signal ?? args[0].signal;
                window.historyRead = signal?.aborted ? 'aborted' : 'delivered';
            }
            return response;
        };
    }""")
    pane.hover()
    page.mouse.wheel(0, -6000)
    page.wait_for_function("window.historyRead === 'held'")
    latest.click()
    before = _finish(_record(pane), output_path, "jump")[-1]
    assert before["end"] - before["top"] <= 1
    expect(last).to_be_in_viewport()
    trace = _record(pane)
    page.evaluate("resumeHistory()")
    page.wait_for_function("['aborted','delivered'].includes(window.historyRead)")
    expect(pane.get_by_role("status", name="Loading earlier messages")).to_have_count(0)
    after = _finish(trace, output_path, "prepend")[-1]
    _evidence(output_path, "history", page.evaluate("window.historyRead"))
    assert after["end"] - after["top"] <= 1
    expect(last).to_be_in_viewport()
    assert len(reads) == 2
