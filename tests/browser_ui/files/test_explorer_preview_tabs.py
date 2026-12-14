"""Explorer preview tabs in Chromium with a synthetic workspace."""

from playwright.sync_api import Locator, Page, expect

from tests.browser_ui.chat.test_iteration6 import _close_phone_navigation
from tests.browser_ui.files.test_file_line_navigation import BrowserSession
from tests.browser_ui.files.test_file_line_navigation import (
    seeded_session as seeded_session_fixture,
)

seeded_session = seeded_session_fixture


def test_explorer_reuses_preview_tabs_and_keeps_explicit_opens_and_drafts(
    page: Page, seeded_session: BrowserSession
) -> None:
    workspace_id = "preview-tab-workspace"
    workspace = {
        "id": workspace_id,
        "root": "/workspace",
        "target_kind": "host",
        "available": True,
        "permission_level": 4,
        "capabilities": ["files"],
    }
    api = f"/v1/workbench-workspaces/{workspace_id}"
    environment = f"{api}/resources/environments/default"
    paths = ["first.md", "second.md", "draft.md", "pinned.md", "keyboard.md", "last.md"]
    listing = []
    for path in paths:
        content = f"Synthetic content for {path}"
        listing.append({"path": path, "name": path, "type": "file", "bytes": len(content)})
        seeded_session.contract.json(
            f"{environment}/filesystem/{path}",
            {
                "path": path,
                "content": content,
                "encoding": "utf-8",
                "content_type": "text/markdown",
                "bytes": len(content),
            },
        )
    seeded_session.contract.json(
        f"{environment}/filesystem/draft.md",
        {"detail": "Save unavailable"},
        method="PUT",
        status=503,
    )
    seeded_session.contract.json("/v1/hosts", {"hosts": []})
    seeded_session.contract.json("/v1/workbench-workspaces/resolve", workspace, method="POST")
    seeded_session.contract.json(api, workspace)
    seeded_session.contract.json(environment, {"metadata": {"root": "/workspace"}})
    seeded_session.contract.json(f"{environment}/filesystem", {"data": listing, "has_more": False})
    seeded_session.contract.json(f"{environment}/git", {"data": [], "has_more": False})
    seeded_session.contract.json(
        f"/v1/sessions/{seeded_session.session_id}/runtime-notices", {"data": []}
    )
    page.add_init_script("""
        localStorage.setItem('omnigent:file-view-preferences',
            JSON.stringify({diffActive: false, previewableViewMode: 'editor'}));
    """)
    page.set_viewport_size({"width": 1540, "height": 900})
    page.goto(f"{seeded_session.contract.base_url}/c/{seeded_session.session_id}")

    def tab(name: str) -> Locator:
        return page.get_by_role("tab", name=name, exact=True)

    def row(name: str) -> Locator:
        return page.get_by_role("tabpanel", name="Finder", exact=True).get_by_role(
            "button", name=name, exact=True
        )

    def expect_style(name: str, style: str) -> None:
        expect(tab(name).locator(".dock-tab-label")).to_have_css("font-style", style)

    page.get_by_role("button", name="Open view", exact=True).click()
    page.get_by_role("menuitem", name="Finder", exact=True).click()
    row("first.md").click()
    expect_style("first.md", "italic")
    pane = tab("first.md").evaluate("el => el.closest('[data-pane-id]').dataset.paneId")
    expect(row("first.md")).to_be_focused()
    row("second.md").click()
    expect(tab("first.md")).to_have_count(0)
    expect_style("second.md", "italic")
    expect(tab("second.md")).to_have_attribute("aria-selected", "true")
    assert tab("second.md").evaluate("el => el.closest('[data-pane-id]').dataset.paneId") == pane
    expect(row("second.md")).to_be_focused()

    tab("second.md").dblclick()
    expect_style("second.md", "normal")
    expect(tab("second.md")).to_be_focused()
    row("draft.md").click()
    expect_style("draft.md", "italic")
    draft = page.get_by_role("tabpanel", name="draft.md", exact=True).locator(".tiptap")
    expect(draft).to_have_text("Synthetic content for draft.md")
    draft.fill("Unsaved synthetic draft")
    expect_style("draft.md", "normal")
    row("pinned.md").click()
    expect_style("pinned.md", "italic")
    tab("pinned.md").click(button="right")
    page.get_by_role("menuitem", name="Keep open across chats", exact=True).click()
    expect_style("pinned.md", "normal")
    expect(page.get_by_role("button", name="Unpin pinned.md", exact=True)).to_have_attribute(
        "aria-pressed", "true"
    )

    row("keyboard.md").press("Enter")
    expect_style("keyboard.md", "normal")
    row("last.md").click()
    expect_style("last.md", "italic")
    for name in (
        "File-line browser contract",
        "Finder",
        "second.md",
        "draft.md",
        "pinned.md",
        "keyboard.md",
    ):
        expect_style(name, "normal")
    tab("last.md").press("Shift+F10")
    page.get_by_role("menuitem", name="Keep open", exact=True).press("Enter")
    expect_style("last.md", "normal")
    tab("draft.md").press("Enter")
    expect(draft).to_have_text("Unsaved synthetic draft")
    expect(page.get_by_role("dialog", name="Unsaved changes")).to_have_count(0)

    page.set_viewport_size({"width": 390, "height": 844})
    _close_phone_navigation(page)
    expect(page.get_by_role("button", name="Open navigation", exact=True)).to_be_visible()
    tab("Finder").click()
    row("first.md").click()
    expect_style("first.md", "italic")
    temporary_id = tab("first.md").get_attribute("id")
    assert temporary_id is not None
    tab("Finder").click()
    row("first.md").press("Enter")
    expect_style("first.md", "normal")
    expect(tab("first.md")).to_have_attribute("id", temporary_id)
    tab("draft.md").click()
    expect(draft).to_have_text("Unsaved synthetic draft")
