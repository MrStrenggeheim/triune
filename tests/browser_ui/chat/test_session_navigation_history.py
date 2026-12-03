# Modified for Triune.
"""Bound the history read on open and around distant reader anchors."""

import os
import re
from urllib.parse import parse_qs, urlparse

import pytest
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
            return {
                **list_payload(items[first:end]),
                "has_more": first > 0 or (int(params["after_count"]) > 0 and end < len(items)),
            }
        ordered = list(reversed(items)) if params.get("order") == "desc" else items
        ordered_positions = {item["id"]: index for index, item in enumerate(ordered)}
        first = ordered_positions[params["after"]] + 1 if "after" in params else 0
        end = ordered_positions[params["before"]] if "before" in params else len(items)
        rows = ordered[first:end]
        return {**list_payload(rows[:limit]), "has_more": len(rows) > limit}

    chat.contract.json(f"/v1/sessions/{chat.session_id}/items", read)
    return requests


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-2cbdb3629e4845"
)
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


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-6caa6838e4c479"
)
def test_old_message_link_and_saved_reader_mount_the_requested_context_at_4x(
    page: Page, chat_session_contract: ChatSessionContract
) -> None:
    chat = chat_session_contract
    reads = _positioned_history(chat)
    cdp = page.context.new_cdp_session(page)
    cdp.send("Emulation.setCPUThrottlingRate", {"rate": 4})
    page.add_init_script(
        """(() => {
            const observer = new MutationObserver(records => {
                const scroller = records.find(({target}) =>
                    target.hasAttribute("data-transcript-explicit-scroll-owner"))?.target;
                const outside = document.querySelector("header button");
                if (!scroller || !outside || scroller.contains(outside)) return;
                outside.focus({preventScroll: true});
                outside.dispatchEvent(new KeyboardEvent("keydown", {
                    key: "PageDown", bubbles: true,
                }));
                document.documentElement.dataset.outsidePageDown = "true";
                observer.disconnect();
            });
            observer.observe(document, {subtree: true, attributes: true,
                attributeFilter: ["data-transcript-explicit-scroll-owner"]});
        })()"""
    )
    page.goto(chat.url + "?message=browser-response-22")
    target = page.locator('[data-message-id="browser-response-22"]')
    expect(target).to_be_in_viewport(timeout=30_000)
    assert [read["limit"] for read in reads] == ["20", "20"]
    assert reads[1]["around_item_id"] == "browser-response-22"
    # The flash follows alignment, so the viewport checkpoint has settled.
    expect(target.locator(".animate-message-highlight")).to_be_visible()
    expect(page.locator("html")).to_have_attribute("data-outside-page-down", "true")
    before = target.bounding_box()
    assert before
    reads.clear()
    page.goto(chat.url)
    expect(target).to_be_in_viewport(timeout=30_000)
    after = target.bounding_box()
    assert after
    assert abs(after["y"] - before["y"]) < 40
    assert reads[0]["limit"] == "20"
    assert len(reads) == 2
    assert reads[1]["around_item_id"]
    assert reads[1]["after_count"] == "10"
    expect(page.locator('[data-message-id="browser-response-59"]')).to_have_count(0)
    newer = page.get_by_role("button", name="Load newer messages")
    newer.click()
    expect(newer).to_be_enabled()
    assert set(reads[-1]) == {"order", "limit", "after"}
    assert (reads[-1]["order"], reads[-1]["limit"]) == ("asc", "20")
    expect(
        page.get_by_role("button", name=re.compile(r"Jump to:.*Request 30"), include_hidden=True)
    ).to_be_attached()
    older = page.get_by_role("button", name="Load older messages")
    older.click()
    expect(older).to_be_enabled()
    assert (reads[-1]["order"], reads[-1]["limit"]) == ("desc", "20")
    expect(
        page.get_by_role("button", name=re.compile(r"Jump to:.*Request 10"), include_hidden=True)
    ).to_be_attached()
    assert len(reads) == 4
    page.get_by_role("button", name="Return to latest").click()
    expect(page.locator('[data-message-id="browser-response-59"]')).to_be_visible()
    page.go_back()
    expect(target).to_be_in_viewport(timeout=30_000)
    page.get_by_role("button", name="Return to latest").click()
    expect(page).to_have_url(chat.url)
    expect(page.locator('[data-message-id="browser-response-59"]')).to_be_visible()


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-8d14a08088828d"
)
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
        page.get_by_role("menuitem", name="Finder", exact=True).click()
    expect(page.get_by_role("tabpanel", name="Finder").get_by_text("notes.txt")).to_be_visible()

    page.get_by_role("button", name="Open view", exact=True).click()
    with page.expect_response(lambda response: urlparse(response.url).path == shells):
        page.get_by_role("menuitem", name="Orchestration", exact=True).click()
    expect(page.get_by_role("tabpanel", name="Orchestration")).to_be_visible()
