"""Shared Playwright navigation helpers for the new-session composer."""

from __future__ import annotations

from playwright.async_api import Page, expect
from playwright.sync_api import Page as SyncPage


async def stub_empty_host_picker_data(page: Page, host_id: str) -> None:
    """Answer auxiliary requests for a fake host with no catalog or worktrees."""
    await page.route(
        f"**/v1/hosts/{host_id}/harnesses/*/model-options",
        lambda route: route.fulfill(json={"models": []}),
    )
    await page.route(
        f"**/v1/hosts/{host_id}/worktrees?*",
        lambda route: route.fulfill(json={"data": []}),
    )


async def open_landing_workspace_picker(page: Page) -> None:
    """Open the new-session host and folder dialog."""
    await page.get_by_test_id("new-chat-landing-workspace-chip").click()
    await expect(page.get_by_test_id("workspace-selection-dialog")).to_be_visible()


async def commit_landing_workspace_picker(page: Page) -> None:
    """Commit the currently browsed directory back to the landing composer."""
    dialog = page.get_by_test_id("workspace-selection-dialog")
    await expect(dialog.get_by_test_id("workspace-picker-listing")).not_to_have_attribute(
        "aria-busy", "true"
    )
    await dialog.get_by_role("button", name="Use workspace", exact=True).click()
    await expect(dialog).to_be_hidden()


def show_landing_harness_list(page: SyncPage) -> None:
    """Return from an open configuration page to the harness list."""
    menu = page.get_by_role("menu").first
    menu.wait_for(state="visible")
    if menu.get_attribute("data-config-columns") is not None:
        page.get_by_test_id("new-chat-landing-page-back").click()


async def open_landing_harness_list(page: Page) -> None:
    """Open the harness list, including when a configured model opens first."""
    trigger = page.get_by_test_id("new-chat-landing-agent-select")
    if await trigger.get_attribute("aria-expanded") != "true":
        await trigger.click()
    menu = page.get_by_role("menu").first
    await expect(menu).to_be_visible()
    if await menu.get_attribute("data-config-columns") is not None:
        await page.get_by_test_id("new-chat-landing-page-back").click()


async def select_landing_agent(page: Page, agent_id: str) -> None:
    """Select an agent and dismiss its integrated configuration menu layer."""
    trigger = page.get_by_test_id("new-chat-landing-agent-select")
    await open_landing_harness_list(page)
    option = page.get_by_test_id(f"new-chat-landing-agent-{agent_id}")
    await expect(option).to_be_visible(timeout=60_000)
    await option.click()

    if await trigger.get_attribute("aria-expanded") == "true":
        await page.keyboard.press("Escape")
    await expect(trigger).to_have_attribute("aria-expanded", "false")
    # The closed menu's dismissal layer outlives aria-expanded and swallows the
    # next pointerdown; wait for it to unmount so a follow-up click lands.
    await expect(page.locator("[data-radix-popper-content-wrapper]")).to_have_count(0)
