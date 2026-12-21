"""Use the real browser cipher against a disposable, encrypted-only test store."""

import json
import os
from pathlib import Path

import pytest
from playwright.sync_api import Page, expect

from tests._helpers.live_server import isolated_local_server


@pytest.fixture
def vault_server(tmp_path, built_spa):
    with isolated_local_server(tmp_path / "source", extra_args=["--no-open"]) as url:
        yield url


@pytest.mark.parametrize(("width", "scheme"), [(1280, "light"), (390, "dark")])
def test_vault_items(
    page: Page, vault_server: str, tmp_path: Path, width: int, scheme: str
) -> None:
    live_server = vault_server
    password = "test vault password only"
    replacement = "replacement password only"
    synthetic = "test-secret-for-vault-ui"
    requests = []

    def capture(name: str) -> None:
        if directory := os.environ.get("E2E_SCREENSHOT_DIR"):
            page.screenshot(
                path=Path(directory) / f"vault-{name}-{width}.png", animations="disabled"
            )

    page.set_viewport_size({"width": width, "height": 900})
    page.emulate_media(color_scheme=scheme, reduced_motion="reduce")
    page.on("request", lambda req: requests.append((req.url, req.post_data_buffer or b"")))
    page.add_init_script(
        """Object.defineProperty(navigator, "clipboard", {
          value: {writeText: async value => { window.testCopy = value; }}
        });"""
    )
    page.goto(f"{live_server}/settings/general")
    group = page.get_by_role("region", name="Customize", exact=True)
    group.get_by_role("link", name="Vault", exact=True).click()
    expect(page).to_have_url(f"{live_server}/settings/vault")

    def button(name: str):
        return page.get_by_role("button", name=name, exact=True)

    def field(name: str):
        return page.get_by_label(name, exact=True).and_(page.locator("input,textarea"))

    expect(button("Create vault")).to_be_visible()
    capture("setup")
    field("Vault password").fill(password)
    field("Confirm vault password").fill(password)
    button("Create vault").click()
    expect(button("Add")).to_be_enabled()
    capture("empty")
    for kind, name in (("Login", "Demo workspace"), ("API key", "Example project")):
        button("Add").click()
        button(kind).click()
        if kind == "API key":
            capture("add")
        field("Name").fill(name)
        if kind == "Login":
            field("Username or email").fill("demo@example.test")
            field("Website (optional)").fill("https://example.test")
        field("Password" if kind == "Login" else "API key").fill(synthetic)
        field("Notes (optional)").fill("test-note")
        button("Save item").click()
        expect(page.get_by_role("dialog")).to_have_count(0)
    capture("items")
    search = field("Search Vault")
    search.fill("demo@example")
    expect(page.get_by_text("Example project", exact=True)).to_have_count(0)
    search.fill("test-note")
    expect(page.get_by_text("No matching private items.")).to_be_visible()
    search.fill("")
    page.get_by_text("Demo workspace", exact=True).click()
    expect(page.get_by_text(synthetic, exact=True)).to_have_count(0)
    capture("detail")
    button("Reveal Password").click()
    expect(page.get_by_text(synthetic, exact=True)).to_be_visible()
    page.evaluate("window.dispatchEvent(new Event('blur'))")
    expect(page.get_by_text(synthetic, exact=True)).to_have_count(0)
    button("Copy Password").click()
    expect(page.get_by_text("Copied.", exact=False)).to_be_visible()
    assert page.evaluate("window.testCopy") == synthetic
    button("Edit").click()
    expect(field("New password")).to_have_value("")
    field("New password").fill(synthetic + "-changed")
    button("Save changes").click()
    expect(page.get_by_role("dialog")).to_have_count(0)
    page.get_by_text("Demo workspace", exact=True).click()
    page.get_by_text("Recent activity", exact=True).click()
    expect(page.get_by_text("Edited", exact=True)).to_be_visible()
    expect(page.get_by_text("Copy requested", exact=True)).to_be_visible()
    page.keyboard.press("Escape")
    button("Vault options").click()
    with page.expect_download() as downloaded:
        page.get_by_role("menuitem", name="Download encrypted backup").click()
    backup = downloaded.value.path().read_bytes()
    assert json.loads(backup) == page.request.get(live_server + "/v1/vault").json()
    button("Vault options").click()
    page.get_by_role("menuitem", name="Change vault password").click()
    field("Current password").fill(password)
    field("New password").fill(replacement)
    field("Confirm new password").fill(replacement)
    button("Change password").click()
    expect(button("Unlock")).to_be_visible()
    field("Vault password").fill(replacement)
    button("Unlock").click()
    page.get_by_text("Example project", exact=True).click()
    button("Delete").click()
    button("Delete item").click()
    expect(page.get_by_role("dialog")).to_have_count(0)
    expect(page.get_by_text("Example project", exact=True)).to_have_count(0)
    button("Lock").click()
    expect(page.get_by_text("Demo workspace", exact=True)).to_have_count(0)
    capture("locked")
    page.reload()
    expect(button("Unlock")).to_be_visible()
    field("Vault password").fill(replacement)
    button("Unlock").click()
    button("Vault options").click()
    page.get_by_role("menuitem", name="Restore backup").click()
    capture("replace")
    field("Current password").fill(replacement)
    field("Encrypted backup").set_input_files(
        {"name": "backup.json", "mimeType": "application/json", "buffer": backup}
    )
    field("Backup password").fill(password)
    button("Replace private items").click()
    expect(button("Unlock")).to_be_visible()
    field("Vault password").fill(replacement)
    button("Unlock").click()
    expect(page.get_by_text("Example project", exact=True)).to_be_visible()
    button("Lock").click()
    with isolated_local_server(tmp_path / "target", extra_args=["--no-open"]) as target:
        page.goto(f"{target}/settings/vault")
        button("Restore backup").click()
        field("Encrypted backup").set_input_files(
            {"name": "backup.json", "mimeType": "application/json", "buffer": backup}
        )
        field("Vault password").fill(password)
        button("Restore backup").click()
        expect(page.get_by_text("Example project", exact=True)).to_be_visible()
        page.goto(f"{target}/settings/general")
        group.get_by_role("link", name="Vault", exact=True).click()
        expect(button("Unlock")).to_be_visible()
    for marker in (
        synthetic,
        password,
        replacement,
        "test-note",
        "demo@example.test",
        "Demo workspace",
        "Example project",
    ):
        assert marker.encode() not in backup
        assert not any(marker in url or marker.encode() in body for url, body in requests)
