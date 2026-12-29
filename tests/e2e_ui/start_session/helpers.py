# Modified for Triune.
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


def landing_agent_row(page: Page | SyncPage, agent_id: str, account_id: str = "default"):
    """Locate one account or agent in the new-session popup."""
    return page.locator(
        f'[role="menuitemcheckbox"][data-agent-id="{agent_id}"][data-account-id="{account_id}"]'
    )


def show_landing_harness_list(page: SyncPage) -> None:
    """Show the accounts and agents, which phones keep on their own page of the popup."""
    page.get_by_role("menu").first.wait_for(state="visible")
    accounts = page.get_by_test_id("new-chat-landing-accounts-trigger")
    if accounts.count():
        accounts.click()


async def open_landing_harness_list(page: Page) -> None:
    """Open the popup on its accounts and agents."""
    trigger = page.get_by_test_id("new-chat-landing-agent-select")
    if await trigger.get_attribute("aria-expanded") != "true":
        await trigger.click()
    await expect(page.get_by_role("menu").first).to_be_visible()
    accounts = page.get_by_test_id("new-chat-landing-accounts-trigger")
    if await accounts.count():
        await accounts.click()


async def select_landing_agent(page: Page, agent_id: str) -> None:
    """Select an agent and close the popup."""
    trigger = page.get_by_test_id("new-chat-landing-agent-select")
    await open_landing_harness_list(page)
    option = landing_agent_row(page, agent_id)
    await expect(option).to_be_visible(timeout=60_000)
    await option.click()

    if await trigger.get_attribute("aria-expanded") == "true":
        await page.keyboard.press("Escape")
    await expect(trigger).to_have_attribute("aria-expanded", "false")
    # The closed menu's dismissal layer outlives aria-expanded and swallows the
    # next pointerdown; wait for it to unmount so a follow-up click lands.
    await expect(page.locator("[data-radix-popper-content-wrapper]")).to_have_count(0)
