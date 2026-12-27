# Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Show and answer incoming composer questions without reloading."""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest
from playwright.sync_api import Locator, Page, Route, WebSocketRoute, expect

from tests.browser_ui.chat._geometry_helpers import assert_same_vertical_center, box, right_inset
from tests.browser_ui.chat.session_contract import ChatSessionContract
from tests.browser_ui.chat.test_color_theme import _surface_paint
from tests.browser_ui.conftest import BrowserContract


def _question(identifier: str, prompt: str) -> dict:
    return {
        "type": "response.elicitation_request",
        "elicitation_id": identifier,
        "params": {
            "mode": "form",
            "message": "Claude needs input",
            "phase": "tool_call",
            "ask_user_question": {
                "questions": [
                    {
                        "id": "design",
                        "question": prompt,
                        "options": [{"label": "A"}, {"label": "B"}],
                    }
                ]
            },
        },
    }


def _visibility(page: Page, hidden: bool) -> None:
    page.evaluate(
        """hidden => {
        for (const [key, value] of Object.entries({
            hidden, visibilityState: hidden ? 'hidden' : 'visible'
        })) {
            if (hidden) Object.defineProperty(document, key, {value, configurable: true});
            else delete document[key];
        }
        document.dispatchEvent(new Event('visibilitychange'));
    }""",
        hidden,
    )


_question_viewports = pytest.mark.parametrize(
    "width",
    [
        pytest.param(1280, id="desktop"),
        pytest.param(
            390, id="phone", marks=pytest.mark.browser_context_args(has_touch=True, is_mobile=True)
        ),
    ],
)


@_question_viewports
@pytest.mark.parametrize("arrival", ["sidebar", "live", "background", "reconnect"])
def test_incoming_shelf_question(
    page: Page,
    browser_contract: BrowserContract,
    chat_session_contract: ChatSessionContract,
    width: int,
    arrival: str,
) -> None:
    chat = chat_session_contract
    connections: list[WebSocketRoute] = []
    watched_ids: list[str] = []

    count = {"id": chat.session_id, "pending_elicitations_count": 1}
    reconnecting = False

    def watch(socket: WebSocketRoute) -> None:
        def on_message(raw: str | bytes) -> None:
            message = json.loads(raw)
            if message.get("type") == "watch":
                connections.append(socket)
                watched_ids.extend(message["session_ids"])
                if reconnecting and chat.session_id in message["session_ids"]:
                    socket.send(json.dumps({"type": "snapshot", "items": [count]}))
                    page.evaluate("window.__replacementSnapshotSent = true")

        socket.on_message(on_message)

    browser_contract.websocket("**/v1/sessions/updates*", watch)
    page.set_viewport_size({"width": width, "height": 844})
    page.goto(chat.url)
    expect(page.get_by_label("Message the agent")).to_be_visible()
    chat.wait_for_stream()
    assert chat.session_id in watched_ids
    shelf = page.get_by_test_id("composer-attention-shelf")
    question = shelf.get_by_role("button", name=re.compile("^Questions:"))
    expect(question).to_have_count(0)

    request = _question("missed-question", "Which design?")
    session = f"/v1/sessions/{chat.session_id}"
    resolves = []

    def resolve(route: Route) -> None:
        resolves.append(route.request.post_data_json)
        chat.update_session(pending_elicitations=[])
        route.fulfill(json={"status": "ok"})

    browser_contract.route(
        browser_contract._matcher(f"{session}/elicitations/missed-question/resolve"), resolve
    )
    live = {"event": request["type"], "data": request}
    if arrival == "background":
        _visibility(page, hidden=True)
    if arrival == "reconnect":
        old = _question("old-question", "Previous design?")
        chat.update_session(pending_elicitations=[old])
        connections[-1].send(json.dumps({"type": "changed", "items": [count]}))
        expect(question).to_be_visible()

    chat.update_session(pending_elicitations=[request])
    if arrival == "live":
        chat.emit(live)
    elif arrival == "background":
        _visibility(page, hidden=False)
    else:
        with page.expect_response(browser_contract._matcher(session), timeout=6000) as recovered:
            if arrival == "reconnect":
                reconnecting = True
                connections[-1].close(code=1012, reason="Fixture server restart")
                page.wait_for_function("window.__replacementSnapshotSent", timeout=4000)
            else:
                connections[-1].send(json.dumps({"type": "changed", "items": [count]}))
        assert recovered.value.json()["pending_elicitations"] == [request]

    expect(question).to_be_visible()
    question.click()
    dialog = page.get_by_role("dialog", name="Questions", exact=True)
    expect(dialog.get_by_text("Which design?", exact=True)).to_be_visible()
    choice = dialog.get_by_role("radio", name=re.compile("^A"))
    choice.check()
    # Replaying the same request must preserve the draft and leave one submission.
    chat.emit(live)
    page.keyboard.press("Escape")
    expect(dialog).to_be_hidden()
    question.click()
    expect(choice).to_be_checked()
    expect(question).to_have_accessible_name("Questions: 1")
    assert not resolves
    dialog.get_by_test_id("ask-user-question-submit").click()
    expect(dialog).to_be_hidden()
    expect(question).to_have_count(0)
    assert resolves == [{"action": "accept", "content": {"design": "A"}}]


def _async_question(item: str, prompt: str) -> dict:
    request = _question(f"elicit_codex_{item}", prompt)
    params = request["params"]
    params.update(
        message="Codex needs input",
        phase="codex_request_user_input",
        policy_name="codex_native_request_user_input",
        codex_method="item/completed",
        codex_request_id=item,
        item_id=item,
        isBlocking=False,
    )
    params["ask_user_question"]["isBlocking"] = False
    params["ask_user_question"]["questions"][0].update(id="question_0", isOther=True)
    return request


@_question_viewports
@pytest.mark.parametrize("loss", ["reconnect", "conflict"])
def test_codex_question_unavailable(
    page: Page,
    browser_contract: BrowserContract,
    chat_session_contract: ChatSessionContract,
    width: int,
    loss: str,
) -> None:
    chat = chat_session_contract
    chat.harness = "codex-native"
    page.set_viewport_size({"width": width, "height": 844})
    first = _async_question("first", "Which design?")
    second = _async_question("second", "Which layout?")
    answered = _async_question("answered", "Which theme?")
    chat.update_session(pending_elicitations=[answered, first, second])
    session = f"/v1/sessions/{chat.session_id}"
    posts = []

    def resolve(route: Route) -> None:
        identifier = route.request.url.split("/")[-2]
        posts.append((identifier, route.request.post_data_json))
        if loss == "conflict" and identifier == first["elicitation_id"]:
            route.fulfill(
                status=409,
                json={
                    "error": {
                        "code": "elicitation_unavailable",
                        "message": "This request is no longer available.",
                    }
                },
            )
        else:
            route.fulfill(json={"status": "ok"})

    browser_contract.route(f"**{session}/elicitations/*/resolve", resolve)
    page.goto(chat.url)
    chat.wait_for_stream()
    shelf = page.get_by_test_id("composer-attention-shelf")
    questions = shelf.get_by_role("button", name=re.compile("^Questions:"))
    expect(questions).to_have_accessible_name("Questions: 3")

    def card(request: dict) -> Locator:
        return page.locator(
            f'[data-testid="approval-card"][data-elicitation-id="{request["elicitation_id"]}"]'
        )

    dialog = page.get_by_role("dialog", name="Questions", exact=True)

    def submit(request: dict) -> None:
        if not dialog.is_visible():
            questions.click()
        target = card(request)
        expect(target).to_be_visible()
        target.get_by_role("radio", name=re.compile("^A")).check()
        target.get_by_test_id("ask-user-question-submit").click()

    chat.update_session(pending_elicitations=[first, second])
    submit(answered)
    expect(card(answered).locator("strong")).to_have_text("Answered")
    expect(card(answered).get_by_text("A", exact=True).first).to_be_visible()
    expect(questions).to_have_accessible_name("Questions: 2")
    if not dialog.is_visible():
        questions.click()
    for index, request in ((2, second), (1, first)):
        dialog.get_by_role("button", name=f"Question batch {index} of 2").click()
        expect(card(request)).to_be_visible()
    page.keyboard.press("Escape")
    expect(dialog).to_be_hidden()

    if loss == "reconnect":
        chat.update_session(pending_elicitations=[])
        # A stale stream recycles on network recovery, fetching the authoritative session.
        with page.expect_response(browser_contract._matcher(session)) as recovered:
            page.clock.set_fixed_time((page.evaluate("Date.now()") + 60_000) / 1000)
            page.evaluate("window.dispatchEvent(new Event('online'))")
            chat.wait_for_stream()
        assert recovered.value.json()["pending_elicitations"] == []
        expect(questions).to_have_count(0)
        expect(card(first).or_(card(second)).locator("strong")).to_have_text(
            ["Expired · unanswered", "Expired · unanswered"]
        )
        lost = [first, second]
        usable = first
    else:
        chat.update_session(pending_elicitations=[second])
        with page.expect_response("**/elicitations/elicit_codex_first/resolve") as rejected:
            submit(first)
        assert rejected.value.status == 409
        expect(questions).to_have_accessible_name("Questions: 1")
        lost = [first]
        usable = second

    for request in lost:
        target = card(request)
        expect(target.locator("strong")).to_have_text("Expired · unanswered")
        prompt = request["params"]["ask_user_question"]["questions"][0]["question"]
        expect(target).to_contain_text(prompt)
        expect(target.get_by_test_id("ask-user-question-form")).to_have_count(0)
        actions = target.get_by_role("button", name=re.compile("Retry|Decline|Submit"))
        expect(actions).to_have_count(0)

    if loss == "reconnect":
        chat.update_session(pending_elicitations=[first])
        chat.emit({"event": first["type"], "data": first})
    expect(questions).to_have_accessible_name("Questions: 1")
    chat.update_session(pending_elicitations=[])
    submit(usable)
    for request in (answered, usable):
        expect(card(request).locator("strong")).to_have_text("Answered")
        expect(card(request).get_by_text("A", exact=True).first).to_be_visible()
    expect(questions).to_have_count(0)
    submitted = [answered, first] if loss == "reconnect" else [answered, first, second]
    assert posts == [
        (request["elicitation_id"], {"action": "accept", "content": {"question_0": "A"}})
        for request in submitted
    ]


@pytest.mark.parametrize("event", ["request", "resolved"])
def test_newer_question_event_beats_stale_resume_snapshot(
    page: Page,
    browser_contract: BrowserContract,
    chat_session_contract: ChatSessionContract,
    event: str,
) -> None:
    chat = chat_session_contract
    request = _question("stale-question", "Which design?")
    pending = event == "resolved"
    chat.update_session(pending_elicitations=[request] if pending else [])
    page.goto(chat.url)
    expect(page.get_by_label("Message the agent")).to_be_visible()
    chat.wait_for_stream()
    shelf = page.get_by_test_id("composer-attention-shelf")
    question = shelf.get_by_role("button", name=re.compile("^Questions:"))
    expect(question).to_have_count(int(pending))
    if pending:
        question.click()
        page.get_by_role("dialog", name="Questions", exact=True).get_by_role(
            "radio", name=re.compile("^A")
        ).check()
        page.keyboard.press("Escape")
    _visibility(page, hidden=True)
    stale = chat.session_snapshot()
    held: list[Route] = []
    session = browser_contract._matcher(f"/v1/sessions/{chat.session_id}")
    page.route(session, lambda route: held.append(route), times=1)
    with page.expect_request(session):
        _visibility(page, hidden=False)
    chat.update_session(pending_elicitations=[] if pending else [request])
    if pending:
        chat.emit(
            {
                "event": "response.elicitation_resolved",
                "data": {"elicitation_id": request["elicitation_id"], "action": "accept"},
            }
        )
    else:
        chat.emit({"event": request["type"], "data": request})
    expect(question).to_have_count(int(not pending))
    with page.expect_response(session) as response:
        held[0].fulfill(json=stale)
    response.value.finished()
    page.evaluate(
        "() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))"
    )
    expect(question).to_have_count(int(not pending))
    if pending:
        # Another device answered the first request. Identical text can start a new batch.
        follow_up = {**request, "elicitation_id": "new-question"}
        chat.update_session(pending_elicitations=[follow_up])
        chat.emit({"event": follow_up["type"], "data": follow_up})
        expect(question).to_have_accessible_name("Questions: 1")
        question.click()
        dialog = page.get_by_role("dialog", name="Questions", exact=True)
        expect(dialog.get_by_text("Which design?", exact=True)).to_be_visible()
        expect(dialog.get_by_role("radio", name=re.compile("^A"))).not_to_be_checked()


@pytest.mark.parametrize(
    "width",
    [
        pytest.param(1440, id="desktop"),
        pytest.param(
            390, id="phone", marks=pytest.mark.browser_context_args(has_touch=True, is_mobile=True)
        ),
    ],
)
def test_shelf_action_alignment_and_answer_focus(
    page: Page, chat_session_contract: ChatSessionContract, output_path: str, width: int
) -> None:
    chat = chat_session_contract
    narrow = width < 768
    page.set_viewport_size({"width": width, "height": 844})
    page.emulate_media(reduced_motion="reduce", color_scheme="dark" if narrow else "light")
    request_params = {
        "mode": "form",
        "phase": "tool_call",
        "policy_name": "native",
        "requestedSchema": {},
    }
    chat.update_session(
        pending_elicitations=[
            {
                "type": "response.elicitation_request",
                "elicitation_id": "approval",
                "params": {**request_params, "message": "Approve the checks"},
            },
            {
                "type": "response.elicitation_request",
                "elicitation_id": "question",
                "params": {
                    **request_params,
                    "message": "Choose checks",
                    "ask_user_question": {
                        "questions": [
                            {
                                "id": "coverage",
                                "question": "Which checks should run?",
                                "options": [{"label": "Focused"}],
                            }
                        ]
                    },
                },
            },
        ]
    )
    page.goto(chat.url)
    shelf = page.get_by_test_id("composer-attention-shelf")
    question = shelf.get_by_role("button", name="Questions: 1", exact=True)
    approval = shelf.get_by_role("button", name="Approvals: 1", exact=True)
    expect(question).to_be_visible()
    expect(approval).to_be_visible()
    row = page.locator("[data-composer-action-row]")
    workspace = row.get_by_test_id("composer-workspace-dir")
    for density in ("comfortable", "compact"):
        page.locator("html").evaluate("(el, density) => el.dataset.listDensity = density", density)
        enlarged = narrow and density == "comfortable"
        control_height = 44 if enlarged else 32 if narrow else 28
        expect(workspace).to_have_css("height", f"{control_height}px")
        expect(row).to_have_css("height", f"{control_height + 12}px")
        expect(question).to_have_css("height", "44px" if enlarged else "24px")
        if narrow and not enlarged:
            start = box(row.get_by_test_id("composer-attach"))
            end = box(row.get_by_role("button", name="Interrupt", exact=True))
            edges = box(row)
            assert start["x"] - edges["x"] == right_inset(edges, end) == 8
            assert edges["y"] + edges["height"] - end["y"] - end["height"] == 8
            assert_same_vertical_center(start, box(workspace))
            assert_same_vertical_center(start, end)
    question_face = box(question.locator("[data-composer-shelf-face]"))
    for action in (question, approval):
        face = box(action.locator("[data-composer-shelf-face]"))
        target = box(action)
        assert face["height"] == pytest.approx(24)
        assert_same_vertical_center(face, question_face)
        assert_same_vertical_center(face, target)
        assert target["height"] == 24
    shelf.screenshot(path=str(Path(output_path) / "attention-shelf.png"))

    question.click()
    dialog = page.get_by_role("dialog", name="Questions", exact=True)
    custom = dialog.get_by_role("textbox", name="Custom answer text")
    toggle = dialog.get_by_test_id("ask-user-question-custom-toggle")
    row = custom.locator("..")
    toggle.press("Tab")
    expect(custom).to_be_focused()
    editing = _surface_paint(row)
    inner = _surface_paint(custom)
    assert not inner["outline"] and not inner["layers"]
    assert not editing["outline"] and len(editing["layers"]) == 1
    dialog.screenshot(path=str(Path(output_path) / "answer-focus.png"))
    custom.fill("Check the draft")
    custom.press("Shift+Tab")
    expect(toggle).to_be_focused()
    choice = _surface_paint(row)
    assert choice["outline"] and not choice["layers"]
    assert choice["border"] != editing["border"]
    assert not _surface_paint(toggle)["outline"]
    page.keyboard.press("Escape")
    expect(dialog).to_be_hidden()
    question.click()
    expect(custom).to_have_value("Check the draft")
