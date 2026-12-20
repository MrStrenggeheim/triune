# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Exercise message targets independently of edge jumps and incoming messages."""

from itertools import pairwise

import pytest
from playwright.sync_api import Page, expect

from tests.browser_ui.chat import test_transcript_motion as motion
from tests.browser_ui.chat._geometry_helpers import DESKTOP, PHONE, open_live
from tests.browser_ui.chat.session_contract import (
    ChatSessionContract,
    message_item,
    transcript_items,
)
from tests.browser_ui.chat.test_bottom_spacing23 import record_tail_geometry
from tests.browser_ui.chat.test_iteration6 import _evidence
from tests.browser_ui.chat.test_unified_workspace import _capture


@pytest.mark.parametrize("reduced", [False, True], ids=["smooth", "reduced"])
def test_previous_next_and_superseded_user_jump(
    page: Page, chat_session_contract: ChatSessionContract, reduced: bool, output_path: str
) -> None:
    chat = chat_session_contract
    items = transcript_items(16)
    # Leave enough space after the last prompt to center it as well.
    items[0]["content"][0]["text"] = "\n\n".join(f"Paragraph {i}" for i in range(24))
    chat.set_items(items)
    page.emulate_media(reduced_motion="reduce" if reduced else "no-preference")
    open_live(page, chat, DESKTOP)
    pane = page.locator(".transcript-hide-native-scrollbar")
    assert record_tail_geometry(page, scroll_to_bottom=False)["settled"]
    previous = "ControlOrMeta+Alt+ArrowUp"
    following = "ControlOrMeta+Alt+ArrowDown"
    for phase, key, index in [
        ("latest-user", previous, 15),
        ("previous", previous, 14),
        ("next", following, 15),
    ]:
        trace = motion._record(pane, f"browser-user-{index}")
        page.keyboard.press(key)
        frames = motion._finish(trace, output_path, phase)
        assert abs(frames[-1]["error"]) <= 1, frames
        motion._assert_approach(frames, reduced=reduced)

    start = pane.evaluate("el => el.scrollTop")
    trace = motion._record(pane, "browser-user-15")
    page.keyboard.press(previous)
    page.wait_for_function(
        "([el, top]) => el.scrollTop < top - 2",
        arg=[pane.element_handle(), start],
        timeout=3000,
    )
    page.keyboard.press(following)
    frames = motion._finish(trace, output_path, "reversal")
    assert abs(frames[-1]["top"] - start) <= 1, frames
    assert abs(frames[-1]["error"]) <= 1
    reversal = min(range(len(frames)), key=lambda i: frames[i]["top"])
    assert frames[reversal]["top"] < start - 2
    assert all(a["top"] <= b["top"] + 1 for a, b in pairwise(frames[reversal:])), frames
    _capture(page, output_path, "after-reversal")


@pytest.mark.browser_context_args(has_touch=True)
def test_phone_quote_centers_the_excerpt_after_a_distant_jump(
    page: Page, chat_session_contract: ChatSessionContract, output_path: str
) -> None:
    chat = chat_session_contract
    items = transcript_items(38)
    excerpt = "The exact quoted passage."
    source = next(item for item in items if item["id"] == "browser-assistant-8")
    source["content"][0]["text"] = f"{excerpt}\n\n" + "More context.\n\n" * 6
    items.insert(0, message_item("reply", "user", f"> {excerpt}\n\nExplain.", response_id="q"))
    chat.set_items(items)
    page.emulate_media(reduced_motion="no-preference")
    open_live(page, chat, PHONE)
    pane = page.locator(".transcript-hide-native-scrollbar")
    assert record_tail_geometry(page, scroll_to_bottom=False)["settled"]
    expect(pane.locator('[data-message-id="browser-response-8"]')).to_have_count(0)
    # The virtualizer changes scrollHeight and scrollTop together as rows mount.
    # Measure the excerpt's actual position relative to the pane on each frame.
    trace = pane.evaluate_handle("""pane => {
        const frames = [];
        let frame;
        function sample(ms) {
            const view = pane.getBoundingClientRect();
            const node = pane.querySelector('[data-message-id="browser-response-8"] p');
            const range = document.createRange();
            if (node) range.selectNodeContents(node);
            const rect = node && range.getBoundingClientRect();
            frames.push({ms, top: pane.scrollTop, end: pane.scrollHeight - pane.clientHeight,
                height: pane.clientHeight, moving: pane.hasAttribute('data-transcript-motion'),
                error: rect && rect.top + rect.height / 2 - view.top - view.height / 2});
            frame = requestAnimationFrame(sample);
        }
        frame = requestAnimationFrame(sample);
        return () => { cancelAnimationFrame(frame); return frames; };
    }""")
    pane.locator("[data-quote-band]").tap()
    try:
        page.wait_for_function("CSS.highlights.get('quote-source')?.size === 1", timeout=5000)
    finally:
        frames = motion._finish(trace, output_path, "phone-quote")
    target = pane.evaluate("""pane => {
        const [range] = CSS.highlights.get('quote-source');
        const view = pane.getBoundingClientRect(), rect = range.getBoundingClientRect();
        return {text: range.toString(),
            error: rect.top + rect.height / 2 - view.top - view.height / 2};
    }""")
    _evidence(output_path, "excerpt", target)
    _capture(page, output_path, "quote")
    assert target["text"] == excerpt and abs(target["error"]) <= 1, target
    # A virtual seek can require several estimates before the excerpt appears.
    # Once visible it should ease toward center without backing away again.
    visible = next(
        i
        for i, f in enumerate(frames)
        if f["error"] is not None and abs(f["error"]) < f["height"] / 2
    )
    distances = [abs(f["error"]) for f in frames[visible:]]
    assert len({round(distance) for distance in distances if distance > 1}) >= 2, distances
    assert all(b <= a + 1 for a, b in pairwise(distances)), distances


def test_open_message_deep_link_without_easing(
    page: Page, chat_session_contract: ChatSessionContract, output_path: str
) -> None:
    chat = chat_session_contract
    chat.seed_transcript(42)
    page.set_viewport_size(DESKTOP)
    page.emulate_media(reduced_motion="no-preference")
    page.add_init_script("""(() => {
        window.targetFrames = [];
        function sample(ms) {
            const pane = document.querySelector('.transcript-hide-native-scrollbar');
            const row = pane?.querySelector('[data-message-id="browser-response-8"]');
            if (row) {
                const view = pane.getBoundingClientRect(), rect = row.getBoundingClientRect();
                window.targetFrames.push({ms, top: pane.scrollTop, height: pane.scrollHeight,
                    moving: pane.hasAttribute('data-transcript-motion'),
                    error: rect.top + rect.height / 2 - view.top - view.height / 2});
            }
            if (window.targetFrames.length < 24) requestAnimationFrame(sample);
        }
        requestAnimationFrame(sample);
    })()""")
    page.goto(chat.url + "?message=browser-response-8")
    page.wait_for_function("window.targetFrames.length >= 24", timeout=12_000)
    frames = page.evaluate("window.targetFrames")
    _evidence(output_path, "deep-link", frames)
    _capture(page, output_path, "deep-link")
    # Allow instantaneous layout correction, but no multi-frame ease toward the target.
    assert abs(frames[-1]["error"]) <= 1, frames
    assert not any(frame["moving"] for frame in frames), frames
    settled = [frame for frame in frames if frame["height"] == frames[-1]["height"]]
    assert len({round(frame["error"]) for frame in settled}) <= 2, frames
