# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Show whether a sent message is on the shelf, waiting for the agent, or read."""

from __future__ import annotations

import re
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit
from uuid import uuid4

import pytest
from playwright.sync_api import Page, Route, expect

from tests.browser_ui.chat._geometry_helpers import box, right_inset
from tests.browser_ui.chat.session_contract import ChatSessionContract, message_item

_VIEWPORTS = pytest.mark.parametrize(
    "width",
    [
        pytest.param(1280, id="desktop"),
        pytest.param(
            390,
            marks=pytest.mark.browser_context_args(has_touch=True, is_mobile=True),
            id="phone",
        ),
    ],
)
_ON_SHELF = "After this turn"
_WAITING = "Waiting for the agent to read this"
_TURN = "resp_claude_running"


def _response(kind: str, response_id: str) -> dict[str, Any]:
    status = {"response.in_progress": "in_progress", "response.completed": "completed"}[kind]
    return {
        "event": kind,
        "data": {"type": kind, "response": {"id": response_id, "status": status, "output": []}},
    }


def _read(message: dict[str, Any], item_id: str, pending_id: str) -> dict[str, Any]:
    """The receipt the server sends once the agent's own record contains the message."""
    return {
        "event": "session.input.consumed",
        "data": {
            "type": "session.input.consumed",
            "data": {
                "item_id": item_id,
                "type": "message",
                "cleared_pending_id": pending_id,
                "data": {
                    "role": "user",
                    "user_authored": True,
                    "input_stable_id": message["stable_id"],
                    "content": message["content"],
                },
            },
        },
    }


@_VIEWPORTS
def test_claude_followup_stays_waiting_until_claude_reads_it(
    page: Page, chat_session_contract: ChatSessionContract, width: int
) -> None:
    chat = chat_session_contract
    chat.update_session(labels={"triune.wrapper": "claude-code-native-ui"})
    chat.event_ack = {"queued": True, "pending_id": "pending-followup"}
    chat.emit_busy(_TURN)
    page.set_viewport_size({"width": width, "height": 844})
    page.add_init_script("localStorage.setItem('triune:always-steer', 'true')")
    page.goto(chat.url)
    chat.wait_for_stream()
    text = "Also check the header"
    composer = page.get_by_label("Message the agent")
    composer.fill(text)
    with page.expect_response(chat.base_url + f"/v1/sessions/{chat.session_id}/events"):
        page.get_by_role("button", name="Send", exact=True).click()
    waiting = page.get_by_test_id("awaiting-agent-messages")
    expect(waiting).to_contain_text(text)

    # Typing into Claude's terminal is a half-second turn of its own on the runner.
    # Recorded from Claude Code 2.1.358: it starts 40 ms after the send and says
    # nothing about when Claude reads the message.
    chat.emit(_response("response.in_progress", "resp_typed_into_terminal"))
    chat.emit(_response("response.completed", "resp_typed_into_terminal"))
    chat.emit_busy(_TURN)
    expect(waiting.get_by_role("status")).to_have_text(_WAITING)

    message = chat.event_posts[0]["body"]["data"]
    chat.emit(_read(message, "claude-record", "pending-followup"))
    expect(page.locator('[data-message-id="claude-record"]')).to_contain_text(text)
    expect(waiting).to_have_count(0)
    expect(page.get_by_text(text, exact=True)).to_have_count(1)
    assert len(chat.event_posts) == 1


class _Shelf:
    """A chat with one agent, whose record becomes the chat's history."""

    def __init__(self, chat: ChatSessionContract) -> None:
        self.chat = chat
        self.history: list[dict[str, Any]] = []

    def _record(self, message: dict[str, Any], item_id: str, pending_id: str) -> None:
        text = message["content"][0]["text"]
        self.history.append(
            {
                **message_item(item_id, "user", text, response_id=_TURN),
                "position": len(self.history),
                "settled_input_id": message["stable_id"],
            }
        )
        self.chat.set_items(self.history)
        self.chat.emit(_read(message, item_id, pending_id))


class _BrowserShelf(_Shelf):
    """The browser holds the messages and posts each one when it leaves the shelf."""

    def __init__(self, chat: ChatSessionContract) -> None:
        super().__init__(chat)
        self.waiting: list[dict[str, Any]] = []
        chat.update_session(
            labels={"triune.wrapper": "claude-code-native-ui"}, pending_inputs=self.waiting
        )

    @contextmanager
    def _posts_next(self, page: Page, *, mid_turn: bool) -> Iterator[None]:
        self.chat.event_ack = {"queued": True, "pending_id": f"pending-{uuid4().hex}"}
        with page.expect_response(f"**/v1/sessions/{self.chat.session_id}/events"):
            yield
        message = self.chat.event_posts[-1]["body"]["data"]
        self.waiting.append(
            {
                "pending_id": self.chat.event_ack["pending_id"],
                "item_id": message["stable_id"],
                "sent_mid_turn": mid_turn,
                "content": message["content"],
            }
        )

    def send_first(self, page: Page) -> None:
        with self._posts_next(page, mid_turn=True):
            page.get_by_role("button", name="Send queued message now", exact=True).first.click()

    def end_turn(self, page: Page) -> None:
        with self._posts_next(page, mid_turn=False):
            self.chat.emit_idle(_TURN)

    def read(self, item_id: str) -> None:
        """Move the waiting message into the conversation, as its agent recorded it."""
        row = self.waiting.pop()
        message = {"stable_id": row["item_id"], "content": row["content"]}
        self._record(message, item_id, row["pending_id"])


class _ServerShelf(_Shelf):
    """The server holds the messages, and lists the ones it already sent as dispatching."""

    def __init__(self, chat: ChatSessionContract) -> None:
        super().__init__(chat)
        self.rows: list[dict[str, Any]] = []
        self.path = f"/v1/sessions/{chat.session_id}/queued-messages"
        chat.contract.json(
            f"/v1/sessions/{chat.session_id}/startup-input-receipts",
            lambda _: {"data": [], "has_more": False},
        )
        chat.server_info["durable_message_queue"] = True
        chat.update_session(queue_binding="original-workspace")
        chat.contract.route(
            re.compile(re.escape(chat.base_url + self.path) + r"(/.*)?(\?.*)?$"), self._handle
        )

    def _handle(self, route: Route) -> None:
        request = route.request
        if request.method == "POST":
            tail = urlsplit(request.url).path.removeprefix(self.path)
            if tail:
                self._send(tail.removeprefix("/").removesuffix("/send"))
            else:
                assert request.headers["x-triune-expected-queue-binding"] == "original-workspace"
                body = request.post_data_json
                self.rows.append(
                    {
                        **body,
                        "serverState": "accepted",
                        "deliveryError": None,
                        "requiresRetry": False,
                        "dispatching": False,
                        "pendingId": f"pending-{body['stableId']}",
                    }
                )
        route.fulfill(json={"data": self.rows, "recovered": []})

    def _send(self, queue_id: str) -> None:
        [row] = [row for row in self.rows if row["queueId"] == queue_id]
        row["dispatching"] = True

    def _changed(self) -> None:
        self.chat.emit(
            {
                "event": "session.startup_inputs.changed",
                "data": {
                    "type": "session.startup_inputs.changed",
                    "conversation_id": self.chat.session_id,
                },
            }
        )

    def send_first(self, page: Page) -> None:
        with page.expect_response("**/queued-messages/*/send"):
            page.get_by_role("button", name="Send queued message now", exact=True).first.click()
        self._changed()

    def end_turn(self, page: Page) -> None:
        self._send(self.rows[0]["queueId"])
        self.chat.emit_idle(_TURN)
        self._changed()

    def read(self, item_id: str) -> None:
        """Move the waiting message into the conversation, as its agent recorded it."""
        [row] = [row for row in self.rows if row["dispatching"]]
        self.rows.remove(row)
        self._record(row["event"]["data"], item_id, row["pendingId"])
        self._changed()


@_VIEWPORTS
@pytest.mark.parametrize("make_shelf", [_BrowserShelf, _ServerShelf], ids=["browser", "server"])
def test_shelf_waiting_and_read_are_three_places(
    page: Page,
    chat_session_contract: ChatSessionContract,
    width: int,
    output_path: str,
    make_shelf: type[_BrowserShelf] | type[_ServerShelf],
) -> None:
    chat = chat_session_contract
    shelf = make_shelf(chat)
    chat.emit_busy(_TURN)
    page.set_viewport_size({"width": width, "height": 844})
    page.goto(chat.url)
    chat.wait_for_stream()
    texts = ["Also check the header", "Then check the footer"]
    composer = page.get_by_label("Message the agent")
    for text in texts:
        composer.fill(text)
        page.get_by_role("button", name="Send", exact=True).click()
        expect(page.get_by_test_id("composer-queued-strip")).to_contain_text(text)
        expect(composer).to_have_value("")
    if width < 768:
        strip = page.get_by_test_id("composer-queued-strip")
        actions = strip.get_by_role("button")
        slot = strip.locator("xpath=ancestor::div[contains(@class, 'composer-shelf-presence')]")
        for density, target, height in (("comfortable", 44, 102), ("compact", 24, 56)):
            page.locator("html").evaluate("(el, value) => el.dataset.listDensity = value", density)
            expect(slot).to_have_css("height", f"{height}px")
            for action in actions.all():
                expect(action).to_have_css("height", f"{target}px")
                expect(action).to_have_css("width", f"{target}px")
            # Measure in one frame while the composer settles after the density change.
            bounds, first, last = (
                slot.or_(actions.first)
                .or_(actions.last)
                .evaluate_all("nodes => nodes.map(node => node.getBoundingClientRect().toJSON())")
            )
            inset = 5 if density == "comfortable" else 3
            assert first["x"] - bounds["x"] == right_inset(bounds, last) == inset
            assert first["y"] - bounds["y"] == inset
            assert bounds["y"] + bounds["height"] - last["y"] - last["height"] == inset
    Path(output_path).mkdir(parents=True, exist_ok=True)

    def expect_places(name: str, *places: str) -> None:
        """Expect one place for each message, also where the chat is opened just now."""
        other = page.context.new_page()
        other.goto(chat.url)
        for tab in (page, other):
            strip = tab.get_by_test_id("composer-queued-strip")
            mark = tab.get_by_test_id("message-awaiting-agent")
            marked = tab.locator('[data-role="user"]').filter(has=mark)
            for text, place in zip(texts, places, strict=True):
                for container, here in ((strip, "shelf"), (marked, "waiting")):
                    expect(container.get_by_text(text, exact=True)).to_have_count(
                        1 if place == here else 0
                    )
                expect(tab.get_by_text(text, exact=True)).to_have_count(1)
            if "waiting" in places:
                body = box(marked.locator('[data-slot="message-content"]'))
                assert body["y"] + body["height"] <= box(mark)["y"]
            for container, label, here in (
                (strip, _ON_SHELF, "shelf"),
                (tab.get_by_role("main"), _WAITING, "waiting"),
            ):
                expect(container.get_by_text(label, exact=True)).to_have_count(
                    1 if here in places else 0
                )
        other.close()
        page.screenshot(path=Path(output_path) / f"{name}.png")

    expect_places("1-on-the-shelf", "shelf", "shelf")
    shelf.send_first(page)
    expect_places("2-sent-and-waiting", "waiting", "shelf")
    page.reload()
    chat.wait_for_stream()
    expect_places("3-after-reload", "waiting", "shelf")
    shelf.read("record-1")
    expect_places("4-first-read", "read", "shelf")
    shelf.end_turn(page)
    expect_places("5-released-after-the-turn", "read", "waiting")
    shelf.read("record-2")
    expect_places("6-both-read", "read", "read")
    assert len(chat.event_posts) == (2 if make_shelf is _BrowserShelf else 0)
