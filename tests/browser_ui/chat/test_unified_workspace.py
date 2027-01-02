# Modified for Triune.
"""Docked workspace journeys through the built SPA and sealed backend contracts."""

from __future__ import annotations

import json
import re
from collections.abc import Iterator
from contextlib import ExitStack, contextmanager
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from email.parser import BytesParser
from email.policy import default as email_policy
from pathlib import Path
from typing import Any

import pytest
from playwright.sync_api import Locator, Page, Route, WebSocketRoute, expect

from tests._helpers.picker_routes import OWN_AGENTS
from tests.browser_ui.chat._geometry_helpers import (
    TOLERANCE,
    assert_same_vertical_center,
    box,
    right_inset,
)
from tests.browser_ui.chat.session_contract import (
    ChatSessionContract,
    chat_session_handle,
    list_payload,
    message_item,
)
from tests.browser_ui.conftest import BrowserContract


@pytest.fixture
def browser_errors(page: Page) -> Iterator[list[str]]:
    errors: list[str] = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    yield errors
    assert errors == [], "Browser runtime errors: " + "\n".join(errors)


@dataclass
class WorkspaceJourney:
    chats: list[ChatSessionContract]
    workspace: dict[str, Any]
    files: dict[str, str]
    writes: list[dict[str, Any]] = field(default_factory=list)
    stops: list[str] = field(default_factory=list)
    attachments: list[str] = field(default_factory=list)
    reject_writes: bool = False


@pytest.fixture
def workspace_journey(page: Page, browser_contract: BrowserContract) -> Iterator[WorkspaceJourney]:
    """Two real SPA conversations with explicit filesystem and shell wire contracts."""
    contract = browser_contract
    contract.json(
        "/v1/preferences/session-orchestration", {"enabled": True, "server_enabled": True}
    )
    with ExitStack() as stack:
        chats = [
            stack.enter_context(
                contextmanager(chat_session_handle)(page, contract, session_id=f"workspace-{name}")
            )
            for name in ("a", "b")
        ]
        for label, chat in zip(("Chat A", "Chat B"), chats, strict=True):
            chat.update_session(title=label, workspace="/workspace")
            chat.set_items(
                [
                    message_item(
                        f"{chat.session_id}-answer",
                        "assistant",
                        f"Answer from {label}",
                        response_id=f"{chat.session_id}-turn",
                    )
                ]
            )
            for endpoint in ("peer-messages", "branches"):
                contract.json(f"/v1/sessions/{chat.session_id}/{endpoint}", list_payload([]))
            contract.json(f"/v1/sessions/{chat.session_id}/resources/shells", list_payload([]))
            contract.json(f"/v1/sessions/{chat.session_id}/runtime-notices", {"data": []})
            contract.json(f"/v1/sessions/{chat.session_id}/comments", [])
            contract.json(
                f"/v1/sessions/{chat.session_id}/branch-lineage",
                lambda _, chat=chat: list_payload([chat.session_snapshot()]),
            )
        contract.json(
            "/v1/sessions", lambda _: list_payload([chat.session_snapshot() for chat in chats])
        )
        contract.json(
            "/v1/sessions/search/messages", {"data": [], "has_more": False, "next_cursor": None}
        )
        contract.json(
            "/health",
            {
                "sessions": {
                    chat.session_id: {"runner_online": True, "host_online": True} for chat in chats
                }
            },
        )
        workspace = {
            "id": "workspace-files",
            "root": "/workspace",
            "host_id": chats[0].host_id,
            "target_kind": "host",
            "available": True,
            "permission_level": 4,
            "capabilities": ["files", "git", "terminals"],
        }
        journey = WorkspaceJourney(
            chats,
            workspace,
            {"notes.py": "selection_target = 'keep this selection'\nprint(selection_target)\n"},
        )
        contract.json("/v1/workbench-workspaces/resolve", workspace, method="POST")
        contract.json("/v1/workbench-workspaces/workspace-files", workspace)
        environment = "/v1/workbench-workspaces/workspace-files/resources/environments/default"
        contract.json(environment, {"metadata": {"root": "/workspace"}})
        contract.json(
            f"{environment}/git",
            {**list_payload([]), "repositories": [], "source": "git", "root_is_repository": False},
        )
        contract.json(f"{environment}/changes", list_payload([]))
        contract.json(f"{environment}/search", list_payload([]))
        listing = list_payload(
            [
                {"path": name, "name": name, "type": "file", "bytes": len(content)}
                for name, content in journey.files.items()
            ]
        )
        for suffix in ("", "/", "/workspace"):
            contract.json(f"{environment}/filesystem{suffix}", listing)

        def file_content(route: Route) -> None:
            if route.request.method == "PUT":
                body = route.request.post_data_json
                journey.writes.append({"url": route.request.url, "body": body})
                if journey.reject_writes:
                    route.fulfill(status=503, json={"detail": "Fixture filesystem unavailable"})
                    return
                journey.files["notes.py"] = body["content"]
                route.fulfill(status=204)
            elif route.request.method == "GET":
                content = journey.files["notes.py"]
                route.fulfill(
                    json={
                        "object": "session.environment.filesystem.file_content",
                        "path": "notes.py",
                        "content": content,
                        "encoding": "utf-8",
                        "content_type": "text/x-python",
                        "bytes": len(content),
                    }
                )
            else:
                route.fallback()

        contract.route(contract._matcher(f"{environment}/filesystem/notes.py"), file_content)
        contract.route(
            contract._matcher(f"{environment}/filesystem/workspace/notes.py"), file_content
        )
        terminal_api = "/v1/workbench-workspaces/workspace-files/terminals"
        terminal = {
            "id": "manual-shell",
            "object": "terminal",
            "name": "shell",
            "workspace_id": workspace["id"],
            "state": "running",
            "connectivity": "connected",
            "output": "Shell fixture ready",
            "metadata": {"terminal_name": "shell", "session_key": "fixture", "running": True},
        }
        contract.json(terminal_api, list_payload([terminal]))
        contract.json(terminal_api, terminal, method="POST")
        contract.json(f"{terminal_api}/manual-shell", terminal)

        def stop(route: Route) -> None:
            journey.stops.append(route.request.url)
            route.fulfill(json={"state": "stopped"})

        contract.route(contract._matcher(f"{terminal_api}/manual-shell/stop"), stop)

        def attach(socket: WebSocketRoute) -> None:
            journey.attachments.append(socket.url)
            socket.send(b"Shell fixture ready\r\n$ ")
            socket.on_message(lambda _message: None)

        contract.websocket(
            "**/v1/workbench-workspaces/workspace-files/terminals/manual-shell/attach*", attach
        )
        yield journey


def _capture(page: Page, output_path: str, name: str) -> None:
    Path(output_path).mkdir(parents=True, exist_ok=True)
    page.screenshot(path=str(Path(output_path) / f"{name}.png"), animations="disabled")


def _assert_transcript_painted_at_top(
    page: Page, title: str, output_path: str, artifact_name: str
) -> None:
    """Visibility alone misses an opaque element hidden by an ancestor's alpha mask."""
    text = _view(page, title).get_by_text(f"Answer from {title}", exact=True)
    expect(text).to_be_visible()
    ancestors = text.evaluate(
        """element => {
          const rows = [];
          for (let node = element; node; node = node.parentElement) {
            const style = getComputedStyle(node);
            rows.push({
              tag: node.tagName, className: node.className,
              rect: node.getBoundingClientRect().toJSON(),
              color: style.color, backgroundColor: style.backgroundColor,
              opacity: style.opacity, visibility: style.visibility,
              maskImage: style.maskImage, webkitMaskImage: style.webkitMaskImage,
              maskSize: style.maskSize, maskPosition: style.maskPosition,
              clipPath: style.clipPath, overflow: style.overflow,
              filter: style.filter, transform: style.transform,
              scrollTop: node.scrollTop, clientHeight: node.clientHeight,
            });
          }
          return rows;
        }"""
    )
    Path(output_path).mkdir(parents=True, exist_ok=True)
    (Path(output_path) / f"{artifact_name}-transcript-style.json").write_text(
        json.dumps(ancestors, indent=2) + "\n"
    )
    viewport = next(row for row in ancestors if "chat-scroll-" in row["className"])
    text_rect, viewport_rect = ancestors[0]["rect"], viewport["rect"]
    assert viewport_rect["top"] <= text_rect["top"], ancestors
    assert text_rect["bottom"] <= viewport_rect["bottom"] - 32, ancestors
    for row in ancestors:
        assert float(row["opacity"]) > 0, row
        mask = row["maskImage"]
        if mask == "none":
            continue
        first_color = re.search(r"rgba?\([^)]+\)|transparent|black", mask)
        assert first_color and first_color.group().replace(" ", "") in {
            "black",
            "rgb(0,0,0)",
            "rgba(0,0,0,1)",
        }, f"Transcript top is masked: {row}"


def _view(page: Page, title: str) -> Locator:
    return page.get_by_role("tabpanel", name=title, exact=True)


def _assert_workspace_search_centered(
    page: Page, title: str, item_id: str, source_offset: int
) -> None:
    """Measure the matched view rather than an earlier retained, hidden chat."""
    view = _view(page, title)
    expect(view).to_be_visible()
    page.wait_for_function(
        """({view, item, offset}) => {
          const range = [...(CSS.highlights.get('chat-search-active') ?? [])]
            .find(range => view.contains(range.startContainer));
          if (!range || range.toString() !== 'needle') return false;
          const owner = range.startContainer.parentElement.closest('[data-search-item-id]');
          if (owner?.dataset.searchItemId !== item) return false;
          const body = owner.querySelector('.message-markdown, [data-chat-plain-text]');
          const before = document.createRange(); before.selectNodeContents(body);
          before.setEnd(range.startContainer, range.startOffset);
          if (before.toString().length !== offset) return false;
          const rect = range.getBoundingClientRect();
          const viewport = view.querySelector('[role="log"] > div').getBoundingClientRect();
          return rect.height > 0 && viewport.height > 0 &&
            Math.abs(rect.top + rect.height/2 - viewport.top - viewport.height/2) <= 1;
        }""",
        arg={"view": view.element_handle(), "item": item_id, "offset": source_offset},
        timeout=5_000,
    )
    drift = view.evaluate("""view => new Promise(resolve => {
      const samples = [];
      function tick() {
        const range = [...CSS.highlights.get('chat-search-active')]
          .find(range => view.contains(range.startContainer));
        const rect = range.getBoundingClientRect();
        const viewport = view.querySelector('[role="log"] > div').getBoundingClientRect();
        samples.push(rect.top + rect.height/2 - viewport.top - viewport.height/2);
        if (samples.length < 30) requestAnimationFrame(tick); else resolve(samples);
      }
      requestAnimationFrame(tick);
    })""")
    assert max(drift) - min(drift) < 1, drift


def _navigate_chat(page: Page, chat: ChatSessionContract) -> None:
    if page.get_by_role("button", name="Open navigation", exact=True).is_visible():
        page.get_by_role("button", name="Open navigation", exact=True).click()
    page.locator(f'aside [data-sidebar-session-id="{chat.session_id}"]').click()
    expect(page).to_have_url(chat.url)
    expect(_view(page, chat.session_snapshot()["title"])).to_be_visible()


@pytest.fixture
def usage_settings_chat(
    page: Page, browser_contract: BrowserContract, touch: bool
) -> Iterator[ChatSessionContract]:
    if touch:
        yield from chat_session_handle(page, browser_contract)
    else:
        # Model the base path injected by the server before the entry module runs.
        prefix = "/preview/triune"
        page.add_init_script(f"window.__TRIUNE_BASE_PATH__ = {json.dumps(prefix)}")
        prefixed = BrowserContract(
            context=page.context, base_url=browser_contract.base_url + prefix
        )
        yield from chat_session_handle(page, prefixed)


@pytest.mark.parametrize(
    "touch",
    [
        pytest.param(False, id="desktop-prefixed"),
        pytest.param(
            True, id="phone-touch", marks=pytest.mark.browser_context_args(has_touch=True)
        ),
    ],
)
def test_usage_report_lives_in_settings(
    page: Page, usage_settings_chat: ChatSessionContract, output_path: str, touch: bool
) -> None:
    chat = usage_settings_chat
    today = datetime.now(UTC).replace(hour=12, minute=0, second=0, microsecond=0)
    activity = [
        (today - timedelta(days=1), "Recent deployment audit", 2.50),
        (today - timedelta(days=18), "Earlier model evaluation", 6.25),
    ]
    chat.contract.json(
        "/v1/info",
        {"single_user": True, "accounts_enabled": False, "features": {"usage_page": True}},
    )
    chat.contract.json(
        "/v1/preferences/session-orchestration", {"enabled": True, "server_enabled": True}
    )
    chat.contract.json(
        "/v1/usage",
        {
            "cost_today": 0.0,
            "cost_last_7d": 2.50,
            "cost_last_30d": 8.75,
            "total_cost_usd": 8.75,
            "daily_costs": [
                {"day": day.date().isoformat(), "cost_usd": cost}
                for day, _, cost in reversed(activity)
            ],
            "sessions": [
                {
                    "id": chat.session_id if index == 0 else "earlier-evaluation",
                    "created_at": int(day.timestamp()) - 300,
                    "updated_at": int(day.timestamp()),
                    "title": title,
                    "cost_usd": cost,
                    "models": {"fixture-model": cost},
                    "harness": "codex-native",
                    "other_harnesses": [],
                    "llm_model": "fixture-model",
                    "agent_name": None,
                }
                for index, (day, title, cost) in enumerate(activity)
            ],
        },
    )
    page.set_viewport_size({"width": 390 if touch else 1440, "height": 900})
    page.emulate_media(reduced_motion="reduce")
    page.goto(chat.url)
    expect(page.get_by_label("Message the agent", exact=True)).to_be_visible()
    activate = Locator.tap if touch else Locator.click
    if touch:
        activate(page.get_by_role("button", name="Open navigation", exact=True))
    settings = page.get_by_role("link", name="Settings", exact=True)
    expect(settings).to_be_visible()
    expect(page.get_by_role("link", name="Usage", exact=True)).to_have_count(0)
    expect(page.get_by_test_id("usage-nav")).to_have_count(0)
    activate(settings)

    directory = page.get_by_role("navigation", name="Settings sections")
    general = directory.get_by_role("region", name="General", exact=True)
    usage = general.get_by_role("link", name="Usage", exact=True)
    expect(usage).to_be_visible()
    links = general.get_by_role("link").all_text_contents()
    labels = [label.strip() for label in links]
    assert labels[labels.index("Appearance") + 1] == "Usage"
    expect(usage.locator("svg.lucide-wallet")).to_be_visible()
    _capture(page, output_path, "directory")
    activate(usage)

    usage_url = f"{chat.base_url}/settings/usage"
    expect(page).to_have_url(usage_url)
    detail = page.get_by_label("Settings detail")
    title_area = page.get_by_role("banner", name="Application") if touch else detail
    heading = title_area.get_by_role("heading", name="Usage", exact=True)
    expect(heading).to_be_visible()
    for label in ("Daily cost", "Cost by harness", "Cost by model", "Sessions"):
        expect(detail.get_by_role("heading", name=label, exact=True)).to_be_visible()
    table = detail.get_by_role("table")
    recent = table.get_by_role("link", name=activity[0][1], exact=True)
    older = table.get_by_role("link", name=activity[1][1], exact=True)
    expect(recent).to_have_attribute("href", re.compile(rf"/c/{chat.session_id}$"))
    expect(older).to_be_visible()
    expect(page.get_by_text("$8.75", exact=True)).to_be_visible()
    assert page.evaluate(
        "document.documentElement.scrollWidth <= document.documentElement.clientWidth"
    )
    for label in ("7 days", "30 days", "90 days", "All time", "Custom"):
        preset = page.get_by_role("button", name=label, exact=True)
        expect(preset).to_be_visible()
        bounds = box(preset)
        assert bounds["x"] >= 0
        assert bounds["x"] + bounds["width"] <= page.viewport_size["width"] + TOLERANCE
    _capture(page, output_path, "report")

    activate(page.get_by_role("button", name="7 days", exact=True))
    expect(recent).to_be_visible()
    expect(older).to_have_count(0)
    expect(page.get_by_text("1 session", exact=True)).to_be_visible()
    activate(page.get_by_role("button", name="Custom", exact=True))
    dates = page.locator('input[type="date"]')
    expect(dates).to_have_count(2)
    dates.first.fill(activity[1][0].date().isoformat())
    dates.last.fill(activity[1][0].date().isoformat())
    expect(recent).to_have_count(0)
    expect(older).to_be_visible()

    # A legacy bookmark replaces its own browser-history entry.
    page.goto(chat.url)
    suffix = "?source=bookmark%2Fweekly#sessions"
    page.goto(f"{chat.base_url}/usage{suffix}")
    expect(page).to_have_url(f"{usage_url}{suffix}")
    expect(heading).to_be_visible()
    page.go_back()
    expect(page).to_have_url(chat.url)


def test_opening_session_preserves_sidebar_scroll(
    page: Page, workspace_journey: WorkspaceJourney, browser_contract: BrowserContract
) -> None:
    first, second = workspace_journey.chats
    rows = [
        {**first.session_snapshot(), "id": f"sidebar-filler-{index}", "title": f"Session {index}"}
        for index in range(32)
    ]
    for row in rows:
        browser_contract.json(f"/v1/sessions/{row['id']}/items", list_payload([]))
    rows.insert(10, first.session_snapshot())
    rows.insert(21, second.session_snapshot())
    for index, row in enumerate(rows):
        row["updated_at"] -= index
    browser_contract.json("/v1/sessions", list_payload(rows))
    page.set_viewport_size({"width": 1440, "height": 600})
    page.goto(first.url)
    expect(_view(page, "Chat A")).to_be_visible()
    sidebar_list = page.locator('aside nav[data-scrollbar="hidden"]')

    for chat, edge in ((second, "bottom"), (first, "top")):
        row = sidebar_list.locator(f'[data-sidebar-session-id="{chat.session_id}"]')
        link = row.get_by_role("link")
        before = link.evaluate(
            """(link, edge) => {
                const list = link.closest('nav');
                const linkBounds = link.getBoundingClientRect();
                const listBounds = list.getBoundingClientRect();
                list.scrollTop += edge === 'top'
                    ? linkBounds.top - listBounds.top - 8
                    : linkBounds.bottom - listBounds.bottom + 8;
                return list.scrollTop;
            }""",
            edge,
        )
        link.click()
        expect(page).to_have_url(chat.url)
        expect(link).to_have_attribute("aria-current", "page")
        # A smooth centering animation can start after the route has committed.
        page.wait_for_timeout(500)
        assert sidebar_list.evaluate("list => list.scrollTop") == before


def _phone_views(page: Page) -> Locator:
    bar = page.get_by_role("banner", name="Application")
    bar.locator("[data-views-trigger]").click()
    views = page.get_by_role("dialog", name="Views", exact=True)
    expect(views).to_be_visible()
    return views


def _open(page: Page, title: str) -> None:
    if page.viewport_size and page.viewport_size["width"] < 768:
        _phone_views(page).get_by_role("button", name=title, exact=True).last.click()
        return
    page.get_by_role("button", name="Open view", exact=True).click()
    page.get_by_role("menuitem", name=title, exact=True).click()


@pytest.mark.parametrize("width", [390, 1440])
def test_linked_pr_selector_matches_toolbar_controls(
    page: Page,
    workspace_journey: WorkspaceJourney,
    browser_errors: list[str],
    width: int,
    output_path: str,
) -> None:
    chat = workspace_journey.chats[0]
    root = f"/v1/workbench-workspaces/{workspace_journey.workspace['id']}/resources/github"
    link = {
        "url": "https://github.com/example/project/pull/42",
        "host": "github.com",
        "repository": "example/project",
        "number": 42,
        "title": "Review the shared toolbar",
        "relationship": "attached",
    }
    chat.contract.json(
        root,
        {
            "object": "session.github.info",
            "tracking_available": True,
            "selected_pr_url": link["url"],
            "prs": [link],
            "available": True,
            "gh_available": True,
            "authenticated": True,
            "branch": "toolbar",
            "base_ref": "main",
            "repo": {"name_with_owner": link["repository"]},
            "pr": {
                **link,
                "state": "OPEN",
                "is_draft": False,
                "author": "reviewer",
                "base_ref": "main",
                "head_ref": "toolbar",
                "checks": {"passing": 0, "failing": 0, "pending": 0, "total": 0, "runs": []},
            },
        },
    )
    chat.contract.json(
        f"{root}/changes",
        list_payload(
            [{"path": "toolbar.ts", "status": "modified", "lines_added": 1, "lines_removed": 1}]
        ),
    )
    chat.contract.json(f"{root}/diff", {"patch": ""})
    page.set_viewport_size({"width": width, "height": 900})
    page.goto(chat.url)
    expect(_view(page, "Chat A").get_by_label("Message the agent")).to_be_visible()
    chat.wait_for_stream()
    _open(page, "Finder")
    finder_toggle = _view(page, "Finder").get_by_role("button", name="Show hidden files")
    expect(finder_toggle).to_be_visible()
    finder_surface = finder_toggle.locator("[data-header-action-surface]")
    radius = finder_surface.evaluate("el => getComputedStyle(el).borderRadius")
    muted = finder_toggle.locator("svg").evaluate("el => getComputedStyle(el).color")
    _open(page, "Pull Requests")

    panel = page.get_by_role("tabpanel", name=re.compile("pull requests", re.IGNORECASE))
    expect(panel).to_be_visible()
    trigger = panel.get_by_role("combobox", name="Session pull request")
    assert box(trigger.locator("[data-slot=select-value]"))["width"] > 0
    expect(trigger).to_have_css("height", "28px")
    expect(trigger).to_have_css("border-radius", "8px")
    for label in ("Refresh", "Link a PR", "Unlink PR"):
        action = panel.get_by_role("button", name=label, exact=True)
        expect(action).to_be_in_viewport(ratio=1)
        expect(action).to_have_css("width", "28px")
        expect(action.locator("svg")).to_have_css("color", muted)
        surface = action.locator("[data-header-action-surface]")
        expect(surface).to_have_css("height", "28px")
        expect(surface).to_have_css("width", "28px")
        expect(surface).to_have_css("border-radius", radius)

    trigger.focus()
    trigger.press("Enter")
    option = page.get_by_role("option", name="example/project #42 — Review the shared toolbar")
    expect(option).to_be_visible()
    page.keyboard.press("Escape")
    expect(trigger).to_be_focused()
    trigger.press("Tab")
    refresh = panel.get_by_role("button", name="Refresh", exact=True)
    expect(refresh).to_be_focused()
    expect(refresh).to_have_css("outline-style", "solid")
    expect(refresh.locator("[data-header-action-surface]")).to_have_css("box-shadow", "none")
    link_button = panel.get_by_role("button", name="Link a PR")
    link_button.click()
    expect(link_button).to_have_attribute("aria-expanded", "true")
    url = panel.get_by_role("textbox", name="Pull request URL")
    expect(url).to_be_focused()
    url.press("Escape")
    expect(link_button).to_have_attribute("aria-expanded", "false")
    _capture(page, output_path, f"pr-toolbar-{width}")

    panel.get_by_role("tab", name="Changes", exact=True).click()
    panel.get_by_role("button", name="Hide file list").click()
    expect(panel.get_by_role("button", name="Show file list")).to_have_attribute(
        "aria-expanded", "false"
    )
    diff_toggle = panel.get_by_role("button", name=re.compile("Switch to .* view"))
    previous = diff_toggle.get_attribute("aria-pressed")
    page.mouse.move(0, 0)
    original_ink = diff_toggle.locator("svg").evaluate("el => getComputedStyle(el).color")
    diff_toggle.click()
    page.mouse.move(0, 0)
    expect(diff_toggle.locator("svg")).not_to_have_css("color", original_ink)
    expect(diff_toggle).to_have_attribute(
        "aria-pressed", "false" if previous == "true" else "true"
    )
    panel.get_by_role("button", name="Collapse all diffs").click()
    expect(panel.get_by_role("button", name="Expand all diffs")).to_be_visible()
    assert browser_errors == []


def test_explorer_changes_toolbar_orders_and_applies_filename_filters(
    page: Page, workspace_journey: WorkspaceJourney
) -> None:
    chat = workspace_journey.chats[0]
    workspace_id = workspace_journey.workspace["id"]
    git = f"/v1/workbench-workspaces/{workspace_id}/resources/environments/default/git"
    files = [
        {
            "object": "session.environment.filesystem.entry",
            "path": name,
            "name": name,
            "status": "modified",
            "bytes": 20,
            "lines_added": 1,
            "lines_removed": 0,
            "repository": workspace_journey.workspace["root"],
        }
        for name in ("app.ts", "app.test.ts", "guide.md")
    ]
    chat.contract.json(
        git,
        {
            **list_payload(files),
            "repositories": [workspace_journey.workspace["root"]],
            "source": "git",
            "root_is_repository": True,
        },
    )
    page.set_viewport_size({"width": 1440, "height": 900})
    page.goto(chat.url)
    expect(_view(page, "Chat A").get_by_label("Message the agent")).to_be_visible()
    chat.wait_for_stream()
    _open(page, "Finder")
    explorer = _view(page, "Finder")
    explorer.get_by_role("button", name="Changes").click()
    search = explorer.get_by_role("searchbox", name="Search changed files")
    filter_button = explorer.get_by_role("button", name="Filename include/exclude filters")
    eye = explorer.get_by_role("button", name="Show hidden files")
    expect(search).to_be_visible()
    expect(filter_button).to_be_visible()
    expect(eye).to_be_visible()
    search_box = search.bounding_box()
    filter_box = filter_button.bounding_box()
    eye_box = eye.bounding_box()
    assert search_box and filter_box and eye_box
    assert search_box["x"] < filter_box["x"] < eye_box["x"]

    changed = explorer.get_by_role("tree", name="Changed files")
    expect(changed.get_by_text("guide.md", exact=True)).to_be_visible()
    filter_button.click()
    explorer.get_by_role("textbox", name="files to include").fill("*.ts")
    expect(changed.get_by_text("guide.md", exact=True)).to_have_count(0)
    expect(changed.get_by_text("app.test.ts", exact=True)).to_be_visible()
    explorer.get_by_role("textbox", name="files to exclude").fill("*.test.ts")
    expect(changed.get_by_text("app.test.ts", exact=True)).to_have_count(0)
    expect(changed.get_by_text("app.ts", exact=True)).to_be_visible()


def _command(page: Page, label: str) -> None:
    palette = page.get_by_role("dialog", name="Command palette", exact=True)
    expect(palette).to_have_count(0)
    page.get_by_role("button", name="Search or run a command", exact=True).click()
    page.get_by_test_id("command-palette-input").fill(label)
    page.get_by_role("option", name=label, exact=True).click()
    expect(palette).to_have_count(0)


def _assert_desktop_open(page: Page) -> None:
    button = page.get_by_role("banner", name="Application").get_by_role(
        "button", name="Open view", exact=True
    )
    glyph = button.locator("svg")
    # A small leading-icon button has a 14 px glyph inside its 16 px box.
    expect(glyph).to_have_css("padding", "1px")
    assert box(glyph)["width"] == pytest.approx(16, abs=TOLERANCE)
    assert_same_vertical_center(box(button), box(glyph))
    bounds = box(button)
    icon = box(glyph)
    label = box(button.get_by_text("Open", exact=True))
    assert_same_vertical_center(bounds, label)
    leading = icon["x"] - bounds["x"]
    gap = label["x"] - icon["x"] - icon["width"]
    assert leading > 0 and gap > 0
    assert right_inset(bounds, label) == pytest.approx(leading + gap, abs=TOLERANCE)
    search = box(page.locator("[data-workbench-search]"))
    assert bounds["x"] - search["x"] - search["width"] == pytest.approx(8, abs=TOLERANCE)


def _action(page: Page, title: str, action: str) -> None:
    assert action == "Keep open across chats"
    page.get_by_role("tab", name=title, exact=True).hover()
    page.get_by_role("button", name=f"Pin {title}", exact=True).click()


def _drag_view(page: Page, title: str, target: str, edge: str) -> None:
    source = page.get_by_role("tab", name=title, exact=True)
    pane = page.locator(".dock-pane").filter(has=page.get_by_role("tab", name=target, exact=True))
    bounds = source.bounding_box()
    assert bounds
    page.mouse.move(bounds["x"] + bounds["width"] / 2, bounds["y"] + bounds["height"] / 2)
    page.mouse.down()
    page.mouse.move(
        bounds["x"] + bounds["width"] / 2 + 12, bounds["y"] + bounds["height"] / 2, steps=3
    )
    zone = pane.locator(f'.dock-drop-zone[data-edge="{edge}"]')
    expect(zone).to_be_visible()
    zone.hover()
    expect(zone).to_have_attribute("data-over", "true")
    page.mouse.up()
    expect(page.locator(".dock-drop-overlay")).to_have_count(0)


def _saved_dock(page: Page) -> dict[str, Any]:
    return page.evaluate("""() => {
      const key = Object.keys(localStorage).find(key => key.startsWith('triune:dock:v1:'));
      return key ? JSON.parse(localStorage.getItem(key)) : null;
    }""")


def _admission_payload(route: Route) -> dict[str, Any]:
    request = route.request
    content_type = request.headers["content-type"]
    if content_type.startswith("application/json"):
        return request.post_data_json
    message = BytesParser(policy=email_policy).parsebytes(
        f"Content-Type: {content_type}\r\nMIME-Version: 1.0\r\n\r\n".encode()
        + (request.post_data_buffer or b"")
    )
    metadata = next(
        part
        for part in message.iter_parts()
        if part.get_param("name", header="content-disposition") == "metadata"
    )
    return json.loads(metadata.get_content())


@pytest.mark.parametrize("density", ["comfortable", "compact"])
@pytest.mark.parametrize("theme", ["light", "dark"])
def test_unified_chat_draft_layout_and_global_commands(
    page: Page,
    workspace_journey: WorkspaceJourney,
    output_path: str,
    browser_errors: list[str],
    density: str,
    theme: str,
) -> None:
    chat = workspace_journey.chats[0]
    page.set_viewport_size({"width": 1440, "height": 1000})
    page.goto(chat.url)
    page.evaluate(
        """({density, theme}) => {
      document.documentElement.dataset.listDensity = density;
      document.documentElement.classList.toggle('dark', theme === 'dark');
    }""",
        {"density": density, "theme": theme},
    )
    expect(page.get_by_role("banner", name="Application")).to_be_visible()
    composer = page.get_by_label("Message the agent")
    expect(composer).to_be_visible()
    composer.fill("A draft retained through layout changes")
    expect(composer).to_have_value("A draft retained through layout changes")
    # Palette actions prove command wiring without claiming delivery of reserved browser chords.
    _command(page, "New view")
    page.get_by_role("menuitem", name="Finder", exact=True).click()
    expect(page.locator(".dock-pane:not([hidden])")).to_have_count(1)
    expect(_view(page, "Finder")).to_be_visible()
    _command(page, "Previous view")
    expect(composer).to_be_visible()
    _command(page, "Next view")
    expect(_view(page, "Finder")).to_be_visible()
    _command(page, "Close focused view")
    expect(page.get_by_role("tab", name="Finder", exact=True)).to_have_count(0)
    _command(page, "Reopen closed view")
    expect(_view(page, "Finder")).to_be_visible()
    page.get_by_role("tab", name="Chat A", exact=True).click()
    page.get_by_role("button", name="Search or run a command").click()
    page.get_by_test_id("command-palette-input").fill("Orchestration")
    expect(page.get_by_role("option", name="Orchestration", exact=True)).to_be_visible()
    _capture(page, output_path, "palette-before-escape")
    page.get_by_test_id("command-palette-input").press("Escape")
    expect(page.get_by_role("dialog", name="Command palette")).to_have_count(0)
    expect(composer).to_have_value("A draft retained through layout changes")
    page.get_by_role("button", name="Close navigation", exact=True).click()
    _assert_desktop_open(page)
    _capture(page, output_path, "workspace-desktop")
    page.set_viewport_size({"width": 390, "height": 844})
    bar = page.get_by_role("banner", name="Application")
    title = bar.get_by_role("button", name="Chat A", exact=True)
    expect(title).to_be_visible()
    expect(page.locator(".dock-pane-header")).to_have_count(0)
    expect(bar.get_by_role("button", name="Conversation actions")).to_be_visible()
    assert box(_view(page, "Chat A"))["y"] == pytest.approx(
        box(bar)["y"] + box(bar)["height"], abs=TOLERANCE
    )
    views = _phone_views(page)
    views.get_by_role("button", name="Finder", exact=True).first.press("Enter")
    finder = bar.get_by_role("button", name="Finder", exact=True)
    expect(finder).to_be_focused()
    expect(_view(page, "Finder")).to_be_visible()
    _command(page, "New view")
    expect(views).to_be_visible()
    page.keyboard.press("Escape")
    expect(finder).to_be_focused()
    _phone_views(page).get_by_role("button", name="Chat A", exact=True).click()
    expect(title).to_be_focused()
    expect(composer).to_have_value("A draft retained through layout changes")
    _capture(page, output_path, "workspace-mobile")
    page.reload()
    expect(composer).to_have_value("A draft retained through layout changes")
    assert browser_errors == []


@pytest.mark.parametrize("touch", [False, True], ids=["desktop", "touch"])
@pytest.mark.browser_context_args(has_touch=True)
def test_settings_back_preserves_focused_view_and_draft(
    page: Page, workspace_journey: WorkspaceJourney, output_path: str, touch: bool
) -> None:
    chat = workspace_journey.chats[0]
    page.set_viewport_size(
        {"width": 390, "height": 844} if touch else {"width": 1440, "height": 1000}
    )
    page.goto(chat.url)
    composer = page.get_by_label("Message the agent")
    composer.fill("Keep this draft while changing settings")
    _open(page, "Finder")
    expect(_view(page, "Finder")).to_be_visible()
    if touch:
        page.get_by_role("button", name="Open navigation", exact=True).tap()
        page.get_by_role("link", name="Settings", exact=True).tap()
        directory = page.get_by_role("navigation", name="Settings sections")
        expect(directory).to_be_visible()
        directory.get_by_role("link", name="Appearance", exact=True).tap()
        expect(page.get_by_role("heading", name="Appearance", level=1)).to_be_visible()
        expect(page.get_by_role("button", name="Back", exact=True)).to_have_count(0)
        page.get_by_role("button", name="Back to Settings", exact=True).tap()
        expect(directory).to_be_visible()
    else:
        page.get_by_role("link", name="Settings", exact=True).click()
        expect(page.get_by_role("heading", name="General", level=1, exact=True)).to_be_visible()
    back = page.get_by_role("button", name="Back", exact=True)
    expect(back).to_be_visible()
    expect(page.get_by_role("link", name="Settings", exact=True)).to_have_count(0)
    _capture(page, output_path, "settings-back-touch" if touch else "settings-back-desktop")
    if touch:
        history_index = page.evaluate("history.state.idx")
        back.tap()
    else:
        page.get_by_test_id("settings-nav-appearance").click()
        expect(page.get_by_role("heading", name="Appearance", exact=True)).to_be_visible()
        page.get_by_role("button", name="Open view", exact=True).click()
        menu = page.get_by_role("menu")
        expect(menu).to_be_visible()
        page.keyboard.press("Escape")
        expect(menu).not_to_be_visible()
        expect(back).to_be_visible()
        page.get_by_role("button", name="Search or run a command").click()
        palette = page.get_by_role("dialog", name="Command palette")
        expect(palette).to_be_visible()
        page.keyboard.press("Escape")
        expect(palette).not_to_be_visible()
        expect(back).to_be_visible()
        history_index = page.evaluate("history.state.idx")
        page.get_by_test_id("ui-font-size-input").press("Escape")
    expect(page).to_have_url(chat.url)
    assert page.evaluate("history.state.idx") == history_index
    expect(_view(page, "Finder")).to_be_visible()
    if touch:
        _phone_views(page).get_by_role("button", name="Chat A", exact=True).tap()
    else:
        page.get_by_role("tab", name="Chat A", exact=True).click()
    expect(composer).to_have_value("Keep this draft while changing settings")

    # A fresh document at Settings can still reveal the saved Workbench.
    page.goto(f"{chat.base_url}/settings/appearance?view=workbench")
    expect(page.get_by_role("heading", name="Appearance", exact=True)).to_be_visible()
    if touch:
        page.get_by_role("button", name="Back to Settings", exact=True).tap()
        expect(page).to_have_url(f"{chat.base_url}/settings?view=workbench")
        back.tap()
    else:
        back.click()
    expect(page).to_have_url(re.compile(r"/\?view=workbench$"))
    expect(composer).to_have_value("Keep this draft while changing settings")


def test_busy_workspace_moves_resize_and_targeted_send(
    page: Page,
    workspace_journey: WorkspaceJourney,
    output_path: str,
    browser_errors: list[str],
) -> None:
    journey = workspace_journey
    first, second = journey.chats
    page.set_viewport_size({"width": 1920, "height": 1080})
    page.goto(first.url)
    first_draft = _view(page, "Chat A").get_by_label("Message the agent")
    expect(first_draft).to_be_visible()
    first_draft.fill("Draft only for A")
    _navigate_chat(page, second)
    second_draft = _view(page, "Chat B").get_by_label("Message the agent")
    second_draft.fill("Send only to B")
    page.locator(f'aside [data-sidebar-session-id="{first.session_id}"]').click(button="right")
    page.get_by_role("menuitem", name="Open to side", exact=True).click()
    expect(first_draft).to_be_visible()
    expect(second_draft).to_be_visible()
    first_draft.click()
    _open(page, "Finder")
    explorer = _view(page, "Finder")
    expect(explorer).to_be_visible()
    explorer.get_by_text("notes.py", exact=True).click()
    preview = _view(page, "notes.py")
    editor = preview.locator(".monaco-editor").first
    expect(editor).to_be_visible(timeout=30_000)
    expect(editor.locator(".view-lines")).to_contain_text("selection_target", timeout=30_000)
    _drag_view(page, "notes.py", "Chat A", "bottom")
    page.get_by_role("button", name="Close navigation", exact=True).click()
    expect(first_draft).to_have_value("Draft only for A")
    expect(second_draft).to_have_value("Send only to B")
    for title in ("Chat A", "Chat B", "Finder", "notes.py"):
        expect(_view(page, title)).to_be_visible()
    _assert_transcript_painted_at_top(page, "Chat A", output_path, "busy-chat-a")
    _assert_transcript_painted_at_top(page, "Chat B", output_path, "busy-chat-b")
    editor_bounds = editor.bounding_box()
    assert editor_bounds and editor_bounds["height"] >= 200, editor_bounds
    assert page.locator('.dock-pane[data-focused="true"]').count() == 1
    _capture(page, output_path, "busy-four-views")
    editor_input = editor.get_by_role("textbox", name="Editor content", exact=True)
    editor_input.focus()
    expect(editor_input).to_be_focused()
    editor_input.press("Control+Home")
    editor_input.press("Shift+ArrowRight")
    editor_input.press("Shift+ArrowRight")
    editor_input.press("Shift+ArrowRight")
    expect(editor.locator(".selected-text").first).to_be_visible()
    editor.evaluate(
        """el => {
          window.__workspaceEditor = el;
          window.__workspaceInput = el.querySelector('textarea');
        }"""
    )
    _capture(page, output_path, "busy-four-views-selection")
    _drag_view(page, "notes.py", "Chat A", "right")
    assert editor.evaluate(
        """el => el === window.__workspaceEditor &&
          el.querySelector('textarea') === window.__workspaceInput"""
    )
    expect(editor.locator(".selected-text").first).to_be_visible()
    divider = page.get_by_role("separator", name="Resize panes", exact=True).first
    before = divider.get_attribute("aria-valuenow")
    divider.focus()
    page.keyboard.press("ArrowRight")
    expect(divider).not_to_have_attribute("aria-valuenow", before or "")
    assert editor.evaluate("el => el === window.__workspaceEditor")
    expect(editor.locator(".selected-text").first).to_be_visible()
    # The request is owned by B even when A receives focus before acknowledgement.
    pending_send: list[Route] = []

    def capture_send(route: Route) -> None:
        if route.request.method != "POST":
            route.fallback()
            return
        second.event_posts.append({"url": route.request.url, "body": route.request.post_data_json})
        pending_send.append(route)

    second.contract.route(
        second.contract._matcher(f"/v1/sessions/{second.session_id}/events"), capture_send
    )
    with page.expect_request(
        lambda request: (
            request.method == "POST" and request.url.endswith(f"/{second.session_id}/events")
        )
    ):
        second_draft.press("Enter")
    first_draft.click()
    assert len(pending_send) == 1
    pending_send[0].fulfill(json=second.event_ack)
    expect(second_draft).to_have_value("")
    expect(first_draft).to_have_value("Draft only for A")
    assert len(second.event_posts) == 1
    assert first.event_posts == []
    assert "Send only to B" in json.dumps(second.event_posts[0]["body"])
    assert second.session_id in second.event_posts[0]["url"]
    _capture(page, output_path, "busy-moved-resized-targeted-send")
    assert journey.stops == []
    assert browser_errors == []


def test_saved_a_b_a_pin_composition_and_mobile_navigation(
    page: Page,
    workspace_journey: WorkspaceJourney,
    output_path: str,
    browser_errors: list[str],
) -> None:
    first, second = workspace_journey.chats
    page.set_viewport_size({"width": 1600, "height": 1000})
    page.goto(first.url)
    composer = _view(page, "Chat A").get_by_label("Message the agent")
    expect(composer).to_be_visible()
    composer.fill("Saved A draft")
    page.get_by_role("button", name="Open view", exact=True).click()
    expect(page.get_by_role("menuitem", name="Changes", exact=True)).to_have_count(0)
    page.get_by_role("menuitem", name="Finder", exact=True).click()
    explorer = _view(page, "Finder")
    changes_toggle = explorer.get_by_role("button", name="Changes")
    expect(changes_toggle).to_have_attribute("aria-pressed", "false")
    expect(explorer.get_by_role("tree", name="Workspace files")).to_be_visible()
    changes_toggle.click()
    expect(changes_toggle).to_have_attribute("aria-pressed", "true")
    expect(explorer.get_by_role("tree", name="Changed files")).to_be_visible()
    composer.click()
    saved_a = _saved_dock(page)["chats"][0]["layout"]
    _navigate_chat(page, second)
    _open(page, "Finder")
    _action(page, "Finder", "Keep open across chats")
    pinned = _saved_dock(page)["pins"]["views"][0]
    explorer_node = _view(page, "Finder").element_handle()
    assert explorer_node
    _navigate_chat(page, first)
    changed_id = next(view["id"] for view in saved_a["views"] if view["kind"] == "files")
    changed_explorer = page.locator(f'[data-dock-view="{changed_id}"]')
    pinned_explorer = page.locator(f'[data-dock-view="{pinned["id"]}"]')
    expect(changed_explorer.get_by_role("button", name="Changes")).to_have_attribute(
        "aria-pressed", "true"
    )
    expect(pinned_explorer.get_by_role("button", name="Changes")).to_have_attribute(
        "aria-pressed", "false"
    )
    expect(composer).to_have_value("Saved A draft")
    assert explorer_node.evaluate("el => el.isConnected")
    stored = _saved_dock(page)
    assert (
        next(
            chat["layout"]
            for chat in stored["chats"]
            if chat["conversationId"] == first.session_id
        )
        == saved_a
    )
    assert stored["pins"]["views"][0] == pinned
    explorer_box = pinned_explorer.bounding_box()
    changes_box = changed_explorer.bounding_box()
    assert explorer_box and changes_box
    assert explorer_box["x"] >= changes_box["x"] + changes_box["width"] - 2
    page.get_by_role("button", name="Close navigation", exact=True).click()
    _assert_transcript_painted_at_top(page, "Chat A", output_path, "saved-chat-a")
    _capture(page, output_path, "saved-a-global-explorer")
    page.set_viewport_size({"width": 390, "height": 844})
    _phone_views(page).get_by_role("button", name=re.compile("^Finder ")).last.click()
    expect(pinned_explorer).to_be_visible()
    _phone_views(page).get_by_role("button", name=re.compile("^Chat A")).click()
    expect(composer).to_have_value("Saved A draft")
    assert explorer_node.evaluate("el => el.isConnected")
    expect(page.locator(".dock-tabs:visible")).to_have_count(0)
    _capture(page, output_path, "mobile-saved-a-draft")
    page.reload()
    expect(composer).to_have_value("Saved A draft")
    assert _saved_dock(page)["pins"]["views"][0] == pinned
    assert browser_errors == []


def test_closing_shell_view_detaches_without_stopping_process(
    page: Page,
    workspace_journey: WorkspaceJourney,
    output_path: str,
    browser_errors: list[str],
) -> None:
    journey = workspace_journey
    chat = journey.chats[0]
    chat.contract.json("/v1/workbench-workspaces", list_payload([journey.workspace]))
    chat.contract.json("/v1/workbench-workspaces", journey.workspace, method="POST")
    filesystem = f"/v1/hosts/{chat.host_id}/filesystem"
    chat.contract.json(filesystem, list_payload([]))
    chat.contract.json(f"{filesystem}{journey.workspace['root']}", list_payload([]))
    page.set_viewport_size({"width": 1440, "height": 1000})
    page.goto(journey.chats[0].url)
    expect(_view(page, "Chat A").get_by_label("Message the agent")).to_be_visible()
    _open(page, "Terminal")
    terminal = _view(page, "shell · fixture")
    expect(terminal.locator(".xterm")).to_be_visible(timeout=30_000)
    refresh = terminal.get_by_role("button", name="Refresh shell", exact=True)
    stop = terminal.get_by_role("button", name="Stop shell", exact=True)
    page.get_by_role("button", name="Close navigation", exact=True).click()
    touch = page.evaluate("matchMedia('(pointer: coarse)').matches")
    for width in (1440, 390):
        page.set_viewport_size({"width": width, "height": 900})
        if width == 390:
            _phone_views(page).get_by_role("button", name=re.compile("^shell · fixture")).click()
        else:
            page.get_by_role("tab", name="shell · fixture", exact=True).click()
        surface = refresh.locator("[data-header-action-surface]")
        expect(refresh).to_have_css("width", "44px" if touch else "28px")
        expect(surface).to_have_css("width", "28px")
        expect(surface).to_have_css("height", "28px")
        with page.expect_response("**/terminals/manual-shell"):
            refresh.click()
        stop_surface = stop.locator("[data-header-action-surface]")
        stop_icon = stop.locator("svg")
        resting_color = stop_icon.evaluate("el => getComputedStyle(el).color")
        resting_shadow = stop_surface.evaluate("el => getComputedStyle(el).boxShadow")
        refresh.focus()
        refresh.press("Tab")
        expect(stop).to_be_focused()
        expect(stop_icon).not_to_have_css("color", resting_color)
        expect(stop).to_have_css("outline-style", "solid")
        expect(stop_surface).to_have_css("box-shadow", resting_shadow)
        expect(stop).to_be_in_viewport(ratio=1)
        stop.press("Enter")
        confirmation = page.get_by_role("dialog", name="Close shell?")
        expect(confirmation).to_be_visible()
        confirmation.get_by_role("button", name="Cancel").click()
        expect(confirmation).to_have_count(0)
        expect(terminal.locator(".xterm")).to_be_visible()
        _capture(page, output_path, f"manual-shell-header-{width}")
    page.set_viewport_size({"width": 1440, "height": 1000})
    assert len(journey.attachments) == 1
    _capture(page, output_path, "manual-shell-attached")
    page.get_by_role("button", name="Close shell · fixture", exact=True).click()
    expect(terminal).to_have_count(0)
    expect(page.get_by_role("dialog")).to_have_count(0)
    assert journey.stops == []
    _open(page, "Orchestration")
    history = _view(page, "Orchestration")
    history.get_by_role("button", name="Choose orchestration source", exact=False).click()
    page.get_by_role("option", name="Host / workspace", exact=True).click()
    picker = page.get_by_role("dialog", name="Select workspace")
    picker.get_by_role("button", name="Use workspace", exact=True).click()
    reopen = history.get_by_role("button", name="Open shell beside · shell · fixture")
    expect(reopen).to_be_visible()
    assert journey.stops == []
    _capture(page, output_path, "shell-history-after-view-close")
    assert browser_errors == []


def test_file_deeplink_keeps_explicit_workspace_ownership(
    page: Page,
    workspace_journey: WorkspaceJourney,
    output_path: str,
    browser_errors: list[str],
) -> None:
    journey = workspace_journey
    chat = journey.chats[0]
    contract = chat.contract
    linked = {**journey.workspace, "id": "workspace-linked", "root": "/linked"}
    content = "linked_workspace_target = 'explicit URL owner'\n"
    environment = "/v1/workbench-workspaces/workspace-linked/resources/environments/default"
    contract.json("/v1/workbench-workspaces/workspace-linked", linked)
    contract.json(environment, {"metadata": {"root": "/linked"}})
    contract.json(
        f"{environment}/git",
        {**list_payload([]), "repositories": [], "source": "git", "root_is_repository": False},
    )
    contract.json(f"{environment}/changes", list_payload([]))
    contract.json(
        f"{environment}/filesystem/notes.py",
        {
            "object": "session.environment.filesystem.file_content",
            "path": "notes.py",
            "content": content,
            "encoding": "utf-8",
            "content_type": "text/x-python",
            "bytes": len(content),
        },
    )
    page.set_viewport_size({"width": 1600, "height": 1000})
    page.goto(f"{chat.url}?file=notes.py&workspace=workspace-linked")
    preview = _view(page, "notes.py")
    expect(preview.locator(".view-lines")).to_contain_text(
        "linked_workspace_target", timeout=30_000
    )
    expect(preview.locator(".view-lines")).not_to_contain_text("selection_target")
    layout = next(
        saved["layout"]
        for saved in _saved_dock(page)["chats"]
        if saved["conversationId"] == chat.session_id
    )
    references = [view for view in layout["views"] if view["kind"] == "preview"]
    assert len(references) == 1, references
    assert references[0]["resource"]["workspace"]["id"] == linked["id"]
    assert references[0]["resource"]["conversationId"] == chat.session_id
    assert references[0]["resource"]["path"] == "notes.py"
    _capture(page, output_path, "explicit-workspace-file-deeplink")
    page.reload()
    expect(preview.locator(".view-lines")).to_contain_text(
        "linked_workspace_target", timeout=30_000
    )
    restored_layout = next(
        saved["layout"]
        for saved in _saved_dock(page)["chats"]
        if saved["conversationId"] == chat.session_id
    )
    restored = [view for view in restored_layout["views"] if view["kind"] == "preview"]
    assert len(restored) == 1, restored
    assert restored[0]["id"] == references[0]["id"]
    assert journey.writes == []
    assert browser_errors == []


@pytest.mark.browser_context_args(
    viewport={"width": 402, "height": 874}, is_mobile=True, has_touch=True, color_scheme="dark"
)
def test_docked_markdown_header_follows_tabs_with_ios_safe_area(
    page: Page, workspace_journey: WorkspaceJourney
) -> None:
    """The native safe area belongs above the workbench, once per screen."""
    chat = workspace_journey.chats[0]
    workspace_id = workspace_journey.workspace["id"]
    path = "notes.md"
    content = "# Docked Markdown\n"
    chat.contract.json(
        f"/v1/workbench-workspaces/{workspace_id}/resources/environments/default/filesystem/{path}",
        {
            "path": path,
            "content": content,
            "encoding": "utf-8",
            "content_type": "text/markdown",
            "bytes": len(content),
        },
    )
    page.add_init_script("""
        window.triuneNative = {kind: 'ios'};
        localStorage.setItem('triune:file-view-preferences',
            JSON.stringify({diffActive: false, previewableViewMode: 'editor'}));
    """)
    page.goto(f"{chat.url}?file={path}&workspace={workspace_id}")
    page.add_style_tag(content=":root { --triune-safe-top: 59px; --triune-safe-bottom: 34px; }")
    viewer = page.get_by_test_id("file-viewer")
    expect(
        viewer.locator(".tiptap").get_by_role("heading", name="Docked Markdown")
    ).to_be_visible()
    app_bar = box(page.get_by_role("banner", name="Application"))
    expect(page.locator(".dock-pane-header")).to_have_count(0)
    header = box(viewer.locator(".explorer-control-header"))
    assert app_bar["y"] == pytest.approx(59, abs=TOLERANCE)
    assert header["y"] == pytest.approx(app_bar["y"] + app_bar["height"], abs=TOLERANCE)


@pytest.mark.only_browser("chromium")
@pytest.mark.parametrize(
    ("theme", "touch"),
    [
        pytest.param("light", False, id="desktop-light"),
        pytest.param("dark", False, id="desktop-dark"),
        pytest.param(
            "light",
            True,
            id="phone-touch",
            marks=pytest.mark.browser_context_args(is_mobile=True, has_touch=True),
        ),
    ],
)
def test_external_link_destination_stays_in_its_workbench_view(
    page: Page, workspace_journey: WorkspaceJourney, output_path: str, theme: str, touch: bool
) -> None:
    chat, other_chat = workspace_journey.chats
    workspace_id = workspace_journey.workspace["id"]
    path = "deployment-guide.md"
    host = "docs.example.org"
    long_path = "/platform/deployments/production/rollout/checklist" * 7
    destination = f"https://{host}{long_path}?region=eu-west#verify"
    links = f"[Open Chat B]({other_chat.url})\n\n[Deployment checklist]({destination})"
    chat.set_items([message_item("deployment", "assistant", links, response_id="deploy-turn")])
    markdown_destination = destination.replace("https://", "http://", 1)
    markdown = f"# Deployment Guide\n\n{links.replace(destination, markdown_destination)}\n"
    chat.contract.json(
        f"/v1/workbench-workspaces/{workspace_id}/resources/environments/default/filesystem/{path}",
        {
            "path": path,
            "content": markdown,
            "encoding": "utf-8",
            "content_type": "text/markdown",
            "bytes": len(markdown),
        },
    )
    page.set_viewport_size({"width": 390 if touch else 1680, "height": 900})
    page.emulate_media(color_scheme=theme, reduced_motion="reduce")
    page.add_init_script(f"localStorage.setItem('web-theme', {json.dumps(theme)})")
    page.add_init_script("""
        localStorage.setItem('triune:file-opening', 'split');
        localStorage.setItem('triune:file-view-preferences',
            JSON.stringify({diffActive: false, previewableViewMode: 'preview'}));
    """)
    page.goto(chat.url if touch else f"{chat.url}?file={path}&workspace={workspace_id}")

    overlay = page.get_by_test_id("link-destination")
    chat_panel = _view(page, "Chat A")
    if touch:
        link = chat_panel.get_by_role("link", name="Deployment checklist", exact=True)
        link.focus()
        expect(link).to_be_focused()
        expect(overlay).to_be_hidden()
        bounds = box(link)
        device = page.context.new_cdp_session(page)
        try:
            device.send(
                "Input.dispatchTouchEvent",
                {
                    "type": "touchStart",
                    "touchPoints": [
                        {
                            "x": bounds["x"] + bounds["width"] / 2,
                            "y": bounds["y"] + bounds["height"] / 2,
                        }
                    ],
                },
            )
            expect(overlay).to_be_hidden()
        finally:
            device.send("Input.dispatchTouchEvent", {"type": "touchCancel", "touchPoints": []})
            device.detach()
        return

    preview = _view(page, path)
    expect(preview).to_be_visible()
    if not chat_panel.is_visible():
        _drag_view(page, path, "Chat A", "right")
    expect(chat_panel).to_be_visible()
    expect(preview).to_be_visible()
    assert box(preview)["x"] > box(chat_panel)["x"]
    banner = page.get_by_role("banner", name="Application")
    for label, panel in (("chat", chat_panel), ("markdown", preview)):
        view = panel.locator("[data-workbench-view]")
        local = panel.get_by_role("link", name="Open Chat B", exact=True)
        external = panel.get_by_role("link", name="Deployment checklist", exact=True)
        expect(external).to_have_attribute(
            "href", destination if label == "chat" else markdown_destination
        )
        local.hover()
        expect(overlay).to_be_hidden()
        local.focus()
        expect(overlay).to_be_hidden()
        link_before = box(external)
        view_before = box(view)
        external.hover()

        destination_overlay = view.get_by_test_id("link-destination")
        expect(destination_overlay).to_be_visible()
        expect(overlay.filter(visible=True)).to_have_count(1)
        expect(destination_overlay).to_contain_text(host)
        expect(destination_overlay).to_contain_text(long_path)
        domain = destination_overlay.get_by_text(host, exact=True)
        assert int(domain.evaluate("node => getComputedStyle(node).fontWeight")) > int(
            destination_overlay.evaluate("node => getComputedStyle(node).fontWeight")
        )
        expect(destination_overlay).to_have_css("pointer-events", "none")
        expect(destination_overlay).to_have_css("font-size", "12px")
        expect(destination_overlay).to_have_css("border-top-left-radius", "0px")
        expect(destination_overlay).to_have_css("border-bottom-left-radius", "0px")
        expect(destination_overlay).to_have_css("border-bottom-right-radius", "0px")
        assert destination_overlay.evaluate(
            "overlay => parseFloat(getComputedStyle(overlay).borderTopRightRadius) > 0"
        )
        overlay_bounds = box(destination_overlay)
        assert overlay_bounds["x"] == pytest.approx(view_before["x"], abs=TOLERANCE)
        assert overlay_bounds["y"] + overlay_bounds["height"] == pytest.approx(
            view_before["y"] + view_before["height"], abs=TOLERANCE
        )
        assert 0 < overlay_bounds["width"] <= view_before["width"] + TOLERANCE
        assert box(external) == pytest.approx(link_before, abs=TOLERANCE)
        assert box(view) == pytest.approx(view_before, abs=TOLERANCE)
        assert destination_overlay.evaluate("""overlay =>
            [overlay, ...overlay.querySelectorAll("*")].some(element => {
                const style = getComputedStyle(element);
                return style.textOverflow === "ellipsis" && style.whiteSpace === "nowrap"
                    && element.scrollWidth > element.clientWidth;
            })""")
        _capture(page, output_path, f"{label}-{theme}")

        banner.hover()
        expect(overlay).to_be_hidden()
        local.press("Tab")
        expect(external).to_be_focused()
        expect(destination_overlay).to_be_visible()
        page.keyboard.press("Shift+Tab")
        expect(local).to_be_focused()
        expect(overlay).to_be_hidden()

    if theme == "light":
        view = preview.locator("[data-workbench-view]")
        link = preview.get_by_role("link", name="Deployment checklist", exact=True)
        bounds = box(view)
        # Place the fixture link at the corner to exercise the pointer collision.
        link.evaluate(
            """(link, bounds) => Object.assign(link.style, {
                position: 'fixed', left: `${bounds.x + 8}px`,
                top: `${bounds.y + bounds.height - 22}px`, zIndex: 21
            })""",
            bounds,
        )
        link.hover()
        destination_overlay = view.get_by_test_id("link-destination")
        expect(destination_overlay).to_be_visible()
        right_overlay = box(destination_overlay)
        assert right_overlay["x"] + right_overlay["width"] == pytest.approx(
            bounds["x"] + bounds["width"], abs=TOLERANCE
        )
        assert right_overlay["x"] > box(link)["x"] + box(link)["width"]
        _capture(page, output_path, "corner-light")


def test_contained_child_breadcrumb_and_middle_click_keep_layout_owner(
    page: Page,
    workspace_journey: WorkspaceJourney,
    chat_session_contract: ChatSessionContract,
    output_path: str,
    browser_errors: list[str],
) -> None:
    first, child = workspace_journey.chats
    source = chat_session_contract
    source.update_session(title="Chat X", workspace="/workspace", has_sidebar_children=True)
    child.update_session(
        agent_name="Chat B",
        parent_session_id=first.session_id,
        branch={
            "source_conversation_id": source.session_id,
            "reference_only": True,
            "recovery": "replay",
        },
    )
    contract = first.contract
    chats = [first, child, source]
    contract.json(
        "/v1/sessions", list_payload([first.session_snapshot(), source.session_snapshot()])
    )
    contract.json(
        f"/v1/sessions/{source.session_id}/branch-children",
        list_payload([child.session_snapshot()]),
    )
    contract.json(
        f"/v1/sessions/{child.session_id}/branch-lineage",
        list_payload([source.session_snapshot(), child.session_snapshot()]),
    )
    contract.json(
        "/health",
        {
            "sessions": {
                chat.session_id: {"runner_online": True, "host_online": True} for chat in chats
            }
        },
    )
    contract.json("/v1/workbench-workspaces/resolve", workspace_journey.workspace, method="POST")
    for endpoint in ("peer-messages", "branches", "resources/shells"):
        contract.json(f"/v1/sessions/{source.session_id}/{endpoint}", list_payload([]))
    contract.json(f"/v1/sessions/{source.session_id}/runtime-notices", {"data": []})
    contract.json(f"/v1/sessions/{source.session_id}/comments", [])
    first.contract.json(
        f"/v1/sessions/{first.session_id}/child_sessions",
        list_payload([{**child.session_snapshot(), "session_name": "Chat B", "busy": False}]),
    )
    page.set_viewport_size({"width": 1600, "height": 1000})
    page.goto(child.url)
    _open(page, "Finder")
    _view(page, "Finder").get_by_role("button", name="Changes").click()
    _navigate_chat(page, first)
    _open(page, "Orchestration")
    _view(page, "Orchestration").get_by_role(
        "button", name="Open chat beside · Chat B", exact=True
    ).click()
    expect(_view(page, "Chat B")).to_be_visible()
    assert _saved_dock(page)["activeConversationId"] == first.session_id
    expect(
        page.locator(f'aside [data-sidebar-session-id="{first.session_id}"] [aria-current="page"]')
    ).to_be_visible()
    ancestry = _view(page, "Chat B").get_by_role("navigation", name="Conversation ancestry")
    for button in ("left", "middle"):
        page.get_by_role("tab", name="Chat B", exact=True).click()
        ancestry.get_by_role("button", name="Chat X", exact=True).click(button=button)
        expect(_view(page, "Chat X")).to_be_visible()
        expect(page.get_by_role("tab", name="Chat X", exact=True)).to_have_count(1)
        assert _saved_dock(page)["activeConversationId"] == first.session_id
    root = page.locator(f'aside [data-sidebar-session-id="{source.session_id}"]')
    expand = root.get_by_role("button", name="Expand subchats of Chat X", exact=True)
    if expand.is_visible():
        expand.click()
    row = page.locator(f'aside [data-sidebar-session-id="{child.session_id}"]')
    expect(row).to_be_visible()
    row.click(button="middle")
    expect(_view(page, "Chat B")).to_be_visible()
    expect(page.get_by_role("tab", name="Chat B", exact=True)).to_have_count(1)
    assert _saved_dock(page)["activeConversationId"] == first.session_id
    assert len(page.context.pages) == 1
    _capture(page, output_path, "contained-child-and-breadcrumb-owner-a")
    _navigate_chat(page, child)
    expect(_view(page, "Finder")).to_be_visible()
    expect(page.get_by_role("tab", name="Chat A", exact=True)).to_have_count(0)
    assert _saved_dock(page)["activeConversationId"] == child.session_id
    expect(row.locator('[aria-current="page"]')).to_be_visible()
    page.reload()
    expect(_view(page, "Finder")).to_be_visible()
    assert _saved_dock(page)["activeConversationId"] == child.session_id
    _navigate_chat(page, first)
    expect(page.get_by_role("tab", name="Chat B", exact=True)).to_be_visible()
    expect(page.get_by_role("tab", name="Chat X", exact=True)).to_be_visible()
    assert _saved_dock(page)["activeConversationId"] == first.session_id
    assert browser_errors == []


@pytest.mark.parametrize("completion", ["active", "switched", "closed"])
def test_pane_draft_admission_retry_and_late_owner(
    page: Page,
    workspace_journey: WorkspaceJourney,
    output_path: str,
    browser_errors: list[str],
    completion: str,
) -> None:
    journey = workspace_journey
    first, second = journey.chats
    contract = first.contract
    with ExitStack() as stack:
        fresh, global_chat = [
            stack.enter_context(
                contextmanager(chat_session_handle)(page, contract, session_id=sid)
            )
            for sid in ("pane-admitted", "global-admitted")
        ]
        for chat, title in ((fresh, "Pane accepted"), (global_chat, "Global accepted")):
            chat.update_session(title=title, workspace="/workspace")
            for endpoint in ("peer-messages", "branches", "resources/shells"):
                contract.json(f"/v1/sessions/{chat.session_id}/{endpoint}", list_payload([]))
            contract.json(f"/v1/sessions/{chat.session_id}/runtime-notices", {"data": []})
            contract.json(f"/v1/sessions/{chat.session_id}/comments", [])
        admitted = list(journey.chats)
        contract.json(
            "/v1/sessions", lambda _: list_payload([c.session_snapshot() for c in admitted])
        )
        contract.json(
            "/health",
            lambda _: {
                "sessions": {
                    c.session_id: {"runner_online": True, "host_online": True} for c in admitted
                }
            },
        )
        contract.json("/v1/workbench-workspaces/resolve", journey.workspace, method="POST")
        contract.json(
            "/v1/info",
            {
                "accounts_enabled": False,
                "single_user": True,
                "needs_setup": False,
                "sharing_mode": "off",
                "features": {},
                "sandbox_providers": [],
                "managed_sandboxes_enabled": False,
                "sandbox_provider": None,
                "sandbox_provider_capabilities": {},
                "enabled_connections": [],
                "smart_routing_enabled": False,
                "harness_install_enabled": False,
                "installable_harnesses": [],
                "durable_host_initial_input": True,
            },
        )
        contract.json(OWN_AGENTS, list_payload([]))
        contract.json("/v1/skills", {"skills": []})
        pending: list[Route] = []
        handled: set[Route] = set()

        def abort_pending() -> None:
            for route in pending:
                if route not in handled:
                    route.abort()

        stack.callback(abort_pending)

        def create(route: Route) -> None:
            if route.request.method == "POST":
                pending.append(route)
            else:
                route.fallback()

        contract.route(contract._matcher("/v1/sessions"), create)
        page.add_init_script("""localStorage.setItem('triune:recent-workspaces',
          JSON.stringify({'browser-chat-host': ['/workspace']}));""")
        page.set_viewport_size({"width": 1600, "height": 1000})
        page.goto(first.url)
        original = _view(page, "Chat A").get_by_label("Message the agent")
        original.fill("Existing A draft")
        _open(page, "Finder")
        pane = page.locator('.dock-pane[data-focused="true"]')
        pane_id = pane.get_attribute("data-pane-id")
        pane.get_by_role("button", name="Add view to pane", exact=True).click()
        page.get_by_role("menuitem", name="New Session", exact=True).click()
        draft = _view(page, "New chat")
        input_box = draft.get_by_test_id("new-chat-landing-input")
        expect(input_box).to_have_value("")
        input_box.fill("Pane startup input")
        draft.get_by_test_id("new-chat-landing-file-input").set_input_files(
            {
                "name": "context.txt",
                "mimeType": "text/plain",
                "buffer": b"pane attachment bytes",
            }
        )
        draft_id = next(
            v["id"]
            for v in _saved_dock(page)["chats"][0]["layout"]["views"]
            if "draftId" in v["resource"]
        )
        page.get_by_test_id("new-chat-button").click()
        global_input = page.locator('[data-testid="new-chat-landing-input"]:visible')
        expect(global_input).to_have_value("")
        global_input.fill("Global startup input")
        _navigate_chat(page, first)
        page.get_by_role("tab", name="New chat", exact=True).click()
        expect(input_box).to_have_value("Pane startup input")
        expect(original).to_have_value("Existing A draft")
        with page.expect_request(lambda r: r.method == "POST" and r.url.endswith("/v1/sessions")):
            draft.get_by_test_id("new-chat-landing-submit").click()
        expect(draft.get_by_test_id("new-chat-landing-submit")).to_be_disabled()
        assert len(pending) == 1
        payload = _admission_payload(pending[0])
        assert payload["initial_input"]["data"]["content"][0]["text"] == "Pane startup input"
        assert payload["workspace"] == "/workspace"
        assert payload["host_id"] == first.host_id
        assert "parent_session_id" not in payload
        handled.add(pending[0])
        pending[0].fulfill(status=503, json={"detail": "Admission temporarily unavailable"})
        expect(draft.get_by_test_id("new-chat-landing-error")).to_be_visible()
        page.reload()
        expect(input_box).to_have_value("Pane startup input")
        expect(draft.get_by_role("button", name="Remove context.txt", exact=True)).to_be_visible()
        assert draft_id in {
            v["id"] for c in _saved_dock(page)["chats"] for v in c["layout"]["views"]
        }
        with page.expect_request(lambda r: r.method == "POST" and r.url.endswith("/v1/sessions")):
            draft.get_by_test_id("new-chat-landing-submit").click()
        expect(draft.get_by_test_id("new-chat-landing-submit")).to_be_disabled()
        assert len(pending) == 2
        retry = _admission_payload(pending[1])
        assert (
            retry["labels"]["triune.client_create_token"]
            == payload["labels"]["triune.client_create_token"]
        )
        for request in pending:
            assert b"pane attachment bytes" in (request.request.post_data_buffer or b"")
        expect(page.get_by_role("tab", name="New chat", exact=True)).to_be_visible()
        assert _saved_dock(page)["activeConversationId"] == first.session_id
        if completion == "switched":
            _navigate_chat(page, second)
        elif completion == "closed":
            page.get_by_role("button", name="Close New chat", exact=True).click()
        admitted.append(fresh)
        handled.add(pending[1])
        pending[1].fulfill(json={"id": fresh.session_id, "initial_input_id": "saved-pane-message"})
        expect(
            page.locator(f'aside [data-sidebar-session-id="{fresh.session_id}"]')
        ).to_be_visible()
        expected_owner = second if completion == "switched" else first
        expect(page).to_have_url(expected_owner.url)
        assert _saved_dock(page)["activeConversationId"] == expected_owner.session_id
        if completion == "switched":
            expect(page.get_by_role("tab", name="Pane accepted", exact=True)).to_have_count(0)
            _navigate_chat(page, first)
        if completion != "closed":
            expect(_view(page, "Pane accepted")).to_be_visible()
        layout = next(
            c["layout"]
            for c in _saved_dock(page)["chats"]
            if c["conversationId"] == first.session_id
        )
        assert all(v["id"] != draft_id for v in layout["views"])
        assert len(layout["panes"]) == 2
        target = next(p for p in layout["panes"] if p["id"] == pane_id)
        assert (f"conversation:{fresh.session_id}" in target["viewIds"]) == (
            completion != "closed"
        )
        assert not any(c["conversationId"] == fresh.session_id for c in _saved_dock(page)["chats"])
        expect(page.get_by_role("tab", name="Finder", exact=True)).to_have_count(1)
        expect(original).to_have_value("Existing A draft")
        _capture(page, output_path, f"pane-admission-{completion}")
        page.reload()
        if completion != "closed":
            expect(_view(page, "Pane accepted")).to_be_visible()
        else:
            expect(page.get_by_role("tab", name="New chat", exact=True)).to_have_count(0)
            expect(page.get_by_role("tab", name="Pane accepted", exact=True)).to_have_count(0)
        if completion == "active":
            page.get_by_test_id("new-chat-button").click()
            expect(global_input).to_have_value("Global startup input")
            with page.expect_request(
                lambda r: r.method == "POST" and r.url.endswith("/v1/sessions")
            ):
                page.locator('[data-testid="new-chat-landing-submit"]:visible').click()
            expect(page.get_by_role("banner", name="Application")).to_be_visible()
            assert len(pending) == 3
            assert (
                _admission_payload(pending[2])["initial_input"]["data"]["content"][0]["text"]
                == "Global startup input"
            )
            admitted.append(global_chat)
            handled.add(pending[2])
            input_id = "saved-first-message"
            global_chat.update_session(
                pending_inputs=[
                    {
                        "pending_id": "startup-queue-entry",
                        "item_id": input_id,
                        "position": 0,
                        "content": [{"type": "input_text", "text": "Global startup input"}],
                    }
                ]
            )
            pending[2].fulfill(json={"id": global_chat.session_id, "initial_input_id": input_id})
            expect(global_input).to_have_count(0)
            expect(page).to_have_url(global_chat.url)
            expect(_view(page, "Global accepted")).to_be_visible()
            assert _saved_dock(page)["activeConversationId"] == global_chat.session_id
            expect(page.get_by_role("tab", name="Pane accepted", exact=True)).to_have_count(0)
            initial = (
                _view(page, "Global accepted")
                .locator('[data-role="user"]')
                .filter(has_text="Global startup input")
            )
            expect(initial).to_have_count(1)
            page.reload()
            expect(initial).to_have_count(1)
            _navigate_chat(page, first)
            expect(_view(page, "Pane accepted")).to_be_visible()
        assert first.event_posts == [] and second.event_posts == []
        assert fresh.event_posts == [] and global_chat.event_posts == []
        assert browser_errors == []


def test_retained_dirty_navigation_preserves_editor_and_close_guard(
    page: Page,
    workspace_journey: WorkspaceJourney,
    output_path: str,
    browser_errors: list[str],
) -> None:
    journey = workspace_journey
    first, second = journey.chats
    page.set_viewport_size({"width": 1600, "height": 1000})
    page.goto(second.url)
    expect(_view(page, "Chat B").get_by_label("Message the agent")).to_be_visible()
    _navigate_chat(page, first)
    composer = _view(page, "Chat A").get_by_label("Message the agent")
    composer.fill("A draft must not be redirected")
    _open(page, "Finder")
    _view(page, "Finder").get_by_text("notes.py", exact=True).click()
    preview = _view(page, "notes.py")
    expect(preview.locator(".view-lines")).to_contain_text("selection_target", timeout=30_000)
    journey.reject_writes = True
    original_content = journey.files["notes.py"]
    editor = preview.locator(".monaco-editor").first
    editor.click()
    page.keyboard.press("Control+End")
    with page.expect_response(
        lambda response: (
            response.request.method == "PUT" and "/filesystem/notes.py" in response.url
        )
    ) as failed_write:
        page.keyboard.insert_text("\n# keep this unsaved change")
    assert failed_write.value.status == 503
    expect(preview.locator(".view-lines")).to_contain_text("keep this unsaved change")
    editor_handle = editor.element_handle()
    assert editor_handle
    _navigate_chat(page, second)
    dialog = page.get_by_role("dialog", name="Unsaved changes")
    expect(dialog).not_to_be_visible()
    expect(preview).not_to_be_visible()
    assert editor_handle.evaluate("element => element.isConnected")
    _navigate_chat(page, first)
    expect(composer).to_have_value("A draft must not be redirected")
    page.get_by_role("tab", name="notes.py", exact=True).click()
    expect(preview.locator(".view-lines")).to_contain_text("keep this unsaved change")
    assert _saved_dock(page)["activeConversationId"] == first.session_id
    assert editor_handle.evaluate("element => element.isConnected")
    close = page.get_by_role("button", name="Close notes.py", exact=True)
    editor.click()
    _command(page, "Close focused view")
    expect(dialog).to_be_visible()
    dialog.get_by_role("button", name="Keep editing", exact=True).click()
    expect(dialog).not_to_be_visible()
    expect(preview.locator(".view-lines")).to_contain_text("keep this unsaved change")
    _capture(page, output_path, "retained-dirty-editor-and-close-guard")
    close.click()
    expect(dialog).to_be_visible()
    dialog.get_by_role("button", name="Discard changes", exact=True).click()
    expect(dialog).not_to_be_visible()
    expect(page.get_by_role("tab", name="notes.py", exact=True)).to_have_count(0)
    _navigate_chat(page, second)
    assert _saved_dock(page)["activeConversationId"] == second.session_id
    assert journey.files["notes.py"] == original_content
    assert first.event_posts == [] and second.event_posts == []
    assert browser_errors == []
