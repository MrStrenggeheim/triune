# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Standard users can revisit a dismissed release notice in General settings."""

import pytest
from playwright.sync_api import Page, expect

from tests.browser_ui.chat.session_contract import ChatSessionContract


@pytest.mark.parametrize(
    ("width", "single_user"),
    [
        pytest.param(1280, True, id="desktop-local-chat"),
        pytest.param(
            390,
            False,
            id="mobile-member-settings",
            marks=pytest.mark.browser_context_args(has_touch=True, is_mobile=True),
        ),
    ],
)
def test_release_notice_later_survives_reload(
    page: Page, chat_session_contract: ChatSessionContract, width: int, single_user: bool
) -> None:
    page.set_viewport_size({"width": width, "height": 844})
    chat = chat_session_contract
    chat.server_info.update(single_user=single_user, capabilities={"release_notice": True})
    if not single_user:
        chat.contract.json("/v1/me", {"user_id": "member", "is_admin": False})
    chat.contract.json(
        "/v1/preferences/session-orchestration", {"enabled": True, "server_enabled": True}
    )
    notes = "Improved session search."
    chat.contract.json(
        "/api/release-notice",
        {"status": "available", "current_version": "1.2.3", "version": "1.2.4", "notes": notes},
    )

    page.goto(chat.url if single_user else f"{chat.base_url}/settings/general")
    dialog = page.get_by_role("dialog", name="Server update available", exact=True)
    expect(dialog).to_contain_text(notes)
    expect(dialog).to_contain_text("1.2.3")
    expect(dialog).to_contain_text("1.2.4")
    release = dialog.get_by_role("link", name="View release", exact=True)
    expect(release).to_be_visible()
    expect(release).to_have_attribute(
        "href", "https://github.com/MrStrenggeheim/triune/releases/tag/triune-v1.2.4"
    )
    expect(dialog.get_by_role("button", name="Update & restart")).to_have_count(0)
    dialog.get_by_role("button", name="Later", exact=True).click()
    expect(dialog).to_be_hidden()

    if single_user:
        page.get_by_test_id("settings-button").click()
        page.get_by_test_id("settings-nav-general").click()
    expect(page).to_have_url(f"{chat.base_url}/settings/general")
    page.reload()
    review = page.get_by_role("button", name="Review update")
    expect(review).to_be_visible()
    expect(dialog).to_be_hidden()
    review.click()
    expect(dialog).to_be_in_viewport()
    expect(dialog).to_contain_text(notes)
