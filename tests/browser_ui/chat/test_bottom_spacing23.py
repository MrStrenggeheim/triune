# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Bottom geometry across accepted input, reload, receipt and completion."""

from __future__ import annotations

import json
import os
from itertools import pairwise
from pathlib import Path

import pytest
from playwright.sync_api import Locator, Page, expect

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


def record_tail_geometry(
    page: Page, *, scroll_to_bottom: bool = True, scope: Locator | None = None
) -> dict:
    return (scope or page.locator("body")).evaluate(
        """async (root, scrollToBottom) => {
          const log = [...root.querySelectorAll('[role="log"]')]
            .find(node => node.getBoundingClientRect().height > 0);
          const scroller = log.firstElementChild;
          if (scrollToBottom) scroller.scrollTop = scroller.scrollHeight;
          const ledger = [];
          const deadline = performance.now() + 2000;
          let previous = '', stable = 0, settled = false, frame = 0;
          while (performance.now() < deadline) {
            await new Promise(requestAnimationFrame);
            frame++;
            const dimensions = [scroller.scrollHeight, scroller.clientHeight, scroller.scrollTop];
            const key = JSON.stringify(dimensions);
            const distance = dimensions[0] - dimensions[1] - dimensions[2];
            stable = key === previous ? stable + 1 : 0;
            if (key !== previous) ledger.push({frame,dimensions,distance});
            previous = key;
            if (stable >= 6 && distance <= 2) { settled = true; break; }
          }
          const content = scroller.firstElementChild;
          const selector = '[data-testid="message-bubble"], [data-testid="working-indicator"]';
          const items = [...content.querySelectorAll(selector)]
            .filter(node => node.getBoundingClientRect().height > 0);
          const last = items.at(-1);
          if (!last) throw new Error('No displayed transcript item');
          const rect = node => { if (!node) return null; const r = node.getBoundingClientRect();
            return {top:r.top,bottom:r.bottom,height:r.height}; };
          const item = rect(last), body = rect(content), viewport = rect(scroller);
          const padding = parseFloat(getComputedStyle(content).paddingBottom);
          const composer = document.querySelector('.chat-composer-form');
          const shelf = document.querySelector('[data-testid="composer-attention-shelf"]');
          const tail = content.lastElementChild;
          return {item,body,viewport,padding,composer:rect(composer),shelf:rect(shelf),
            working:rect(content.querySelector('[data-testid="working-indicator"]')),
            settled,frame,ledger,
            contentExcess:body.bottom-padding-item.bottom,
            viewportGap:viewport.bottom-item.bottom,
            scrollRange:scroller.scrollHeight-scroller.clientHeight,
            distanceToBottom:scroller.scrollHeight-scroller.clientHeight-scroller.scrollTop,
            tail:{tag:tail.tagName,testid:tail.dataset.testid??null,
              display:getComputedStyle(tail).display,height:tail.getBoundingClientRect().height}};
        }""",
        scroll_to_bottom,
    )


@pytest.mark.parametrize(
    "width,density,theme", [(1440, "comfortable", "light"), (390, "compact", "dark")]
)
@pytest.mark.parametrize("history_turns", [0, 10], ids=["short", "long"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b91f9c9ee6c586"
)
def test_tail_spacing_survives_pending_reload_and_completion(
    page: Page,
    chat_session_contract: ChatSessionContract,
    output_path: str,
    width: int,
    density: str,
    theme: str,
    history_turns: int,
) -> None:
    chat = chat_session_contract
    chat.harness = "codex-native"
    chat.contract.json(f"/v1/sessions/{chat.session_id}/codex_goal", {"goal": None})
    todos = [{"content": "Inspect spacing", "status": "in_progress", "activeForm": "Inspecting"}]
    chat.update_session(labels={"omnigent.wrapper": "codex-native-ui"}, todos=todos)
    original = message_item("spacing-original", "user", "Inspect spacing", response_id="initial")
    history = transcript_items(history_turns)
    chat.set_items([original, *history])
    page.set_viewport_size({"width": width, "height": 1000})
    page.emulate_media(reduced_motion="reduce", color_scheme=theme)
    page.add_init_script(
        "localStorage.setItem('triune:chat-scroll', 'follow');"
        "localStorage.setItem('omnigent:always-steer', 'true');"
        f"localStorage.setItem('omnigent:list-density', {json.dumps(density)});"
        f"localStorage.setItem('web-theme', {json.dumps(theme)});"
    )
    artifacts = Path(output_path)
    artifacts.mkdir(parents=True, exist_ok=True)
    measurements = {}

    def capture(phase: str, *, scroll: bool = True) -> None:
        measurements[phase] = record_tail_geometry(page, scroll_to_bottom=scroll)
        (artifacts / "tail-geometry.json").write_text(json.dumps(measurements, indent=2) + "\n")

    page.goto(chat.url)
    composer = page.get_by_label("Message the agent")
    expect(composer).to_be_visible(timeout=30_000)
    chat.wait_for_stream()
    expect(page.locator('[data-message-id="spacing-original"]')).to_be_visible()
    capture("initial")
    chat.emit_busy("spacing-turn")
    expect(page.get_by_test_id("working-indicator")).to_be_visible()
    capture("working", scroll=False)
    chat.emit(
        {
            "event": "response.output_text.delta",
            "data": {
                "message_id": "spacing-preview",
                "index": 0,
                "delta": "Progress paragraph.\n\n" * 20,
            },
        }
    )
    expect(page.locator('[data-search-item-id="live:spacing-preview"]')).to_have_count(1)
    capture("working-stream", scroll=False)
    actions = page.get_by_test_id("header-conversation-actions")
    actions.click()
    page.get_by_role("menuitem", name="Hide activity shelf", exact=True).click()
    expect(page.get_by_test_id("composer-attention-shelf")).to_be_hidden()
    capture("working-shelf-hidden", scroll=False)
    actions.click()
    page.get_by_role("menuitem", name="Show activity shelf", exact=True).click()
    expect(page.get_by_test_id("composer-attention-shelf")).to_be_visible()
    capture("working-shelf-shown", scroll=False)
    composer.fill("\n".join(f"Working draft {index}" for index in range(10)))
    capture("working-composer-resized", scroll=False)
    if history_turns:
        scroller = page.locator(".transcript-hide-native-scrollbar")
        top = scroller.evaluate("el => { el.scrollTop -= 400; return el.scrollTop; }")
        shelf = page.get_by_test_id("composer-attention-shelf")
        for label in ("Hide", "Show"):
            actions.click()
            page.get_by_role("menuitem", name=f"{label} activity shelf", exact=True).click()
            expect(shelf).to_be_visible(visible=label == "Show")
            composer.fill("Short draft" if label == "Hide" else "Tall draft\n" * 10)
            scroller.evaluate(
                "async () => { for (let i=0; i<8; i++) await new Promise(requestAnimationFrame) }"
            )
            assert scroller.evaluate("el => el.scrollTop") == pytest.approx(top, abs=2)
    pending = []
    for index in (1, 2):
        text = f"Spacing follow-up {index}"
        pending.append(
            {
                "pending_id": f"spacing-pending-{index}",
                "sent_mid_turn": True,
                "content": [{"type": "input_text", "text": text}],
            }
        )
        chat.event_ack = {"queued": True, "pending_id": f"spacing-pending-{index}"}
        composer.fill(text)
        with page.expect_response(
            lambda response: response.url.endswith(f"/{chat.session_id}/events")
        ):
            page.get_by_role("button", name="Send", exact=True).click()
        expect(page.locator('[data-role="user"]').filter(has_text=text)).to_have_count(1)
        pending[-1]["item_id"] = chat.event_posts[-1]["body"]["data"]["stable_id"]
    capture("pending")
    chat.update_session(pending_inputs=pending)
    page.reload()
    chat.wait_for_stream()
    expect(
        page.locator('[data-role="user"]').filter(has_text="Spacing follow-up 2")
    ).to_have_count(1)
    capture("reload-running")
    consumed = []
    for item in pending:
        saved = message_item(
            item["item_id"],
            "user",
            item["content"][0]["text"],
            response_id="spacing-turn",
        )
        consumed.append(saved)
        chat.emit(
            {
                "event": "session.input.consumed",
                "data": {
                    "type": "session.input.consumed",
                    "data": {
                        "item_id": saved["id"],
                        "type": "message",
                        "cleared_pending_id": item["pending_id"],
                        "data": {
                            "role": "user",
                            "user_authored": True,
                            "content": saved["content"],
                        },
                    },
                },
            }
        )
        expect(page.locator(f'[data-message-id="{saved["id"]}"]')).to_have_count(1)
    chat.update_session(pending_inputs=[])
    chat.set_items([*reversed(consumed), original, *history])
    capture("consumed-working")
    answer = message_item(
        "spacing-answer", "assistant", "Spacing complete.", response_id="spacing-turn"
    )
    chat.emit({"event": "response.output_item.done", "data": {"item": answer}})
    chat.set_items([answer, *reversed(consumed), original, *history])
    chat.emit_idle("spacing-turn")
    expect(page.get_by_test_id("working-indicator")).to_have_count(0)
    capture("complete")
    page.reload()
    chat.wait_for_stream()
    expect(page.locator(f'[data-message-id="{pending[-1]["item_id"]}"]')).to_have_count(1)
    capture("reload-complete")
    composer.fill("\n".join(f"Draft line {index}" for index in range(12)))
    capture("resized-composer", scroll=False)
    page.screenshot(path=str(artifacts / "tail-complete.png"), full_page=True)
    for phase, geometry in measurements.items():
        assert geometry["settled"], (phase, geometry["ledger"])
        if phase.startswith("working"):
            assert geometry["working"] and geometry["working"]["height"] > 0
            assert geometry["working"]["top"] >= geometry["viewport"]["top"]
            for boundary in (geometry["composer"], geometry["shelf"]):
                if boundary and boundary["height"]:
                    assert geometry["working"]["bottom"] <= boundary["top"] + 1, (phase, geometry)
        assert geometry["contentExcess"] == pytest.approx(0, abs=1), (phase, geometry)
        assert geometry["viewportGap"] == pytest.approx(geometry["padding"], abs=2), (
            phase,
            geometry,
        )
        assert geometry["distanceToBottom"] <= 2, (phase, geometry)


@pytest.mark.parametrize(
    "viewport",
    [DESKTOP, pytest.param(PHONE, marks=pytest.mark.browser_context_args(has_touch=True))],
    ids=["desktop", "phone"],
)
@pytest.mark.parametrize("mode", ["follow", "reduced", "stay"])
def test_streaming_follow_motion(
    page: Page,
    chat_session_contract: ChatSessionContract,
    output_path: str,
    viewport: dict[str, int],
    mode: str,
) -> None:
    chat = chat_session_contract
    chat.seed_transcript(8)
    preference = "stay" if mode == "stay" else "follow"
    page.add_init_script(f"localStorage.setItem('triune:chat-scroll', '{preference}')")
    page.emulate_media(reduced_motion="reduce" if mode == "reduced" else "no-preference")
    open_live(page, chat, viewport)
    chat.emit_busy()

    def line(index: int, count: int = 1) -> None:
        chat.emit(
            {
                "event": "response.output_text.delta",
                "data": {
                    "message_id": "motion",
                    "index": index,
                    "delta": (("  \n" if index else "") + f"Line {index}") * count,
                },
            }
        )

    line(0)
    expect(page.locator('[data-search-item-id="live:motion"]')).to_contain_text("Line 0")
    assert record_tail_geometry(page)["settled"]
    scroller = page.locator(".transcript-hide-native-scrollbar")
    scroller.hover()
    scroller.evaluate(
        """el => {
          const frames = window.motionFrames = [];
          const start = performance.now();
          const sample = (event = 'frame') => frames.push({
            ms: Math.round(performance.now() - start), event,
            top: el.scrollTop, end: el.scrollHeight - el.clientHeight
          });
          for (const type of ['wheel', 'touchmove'])
            el.addEventListener(type, () => sample(type), {once: true, passive: true});
          function tick() {
            sample();
            window.motionRequest = requestAnimationFrame(tick);
          }
          tick();
        }"""
    )

    def grow(index: int, count: int = 1) -> None:
        end = page.evaluate("motionFrames.at(-1).end")
        line(index, count)
        page.wait_for_function("end => motionFrames.at(-1).end > end", arg=end, timeout=3000)

    def finish_phase() -> list[dict]:
        # Observe long enough to catch late drift, even when the reader deliberately stays put.
        return page.evaluate(
            """async () => {
              const start = performance.now();
              while (performance.now() - start < 350) await new Promise(requestAnimationFrame);
              return motionFrames.splice(0, motionFrames.length - 1);
            }"""
        )

    grow(1)
    single = finish_phase()
    for index in range(2, 6):
        grow(index)
    burst = finish_phase()
    traces = {"single": single, "burst": burst}
    if mode == "follow":
        # A larger step leaves time for a native gesture before the animation settles.
        grow(6, count=4)
        if viewport == PHONE:
            scroll_with_native_touch(page)
        else:
            page.mouse.wheel(0, -80)
            page.wait_for_function(
                "() => motionFrames.some(f => f.event === 'wheel')", timeout=3000
            )
        grow(7)
        traces["interrupt"] = finish_phase()
    if mode != "reduced":
        jump_button = page.get_by_role("button", name="Jump to latest")
        jump_button.evaluate(
            """el => el.addEventListener('click', () => motionFrames.at(-1).event = 'click')"""
        )
        jump_button.click()
        traces["jump"] = finish_phase()
    page.evaluate("cancelAnimationFrame(motionRequest)")
    artifacts = Path(output_path)
    artifacts.mkdir(parents=True, exist_ok=True)
    (artifacts / "motion.json").write_text(json.dumps(traces) + "\n")

    for frames in (single, burst):
        start, last = frames[0], frames[-1]
        assert last["end"] > start["end"]
        if mode == "stay":
            assert all(f["top"] == start["top"] for f in frames)
            continue
        assert last["top"] == last["end"]
        if mode == "reduced":
            assert all(f["top"] == f["end"] for f in frames)
            continue
        assert all(a["top"] <= b["top"] for a, b in pairwise(frames))
        assert len({f["top"] for f in frames}) >= 5
    if mode == "follow":
        growth = next(f for f in single if f["end"] > single[0]["end"])
        settled = next(f for f in single if f["top"] == single[-1]["end"])
        assert 75 <= settled["ms"] - growth["ms"] <= 275
        targets = [a for a, b in pairwise(burst) if b["end"] > a["end"]]
        assert len(targets) == 4
        assert sum(burst[0]["top"] < f["top"] < f["end"] for f in targets[1:]) >= 2
        # Allow rounded offsets at the tail but no pauses while several pixels remain.
        for frame, later in zip(burst, burst[2:], strict=False):
            if frame["end"] - frame["top"] > 4 and frame["top"] > burst[0]["top"]:
                assert later["top"] > frame["top"]
        interrupt = traces["interrupt"]
        event = next(i for i, f in enumerate(interrupt) if f["event"] != "frame")
        before = interrupt[event - 1]  # The compositor can apply wheel input before dispatch.
        assert interrupt[0]["top"] < before["top"] < before["end"]
        assert interrupt[-1]["top"] < before["top"]
        assert interrupt[-1]["end"] > before["end"]
        assert all(a["top"] >= b["top"] for a, b in pairwise(interrupt[event:]))
    if mode != "reduced":
        jump = traces["jump"]
        click = next(i for i, f in enumerate(jump) if f["event"] == "click")
        assert jump[click]["top"] < jump[click]["end"]
        assert jump[-1]["end"] - jump[-1]["top"] <= 1
        assert len({f["top"] for f in jump[click:]}) >= 3, jump


@pytest.mark.parametrize("follow", [False, True], ids=["stay", "follow"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d1b7da4283a5a7"
)
def test_growing_answer_respects_saved_reading_position(
    page: Page, chat_session_contract: ChatSessionContract, follow: bool
) -> None:
    chat = chat_session_contract
    chat.set_items(transcript_items(20))
    page.add_init_script("localStorage.setItem('omnigent:always-steer', 'true')")
    if not follow:
        page.add_init_script("localStorage.setItem('triune:chat-scroll', 'stay')")
    page.goto(chat.url)
    chat.wait_for_stream()
    log = page.get_by_role("log").first
    scroller = log.locator(":scope > div").first
    expect(scroller).to_be_visible()
    record_tail_geometry(page)
    for index in range(2):
        chat.event_ack = {"queued": True, "pending_id": f"reading-pending-{index}"}
        composer = page.get_by_label("Message the agent")
        text = f"Send at reader position {index}. " + "Wrapped message content. " * 45
        text = text.rstrip()
        composer.fill(text)
        top = scroller.evaluate(
            """(el, away) => {
            el.scrollTop = el.scrollHeight - el.clientHeight - (away ? 100 : 20);
            return el.scrollTop;
        }""",
            bool(index),
        )
        with page.expect_response(
            lambda response: response.url.endswith(f"/{chat.session_id}/events")
        ):
            page.get_by_role("button", name="Send", exact=True).click()
        expect(page.get_by_role("log").get_by_text(text, exact=True)).to_have_count(1)
        scroller.evaluate(
            "async () => { for (let i=0; i<8; i++) await new Promise(requestAnimationFrame) }"
        )
        if index == 0:
            assert scroller.evaluate("e => e.scrollHeight - e.clientHeight - e.scrollTop") <= 2
        else:
            assert scroller.evaluate("e => e.scrollTop") == pytest.approx(top, abs=2)
        # Consume the sent message first so the reply follows it, as in a real turn.
        stable_id = chat.event_posts[-1]["body"]["data"]["stable_id"]
        chat.emit(
            {
                "event": "session.input.consumed",
                "data": {
                    "type": "session.input.consumed",
                    "data": {
                        "item_id": stable_id,
                        "type": "message",
                        "cleared_pending_id": f"reading-pending-{index}",
                        "data": {
                            "role": "user",
                            "user_authored": True,
                            "content": [{"type": "input_text", "text": text}],
                        },
                    },
                },
            }
        )
        expect(page.locator(f'[data-message-id="{stable_id}"]')).to_have_count(1)
        scroller.evaluate(
            "async () => { for (let i=0; i<8; i++) await new Promise(requestAnimationFrame) }"
        )
        top = scroller.evaluate("e => e.scrollTop")
        before = scroller.evaluate("el => el.scrollHeight")
        item = message_item(
            f"growing-{index}",
            "assistant",
            "Reading position.\n\n" * 40,
            response_id=f"growth-{index}",
        )
        chat.emit({"event": "response.output_item.done", "data": {"item": item}})
        page.wait_for_function(
            "([el, before]) => el.scrollHeight > before + 40",
            arg=[scroller.element_handle(), before],
        )
        # Let observers and virtual measurements settle before inspecting the final coordinates.
        scroller.evaluate(
            "async () => { for (let i=0; i<8; i++) await new Promise(requestAnimationFrame) }"
        )
        if follow and index == 0:
            assert scroller.evaluate("e => e.scrollHeight - e.clientHeight - e.scrollTop") <= 2
        else:
            assert scroller.evaluate("e => e.scrollTop") == pytest.approx(top, abs=2)
