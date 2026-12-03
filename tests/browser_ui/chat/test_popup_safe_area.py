# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Collision bounds for the Agent notices popover against simulated native chrome."""

import os

import pytest
from playwright.sync_api import Page, expect

from tests.browser_ui.chat.session_contract import ChatSessionContract


@pytest.mark.parametrize("lines", [1, 12], ids=["short", "tall"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-9dd4f36df3841a"
)
def test_agent_notices_flip_below_native_top_bar(
    page: Page, chat_session_contract: ChatSessionContract, lines: int
) -> None:
    chat = chat_session_contract
    chat.contract.json(
        f"/v1/sessions/{chat.session_id}/runtime-notices",
        {
            "data": [
                {
                    "id": "notice",
                    "title": "Runner notice",
                    "message": "\n".join(["Runner is available."] * lines),
                    "severity": "info",
                    "created_at": 1_704_067_200,
                }
            ]
        },
    )
    page.set_viewport_size({"width": 1000, "height": 1100})
    page.goto(chat.url)
    trigger = page.get_by_role("button", name="Notices: 1")
    expect(trigger).to_be_visible()
    trigger.evaluate(
        """(el, top) => {
      const row = el.closest('.chat-header, .workbench-app-bar, .workspace-control-header');
      row.style.transform = `translateY(${top - el.getBoundingClientRect().top}px)`;
    }""",
        400,
    )
    trigger.press("Enter")
    popup = page.get_by_role("dialog", name="Agent notices")
    expect(popup).to_have_attribute("data-side", "top")

    # The viewport still has room above. A native overlay occupies that space
    # without moving the app header, so only a safe-area-aware popup flips.
    page.evaluate("""() => {
      const root = document.documentElement.style;
      root.setProperty('--omnigent-native-top-bar', '350px');
      root.setProperty('--omnigent-top-bar-visible', '1');
    }""")
    expect(popup).to_have_attribute("data-side", "bottom")
    bounds = popup.bounding_box()
    assert bounds is not None and bounds["y"] >= 400
