# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Read backwards through short turns and completed, folded tool turns."""

from itertools import pairwise
from urllib.parse import parse_qs, urlparse

import pytest
from playwright.sync_api import Page, Request

from tests.browser_ui.chat._geometry_helpers import DESKTOP, PHONE, box, open_live
from tests.browser_ui.chat.session_contract import ChatSessionContract, list_payload, message_item
from tests.browser_ui.chat.test_iteration6 import _evidence


def _history(chat: ChatSessionContract, folded: bool) -> list[dict]:
    items = []
    for turn in range(600):
        response = f"answer-{turn}"
        items.append(message_item(f"user-{turn}", "user", f"Check {turn}", response_id=response))
        if folded and turn < 590:
            for step in range(20):
                call = f"call-{turn}-{step}"
                items.extend(
                    [
                        {
                            "id": call,
                            "type": "function_call",
                            "call_id": call,
                            "name": "inspect",
                            "arguments": "{}",
                            "status": "completed",
                            "response_id": response,
                        },
                        {
                            "id": f"{call}-out",
                            "type": "function_call_output",
                            "call_id": call,
                            "output": "OK",
                            "response_id": response,
                        },
                    ]
                )
        items.append(
            {
                **message_item(f"final-{turn}", "assistant", f"Done {turn}", response_id=response),
                "phase": "final_answer",
            }
        )
    for index, item in enumerate(items):
        item["position"] = index
    chat.set_items(list(reversed(items)))
    positions = {item["id"]: item["position"] for item in items}
    reads = []

    def read(request: Request) -> dict:
        params = parse_qs(urlparse(request.url).query)
        assert params.get("order") == ["desc"]
        end = positions[params["after"][0]] if "after" in params else len(items)
        limit = int(params["limit"][0])
        first = max(0, end - limit)
        if limit > 1:
            new_rows = [
                item["id"] if item.get("role") == "user" else item["response_id"]
                for item in items[first:end]
                if item.get("role") in ("user", "assistant")
            ]
            reads.append({"first": first, "end": end, "count": end - first, "new_rows": new_rows})
        return {**list_payload(list(reversed(items[first:end]))), "has_more": first > 0}

    chat.contract.json(f"/v1/sessions/{chat.session_id}/items", read)
    return reads


# Leave input and rendering on the browser event loop while a mocked response is in flight.
_PROBE = """(() => {
    localStorage.setItem("omnigent:list-density", "compact");
    const fetch = window.fetch.bind(window);
    const trace = window.paging = {
        reads: [], frames: [], sizes: {}, phase: "open", lastInput: null
    };
    window.fetch = async (...args) => {
        const url = new URL(args[0].url || args[0], location.href);
        if (!url.pathname.endsWith("/items") || !url.searchParams.has("after"))
            return fetch(...args);
        const el = document.querySelector(".transcript-hide-native-scrollbar");
        const entry = {ms: performance.now(), phase: trace.phase,
            cursor: url.searchParams.get("after"),
            top: el?.scrollTop, height: el?.clientHeight, lastInput: trace.lastInput};
        trace.reads.push(entry);
        const delay = new Promise(r => setTimeout(r, LATENCY));
        const [response] = await Promise.all([fetch(...args), delay]);
        entry.ready = performance.now();
        return response;
    };
    for (const type of ["wheel", "touchmove"])
        addEventListener(type, () => { trace.lastInput = performance.now(); }, {passive: true});
    trace.start = el => {
        const sample = () => {
            const rect = el.getBoundingClientRect();
            const visible = [...el.querySelectorAll("[data-message-id]")].flatMap(row => {
                const r = row.getBoundingClientRect();
                trace.sizes[row.dataset.messageId] =
                    row.closest("[data-bubble-key]")?.getBoundingClientRect().height ?? r.height;
                return r.bottom > rect.top && r.top < rect.bottom && r.height > 0 ?
                    [[row.dataset.messageId, Math.round(r.top - rect.top)]] : [];
            });
            trace.frames.push({ms: performance.now(), phase: trace.phase, visible,
                top: el.scrollTop, extent: el.scrollHeight, height: el.clientHeight});
            if (trace.phase !== "done") requestAnimationFrame(sample);
        };
        sample();
    };
})()"""


@pytest.mark.only_browser("chromium")
@pytest.mark.parametrize(
    "phone,folded,latency",
    [
        pytest.param(
            phone,
            folded,
            latency,
            id=f"{device}-{shape}-{latency}ms",
            marks=pytest.mark.browser_context_args(has_touch=phone, is_mobile=phone),
        )
        for phone, device in [(False, "wheel"), (True, "touch")]
        for folded, shape in [(False, "short"), (True, "folded")]
        for latency in ([180, 1000] if phone and folded else [180])
    ],
)
def test_read_back_through_history(
    page: Page,
    chat_session_contract: ChatSessionContract,
    folded: bool,
    phone: bool,
    output_path: str,
    latency: int,
) -> None:
    chat = chat_session_contract
    reads = _history(chat, folded)
    page.add_init_script(_PROBE.replace("LATENCY", str(latency)))
    open_live(page, chat, PHONE if phone else DESKTOP)
    pane = page.locator(".transcript-hide-native-scrollbar")
    page.wait_for_timeout(800)
    # Start within one screen of the loaded boundary. Positioning alone must not request history.
    pane.evaluate("el => el.scrollTop = Math.min(el.scrollTop, el.clientHeight * .95)")
    page.wait_for_timeout(350)
    cold_rows = {row for read in reads for row in read["new_rows"]}
    cold_reads = len(reads)
    pane.evaluate("el => paging.start(el)")
    rect = box(pane)
    x, y = rect["x"] + rect["width"] * 0.52, rect["y"] + rect["height"] * 0.18
    page.mouse.move(x, y)
    device = page.context.new_cdp_session(page) if phone else None
    page.evaluate("paging.phase = 'moving'")
    for _ in range(8):
        if device:
            point = {"x": x, "y": y, "id": 1}
            device.send("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [point]})
        for step in range(1, 9):
            delta = rect["height"] * 0.075
            if device:
                device.send(
                    "Input.dispatchTouchEvent",
                    {
                        "type": "touchMove",
                        "touchPoints": [{**point, "y": y + step * delta}],
                    },
                )
            else:
                page.mouse.wheel(0, -delta)
            page.wait_for_timeout(23)
        if device:
            # Release without flinging so the no-input interval has a stationary reader.
            page.wait_for_timeout(45)
            device.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
    page.evaluate("paging.phase = 'stopped'")
    page.wait_for_timeout(max(1200, latency * 3))
    if device:
        device.detach()
    trace = page.evaluate("""() => {
        paging.phase = 'done';
        return {frames: paging.frames, reads: paging.reads, sizes: paging.sizes,
            script: document.querySelector('script[type="module"][src]').getAttribute("src")};
    }""")
    frames = trace["frames"]
    moving = [f for f in frames if f["phase"] == "moving"]
    stopped = [f for f in frames if f["phase"] == "stopped"]
    requests = [r for r in trace["reads"] if r["phase"] == "moving"]
    start = frames[0]
    height = start["height"]
    start_ids = [int(key.split("-")[-1]) for key, _ in start["visible"]]
    advances = [f for f in moving if any(key not in cold_rows for key, _ in f["visible"])]
    for read in reads:
        rows = read.pop("new_rows")
        observed = [trace["sizes"][key] for key in rows if key in trace["sizes"]]
        read.update(
            rows_added=len(rows),
            rows_measured=len(observed),
            measured_screenfuls=sum(observed) / height,
        )
    idle = [f for f in stopped if f["ms"] > stopped[0]["ms"] + 200]
    anchor = dict(idle[0]["visible"])
    anchor_shift = max(
        (abs(anchor[key] - y) for f in idle for key, y in f["visible"] if key in anchor), default=0
    )
    last_anchor = set(anchor).intersection(dict(idle[-1]["visible"]))
    input_requests = reads[cold_reads:]
    measured = sum(r["measured_screenfuls"] for r in input_requests)
    summary = {
        "viewport": page.viewport_size,
        "height": height,
        "latency_ms": latency,
        "movement_ms": stopped[0]["ms"] - moving[0]["ms"],
        "measured_screenfuls_per_read": measured / max(1, len(input_requests)),
        "initial_top": start["top"],
        "initial_visible": start_ids,
        "requests_during_movement": len(requests),
        "requests_after_stop": sum(r["phase"] == "stopped" for r in trace["reads"]),
        "first_request_top_px": requests[0]["top"] if requests else None,
        "first_request_ms": requests[0]["ms"] - moving[0]["ms"] if requests else None,
        "first_older_visible_ms": advances[0]["ms"] - moving[0]["ms"] if advances else None,
        "screenfuls_added": (idle[-1]["extent"] - start["extent"]) / height,
        "screenfuls_traversed": (
            (idle[-1]["extent"] - idle[-1]["top"]) - (start["extent"] - start["top"])
        )
        / height,
        "boundary_wait_ms": sum(b["ms"] - a["ms"] for a, b in pairwise(moving) if a["top"] <= 1),
        "idle_anchor_shift_px": anchor_shift,
    }
    _evidence(output_path, "history-paging", {**trace, "ranges": reads, "summary": summary})
    assert all(a["first"] == b["end"] for a, b in pairwise(reads)), reads
    for frame in frames:
        order = [
            2 * int(key.split("-")[-1]) + key.startswith("answer-") for key, _ in frame["visible"]
        ]
        assert order and all(b == a + 1 for a, b in pairwise(order)), frame
    assert requests and requests[0]["top"] > 0, summary
    assert summary["screenfuls_traversed"] >= 2, summary
    assert advances and summary["boundary_wait_ms"] < latency, summary
    assert summary["requests_after_stop"] == 0, summary
    assert last_anchor and anchor_shift <= 2, summary
