# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Measure the rendered transcript, including virtualized rows and real user input."""

from __future__ import annotations

from itertools import pairwise

import pytest
from playwright.sync_api import JSHandle, Locator, Page, expect

from tests.browser_ui.chat._geometry_helpers import (
    DESKTOP,
    PHONE,
    open_live,
    scroll_with_native_touch,
)
from tests.browser_ui.chat.session_contract import (
    ChatSessionContract,
    message_item,
    transcript_items,
)
from tests.browser_ui.chat.test_bottom_spacing23 import record_tail_geometry
from tests.browser_ui.chat.test_iteration6 import _evidence
from tests.browser_ui.chat.test_unified_workspace import WorkspaceJourney, _capture
from tests.browser_ui.chat.test_unified_workspace import workspace_journey as workspace_journey

VIEWPORTS = [
    pytest.param(DESKTOP, id="desktop"),
    pytest.param(PHONE, id="phone", marks=pytest.mark.browser_context_args(has_touch=True)),
]


def _record(scroller: Locator, target_id: str | None = None) -> JSHandle:
    return scroller.evaluate_handle(
        """(el, id) => {
        const frames = [];
        const start = performance.now();
        let frame;
        function sample(time = start) {
            const target = id && el.querySelector('[data-message-id="' + id + '"]');
            const rect = target?.getBoundingClientRect();
            const error = rect && rect.top + rect.height/2 -
                el.getBoundingClientRect().top - el.clientHeight/2;
            frames.push({ms: Math.round(performance.now() - start),
                raf: Math.round(time - start), moving: el.hasAttribute("data-transcript-motion"),
                top: el.scrollTop, end: el.scrollHeight - el.clientHeight,
                height: el.clientHeight, error});
            frame = requestAnimationFrame(sample);
        }
        sample();
        return () => { cancelAnimationFrame(frame); return frames; };
    }""",
        target_id,
    )


def _finish(trace: JSHandle, output_path: str, phase: str) -> list[dict]:
    # Sample past the end of the approach to catch a late correction or a resumed animation.
    frames = trace.evaluate("""async stop => {
        const end = performance.now() + 450;
        while (performance.now() < end) await new Promise(requestAnimationFrame);
        return stop();
    }""")
    trace.dispose()
    _evidence(output_path, phase, frames)
    return frames


def _assert_approach(frames: list[dict], *, reduced: bool = False) -> None:
    start, end = frames[0]["top"], frames[-1]["top"]
    assert abs(end - start) > 10, frames
    moving = [f for f in frames if abs(f["top"] - start) > 1]
    middle = [f for f in moving if abs(f["top"] - end) > 1]
    if reduced:
        assert not middle, frames
        return
    # Mounting virtual rows can change the range before the final approach starts.
    if abs(end - start) > 2 * frames[0]["height"]:
        seek = next(f for f in moving if abs(f["top"] - start) > f["height"] / 2)
        assert abs(end - seek["top"]) < abs(end - start) / 2, frames
        # Exclude the estimate and later instantaneous resize corrections from the duration.
        middle = [f for f in middle if f["moving"] and abs(f["top"] - end) < f["height"]]
    assert len({f["top"] for f in middle}) >= 2, frames
    assert middle[-1]["ms"] - middle[0]["ms"] < 400, frames


@pytest.mark.parametrize("viewport", VIEWPORTS)
@pytest.mark.parametrize("surface", ["main", "side", "reduced"])
def test_send_at_tail_and_above(
    page: Page,
    workspace_journey: WorkspaceJourney,
    viewport: dict[str, int],
    surface: str,
    output_path: str,
) -> None:
    parent, child = workspace_journey.chats
    chat = child if surface == "side" else parent
    chat.seed_transcript(12)
    page.set_viewport_size(viewport)
    page.emulate_media(reduced_motion="reduce" if surface == "reduced" else "no-preference")
    page.add_init_script("localStorage.setItem('omnigent:always-steer', 'true')")
    if surface == "side":
        child.update_session(
            labels={
                "omnigent.side_chat": "1",
                "omnigent.side_chat.source_id": parent.session_id,
            }
        )
        peer = message_item("peer", "user", "Open the side chat", response_id="peer-turn")
        peer["communication"] = {
            "kind": "peer",
            "message_id": "peer",
            "delivery_state": "confirmed",
            "source_conversation_id": parent.session_id,
            "destination_conversation_id": child.session_id,
        }
        parent.set_items([peer])
    page.goto(parent.url)
    if surface == "side":
        page.get_by_test_id("peer-message").get_by_role("link", name="Chat B", exact=True).click()
    scope = page.locator(f'[data-dock-view="conversation:{chat.session_id}"]')
    composer = scope.get_by_label("Message the agent", exact=True)
    expect(composer).to_be_visible(timeout=15_000)
    chat.wait_for_stream()
    scroller = scope.locator(".transcript-hide-native-scrollbar")
    assert record_tail_geometry(page, scope=scope, scroll_to_bottom=False)["settled"]
    samples = {}
    for phase in ("tail", "reader"):
        chat.event_ack = {"queued": True, "pending_id": f"pending-{phase}"}
        prompt = f"Check motion from the {phase}."
        composer.fill(prompt)
        if phase == "reader":
            scroller.evaluate("el => el.scrollTop -= 320")
            expect(scope.get_by_role("button", name="Jump to latest")).to_be_visible()
        trace = _record(scroller)
        with page.expect_response(f"{chat.base_url}/v1/sessions/{chat.session_id}/events"):
            scope.get_by_role("button", name="Send", exact=True).click()
        expect(scope.get_by_role("log").get_by_text(prompt, exact=True)).to_have_count(1)
        samples[phase] = _finish(trace, output_path, phase)

    tail = samples["tail"]
    assert tail[-1]["end"] - tail[-1]["top"] <= 1
    reader = samples["reader"]
    assert reader[-1]["end"] > reader[0]["end"]
    assert all(abs(f["top"] - reader[0]["top"]) <= 2 for f in reader), reader
    _assert_approach(tail, reduced=surface == "reduced")


@pytest.mark.parametrize("viewport", VIEWPORTS)
@pytest.mark.parametrize("reduced", [False, True], ids=["smooth", "reduced"])
def test_far_edges_and_nearby_latest(
    page: Page,
    chat_session_contract: ChatSessionContract,
    viewport: dict[str, int],
    reduced: bool,
    output_path: str,
) -> None:
    chat = chat_session_contract
    chat.seed_transcript(40)
    page.emulate_media(reduced_motion="reduce" if reduced else "no-preference")
    open_live(page, chat, viewport)
    scroller = page.locator(".transcript-hide-native-scrollbar")
    assert record_tail_geometry(page, scroll_to_bottom=False)["settled"]
    latest = page.get_by_role("button", name="Jump to latest")
    if viewport == DESKTOP:
        scroller.hover(position={"x": 50, "y": 35})
        trace = _record(scroller)
        page.get_by_role("button", name="Jump to the first message").click()
        top = _finish(trace, output_path, "top")
        assert top[-1]["top"] <= 1
    else:
        scroller.evaluate("el => el.scrollTop = 0")
    expect(scroller.locator('[data-message-id="browser-user-0"]')).to_be_in_viewport()
    expect(scroller.locator('[data-message-id="browser-response-39"]')).to_have_count(0)
    trace = _record(scroller)
    if viewport == PHONE:
        latest.tap(timeout=5000)
    else:
        latest.click()
    far = _finish(trace, output_path, "latest")
    scroller.evaluate("el => el.scrollTop -= 110")
    expect(latest).to_be_visible()
    trace = _record(scroller)
    latest.press("Enter", timeout=5000)
    near = _finish(trace, output_path, "nearby")
    for frames in (near, far):
        assert frames[-1]["end"] - frames[-1]["top"] <= 1
        _assert_approach(frames, reduced=reduced)
    if viewport == DESKTOP:
        _assert_approach(top, reduced=reduced)


@pytest.mark.parametrize("viewport", VIEWPORTS)
def test_real_input_interrupts_jump_to_latest(
    page: Page,
    chat_session_contract: ChatSessionContract,
    viewport: dict[str, int],
    output_path: str,
) -> None:
    chat = chat_session_contract
    chat.seed_transcript(10)
    page.clock.install()
    open_live(page, chat, viewport)
    scroller = page.locator(".transcript-hide-native-scrollbar")
    assert record_tail_geometry(page, scroll_to_bottom=False)["settled"]
    scroller.evaluate("el => el.scrollTop -= 150")
    scroller.hover()
    # Freeze mid-jump so a busy test host cannot dispatch the gesture after the last frame.
    page.clock.pause_at(page.evaluate("Date.now() + 1000"))
    trace = _record(scroller)
    page.get_by_role("button", name="Jump to latest").press("Enter")
    page.clock.run_for(64)
    if viewport == PHONE:
        scroll_with_native_touch(page)
    else:
        page.mouse.wheel(0, -180)
        expect(page.get_by_role("button", name="Jump to latest")).to_be_visible()
    page.clock.resume()
    frames = _finish(trace, output_path, "interrupt")
    highest = max(f["top"] for f in frames)
    assert frames[0]["top"] < highest < frames[0]["end"], frames
    assert frames[-1]["top"] < frames[0]["top"]
    interrupted = next(i for i, f in enumerate(frames) if f["top"] == highest)
    assert all(a["top"] >= b["top"] for a, b in pairwise(frames[interrupted:])), frames


@pytest.mark.parametrize("action", ["turn", "quote", "link", "search"])
def test_reveal_virtual_message(
    page: Page,
    chat_session_contract: ChatSessionContract,
    output_path: str,
    action: str,
) -> None:
    chat = chat_session_contract
    text = "Find this needle."
    items = transcript_items(42)
    target_id = "browser-user-8" if action == "turn" else "browser-response-8"
    source = next(item for item in items if item["id"] == "browser-assistant-8")
    source["content"][0]["text"] = text
    if action == "quote":
        items.insert(0, message_item("reply", "user", f"> {text}\n\nExplain.", response_id="q"))
    if action == "link":
        # Use a routed source chip. A plain /m/ URL opens a fresh document.
        link = f"[Go to source](</c/{chat.session_id}?message={target_id}&quote=1>)"
        items.insert(0, message_item("link", "user", link, response_id="l"))
    if action == "search":
        hit = {
            "session_id": chat.session_id,
            "title": "Fixture",
            "item_id": source["id"],
            "role": "assistant",
            "created_at": 1,
            "content_hash": "fixture",
            "text": text,
            "text_start": 0,
            "snippet": text,
            "snippet_start": 0,
            "ranges": [{"start": 10, "end": 16}],
            "occurrence_count": 1,
        }
        chat.contract.json(
            "/v1/sessions/search/messages", {"data": [hit], "has_more": False, "next_cursor": None}
        )
    chat.set_items(items)
    open_live(page, chat, DESKTOP)
    scroller = page.locator(".transcript-hide-native-scrollbar")
    target = scroller.locator(f'[data-message-id="{target_id}"]')
    assert record_tail_geometry(page, scroll_to_bottom=False)["settled"]
    expect(target).to_have_count(0)
    trace = _record(scroller, target_id)
    if action == "turn":
        page.locator(f'[data-turn-tick="{target_id}"]').press("Enter")
    elif action == "quote":
        scroller.locator("[data-quote-band]").click()
    elif action == "link":
        scroller.get_by_role("link", name="Go to source").click(timeout=4000)
    else:
        page.keyboard.press("ControlOrMeta+f")
        page.get_by_role("region", name="Chat search").get_by_label("Search chats").fill("needle")
    try:
        expect(target).to_be_in_viewport(timeout=5000)
    finally:
        frames = _finish(trace, output_path, action)
        _capture(page, output_path, action)
    expect(target).to_be_in_viewport(ratio=1)
    _assert_approach(frames)


@pytest.mark.parametrize("viewport", VIEWPORTS)
def test_open_and_restore_land_without_easing(
    page: Page,
    chat_session_contract: ChatSessionContract,
    viewport: dict[str, int],
    output_path: str,
) -> None:
    chat = chat_session_contract
    chat.seed_transcript(7)
    page.emulate_media(reduced_motion="no-preference")
    page.add_init_script("""{
        const samples = window.openFrames = [];
        function sample() {
            const el = document.querySelector(".transcript-hide-native-scrollbar");
            if (el && el.clientHeight && el.scrollHeight > el.clientHeight)
                samples.push([el.scrollTop, el.scrollHeight - el.clientHeight]);
            if (samples.length < 60) requestAnimationFrame(sample);
        }
        requestAnimationFrame(sample);
    }""")
    open_live(page, chat, viewport)
    scroller = page.locator(".transcript-hide-native-scrollbar")
    assert record_tail_geometry(page, scroll_to_bottom=False)["settled"]
    opened = page.evaluate("openFrames")
    reading = scroller.evaluate("el => { el.scrollTop -= 240; return el.scrollTop; }")
    expect(page.get_by_role("button", name="Jump to latest")).to_be_visible()
    page.reload()
    chat.wait_for_stream()
    expect(scroller).to_be_visible()
    page.wait_for_function("openFrames.length >= 25")
    restored = page.evaluate("openFrames")
    _evidence(output_path, "open-restore", {"opened": opened, "restored": restored})
    assert restored[-1][0] == pytest.approx(reading, abs=2)
    for frames in (opened, restored):
        # The initial bottom pin may precede the reader snapshot and final row measurement.
        final_top, end = frames[-1]
        for top, extent in frames:
            if extent == end and top > 0 and end - top > 8:
                assert top == pytest.approx(final_top, abs=2), frames
