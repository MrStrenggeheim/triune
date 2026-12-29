# Modified for Triune.
"""Git status and explicit comparisons through the real Explorer and runner."""

from __future__ import annotations

import json
import re
import shutil
import subprocess
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest
from playwright.sync_api import Page, Route, expect

from tests.e2e_ui.files.test_explorer_file_operations import _entry
from tests.e2e_ui.files.test_file_autosave import _seed_file


def _git(directory: Path, *arguments: str) -> str:
    return subprocess.check_output(
        [
            "git",
            "-c",
            "user.name=Explorer Test",
            "-c",
            "user.email=explorer@example.test",
            *arguments,
        ],
        cwd=directory,
        text=True,
        stderr=subprocess.PIPE,
    ).strip()


def _seed_repositories(base: str, session_id: str, metadata: Path) -> tuple[str, str, str, Path]:
    prefix = f"repository-{session_id[:8]}"
    _seed_file(base, session_id, f"{prefix}/keep.txt", "alpha committed\n")
    _seed_file(base, session_id, f"{prefix}/deleted.txt", "tracked deletion\n")
    _seed_file(base, session_id, f"{prefix}/nested/inner.txt", "inner committed\n")
    response = httpx.get(
        f"{base}/v1/sessions/{session_id}/resources/environments/default", timeout=15
    )
    response.raise_for_status()
    workspace = Path(response.json()["metadata"]["root"])
    repository = workspace / prefix
    assert repository.is_dir()
    _git(repository, "init", "-q")
    _git(repository, "add", "keep.txt", "deleted.txt")
    _git(repository, "commit", "-qm", "Initial fixture")
    first = _git(repository, "rev-parse", "HEAD")
    _seed_file(base, session_id, f"{prefix}/keep.txt", "beta committed\n")
    _git(repository, "add", "keep.txt")
    _git(repository, "commit", "-qm", "Second fixture")
    second = _git(repository, "rev-parse", "HEAD")
    nested = repository / "nested"
    _git(nested, "init", "-q", "--separate-git-dir", str(metadata))
    _git(nested, "add", "inner.txt")
    _git(nested, "commit", "-qm", "Nested fixture")
    _seed_file(base, session_id, f"{prefix}/keep.txt", "gamma working tree\n")
    _seed_file(base, session_id, f"{prefix}/nested/inner.txt", "inner working tree\n")
    (repository / "deleted.txt").unlink()
    temporary = repository / "temporary"
    temporary.mkdir()
    (temporary / "created.txt").write_text("never committed\n")
    (temporary / "created.txt").unlink()
    temporary.rmdir()
    return first, second, prefix, repository


@pytest.mark.parametrize("mobile", [False, True], ids=["desktop", "phone"])
def test_shared_comparison_keeps_files_live_and_gates_mixed_revisions(
    page: Page,
    seeded_session: tuple[str, str],
    tmp_path: Path,
    request: pytest.FixtureRequest,
    mobile: bool,
) -> None:
    base, session_id = seeded_session
    _, _, prefix, repository = _seed_repositories(base, session_id, tmp_path / "nested-git")

    def legacy_history(route: Route) -> None:
        route.fulfill(
            json={
                "object": "list",
                "source": "agent",
                "data": [
                    {
                        "path": "vanished/dead.txt",
                        "name": "dead.txt",
                        "status": "deleted",
                        "bytes": None,
                        "modified_at": None,
                    }
                ],
                "has_more": False,
            }
        )

    page.route(re.compile(r"/environments/default/changes(?:\?|$)"), legacy_history)
    pending_git: list[Route] = []

    def delay_nested_status(route: Route) -> None:
        params = parse_qs(urlsplit(route.request.url).query)
        directories = json.loads(params.get("directories", ["[]"])[0])
        if not pending_git and any(path.endswith("/nested") for path in directories):
            pending_git.append(route)
        else:
            route.continue_()

    page.route(re.compile(r"/environments/default/git\?"), delay_nested_status)
    try:
        if mobile:
            page.set_viewport_size({"width": 390, "height": 844})
        page.goto(f"{base}/c/{session_id}?view=explore")
        panel = page.get_by_role("complementary", name="Workspace")
        if mobile:
            page.get_by_role("button", name="Open workspace").click()
            panel = page.get_by_test_id("files-panel-drawer")
        expect(_entry(panel, prefix)).to_be_visible(timeout=30_000)
        expect(_entry(panel, "vanished")).to_have_count(0)
        _entry(panel, prefix).locator("button[aria-expanded]").click()
        expect(
            _entry(panel, f"{prefix}/keep.txt").get_by_title("Modified", exact=True)
        ).to_be_visible(timeout=30_000)
        expect(_entry(panel, f"{prefix}/deleted.txt")).to_have_count(0)
        expect(_entry(panel, f"{prefix}/temporary")).to_have_count(0)
        with page.expect_request(
            lambda request: "/git?" in request.url and "nested" in request.url
        ):
            _entry(panel, f"{prefix}/nested").locator("button[aria-expanded]").click()
        expect(
            _entry(panel, f"{prefix}/keep.txt").get_by_title("Modified", exact=True)
        ).to_be_visible()
        assert len(pending_git) == 1
        pending_git[0].continue_()
        expect(
            _entry(panel, f"{prefix}/nested/inner.txt").get_by_title("Modified", exact=True)
        ).to_be_visible(timeout=30_000)
        expect(panel.get_by_role("button", name="Reveal active file")).to_have_count(0)
        expect(
            panel.get_by_role("button", name="Search folder contents", exact=True)
        ).to_have_count(0)
        comparison = panel.get_by_role("button", name="Diff comparison", exact=True)
        comparison.click()
        page.get_by_role("menuitem", name="Git", exact=True).press("ArrowRight")
        since = page.get_by_role("menuitem", name=re.compile("^Since"))
        expect(since).to_have_attribute("aria-disabled", "true")
        since.focus()
        expect(page.get_by_role("tooltip")).to_contain_text("Select a repository root")
        since_menu = page.get_by_role("menu").last
        since_menu.press("ArrowLeft")
        page.get_by_role("menuitem", name="Chat", exact=True).press("ArrowRight")
        page.get_by_role("menuitem", name=re.compile("^Last 20 turns")).click()
        expect(comparison).to_contain_text("Last 20 turns")
        expect(_entry(panel, "vanished")).to_have_count(0)
        panel.get_by_role("button", name="Changes", exact=True).click()
        expect(comparison).to_contain_text("Uncommitted")
        expect(panel.get_by_text("dead.txt", exact=True)).to_have_count(0)
        comparison.click()
        page.get_by_role("menuitem", name="Chat", exact=True).press("ArrowRight")
        page.get_by_role("menuitem", name=re.compile("^Last 20 turns")).click()
        expect(panel.get_by_text("dead.txt", exact=True)).to_be_visible(timeout=15_000)
        expect(page.get_by_role("menu")).to_have_count(0)
        comparison.click()
        page.get_by_role("menuitem", name="Git", exact=True).press("ArrowRight")
        page.get_by_role("menuitem", name="Uncommitted", exact=True).click()
        expect(panel.get_by_text("dead.txt", exact=True)).to_have_count(0)
        expect(panel.get_by_text("deleted.txt", exact=True)).to_be_visible(timeout=15_000)
        panel.get_by_role("button", name="Find files", exact=True).click()
        expect(comparison).to_contain_text("Last 20 turns")
        expect(_entry(panel, "vanished")).to_have_count(0)
        expect(_entry(panel, f"{prefix}/deleted.txt")).to_have_count(0)
        page.screenshot(
            path=str(
                Path(request.config.getoption("output"))
                / f"shared-comparison-{'phone' if mobile else 'desktop'}.png"
            ),
            animations="disabled",
        )
    finally:
        shutil.rmtree(repository)


@pytest.mark.parametrize("follow_head", [True, False], ids=["latest", "pinned"])
def test_shared_comparison_selects_repository_revisions(
    page: Page,
    seeded_session: tuple[str, str],
    tmp_path: Path,
    follow_head: bool,
) -> None:
    base, session_id = seeded_session
    first, second, prefix, repository = _seed_repositories(
        base, session_id, tmp_path / "nested-git"
    )
    target = "HEAD" if follow_head else second

    def is_comparison(url: str, operation: str) -> bool:
        parts = urlsplit(url)
        query = parse_qs(parts.query)
        return (
            parts.path.endswith("/git")
            and query.get("operation") == [operation]
            and query.get("base") == [first]
            and query.get("target") == [target]
        )

    try:
        page.goto(f"{base}/c/{session_id}")
        page.get_by_role("button", name="Open view", exact=True).click()
        page.get_by_role("menuitem", name="Finder", exact=True).click()
        finder_tab = page.get_by_role("tab", name="Finder", exact=True)
        panel = page.get_by_role("tabpanel", name="Finder", exact=True)
        expect(_entry(panel, prefix)).to_be_visible(timeout=30_000)
        _entry(panel, prefix).get_by_role("button", name=f"{prefix}/", exact=True).dblclick()
        comparison = panel.get_by_role("button", name="Diff comparison", exact=True)
        comparison.click()
        page.get_by_role("menuitem", name="Git", exact=True).press("ArrowRight")
        since = page.get_by_role("menuitem", name=re.compile("^Since"))
        expect(since).not_to_have_attribute("aria-disabled", "true")
        since.click()
        dialog = page.get_by_role("dialog", name="Since", exact=True)
        dialog.get_by_role("combobox").click()
        page.get_by_role("option", name=re.compile("^Initial fixture")).click()
        dialog.get_by_role("button", name="Compare", exact=True).click()
        expect(comparison).to_contain_text("Since")
        # Folder scope is shared, but Changes retains its own baseline.
        panel.get_by_role("button", name="Changes", exact=True).click()
        expect(comparison).to_contain_text("Uncommitted")
        expect(panel.get_by_text("deleted.txt", exact=True)).to_be_visible(timeout=20_000)
        comparison.click()
        page.get_by_role("menuitem", name="Git", exact=True).press("ArrowRight")
        page.get_by_role("menuitem", name="Compare two commits…", exact=True).click()
        dialog = page.get_by_role("dialog", name="Compare two commits", exact=True)
        expect(dialog.get_by_role("combobox", name="Base commit")).to_contain_text(
            "Initial fixture"
        )
        target_field = dialog.get_by_role("combobox", name="Target commit")
        expect(target_field).to_contain_text("Latest commit · Second fixture")
        if not follow_head:
            target_field.click()
            page.get_by_role("option", name=re.compile("^Second fixture")).click()
        dialog.get_by_role("button", name="Compare", exact=True).click()
        expect(comparison).to_contain_text("Compare two commits")
        with page.expect_response(
            lambda response: is_comparison(response.url, "diff")
        ) as compared:
            panel.get_by_text("keep.txt", exact=True).click()
        viewer = page.get_by_test_id("file-viewer").filter(visible=True)
        expect(viewer.get_by_role("button", name="Diff comparison", exact=True)).to_contain_text(
            "Compare two commits"
        )
        result = compared.value.json()
        assert compared.value.ok, result
        assert result["before"] == "alpha committed\n"
        assert result["after"] == "beta committed\n"
        expect(viewer).to_contain_text("beta committed")
        if follow_head:
            expect(viewer).to_contain_text("Latest commit · Second fixture")

        (repository / "keep.txt").write_text("delta committed\n")
        (repository / "added.txt").write_text("committed with delta\n")
        _git(repository, "add", "keep.txt", "added.txt")
        _git(repository, "commit", "-qm", "Third fixture")
        (repository / "keep.txt").write_text("epsilon working tree\n")
        if follow_head:
            updated = page.wait_for_event(
                "response", predicate=lambda response: is_comparison(response.url, "diff")
            )
            result = updated.json()
            assert updated.ok, result
            assert result["before"] == "alpha committed\n"
            assert result["after"] == "delta committed\n"
            expect(viewer).to_contain_text("Latest commit · Third fixture")
            expect(viewer).to_contain_text("delta committed")
        else:
            expect(viewer).to_contain_text("Second fixture")
            expect(viewer).to_contain_text("beta committed")
            expect(viewer).not_to_contain_text("Latest commit")

        # The list and diff restore the same endpoints on reload.
        finder_tab.click()
        expect(comparison).to_contain_text("Compare two commits")
        with page.expect_response(
            lambda response: is_comparison(response.url, "changes")
        ) as refreshed:
            page.reload()
        assert refreshed.value.ok, refreshed.value.json()
        expect(comparison).to_contain_text("Compare two commits")
        if follow_head:
            comparison.hover()
            expect(page.get_by_role("tooltip")).to_contain_text("Latest commit · Third fixture")
        expect(panel.get_by_text("added.txt", exact=True)).to_have_count(int(follow_head))
        expect(panel.get_by_text("deleted.txt", exact=True)).to_have_count(0)
        panel.get_by_text("keep.txt", exact=True).click()
        expect(viewer).to_contain_text("alpha committed")
        expect(viewer).to_contain_text("delta committed" if follow_head else "beta committed")
        expect(viewer.get_by_text("Latest commit", exact=False)).to_have_count(int(follow_head))
    finally:
        shutil.rmtree(repository)


def test_wide_workspace_keeps_explorer_beside_stable_file_viewer(
    page: Page,
    seeded_session: tuple[str, str],
    tmp_path: Path,
    request: pytest.FixtureRequest,
) -> None:
    base, session_id = seeded_session
    _, _, prefix, repository = _seed_repositories(base, session_id, tmp_path / "nested-git")
    extra = ["long_component_reference_one.txt", "long_component_reference_two.txt"]
    for name in extra:
        _seed_file(base, session_id, f"{prefix}/{name}", "Workspace overflow fixture\n")
    try:
        page.set_viewport_size({"width": 1440, "height": 960})
        page.goto(f"{base}/c/{session_id}?view=explore&file={prefix}/keep.txt")
        panel = page.get_by_role("complementary", name="Workspace")
        viewer = page.get_by_test_id("file-viewer")
        expect(viewer).to_be_visible(timeout=30_000)
        expect(viewer).to_contain_text("gamma working tree", timeout=30_000)
        expect(page.get_by_role("region", name="Finder", exact=True)).to_have_count(0)
        # Keep an identity marker on the real viewer DOM across the split threshold.
        viewer.evaluate("element => element.dataset.resizeIdentity = 'same-viewer'")
        panel.get_by_role("button", name="Full screen", exact=True).click()
        explorer = page.get_by_role("region", name="Finder", exact=True)
        expect(explorer).to_be_visible(timeout=15_000)
        expect(viewer).to_have_attribute("data-resize-identity", "same-viewer")
        assert (
            explorer.bounding_box()["x"] + explorer.bounding_box()["width"]
            <= viewer.bounding_box()["x"] + 1
        )
        divider = explorer.get_by_role("separator", name="Resize Finder")
        before_width = explorer.bounding_box()["width"]
        handle = divider.bounding_box()
        page.mouse.move(handle["x"] + handle["width"] / 2, handle["y"] + 150)
        page.mouse.down()
        page.mouse.move(handle["x"] + 100, handle["y"] + 150, steps=8)
        page.mouse.up()
        assert explorer.bounding_box()["width"] > before_width + 80
        expect(viewer).to_have_attribute("data-resize-identity", "same-viewer")
        headers = panel.locator(".workspace-control-header")
        for header in headers.all():
            if header.is_visible():
                assert header.bounding_box()["height"] == 48
        divider.press("ArrowLeft")
        assert explorer.bounding_box()["width"] > before_width + 50
        explorer_header = explorer.locator(".workspace-control-header").first
        viewer_header = viewer.locator(".workspace-control-header").first
        for row in (explorer_header, viewer_header):
            assert row.bounding_box()["height"] == 48
        explorer_bounds = explorer_header.bounding_box()
        viewer_bounds = viewer_header.bounding_box()
        assert abs(explorer_bounds["y"] - viewer_bounds["y"]) < 0.5
        assert (
            abs(
                explorer_bounds["y"]
                + explorer_bounds["height"]
                - viewer_bounds["y"]
                - viewer_bounds["height"]
            )
            < 0.5
        )
        divider.press("Home")
        assert explorer.bounding_box()["width"] == 180
        expect(explorer.get_by_role("button", name="New file", exact=True)).to_be_hidden()
        overflow = explorer.get_by_role("button", name="More file actions", exact=True)
        expect(overflow).to_be_in_viewport()
        overflow.click()
        expect(page.get_by_role("menuitem", name="New file", exact=True)).to_be_visible()
        expect(page.get_by_role("menuitem", name="Refresh files", exact=True)).to_be_visible()
        page.keyboard.press("Escape")
        divider.press("ArrowRight")
        assert explorer.bounding_box()["width"] == 200
        folder = _entry(explorer, prefix)
        expect(folder).to_be_visible(timeout=15_000)
        if folder.locator("button[aria-expanded]").get_attribute("aria-expanded") != "true":
            folder.locator("button[aria-expanded]").click()
        nested = _entry(explorer, f"{prefix}/nested").locator("button[aria-expanded]")
        if nested.get_attribute("aria-expanded") != "true":
            nested.click()
        _entry(explorer, f"{prefix}/nested/inner.txt").locator("button").first.click()
        expect(viewer).to_contain_text("inner.txt")
        expect(viewer).to_contain_text("inner working tree", timeout=30_000)
        expect(explorer).to_be_visible()
        for name in extra:
            _entry(explorer, f"{prefix}/{name}").locator("button").first.click()
        expect(panel.get_by_role("button", name="Select panel", exact=True)).to_have_count(0)
        expect(viewer).to_contain_text("Workspace overflow fixture", timeout=30_000)
        page.mouse.move(800, 800)
        output = Path(request.config.getoption("output"))
        page.screenshot(path=str(output / "wide-explorer-file-split.png"), animations="disabled")
        panel.get_by_role("button", name="Exit full screen", exact=True).click()
        expect(explorer).to_have_count(0)
        expect(viewer).to_be_visible()
        expect(viewer).to_have_attribute("data-resize-identity", "same-viewer")
        expect(panel.get_by_role("button", name="Select panel", exact=True)).to_be_visible()
        panel.get_by_role("button", name="Full screen", exact=True).click()
        expect(panel.get_by_role("button", name="Select panel", exact=True)).to_have_count(0)
    finally:
        shutil.rmtree(repository)


@pytest.mark.parametrize("mobile", [False, True], ids=["desktop", "phone"])
def test_file_header_toggles_explorer_at_any_width_and_remembers_choice(
    page: Page, seeded_session: tuple[str, str], request: pytest.FixtureRequest, mobile: bool
) -> None:
    base, session_id = seeded_session
    path = "explorer-toggle.txt"
    _seed_file(base, session_id, path, "Explorer toggle retained viewer\n")
    page.set_viewport_size({"width": 390 if mobile else 1440, "height": 960})
    page.goto(f"{base}/c/{session_id}?file={path}&view=explore")
    viewer = page.get_by_test_id("file-viewer")
    expect(viewer).to_contain_text("Explorer toggle retained viewer", timeout=30_000)
    viewer.evaluate("element => element.dataset.toggleIdentity = 'retained'")
    toggle = viewer.get_by_role("button", name="Show Finder", exact=True)
    expect(toggle).to_be_visible()
    toggle.click()
    explorer = page.get_by_role("region", name="Finder", exact=True)
    expect(explorer).to_be_visible()
    expect(explorer.get_by_text(path, exact=True)).to_be_visible(timeout=15_000)
    hide = viewer.get_by_role("button", name="Hide Finder", exact=True)
    hide.scroll_into_view_if_needed()
    expect(hide).to_be_in_viewport()
    expect(viewer).to_contain_text("Explorer toggle retained viewer", timeout=30_000)
    page.screenshot(
        path=str(
            Path(request.config.getoption("output"))
            / f"explorer-open-{'phone' if mobile else 'desktop'}.png"
        ),
        animations="disabled",
    )
    hide.click()
    expect(explorer).to_be_hidden()
    expect(viewer).to_have_attribute("data-toggle-identity", "retained")
    if not mobile:
        panel = page.get_by_role("complementary", name="Workspace")
        panel.get_by_role("button", name="Full screen", exact=True).click()
        expect(explorer).to_be_hidden()
        panel.get_by_role("button", name="Exit full screen", exact=True).click()
    viewer.get_by_role("button", name="Show Finder", exact=True).click()
    expect(explorer).to_be_visible()
    expect(viewer).to_have_attribute("data-toggle-identity", "retained")
    page.reload()
    expect(explorer).to_be_visible(timeout=30_000)
    hide.scroll_into_view_if_needed()
    hide.click()
    page.reload()
    expect(viewer.get_by_role("button", name="Show Finder", exact=True)).to_be_visible(
        timeout=30_000
    )
    expect(explorer).to_be_hidden()
    expect(viewer).to_contain_text("Explorer toggle retained viewer", timeout=30_000)
    page.screenshot(
        path=str(
            Path(request.config.getoption("output"))
            / f"explorer-toggle-{'phone' if mobile else 'desktop'}.png"
        ),
        animations="disabled",
    )
