"""Selected workspace ownership through the real SPA, server and isolated host."""

from __future__ import annotations

import difflib
import hashlib
import json
import os
import re
import shutil
import time
import uuid
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

import httpx
import pytest
from playwright.sync_api import Locator, Page, Request, expect
from websockets.sync.client import connect

from omnigent.entities import MessageData, NewConversationItem
from tests._helpers.host import isolated_host
from tests._helpers.session import post_session_bundle
from tests.e2e_ui.conftest import _build_hello_world_bundle, _server_state, seed_committed_items
from tests.e2e_ui.files.test_explorer_file_operations import _apply_name, _entry
from tests.e2e_ui.files.test_explorer_git_tracking import _git

_FILE = "same.txt"
_A_CONTENT = "workspace_a_original\n"
_B_CONTENT = "workspace_b_original\n"


@dataclass(frozen=True)
class Ownership:
    client: httpx.Client
    base: str
    chats: tuple[str, str]
    workspaces: tuple[str, str]
    roots: tuple[Path, Path]

    def resources(self, index: int) -> str:
        return f"/v1/workbench-workspaces/{self.workspaces[index]}/resources/environments/default"


@pytest.fixture
def ownership(live_server: str, tmp_path: Path) -> Iterator[Ownership]:
    roots = (tmp_path / "ownership-a", tmp_path / "ownership-b")
    for root, content in zip(roots, (_A_CONTENT, _B_CONTENT), strict=True):
        root.mkdir()
        (root / _FILE).write_text("committed baseline\n")
        (root / ".hidden-owner.txt").write_text(content)
        _git(root, "init", "-q")
        _git(root, "add", ".")
        _git(root, "commit", "-qm", "Ownership fixture")
        (root / _FILE).write_text(content)
    chats: list[str] = []
    workspaces: list[str] = []
    with (
        httpx.Client(base_url=live_server, trust_env=False, timeout=30) as client,
        isolated_host(
            tmp_path / "host", live_server, base_env={"PATH": os.environ["PATH"]}
        ) as host,
    ):
        host.wait_online(client)
        try:
            for root in roots:
                created = post_session_bundle(
                    client.post,
                    "/v1/sessions",
                    _build_hello_world_bundle(),
                    metadata={"host_id": host.host_id, "workspace": str(root), "title": root.name},
                )
                created.raise_for_status()
                chats.append(created.json()["session_id"])
                resolved = client.post(
                    "/v1/workbench-workspaces/resolve", json={"session_id": chats[-1]}
                )
                resolved.raise_for_status()
                assert resolved.json()["root"] == str(root)
                workspaces.append(resolved.json()["id"])
            assert workspaces[0] != workspaces[1]
            yield Ownership(
                client, live_server, (chats[0], chats[1]), (workspaces[0], workspaces[1]), roots
            )
        finally:
            for chat in chats:
                deleted = client.delete(f"/v1/sessions/{chat}")
                assert deleted.status_code in {200, 204, 404}, deleted.text


def _open(page: Page, ownership: Ownership) -> Locator:
    page.set_viewport_size({"width": 1440, "height": 1000})
    page.goto(f"{ownership.base}/c/{ownership.chats[0]}?view=explore")
    rail = page.get_by_role("complementary", name="Workspace")
    expect(rail.get_by_role("button", name="Select workspace", exact=True)).to_have_count(0)
    expect(_entry(rail, _FILE)).to_be_visible(timeout=30_000)
    return rail


def _switch_chat(page: Page, ownership: Ownership) -> None:
    page.evaluate("window.__ownershipDocument = 'original-document'")
    link = page.locator(f'a[href="/c/{ownership.chats[1]}"]').filter(visible=True).first
    expect(link).to_be_visible(timeout=15_000)
    link.click()
    expect(page).to_have_url(re.compile(rf"/c/{re.escape(ownership.chats[1])}(?:\?|$)"))
    assert page.evaluate("window.__ownershipDocument") == "original-document"
    expect(page.get_by_text("Chat uses another workspace", exact=True)).to_have_count(0)


def _seed_confirmed_prompt(session: str, response_id: str, text: str, source_id: str) -> None:
    # Only the disposable test store can seed a confirmed human actor. Public
    # external-item posts intentionally cannot assert that provenance.
    seed_committed_items(
        session,
        [
            NewConversationItem(
                type="message",
                response_id=response_id,
                stable_id=uuid.uuid5(
                    uuid.NAMESPACE_URL, f"omnigent-external-item:{session}:{source_id}"
                ).hex,
                data=MessageData(
                    role="user", user_authored=True, content=[{"type": "input_text", "text": text}]
                ),
            )
        ],
    )


def test_explorer_and_file_viewer_show_exact_turn_excerpt(
    page: Page, ownership: Ownership
) -> None:
    chat_id = ownership.chats[0]
    response_id = "codex_picker_fixture"
    initiating_source = "test-thread:picker_fixture:initial"
    call_id = "codex_turn_diff_picker_fixture"
    _seed_confirmed_prompt(chat_id, response_id, "Update same.txt", initiating_source)
    for item_type, item_data, source_id in [
        (
            "message",
            {
                "role": "user",
                "is_meta": True,
                "content": [{"type": "input_text", "text": "Steering message"}],
            },
            "test-thread:picker_fixture:steering",
        ),
        (
            "function_call",
            {
                "agent": "codex-native-ui",
                "name": "turn_diff",
                "call_id": call_id,
                "arguments": json.dumps({"initiating_source_id": initiating_source}),
            },
            "test-thread:picker_fixture:capture",
        ),
        (
            "function_call_output",
            {
                "call_id": call_id,
                "output": (
                    "diff --git a/same.txt b/same.txt\n"
                    "--- a/same.txt\n+++ b/same.txt\n"
                    "@@ -1 +1 @@\n-committed baseline\n+workspace_a_original\n"
                ),
            },
            "test-thread:picker_fixture:capture-output",
        ),
    ]:
        response = ownership.client.post(
            f"/v1/sessions/{chat_id}/events",
            json={
                "type": "external_conversation_item",
                "data": {
                    "item_type": item_type,
                    "item_data": item_data,
                    "response_id": response_id,
                    "source_id": source_id,
                },
            },
        )
        response.raise_for_status()

    choices = ownership.client.get(
        f"/v1/sessions/{chat_id}/resources/environments/default/changes",
        params={"source": "agent", "baseline": "last_turn"},
    )
    choices.raise_for_status()
    (captured,) = choices.json()["turns"]
    assert captured["id"] == captured["initiating_message"]["item_id"] != response_id
    assert captured["initiating_message"]["excerpt"] == "Update same.txt"

    page.set_viewport_size({"width": 1440, "height": 1000})
    page.goto(f"{ownership.base}/c/{chat_id}")
    page.get_by_role("button", name="Open view", exact=True).click()
    page.get_by_role("menuitem", name="Finder", exact=True).click()
    explorer = page.get_by_role("tabpanel", name="Finder", exact=True)
    explorer.get_by_role("button", name="Changes", exact=True).click()
    explorer.get_by_role("button", name="Diff comparison").click()
    page.get_by_role("menuitem", name="Chat", exact=True).press("ArrowRight")
    captured_turn = page.get_by_role(
        "menuitem", name=re.compile(r"^Update same\.txt(?: Selected)?$")
    )
    expect(captured_turn).to_be_visible(timeout=15_000)
    expect(page.get_by_role("menuitem", name="Steering message", exact=True)).to_have_count(0)
    captured_turn.click()
    explorer.get_by_text(_FILE, exact=True).click()

    viewer = page.get_by_test_id("file-viewer").filter(visible=True)
    expect(viewer).to_be_visible()
    if viewer.get_by_role("button", name="Show diff", exact=True).is_visible():
        viewer.get_by_role("button", name="Show diff", exact=True).click()
    selector = viewer.get_by_role("button", name="Diff comparison")
    expect(selector).to_contain_text("Update same.txt")
    selector.click()
    page.get_by_role("menuitem", name="Chat", exact=True).press("ArrowRight")
    expect(captured_turn).to_be_visible()
    expect(page.get_by_role("menuitem", name="Steering message", exact=True)).to_have_count(0)


def _seed_human_turn_window(client: httpx.Client, session: str):
    def patch(path, before, after):
        def blob(text):
            if text is None:
                return "0" * 40
            data = text.encode()
            header = f"blob {len(data)}\0".encode()
            return hashlib.sha1(header + data, usedforsecurity=False).hexdigest()

        diff = difflib.unified_diff(
            (before or "").splitlines(True),
            (after or "").splitlines(True),
            "/dev/null" if before is None else "a/" + path,
            "/dev/null" if after is None else "b/" + path,
        )
        return f"diff --git a/{path} b/{path}\nindex {blob(before)}..{blob(after)}\n" + "".join(
            diff
        )

    def post(rid, kind, body, suffix):
        client.post(
            f"/v1/sessions/{session}/events",
            json={
                "type": "external_conversation_item",
                "data": {
                    "item_type": kind,
                    "item_data": body,
                    "response_id": f"codex_human_{rid}",
                    "source_id": f"window:{rid}:{suffix}",
                },
            },
        ).raise_for_status()

    def capture(rid, output, *, late=False):
        call = f"codex_turn_diff_human_{rid}"
        post(
            rid,
            "function_call",
            {"name": "turn_diff", "agent": "codex-native-ui", "arguments": "{}", "call_id": call},
            "call",
        )
        if not late:
            post(rid, "function_call_output", {"call_id": call, "output": output}, "output")

    for turn in range(24):
        _seed_confirmed_prompt(
            session, f"codex_human_{turn}", f"Review request {turn}", f"window:{turn}:user"
        )
        chunks = [patch("sequence.txt", f"{turn}\n" if turn else None, f"{turn + 1}\n")]
        if turn == 0:
            chunks.append(patch("early.txt", None, "outside\n"))
        if turn == 4:
            chunks += [
                patch("temporary.txt", None, "gone\n"),
                patch("replaced.txt", "original\n", None),
                patch("restored.txt", "one\n", "two\n"),
            ]
        if turn == 22:
            chunks.append(patch("review.txt", None, "draft\n"))
        if turn == 23:
            chunks += [
                patch("temporary.txt", "gone\n", None),
                patch("replaced.txt", None, "replacement\n"),
                patch("restored.txt", "two\n", "one\n"),
                patch("review.txt", "reviewed\n", "approved\n"),
            ]
        capture(turn, "".join(chunks))
        post(
            turn,
            "message",
            {
                "role": "assistant",
                "agent": "codex-native-ui",
                "phase": "final_answer",
                "content": [{"type": "output_text", "text": f"Finished request {turn}"}],
            },
            "answer",
        )
        if turn == 22:
            post(
                "continuation",
                "message",
                {
                    "role": "user",
                    "is_meta": True,
                    "content": [{"type": "input_text", "text": "[System: continue this task]"}],
                },
                "wake",
            )
            post(
                "continuation",
                "message",
                {
                    "role": "assistant",
                    "agent": "codex-native-ui",
                    "phase": "final_answer",
                    "content": [{"type": "output_text", "text": "Reviewed the draft"}],
                },
                "answer",
            )
            capture("continuation", "", late=True)
    post(
        "continuation",
        "function_call_output",
        {
            "call_id": "codex_turn_diff_human_continuation",
            "output": patch("review.txt", "draft\n", "reviewed\n"),
        },
        "output",
    )


def test_human_turn_window_list_and_details_survive_restart(
    ownership: Ownership, page: Page, tmp_path: Path
):
    restart = _server_state.get("restart_server")
    if not callable(restart):
        pytest.skip("requires a disposable restartable API")
    session = ownership.chats[0]
    client = ownership.client
    _seed_human_turn_window(client, session)
    base = f"/v1/sessions/{session}/resources/environments/default"

    def read(endpoint, **params):
        return client.get(base + "/" + endpoint, params=params).raise_for_status().json()

    for restarted in (False, True):
        if restarted:
            restart()
        summary = read("changes", source="agent", baseline="session")
        assert not summary["warning"]
        assert {row["path"]: row["status"] for row in summary["data"]} == {
            "sequence.txt": "modified",
            "review.txt": "created",
            "replaced.txt": "modified",
        }
        assert [row["initiating_message"]["excerpt"] for row in summary["turns"]] == [
            f"Review request {i}" for i in reversed(range(4, 24))
        ]
        assert (
            client.get(
                base + "/agent-diff", params={"path": "early.txt", "baseline": "session"}
            ).status_code
            == 404
        )
        assert (
            client.get(
                base + "/agent-diff",
                params={"path": "early.txt", "baseline": "last_turn", "turn_id": "codex_human_0"},
            ).status_code
            == 404
        )
        sequence = read("agent-diff", baseline="session", path="sequence.txt")
        assert "-4\n+24\n" in sequence["patch"]
        replacement = read("agent-diff", baseline="session", path="replaced.txt")
        assert (replacement["before"], replacement["after"]) == ("original\n", "replacement\n")
        first, second = summary["turns"][1]["id"], summary["turns"][0]["id"]
        for alias in ("codex_human_22", "codex_human_continuation", first):
            group = read("changes", source="agent", baseline="last_turn", turn_id=alias)
            assert group["turn_id"] == first
            assert {r["path"] for r in group["data"]} == {"review.txt", "sequence.txt"}
            detail = read("agent-diff", baseline="last_turn", turn_id=alias, path="review.txt")
            assert detail["turn_id"] == first and not detail["warning"]
            if alias != first:
                assert detail["requested_turn_id"] == alias
            assert detail["before"] is None and detail["after"] == "reviewed\n"
        assert (
            "-reviewed\n+approved\n"
            in read("agent-diff", baseline="last_turn", turn_id=second, path="review.txt")["patch"]
        )
    page.set_viewport_size({"width": 1440, "height": 960})
    page.add_init_script("localStorage.setItem('triune:file-opening','same')")
    page.goto(f"{ownership.base}/c/{session}", wait_until="domcontentloaded")
    for rid, canonical, added in [
        ("codex_human_continuation", first, "+reviewed"),
        ("codex_human_23", second, "+approved"),
    ]:
        page.get_by_role("tab", name="ownership-a", exact=True).click()
        answer = page.locator(f'[data-message-id="{rid}"]')
        answer.hover()
        answer.get_by_role("button", name="View changes").click()
        finder = page.get_by_role("tabpanel", name="Finder", exact=True).filter(visible=True)
        expect(finder.get_by_role("button", name="Changes", exact=True)).to_have_attribute(
            "aria-pressed", "true"
        )
        with page.expect_response(
            lambda r, expected=canonical: (
                "/agent-diff?" in r.url and f"turn_id={expected}" in r.url
            )
        ):
            finder.get_by_text("review.txt", exact=True).click()
        expect(page.get_by_test_id("file-viewer").filter(visible=True)).to_contain_text(added)
        page.screenshot(path=tmp_path / f"{rid}-grouped.png")


def test_answer_changes_open_the_captured_turn(
    page: Page, ownership: Ownership, tmp_path: Path
) -> None:
    chat = ownership.chats[0]

    def post(turn: str, kind: str, data: dict) -> None:
        ownership.client.post(
            f"/v1/sessions/{chat}/events",
            json={
                "type": "external_conversation_item",
                "data": {
                    "item_type": kind,
                    "item_data": data,
                    "response_id": f"codex_{turn}",
                    "source_id": f"answer-diff:{turn}:{kind}:{data.get('role', '')}",
                },
            },
        ).raise_for_status()

    def answer(turn: str) -> None:
        _seed_confirmed_prompt(
            chat, f"codex_{turn}", f"Review {turn}", f"answer-diff:{turn}:message:user"
        )
        post(
            turn,
            "message",
            {
                "role": "assistant",
                "agent": "codex-native-ui",
                "phase": "final_answer",
                "content": [{"type": "output_text", "text": f"Finished {turn}"}],
            },
        )

    def receipt(turn: str) -> None:
        call = f"codex_turn_diff_{turn}"
        post(
            turn,
            "function_call",
            {"agent": "codex-native-ui", "name": "turn_diff", "arguments": "{}", "call_id": call},
        )
        post(
            turn,
            "function_call_output",
            {
                "call_id": call,
                "output": (
                    "diff --git a/same.txt b/same.txt\n--- a/same.txt\n+++ b/same.txt\n"
                    f"@@ -1 +1 @@\n-old\n+captured-{turn}\n"
                ),
            },
        )

    answer("first")
    receipt("first")
    answer("none")
    answer("second")
    page.add_init_script("localStorage.setItem('triune:file-opening','same')")
    page.set_viewport_size({"width": 1440, "height": 960})
    page.goto(f"{ownership.base}/c/{chat}")

    def action(turn: str) -> Locator:
        return page.locator(f'[data-message-id="codex_{turn}"]').get_by_role(
            "button", name="View changes"
        )

    expect(action("first")).to_have_count(1)
    expect(action("none")).to_have_count(0)
    expect(action("second")).to_have_count(0)
    receipt("second")
    expect(action("second")).to_have_count(1, timeout=20_000)
    expect(page.get_by_text("turn_diff", exact=True)).to_have_count(0)
    page.locator('[data-message-id="codex_second"]').hover()
    page.screenshot(path=tmp_path / "answer-action.png")
    page.get_by_role("button", name="Open view", exact=True).click()
    page.get_by_role("menuitem", name="Finder", exact=True).click()
    for turn in ("second", "first", "second"):
        page.get_by_role("tab", name="ownership-a", exact=True).click()
        action(turn).click()
        finder = page.get_by_role("tabpanel", name="Finder", exact=True).filter(visible=True)
        expect(finder.locator('[data-explorer-search-mode="changes"]')).to_have_attribute(
            "aria-pressed", "true"
        )
        finder.get_by_text(_FILE, exact=True).click()
        viewer = page.get_by_test_id("file-viewer").filter(visible=True)
        expect(viewer).to_contain_text(f"+captured-{turn}", timeout=20_000)
        assert page.locator(".dock-pane:visible").count() == 1
        if turn == "first":
            page.reload()
            expect(viewer).to_contain_text("+captured-first")
        page.screenshot(path=tmp_path / f"capture-{turn}.png")
    expect(page.get_by_role("tab", name="Finder", exact=True)).to_have_count(3)
    # Even human prompts without file edits age out an earlier selection.
    for index in range(20):
        answer(f"later-{index}")
    page.reload()
    viewer = page.get_by_test_id("file-viewer").filter(visible=True)
    expect(viewer).to_contain_text(
        re.compile("unavailable|no captured|not available", re.I), timeout=20_000
    )
    expect(viewer).not_to_contain_text("+captured-later-")
    page.screenshot(path=tmp_path / "unavailable.png")


def test_spa_chat_switch_follows_chat_workspace_for_editor_and_crud(
    page: Page, ownership: Ownership
) -> None:
    rail = _open(page, ownership)
    _entry(rail, _FILE).locator("button").first.click()
    viewer = page.get_by_test_id("file-viewer").filter(visible=True)
    expect(viewer.locator(".view-lines")).to_contain_text(_A_CONTENT.strip(), timeout=30_000)
    expect(rail.get_by_test_id("files-host-served-badge")).to_have_count(0)

    writes: list[Request] = []
    page.on("request", lambda request: writes.append(request) if request.method == "PUT" else None)
    viewer.locator(".view-lines").click()
    page.keyboard.press("ControlOrMeta+Home")
    with page.expect_response(
        lambda response: (
            response.request.method == "PUT" and response.url.endswith(f"/filesystem/{_FILE}")
        )
    ) as saved:
        page.keyboard.type("saved_on_workspace_a\n")
    assert saved.value.ok, saved.value.text()
    assert urlsplit(writes[-1].url).path == f"{ownership.resources(0)}/filesystem/{_FILE}"
    assert ownership.roots[0].joinpath(_FILE).read_text() == "saved_on_workspace_a\n" + _A_CONTENT
    assert ownership.roots[1].joinpath(_FILE).read_text() == _B_CONTENT

    _switch_chat(page, ownership)
    rail.get_by_role("tab", name="Files", exact=True).click()
    expect(_entry(rail, _FILE)).to_be_visible(timeout=30_000)
    _entry(rail, _FILE).locator("button").first.click()
    expect(viewer.locator(".view-lines")).to_contain_text(_B_CONTENT.strip(), timeout=30_000)

    rail.get_by_role("tab", name="Files", exact=True).click()
    with page.expect_response(
        lambda response: (
            response.request.method == "POST" and "/filesystem-operations" in response.url
        )
    ) as created:
        rail.get_by_role("button", name="More file actions", exact=True).click()
        page.get_by_role("menuitem", name="New file", exact=True).click()
        _apply_name(page, "created-on-b.txt")
    assert created.value.ok, created.value.text()
    assert urlsplit(created.value.url).path == f"{ownership.resources(1)}/filesystem-operations"
    assert ownership.roots[1].joinpath("created-on-b.txt").is_file()
    assert not ownership.roots[0].joinpath("created-on-b.txt").exists()
    denied = ownership.client.post(
        f"{ownership.resources(1)}/filesystem-operations",
        json={"operation": "mkdir", "path": str(ownership.roots[0] / "must-not-exist")},
    )
    assert denied.status_code == 403, denied.text
    assert not ownership.roots[0].joinpath("must-not-exist").exists()

    content = ownership.client.get(f"{ownership.resources(0)}/filesystem/{_FILE}")
    content.raise_for_status()
    assert content.json()["content"] == "saved_on_workspace_a\n" + _A_CONTENT


def test_workspace_restores_search_and_hidden_controls_without_coupling_comparisons(
    page: Page, ownership: Ownership
) -> None:
    rail = _open(page, ownership)
    quick_search = rail.get_by_role("searchbox", name="Search all files", exact=True)
    expect(quick_search).to_be_visible()
    quick_controls = quick_search.locator("..").locator("..")
    expect(
        quick_controls.get_by_role("button", name="Filename include/exclude filters", exact=True)
    ).to_be_visible()
    hide_hidden = quick_controls.get_by_role("button", name="Hide hidden files", exact=True)
    expect(hide_hidden).to_be_visible()
    hide_hidden.click()
    expect(_entry(rail, ".hidden-owner.txt")).to_have_count(0)
    show_hidden = quick_controls.get_by_role("button", name="Show hidden files", exact=True)
    expect(show_hidden).to_be_visible()
    show_hidden.click()
    expect(_entry(rail, ".hidden-owner.txt")).to_be_visible()
    rail.get_by_role("button", name="More file actions", exact=True).click()
    page.get_by_role("menuitem", name="Select files…", exact=True).click()
    _entry(rail, _FILE).get_by_role("checkbox", name=f"Select {_FILE}", exact=True).click()
    _entry(rail, ".hidden-owner.txt").get_by_role("checkbox").click()
    expect(_entry(rail, _FILE)).to_have_attribute("aria-selected", "true")
    expect(_entry(rail, ".hidden-owner.txt")).to_have_attribute("aria-selected", "true")
    rail.get_by_role("button", name="More file actions", exact=True).click()
    expect(page.get_by_role("menuitem", name="Copy selected items", exact=True)).to_be_visible()
    page.get_by_role("menuitem", name="Done selecting", exact=True).click()
    expect(rail.get_by_role("checkbox")).to_have_count(0)
    rail.get_by_role("button", name="Search content", exact=True).click()
    search = rail
    search.get_by_role("button", name="Filter files", exact=True).click()
    search.get_by_label("files to include", exact=True).fill(_FILE)
    search.get_by_label("files to exclude", exact=True).fill("ignored/**")
    search.get_by_role("searchbox", name="Search file contents").fill("workspace_a_original")
    with page.expect_response(lambda response: "/content-search?" in response.url) as searched:
        search.get_by_role("searchbox", name="Search file contents", exact=True).press("Enter")
    assert searched.value.ok, searched.value.text()
    assert urlsplit(searched.value.url).path == f"{ownership.resources(0)}/content-search"
    expect(search.get_by_role("button", name="Open same.txt at line 1")).to_be_visible()
    _switch_chat(page, ownership)
    rail.get_by_role("button", name="Search content", exact=True).click()
    expect(search.get_by_role("searchbox")).to_have_value("")
    page.locator(f'a[href="/c/{ownership.chats[0]}"]').filter(visible=True).first.click()
    rail.get_by_role("button", name="Search content", exact=True).click()
    expect(search.get_by_role("searchbox")).to_have_value("workspace_a_original")
    expect(search.get_by_label("files to include", exact=True)).to_have_value(_FILE)
    expect(search.get_by_label("files to exclude", exact=True)).to_have_value("ignored/**")
    if not search.get_by_label("files to include", exact=True).is_visible():
        search.get_by_role("button", name="Filter files", exact=True).click()
    expect(search.get_by_label("files to include", exact=True)).to_be_visible()

    rail.get_by_role("button", name="Find files", exact=True).click()
    expect(_entry(rail, ".hidden-owner.txt")).to_be_visible()
    comparison = rail.get_by_role("button", name="Diff comparison", exact=True)
    expect(comparison).to_contain_text("Uncommitted")
    rail.get_by_role("button", name="Changes", exact=True).click()
    expect(comparison).to_contain_text("Uncommitted")
    comparison.click()
    page.get_by_role("menuitem", name="Git", exact=True).press("ArrowRight")
    since = page.get_by_role("menuitem", name="Since…", exact=True)
    expect(since).not_to_have_attribute("aria-disabled", "true", timeout=20_000)
    latest = _git(ownership.roots[0], "rev-parse", "HEAD")
    since.click()
    dialog = page.get_by_role("dialog", name="Since", exact=True)
    dialog.get_by_role("combobox").click()
    page.get_by_role("option", name=re.compile(r"^Latest: Ownership fixture")).click()
    with page.expect_response(
        lambda response: "/git?" in response.url and f"base={latest}" in response.url
    ) as compared:
        dialog.get_by_role("button", name="Compare", exact=True).click()
    assert compared.value.ok, compared.value.text()
    assert urlsplit(compared.value.url).path == f"{ownership.resources(0)}/git"
    expect(comparison).to_contain_text("Since")
    rail.get_by_role("button", name="Find files", exact=True).click()
    expect(comparison).to_contain_text("Uncommitted")
    rail.get_by_role("button", name="Changes", exact=True).click()
    expect(comparison).to_contain_text("Since")


@pytest.mark.skipif(shutil.which("tmux") is None, reason="tmux unavailable")
def test_browser_manual_shell_keeps_workspace_owner_after_chat_deletion(
    page: Page, ownership: Ownership, tmp_path: Path
) -> None:
    _open(page, ownership)
    rail = page.get_by_role("complementary", name="Workspace", exact=True, include_hidden=True)
    sidebar = page.get_by_role(
        "complementary", name="Conversations", exact=True, include_hidden=True
    )
    sidebar_was_hidden = sidebar.get_attribute("aria-hidden") == "true"
    page.keyboard.press("Control+b")
    expect(sidebar).to_have_attribute("aria-hidden", "false" if sidebar_was_hidden else "true")
    page.keyboard.press("Control+b")
    page.keyboard.press("Control+i")
    expect(rail).to_have_attribute("data-state", "closed")
    page.keyboard.press("Control+i")
    expect(rail).to_have_attribute("data-state", "open")
    _switch_chat(page, ownership)
    with page.expect_response(
        lambda response: (
            response.request.method == "POST"
            and response.url.endswith(f"/workbench-workspaces/{ownership.workspaces[0]}/terminals")
        )
    ) as created:
        page.keyboard.press("Control+j")
    assert created.value.ok, created.value.text()
    terminal = created.value.json()
    endpoint = f"/v1/workbench-workspaces/{ownership.workspaces[0]}/terminals/{terminal['id']}"
    try:
        assert terminal["workspace_id"] == ownership.workspaces[0]
        assert terminal["metadata"]["root"] == str(ownership.roots[0])
        expect(rail.locator(".xterm-screen")).to_be_visible(timeout=30_000)
        page.keyboard.press("Control+j")
        listed = ownership.client.get(endpoint.rsplit("/", 1)[0])
        listed.raise_for_status()
        assert len([row for row in listed.json()["data"] if row["running"]]) == 1

        deleted = ownership.client.delete(f"/v1/sessions/{ownership.chats[0]}")
        assert deleted.status_code in {200, 204}, deleted.text
        detail = ownership.client.get(endpoint)
        detail.raise_for_status()
        assert detail.json()["running"] is True
        attach_url = ownership.base.replace("http://", "ws://").replace("https://", "wss://")
        expected = f"OWNERSHIP-SURVIVED:{ownership.roots[0]}".encode()
        output = bytearray()
        with connect(attach_url + terminal["attachPath"], open_timeout=10) as ws:
            ws.send(b"printf 'OWNERSHIP-SURVIVED:%s\\n' \"$PWD\"\n")
            deadline = time.monotonic() + 15
            while expected not in output and time.monotonic() < deadline:
                message = ws.recv(timeout=max(0.1, deadline - time.monotonic()))
                if isinstance(message, bytes):
                    output.extend(message)
        (tmp_path / "workspace-shell-output.txt").write_bytes(output)
        assert expected in output, output.decode(errors="replace")
        assert (
            ownership.client.get(f"{ownership.resources(0)}/filesystem/{_FILE}").json()["content"]
            == _A_CONTENT
        )
        assert ownership.roots[1].joinpath(_FILE).read_text() == _B_CONTENT
    finally:
        stopped = ownership.client.delete(endpoint)
        assert stopped.status_code == 200, stopped.text


@pytest.mark.skipif(shutil.which("tmux") is None, reason="tmux unavailable")
def test_manual_shell_close_stops_process_and_retains_history(
    page: Page, ownership: Ownership
) -> None:
    rail = _open(page, ownership)
    collection = f"/v1/workbench-workspaces/{ownership.workspaces[0]}/terminals"
    with page.expect_response(
        lambda response: response.request.method == "POST" and response.url.endswith(collection)
    ) as created:
        page.keyboard.press("Control+j")
    assert created.value.ok, created.value.text()
    terminal = created.value.json()
    endpoint = collection + "/" + terminal["id"]
    try:
        expect(rail.locator(".xterm-screen")).to_be_visible(timeout=30_000)
        # The shell's tab has a specific accessible label, unlike panel close controls.
        label = terminal["name"] + " · " + terminal["session"]
        close = rail.get_by_role("button", name="Close " + label, exact=True)
        close.locator("..").hover()
        close.click()
        dialog = page.get_by_role("dialog", name="Close shell?")
        expect(dialog).to_be_visible()
        with page.expect_response(
            lambda response: (
                response.request.method == "DELETE" and response.url.endswith(endpoint)
            )
        ) as stopped:
            dialog.get_by_role("button", name="Close shell", exact=True).click()
        assert stopped.value.ok, stopped.value.text()
        expect(close).to_have_count(0, timeout=15_000)
        detail = ownership.client.get(endpoint)
        detail.raise_for_status()
        assert detail.json()["state"] == "stopped"
        assert not detail.json()["running"]
        page.reload()
        expect(page.get_by_role("button", name="Close " + label, exact=True)).to_have_count(0)
        assert ownership.client.get(endpoint).json()["state"] == "stopped"
    finally:
        ownership.client.delete(endpoint).raise_for_status()


def test_explorer_size_and_menu_share_space_on_hover_and_focus(
    page: Page, ownership: Ownership
) -> None:
    panel = _open(page, ownership)
    row = _entry(panel, _FILE)
    size = row.locator("[data-file-size]")
    actions = row.get_by_role("button", name=f"Actions for {_FILE}", exact=True)
    page.mouse.move(0, 0)
    expect(size).to_have_css("opacity", "1")
    expect(actions).to_have_css("opacity", "0")
    marker = row.locator("[data-file-status]")
    expect(marker).to_have_text("M")
    marker_box = marker.bounding_box()
    before = row.bounding_box()
    row.hover()
    assert marker.bounding_box() == marker_box
    assert marker.evaluate("element => element.checkVisibility({checkOpacity: true})")
    expect(size).to_have_css("opacity", "0")
    expect(actions).to_have_css("opacity", "1")
    assert row.bounding_box() == before
    actions.click()
    expect(page.get_by_role("menuitem", name="Move to trash…", exact=True)).to_be_visible()
    page.keyboard.press("Escape")
    actions.evaluate("element => element.blur()")
    page.mouse.move(0, 0)
    expect(actions).to_have_css("opacity", "0")
    actions.focus()
    expect(actions).to_have_css("opacity", "1")
    page.keyboard.press("Enter")
    expect(page.get_by_role("menuitem", name="Copy", exact=True)).to_be_visible()
    page.keyboard.press("Escape")
    panel.get_by_role("tab", name=re.compile("^Changes")).click()
    changed = _entry(panel, _FILE)
    changed_marker = changed.locator("[data-file-status]")
    changed_action = changed.get_by_role("button", name=f"Actions for {_FILE}", exact=True)
    expect(changed_marker).to_have_text("M")
    marker_box = changed_marker.bounding_box()
    rest = changed.bounding_box()
    changed.hover()
    assert changed_marker.bounding_box() == marker_box
    assert changed_marker.evaluate("element => element.checkVisibility({checkOpacity: true})")
    expect(changed_action).to_have_css("opacity", "1")
    assert changed.bounding_box() == rest


def test_mobile_explorer_selection_is_explicit(page: Page, ownership: Ownership) -> None:
    page.set_viewport_size({"width": 390, "height": 844})
    page.goto(f"{ownership.base}/c/{ownership.chats[0]}")
    page.get_by_role("button", name="Open workspace", exact=True).click()
    panel = page.get_by_test_id("files-panel-drawer")
    expect(_entry(panel, _FILE)).to_be_visible(timeout=30_000)
    expect(panel.get_by_role("checkbox")).to_have_count(0)
    panel.get_by_role("button", name="More file actions", exact=True).click()
    page.get_by_role("menuitem", name="Select files…", exact=True).click()
    _entry(panel, _FILE).get_by_role("checkbox").click()
    _entry(panel, ".hidden-owner.txt").locator("button").first.click()
    expect(_entry(panel, _FILE)).to_have_attribute("aria-selected", "true")
    expect(_entry(panel, ".hidden-owner.txt")).to_have_attribute("aria-selected", "true")
    expect(page.get_by_test_id("file-viewer")).to_have_count(0)
    panel.get_by_role("button", name="More file actions", exact=True).click()
    expect(page.get_by_role("menuitem", name="Copy selected items", exact=True)).to_be_visible()
    page.get_by_role("menuitem", name="Done selecting", exact=True).click()
    expect(panel.get_by_role("checkbox")).to_have_count(0)
    plus = page.get_by_role("button", name="Open workspace panel", exact=True)
    expect(plus).to_be_visible()
    plus.click()
    expect(page.get_by_role("menuitem", name="New shell", exact=True)).to_be_enabled()
    page.keyboard.press("Escape")
    header = panel.locator(".workspace-control-header").first
    assert header.evaluate("element => getComputedStyle(element).overflowY") in {"hidden", "clip"}
    assert header.bounding_box()["height"] == 48


def test_explorer_modified_clicks_select_ranges_without_opening_folders(
    page: Page, ownership: Ownership
) -> None:
    folder = ownership.roots[0] / "selection-folder"
    folder.mkdir()
    (folder / "child.txt").write_text("folder child\n")
    (ownership.roots[0] / "z-selection.txt").write_text("range target\n")
    rail = _open(page, ownership)
    _entry(rail, _FILE).locator("button").first.click()
    viewer = page.get_by_test_id("file-viewer")
    expect(viewer).to_contain_text(_A_CONTENT.strip(), timeout=30_000)
    show = viewer.get_by_role("button", name="Show Finder", exact=True)
    if show.is_visible():
        show.click()
    explorer = page.get_by_role("region", name="Finder", exact=True)
    last = _entry(explorer, "z-selection.txt")
    expect(last).to_be_visible(timeout=30_000)
    last.locator("button").first.click(modifiers=["Shift"])
    expect(_entry(explorer, _FILE)).to_have_attribute("aria-selected", "true")
    expect(last).to_have_attribute("aria-selected", "true")
    directory = _entry(explorer, "selection-folder")
    button = directory.locator("button[aria-expanded]")
    expect(button).to_have_attribute("aria-expanded", "false")
    button.click(modifiers=["Control"])
    expect(directory).to_have_attribute("aria-selected", "true")
    expect(button).to_have_attribute("aria-expanded", "false")
    _entry(explorer, _FILE).locator("button").first.click(modifiers=["Control"])
    expect(_entry(explorer, _FILE)).to_have_attribute("aria-selected", "false")
    expect(last).to_have_attribute("aria-selected", "true")
    expect(directory).to_have_attribute("aria-selected", "true")
    _entry(explorer, _FILE).locator("button").first.click(modifiers=["Control"])
    expect(_entry(explorer, _FILE)).to_have_attribute("aria-selected", "true")
    button.click(modifiers=["Shift"])
    expect(button).to_have_attribute("aria-expanded", "false")
    button.click()
    expect(button).to_have_attribute("aria-expanded", "true")
    expect(_entry(explorer, "selection-folder/child.txt")).to_be_visible(timeout=15_000)
    tree = explorer.get_by_role("tree", name="Workspace files")
    bounds = tree.bounding_box()
    tree.click(position={"x": bounds["width"] / 2, "y": bounds["height"] - 5})
    expect(explorer.locator('[aria-selected="true"]')).to_have_count(0)


@pytest.mark.parametrize("mobile", [False, True], ids=["desktop", "phone"])
def test_panel_folder_scopes_files_changes_search_and_pr(
    page: Page, ownership: Ownership, mobile: bool
) -> None:
    root = ownership.roots[0]
    nested = root / "nested"
    nested.mkdir()
    (nested / "scoped.txt").write_text("nested scope sentinel\n")
    rail = _open(page, ownership)
    if mobile:
        page.set_viewport_size({"width": 390, "height": 844})
        page.get_by_role("button", name="Open workspace", exact=True).click()
    panel = page.get_by_test_id("files-panel-drawer").filter(visible=True) if mobile else rail
    _entry(panel, "nested").locator("button[aria-expanded]").dblclick()
    expect(_entry(panel, "nested/scoped.txt")).to_be_visible(timeout=30_000)
    expect(_entry(panel, _FILE)).to_have_count(0)
    tabs = (
        page.get_by_role("tablist", name="Workspace").filter(visible=True)
        if mobile
        else rail.get_by_role("toolbar", name="Workspace tabs")
    )
    panel.get_by_role("button", name="Changes", exact=True).click()
    expect(page.get_by_text("scoped.txt", exact=True)).to_be_visible(timeout=20_000)
    expect(page.get_by_text(_FILE, exact=True).filter(visible=True)).to_have_count(0)
    panel.get_by_role("button", name="Search content", exact=True).click()
    search = panel
    search.get_by_role("searchbox", name="Search file contents").fill("nested scope sentinel")
    with page.expect_response(lambda response: "/content-search?" in response.url) as result:
        search.get_by_role("searchbox", name="Search file contents", exact=True).press("Enter")
    assert result.value.ok, result.value.text()
    assert "path=nested" in result.value.url
    with page.expect_response(lambda response: "/resources/github" in response.url) as pr:
        tabs.get_by_role("tab", name="Pull Requests", exact=True).click()
    assert pr.value.ok, pr.value.text()
    assert "folder=nested" in pr.value.url
    assert f"/workbench-workspaces/{ownership.workspaces[0]}/resources/github" in pr.value.url
    expect(page.get_by_role("button", name="Select workspace", exact=True)).to_have_count(0)
    if not mobile:
        with page.expect_response(
            lambda response: (
                response.request.method == "POST" and response.url.endswith("/terminals")
            )
        ) as created:
            page.keyboard.press("ControlOrMeta+j")
        assert created.value.ok, created.value.text()
        terminal = created.value.json()
        try:
            assert created.value.request.post_data_json["cwd"] == "nested"
            assert terminal["workspace_id"] == ownership.workspaces[0]
            assert terminal["metadata"]["cwd"] == str(nested)
        finally:
            stopped = ownership.client.delete(
                f"/v1/workbench-workspaces/{ownership.workspaces[0]}/terminals/{terminal['id']}"
            )
            assert stopped.is_success, stopped.text


def test_chat_workspace_switch_guards_unsaved_file_edits(page: Page, ownership: Ownership) -> None:
    rail = _open(page, ownership)
    page.route(
        f"**/workbench-workspaces/{ownership.workspaces[0]}/resources/environments/default/filesystem/{_FILE}*",
        lambda route: (
            route.fulfill(status=503, json={"detail": "Paused save for navigation proof"})
            if route.request.method == "PUT"
            else route.continue_()
        ),
    )
    _entry(rail, _FILE).locator("button").first.click()
    viewer = page.get_by_test_id("file-viewer").filter(visible=True)
    expect(viewer.locator(".view-lines")).to_contain_text(_A_CONTENT.strip(), timeout=30_000)
    viewer.locator(".view-lines").click()
    page.keyboard.press("ControlOrMeta+Home")
    page.keyboard.type("unsaved-workspace-draft")
    _switch_chat(page, ownership)
    prompt = page.get_by_role("dialog", name="Unsaved changes", exact=True)
    expect(prompt).to_be_visible(timeout=20_000)
    expect(viewer.locator(".view-lines")).to_contain_text("unsaved-workspace-draft")
    prompt.get_by_role("button", name="Keep editing", exact=True).click()
    expect(page).to_have_url(re.compile(rf"/c/{ownership.chats[0]}(?:\?|$)"))
    expect(viewer.locator(".view-lines")).to_contain_text("unsaved-workspace-draft")
    _switch_chat(page, ownership)
    prompt.get_by_role("button", name="Discard changes", exact=True).click()
    rail.get_by_role("tab", name="Files", exact=True).click()
    _entry(rail, _FILE).locator("button").first.click()
    expect(viewer.locator(".view-lines")).to_contain_text(_B_CONTENT.strip(), timeout=20_000)
    assert ownership.roots[0].joinpath(_FILE).read_text() == _A_CONTENT
    assert ownership.roots[1].joinpath(_FILE).read_text() == _B_CONTENT
