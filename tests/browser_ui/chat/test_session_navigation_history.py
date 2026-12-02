# Modified for Triune.
"""Bound the history read on open and keep explicit jumps on one contiguous transcript."""

import re
from urllib.parse import parse_qs, urlparse

from playwright.sync_api import Page, Request, expect

from tests.browser_ui.chat.session_contract import (
    ChatSessionContract,
    list_payload,
    transcript_items,
)


def _positioned_history(chat: ChatSessionContract) -> list[dict[str, str]]:
    items = [
        {**item, "position": position}
        for position, item in enumerate(reversed(transcript_items(60)))
    ]
    requests: list[dict[str, str]] = []
    chat.set_items(list(reversed(items)))

    def read(request: Request) -> dict[str, object]:
        params = {
            name: values[0] for name, values in parse_qs(urlparse(request.url).query).items()
        }
        limit = int(params.get("limit", "100"))
        if limit != 1:
            requests.append(params)
        positions = {item["id"]: index for index, item in enumerate(items)}
        if anchor := params.get("around_item_id"):
            index = positions.get(anchor)
            if index is None:
                index = max(i for i, item in enumerate(items) if item["response_id"] == anchor)
            first = max(0, index - int(params["before_count"]))
            end = min(len(items), index + int(params["after_count"]) + 1)
            return {**list_payload(items[first:end]), "has_more": first > 0}
        first = positions[params["before"]] + 1 if "before" in params else 0
        end = positions[params["after"]] if "after" in params else len(items)
        rows = (
            list(reversed(items[first:end])) if params.get("order") == "desc" else items[first:end]
        )
        return {**list_payload(rows[:limit]), "has_more": len(rows) > limit}

    chat.contract.json(f"/v1/sessions/{chat.session_id}/items", read)
    return requests


def test_ordinary_open_and_reader_scroll_request_twenty_items(
    page: Page, chat_session_contract: ChatSessionContract
) -> None:
    chat = chat_session_contract
    reads = _positioned_history(chat)
    page.goto(chat.url)
    expect(page.locator('[data-message-id="browser-response-59"]')).to_be_visible()
    assert reads == [{"order": "desc", "limit": "20"}]
    log = page.get_by_role("log")
    log.hover()
    with page.expect_response(
        lambda response: "limit=20" in response.url and "after=" in response.url
    ):
        page.mouse.wheel(0, -6000)
    assert reads[1] == {"order": "desc", "limit": "20", "after": "browser-user-50"}
    expect(
        page.get_by_role("button", name=re.compile(r"Jump to:.*Request 41"), include_hidden=True)
    ).to_be_attached()
    assert len(reads) == 2


def test_old_message_link_and_saved_reader_mount_the_requested_context_at_4x(
    page: Page, chat_session_contract: ChatSessionContract
) -> None:
    chat = chat_session_contract
    reads = _positioned_history(chat)
    cdp = page.context.new_cdp_session(page)
    cdp.send("Emulation.setCPUThrottlingRate", {"rate": 4})
    page.goto(chat.url + "?message=browser-response-22")
    target = page.locator('[data-message-id="browser-response-22"]')
    expect(target).to_be_in_viewport(timeout=30_000)
    assert [read["limit"] for read in reads] == ["20", "20", "1000"]
    assert reads[1]["around_item_id"] == "browser-response-22"
    assert reads[2]["before"] == "browser-assistant-22"
    assert reads[2]["after"] == "browser-user-50"
    # The flash follows alignment, so the viewport checkpoint has settled.
    expect(target.locator(".animate-message-highlight")).to_be_visible()
    before = target.bounding_box()
    assert before
    reads.clear()
    page.goto(chat.url)
    expect(target).to_be_in_viewport(timeout=30_000)
    after = target.bounding_box()
    assert after
    assert abs(after["y"] - before["y"]) < 40
    assert reads[0]["limit"] == "20"
    assert len(reads) == 3
    assert reads[1].get("around_item_id")


def test_optional_resources_attach_when_their_view_opens(
    page: Page, chat_session_contract: ChatSessionContract
) -> None:
    chat = chat_session_contract
    _positioned_history(chat)
    session = f"/v1/sessions/{chat.session_id}"
    environment = f"{session}/resources/environments/default"
    terminals = f"{session}/resources/terminals"
    shells = f"{session}/resources/shells"
    chat.contract.json(environment, {"metadata": {"root": "/browser-workspace"}})
    chat.contract.json(
        f"{environment}/filesystem",
        list_payload([{"path": "notes.txt", "name": "notes.txt", "type": "file"}]),
    )
    chat.contract.json(shells, list_payload([]))
    paths: list[str] = []
    page.on("request", lambda request: paths.append(urlparse(request.url).path))

    with page.expect_response(
        lambda response: urlparse(response.url).path == f"{session}/runtime-notices"
    ):
        page.goto(chat.url)
    expect(page.locator('[data-message-id="browser-response-59"]')).to_be_visible()
    assert f"{session}/agent" in paths
    assert environment not in paths
    assert terminals not in paths
    assert shells not in paths

    page.get_by_role("button", name="Open view", exact=True).click()
    with page.expect_response(lambda response: urlparse(response.url).path == environment):
        page.get_by_role("menuitem", name="Explorer", exact=True).click()
    expect(page.get_by_role("tabpanel", name="Explorer").get_by_text("notes.txt")).to_be_visible()

    page.get_by_role("button", name="Open view", exact=True).click()
    with page.expect_response(lambda response: urlparse(response.url).path == shells):
        page.get_by_role("menuitem", name="Orchestration", exact=True).click()
    expect(page.get_by_role("tabpanel", name="Orchestration")).to_be_visible()
