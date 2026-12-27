# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Reconcile native follow-ups across interruption, reload and delayed receipts."""

import re
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import pytest
from playwright.sync_api import Page, Route, expect

from tests.browser_ui.chat.session_contract import (
    ChatSessionContract,
    install_chat_session_routes,
    message_item,
    transcript_items,
)

_viewports = pytest.mark.parametrize(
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


@_viewports
def test_awaiting_agent_message_settles_after_heartbeat(
    page: Page, chat_session_contract: ChatSessionContract, width: int
) -> None:
    chat = chat_session_contract
    chat.update_session(labels={"omnigent.wrapper": "claude-code-native-ui"})
    chat.event_ack = {"queued": True, "pending_id": "pending-browser-receipt"}
    chat.emit_busy()
    page.set_viewport_size({"width": width, "height": 844})
    page.goto(chat.url)
    chat.wait_for_stream()

    text = "Follow up while the agent is busy."
    composer = page.get_by_label("Message the agent")
    composer.fill(text)
    page.get_by_role("button", name="Send", exact=True).click()
    queued = page.get_by_test_id("composer-queued-strip")
    expect(queued).to_contain_text(text)
    with page.expect_response(
        lambda response: response.url.endswith(f"/{chat.session_id}/events")
    ):
        queued.get_by_role("button", name="Send queued message now", exact=True).click()
    awaiting = page.get_by_test_id("awaiting-agent-messages")
    expect(awaiting).to_contain_text(text)
    assert len(chat.event_posts) == 1
    sent = chat.event_posts[0]["body"]["data"]

    # A legacy native mirror can have its own canonical ID without proving authorship.
    # Heartbeat recovery reads it from history without the original consume event.
    saved = {
        **message_item("browser-native-mirror", "user", text, response_id="browser-turn"),
        "position": 0,
        "settled_input_id": sent["stable_id"],
    }
    chat.set_items([saved])
    chat.emit(
        {
            "event": "session.heartbeat",
            "data": {
                "last_position": 0,
                "last_item_id": saved["id"],
                "item_count": 1,
                "stream_epoch": "browser-queue-receipts",
                "item_revision": 1,
                "reset_revision": 0,
                "reconcile_required": True,
            },
        }
    )
    expect(page.locator('[data-message-id="browser-native-mirror"]')).to_contain_text(text)
    expect(awaiting).to_have_count(0)
    expect(page.get_by_text(text, exact=True)).to_have_count(1)
    expect(page.get_by_role("button", name="Interrupt", exact=True)).to_be_visible()
    assert len(chat.event_posts) == 1


@_viewports
@pytest.mark.parametrize("read", [None, False], ids=["unproven", "unread"])
def test_stopped_followup(
    page: Page,
    chat_session_contract: ChatSessionContract,
    width: int,
    output_path: str,
    read: bool | None,
) -> None:
    chat = chat_session_contract
    recovered: list[dict] = []
    _native_queue(chat, recovered)
    target = "codex_original"
    chat.update_session(active_response_id=target)
    chat.emit_busy(target)
    page.set_viewport_size({"width": width, "height": 844})
    page.add_init_script("localStorage.setItem('omnigent:always-steer', 'true')")
    page.goto(chat.url)
    chat.wait_for_stream()
    text = "Review the remaining changes"
    chat.event_ack = {"queued": True, "pending_id": "pending-followup"}
    composer = page.get_by_label("Message the agent")
    composer.fill(text)
    send = page.get_by_role("button", name="Send", exact=True)
    with page.expect_response(chat.base_url + f"/v1/sessions/{chat.session_id}/events"):
        send.click()
    awaiting = page.get_by_test_id("awaiting-agent-messages")
    expect(awaiting).to_contain_text(text)
    stable_id = chat.event_posts[0]["body"]["data"]["stable_id"]
    pending = {
        "pending_id": "pending-followup",
        "item_id": stable_id,
        "sent_mid_turn": True,
        "content": [{"type": "input_text", "text": text}],
    }
    if read is False:
        recovered.append(_held_message(stable_id, text))
    chat.update_session(pending_inputs=[] if recovered else [pending], active_response_id=None)
    resolved = {
        "event": "session.input.resolved",
        "data": {
            "type": "session.input.resolved",
            "pending_id": pending["pending_id"],
            "input_stable_id": stable_id,
            "response_id": target,
            "delivery_state": "interrupted",
        },
    }
    if read is False:
        chat.emit(resolved)
        chat.emit(resolved)
    chat.emit_idle(target)
    working = page.get_by_test_id("working-indicator")
    expect(working).to_have_count(0)
    actions = page.get_by_role("button", name="Unread message actions")

    def check_delivery() -> None:
        if read is False:
            expect(actions).to_have_count(1)
            expect(page.get_by_test_id("composer-queued-strip")).to_contain_text(text)
            expect(awaiting).to_have_count(0)
        else:
            expect(awaiting).to_contain_text(text)
            expect(awaiting.get_by_test_id("message-awaiting-agent")).to_have_count(1)
            expect(actions).to_have_count(0)
        assert len(chat.event_posts) == 1

    check_delivery()
    for index in range(3):
        response_id = f"browser-response-{index}"
        chat.emit_busy(response_id)
        expect(working).to_be_visible()
        check_delivery()
        chat.emit_idle(response_id)
        expect(working).to_have_count(0)
    chat.set_items(transcript_items(3))
    page.reload()
    chat.wait_for_stream()
    expect(page.get_by_text("Turn 3 response with", exact=False)).to_be_visible()
    expect(working).to_have_count(0)
    check_delivery()
    page.screenshot(path=Path(output_path) / "idle.png")
    composer.press("Enter")
    # Mobile Enter inserts a line break. Neither gesture submits held work.
    before_discard = composer.input_value()
    if read is False:
        actions.click()
        with page.expect_response(f"**/queued-messages/interrupted_{stable_id}"):
            page.get_by_role("menuitem", name="Discard follow-up").click()
        expect(actions).to_have_count(0)
        expect(composer).to_have_value(before_discard)
    else:
        # A same-text receipt for a different submission must not settle this one.
        receipts = [("other", "other-pending"), (stable_id, pending["pending_id"])]
        for item_id, pending_id in receipts:
            chat.emit(
                {
                    "event": "session.input.consumed",
                    "data": {
                        "type": "session.input.consumed",
                        "data": {
                            "item_id": item_id,
                            "type": "message",
                            "cleared_pending_id": pending_id,
                            "data": {
                                "role": "user",
                                "content": pending["content"],
                                "user_authored": True,
                            },
                        },
                    },
                }
            )
            expect(page.locator(f'[data-message-id="{item_id}"]')).to_be_visible()
            if item_id == "other":
                check_delivery()
        expect(awaiting).to_have_count(0)
        expect(page.get_by_text(text, exact=True)).to_have_count(len(receipts))
    assert len(chat.event_posts) == 1


def _held_message(stable_id: str, text: str) -> dict:
    return {
        "queueId": f"interrupted_{stable_id}",
        "stableId": stable_id,
        "pendingId": "pending-followup",
        "interrupted": True,
        "requiresRetry": True,
        "dispatching": False,
        "serverState": "accepted",
        "text": text,
        "author": "local",
        "event": {
            "type": "message",
            "data": {
                "role": "user",
                "stable_id": stable_id,
                "content": [{"type": "input_text", "text": text}],
            },
        },
    }


def _native_queue(chat: ChatSessionContract, recovered: list[dict]) -> None:
    # The shared /v1/info fixture deliberately omits durable_message_queue.
    chat.harness = "codex-native"
    chat.update_session(labels={"omnigent.wrapper": "codex-native-ui"}, pending_inputs=[])
    api = f"/v1/sessions/{chat.session_id}"
    chat.contract.json(api + "/codex_goal", {"goal": None})
    chat.contract.json(api + "/queued-messages", lambda _: {"data": [], "recovered": recovered})

    def remove(route: Route) -> None:
        assert route.request.method == "DELETE"
        if not recovered:
            route.fulfill(status=409, json={"detail": "Already recalled"})
            return
        assert urlsplit(route.request.url).path.endswith("/" + recovered[0]["queueId"])
        recovered.clear()
        route.fulfill(json={"data": [], "recovered": []})

    chat.contract.route(chat.base_url + api + "/queued-messages/*", remove)


def test_interrupted_attachment_recall_across_tabs(
    page: Page, chat_session_contract: ChatSessionContract, output_path: str
) -> None:
    chat = chat_session_contract
    text = "Check the attached notes"
    held = _held_message("original-input", text)
    filename = "notes.txt"
    data = "Keep these original bytes"
    held["event"]["data"]["content"].append(
        {"type": "input_file", "file_id": "original-file", "filename": filename}
    )
    _native_queue(chat, [held])
    chat.reject_uploads = False
    api = f"/v1/sessions/{chat.session_id}"
    chat.contract.response(api + "/resources/files/original-file/content", status=200, body=data)
    chat.contract.json(
        api + "/resources/files/browser-upload-1",
        {"name": filename, "metadata": {"bytes": len(data), "content_type": "text/plain"}},
    )
    other = page.context.new_page()
    for tab in (page, other):
        tab.goto(chat.url)
        chat.wait_for_stream()
        expect(tab.get_by_test_id("queued-message-attachments")).to_contain_text(filename)
        tab.get_by_role("button", name="Unread message actions").click()
        expect(tab.get_by_role("menuitem", name="Edit in composer")).to_be_enabled()
    page.screenshot(path=Path(output_path) / "attachment.png")
    # Start recall in both tabs before either gets a response.
    path = chat.base_url + api + "/queued-messages/" + held["queueId"]
    delete_url = re.compile(re.escape(path) + r"\?recall_id=[0-9a-f]{32}$")
    delayed: list[Route] = []
    other.route(delete_url, lambda route: delayed.append(route))
    with other.expect_request(delete_url):
        other.get_by_role("menuitem", name="Edit in composer").click()
    with page.expect_response(delete_url) as winner:
        page.get_by_role("menuitem", name="Edit in composer").click()
    assert winner.value.status == 200
    assert winner.value.url != delayed[0].request.url
    composer = page.get_by_label("Message the agent")
    expect(composer).to_have_value(text)
    expect(page.get_by_role("button", name=f"Remove {filename}", exact=True)).to_be_visible()
    with other.expect_response(delete_url) as result:
        delayed.pop().fallback()
    assert result.value.status == 409
    expect(other.get_by_role("button", name="Unread message actions")).to_have_count(0)
    expect(other.get_by_label("Message the agent")).to_have_value("")
    expect(other.get_by_role("button", name=f"Remove {filename}")).to_have_count(0)
    assert not chat.event_posts and not chat.upload_requests
    edited = text + " again"
    composer.fill(edited)
    with page.expect_response(chat.base_url + api + "/events"):
        page.get_by_role("button", name="Send", exact=True).click()
    other.reload()
    chat.wait_for_stream()
    expect(other.get_by_label("Message the agent")).to_have_value("")
    expect(other.get_by_role("button", name="Unread message actions")).to_have_count(0)
    assert len(chat.upload_requests) == len(chat.event_posts) == 1
    assert data.encode() in chat.upload_requests[0]["body_bytes"]
    sent = chat.event_posts[0]["body"]["data"]
    assert sent["stable_id"] and sent["stable_id"] != held["stableId"]
    assert {"type": "input_text", "text": edited} in sent["content"]
    assert {"type": "input_file", "file_id": "browser-upload-1", "filename": filename} in sent[
        "content"
    ]
    assert not delayed


def test_edited_draft_survives_lost_recall_response(
    page: Page, chat_session_contract: ChatSessionContract
) -> None:
    chat = chat_session_contract
    text = "Original follow-up"
    recovered = [_held_message("original-input", text)]
    recovered[0]["event"]["data"]["content"].append(
        {"type": "input_file", "file_id": "original-file", "filename": "notes.txt"}
    )
    _native_queue(chat, recovered)
    api = f"/v1/sessions/{chat.session_id}"
    chat.contract.response(
        api + "/resources/files/original-file/content", status=200, body="Notes"
    )
    path = chat.base_url + api + "/queued-messages/" + recovered[0]["queueId"]
    delete_url = re.compile(re.escape(path) + r"\?recall_id=[0-9a-f]{32}$")
    requests: list[str] = []

    def claim(route: Route) -> None:
        requests.append(route.request.url)
        if len(requests) == 1:
            delayed.append(route)
        else:
            route.fulfill(json={"data": [], "recovered": []})

    delayed: list[Route] = []
    page.route(delete_url, claim)
    page.goto(chat.url)
    chat.wait_for_stream()
    actions = page.get_by_role("button", name="Unread message actions")
    edit = page.get_by_role("menuitem", name="Edit in composer")
    actions.click()
    with page.expect_request(delete_url):
        edit.click()
    composer = page.get_by_label("Message the agent")
    draft = "Keep my newer draft"
    composer.fill(draft)
    # The server committed the claim, but its first response never reached this tab.
    recovered.clear()
    with page.expect_response(delete_url):
        delayed.pop().abort("connectionreset")
    first, retry = requests
    assert retry == first
    actions.click()
    expect(edit).to_be_disabled()
    expect(composer).to_have_value(draft)
    attachment = page.get_by_role("button", name="Remove notes.txt", exact=True)
    expect(attachment).to_have_count(0)
    page.keyboard.press("Escape")
    composer.fill("")
    actions.click()
    edit.click()
    expect(composer).to_have_value(text)
    expect(attachment).to_be_visible()
    expect(actions).to_have_count(0)
    assert len(requests) == 2
    assert not chat.event_posts


def test_local_queue_flush_skips_interrupted_followup(
    page: Page, chat_session_contract: ChatSessionContract
) -> None:
    chat = chat_session_contract
    _native_queue(chat, [_held_message("held-input", "Hold this follow-up")])
    chat.emit_busy("codex_next")
    page.goto(chat.url)
    chat.wait_for_stream()
    actions = page.get_by_role("button", name="Unread message actions")
    expect(actions).to_be_visible()
    composer = page.get_by_label("Message the agent")
    composer.fill("Ordinary follow-up")
    page.get_by_role("button", name="Send", exact=True).click()
    shelf = page.get_by_test_id("composer-queued-strip")
    expect(shelf.get_by_role("listitem")).to_have_count(2)
    expect(shelf.get_by_role("button", name="Send queued message now")).to_have_count(1)
    assert not chat.event_posts
    with page.expect_response(chat.base_url + f"/v1/sessions/{chat.session_id}/events"):
        chat.emit_idle("codex_next")
    expect(shelf.get_by_role("listitem")).to_have_count(1)
    expect(actions).to_be_visible()
    assert [post["body"]["data"]["content"] for post in chat.event_posts] == [
        [{"type": "input_text", "text": "Ordinary follow-up"}]
    ]


def test_interrupted_shelf_with_pending_approval(
    page: Page, chat_session_contract: ChatSessionContract, output_path: str
) -> None:
    chat = chat_session_contract
    _native_queue(chat, [_held_message("held-input", "Hold this follow-up")])
    chat.update_session(
        pending_elicitations=[
            {
                "type": "response.elicitation_request",
                "elicitation_id": "approval",
                "params": {
                    "mode": "form",
                    "phase": "tool_call",
                    "policy_name": "native",
                    "requestedSchema": {},
                    "message": "Approve the checks",
                },
            }
        ]
    )
    chat.emit_busy("codex_next")
    page.set_viewport_size({"width": 390, "height": 844})
    page.goto(chat.url)
    chat.wait_for_stream()
    approval = page.get_by_role("button", name="Approvals: 1", exact=True)
    actions = page.get_by_role("button", name="Unread message actions")
    expect(approval).to_be_in_viewport()
    expect(actions).to_be_in_viewport()
    composer = page.get_by_label("Message the agent")
    composer.fill("Preserve this draft")
    actions.click()
    expect(page.get_by_role("menuitem", name="Edit in composer")).to_be_disabled()
    page.screenshot(path=Path(output_path) / "approval.png")
    page.keyboard.press("Escape")
    expect(composer).to_have_value("Preserve this draft")
    expect(approval).to_be_visible()
    expect(actions).to_be_visible()
    assert not chat.event_posts


def _queue_offline_attachment(page: Page, chat: ChatSessionContract, *, legacy: bool) -> None:
    _native_queue(chat, [])
    if not legacy:
        chat.update_session(queue_binding="binding-a")
    chat.event_ack = {"queued": True, "pending_id": "pending-target"}
    chat.reject_uploads = False
    for index in (1, 2):
        chat.contract.json(
            f"/v1/sessions/{chat.session_id}/resources/files/browser-upload-{index}",
            {"name": "notes.txt", "metadata": {"bytes": 5, "content_type": "text/plain"}},
        )
    chat.emit_busy()
    page.goto(chat.url)
    chat.wait_for_stream()
    composer = page.get_by_label("Message the agent")
    expect(composer).to_be_visible()
    page.context.set_offline(True)
    try:
        page.locator('form.chat-composer-form input[type="file"]').set_input_files(
            {"name": "notes.txt", "mimeType": "text/plain", "buffer": b"Notes"}
        )
        composer.fill("Private follow-up")
        page.get_by_role("button", name="Send", exact=True).click()
        shelf = page.get_by_test_id("composer-queued-strip")
        expect(shelf).to_contain_text("Private follow-up")
        expect(shelf.get_by_test_id("queued-message-attachments")).to_contain_text("notes.txt")
        assert not chat.upload_requests and not chat.event_posts
        # Unload A before the other device finishes so only persisted input can return.
        page.goto("about:blank")
    finally:
        page.context.set_offline(False)


@pytest.mark.parametrize(
    "change",
    ["account", "host", "harness", "legacy", "conflict", "conflict-immediate", "same", "retry"],
)
def test_offline_queue_target_admission(
    page: Page, chat_session_contract: ChatSessionContract, change: str
) -> None:
    """A changed destination requires author review, even if it races the last snapshot."""
    chat = chat_session_contract
    _queue_offline_attachment(page, chat, legacy=change == "legacy")
    if change == "host":
        chat.host_id = "other-host"
        install_chat_session_routes(chat)
    elif change == "harness":
        chat.harness = "claude-native"
        chat.update_session(labels={"omnigent.wrapper": "claude-code-native-ui"})
    # The account itself is private. Only the opaque binding changes on the wire.
    conflict = change in {"conflict", "conflict-immediate"}
    unchanged = change in {"same", "retry"}
    target = "binding-a" if unchanged else "binding-b"
    chat.update_session(queue_binding="binding-a" if conflict else target)
    chat.emit_idle()
    events = chat.base_url + f"/v1/sessions/{chat.session_id}/events"
    attempts: list[str | None] = []
    refused: list[dict] = []

    def admit(route: Route) -> None:
        binding = route.request.headers.get("x-triune-expected-queue-binding")
        attempts.append(binding)
        if binding != target:
            chat.update_session(queue_binding=target)
            route.fulfill(
                status=409,
                json={
                    "error": {
                        "code": "conflict",
                        "message": "Chat target changed. Review before sending.",
                    }
                },
            )
            return
        if change == "retry" and len(attempts) == 1:
            refused.append(route.request.post_data_json)
            route.fulfill(
                status=503,
                json={"error": {"code": "runner_unavailable", "message": "Runner unavailable."}},
            )
            return
        route.fallback()

    page.route(events, admit)
    if unchanged or conflict:
        with page.expect_response(events) as admission:
            page.goto(chat.url)
        assert attempts == ["binding-a"]
        assert admission.value.status == (409 if conflict else 503 if change == "retry" else 200)
    else:
        page.goto(chat.url)
    chat.wait_for_stream()
    shelf = page.get_by_test_id("composer-queued-strip")
    composer = page.get_by_label("Message the agent")
    retry = shelf.get_by_role("button", name=re.compile(r"^Retry\b", re.I))

    def expect_review() -> None:
        label = shelf.get_by_role("status").filter(has_text=re.compile("review", re.I))
        expect(label).to_be_visible()
        expect(shelf).to_contain_text("Private follow-up")
        expect(shelf.get_by_test_id("queued-message-attachments")).to_contain_text("notes.txt")
        expect(shelf.get_by_role("button", name="Send queued message now")).to_have_count(0)
        expect(retry).to_have_count(0)
        assert not chat.event_posts
        assert attempts == (["binding-a"] if conflict else [])
        assert len(chat.upload_requests) == (1 if conflict else 0)
        if change != "conflict-immediate":
            for density in ("comfortable", "compact"):
                page.locator("html").evaluate("(el, val) => el.dataset.listDensity = val", density)
                assert label.evaluate(
                    "el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight"
                ), density

    if change == "retry":
        expect(retry).to_be_enabled()
        assert attempts == ["binding-a"] and not chat.event_posts
        with page.expect_response(events) as accepted:
            retry.click()
        assert accepted.value.status == 200
    elif not unchanged:
        expect_review()
        if change == "account":
            chat.contract.json(f"/v1/sessions/{chat.session_id}/owner", {"owner": "local"})
            chat.contract.json("/v1/me", {"user_id": "other", "is_admin": False})
            page.reload()
            chat.wait_for_stream()
            expect(composer).to_be_visible()
            expect(shelf).to_have_count(0)
            expect(composer).to_have_value("")
            expect(page.get_by_text("notes.txt", exact=True)).to_have_count(0)
            chat.contract.json("/v1/me", {"user_id": "local", "is_admin": True})
        # A reload must not be required to learn the target that won the admission race.
        if change != "conflict-immediate":
            page.reload()
            chat.wait_for_stream()
            expect_review()
        shelf.get_by_role("button", name=re.compile("Review|Edit queued message")).click()
        expect(composer).to_have_value("Private follow-up")
        expect(page.get_by_role("button", name="Remove notes.txt", exact=True)).to_be_visible()
        assert not chat.event_posts
        with page.expect_response(events) as accepted:
            page.get_by_role("button", name="Send", exact=True).click()
        assert accepted.value.status == 200

    # Idle sends carry their own waiting mark. Mid-turn follow-ups share one.
    waiting = page.locator('[data-testid="awaiting-agent-messages"], [data-role="user"]').filter(
        has=page.get_by_test_id("message-awaiting-agent")
    )
    expect(waiting.get_by_text("Private follow-up", exact=True)).to_be_visible()
    expect(waiting.get_by_role("button", name="notes.txt", exact=True)).to_be_visible()
    expect(shelf).to_have_count(0)
    chat.emit_idle()
    page.reload()
    chat.wait_for_stream()
    expect(composer).to_be_visible()
    expect(shelf).to_have_count(0)
    assert attempts == (["binding-a", target] if conflict or change == "retry" else [target])
    [post] = chat.event_posts
    if change == "retry":
        assert refused == [post["body"]]
    assert len(chat.upload_requests) in ((1, 2) if conflict else (1,))
    for upload in chat.upload_requests:
        assert parse_qs(urlsplit(upload["url"]).query)["private_queue"] == ["true"]
        assert b"Notes" in upload["body_bytes"]
    sent = post["body"]["data"]
    assert sent["stable_id"]
    assert {"type": "input_text", "text": "Private follow-up"} in sent["content"]
    assert {
        "type": "input_file",
        "file_id": f"browser-upload-{len(chat.upload_requests)}",
        "filename": "notes.txt",
    } in sent["content"]
