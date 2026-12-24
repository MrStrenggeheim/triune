# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Phone sign-in through the built SPA, xterm and a synthetic host socket."""

import re
from urllib.parse import urlencode

import pytest
from playwright.sync_api import Locator, Page, WebSocketRoute, expect

from tests.browser_ui.chat.session_contract import ChatSessionContract
from tests.browser_ui.chat.test_account_profiles import _host, _login_step, _settings_routes

DEVICE = "https://auth.openai.com/codex/device"
AUTHORIZE = "https://claude.com/cai/oauth/authorize?" + urlencode(
    {
        "client_id": "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
        "response_type": "code",
        "redirect_uri": "https://platform.claude.com/oauth/code/callback",
        "code_challenge_method": "S256",
        "code_challenge": "example",
        "state": "synthetic",
    }
)

pytestmark = pytest.mark.browser_context_args(has_touch=True, is_mobile=True)


def _open_login(
    page: Page, chat: ChatSessionContract, slug: str, prompt: str
) -> tuple[Locator, list[bytes]]:
    page.set_default_timeout(5_000)
    page.set_viewport_size({"width": 320, "height": 568})
    page.emulate_media(reduced_motion="reduce")
    page.context.grant_permissions(["clipboard-read", "clipboard-write"])
    page.context.route(re.compile(r"^https://"), lambda route: route.fulfill(body="Test page"))
    harness = f"{slug}-native"
    host = _host(chat.host_id, "Studio", harness, supports_accounts=True)
    host["configured_harnesses"][harness] = "needs-auth"
    contract = chat.contract
    contract.json("/v1/hosts", {"hosts": [host]})
    contract.json("/v1/info", {"single_user": True, "features": {"harness_install": True}})
    contract.json(f"/v1/hosts/{chat.host_id}/credentials/detected", {"credentials": []})
    _settings_routes(contract, chat.host_id, harness)
    _login_step(contract, slug)
    inputs: list[bytes] = []

    def attach(socket: WebSocketRoute) -> None:
        socket.on_message(lambda data: inputs.append(data) if isinstance(data, bytes) else None)
        socket.send(prompt.encode())

    contract.websocket(f"**/v1/hosts/{chat.host_id}/harnesses/{slug}/login*", attach)
    page.goto(f"{chat.base_url}/settings/harnesses/{harness}?host={chat.host_id}")
    page.get_by_role("button", name="Sign in", exact=True).tap()
    dialog = page.get_by_role("dialog")
    dialog.get_by_role("button", name=re.compile("^Sign in to ")).tap()
    # Playwright's Python on_close callback requires a code even for a bare close().
    page.evaluate("""() => {
        window.WebSocket = class extends WebSocket {
            constructor(...args) {
                super(...args);
                if (new URL(this.url).pathname.endsWith('/login')) window.loginSockets.push(this);
            }
        };
        window.loginSockets = [];
    }""")
    dialog.get_by_role("button", name="Continue", exact=True).tap()
    terminal = dialog.get_by_test_id("terminal-view")
    expect(terminal).to_have_attribute("data-state", "connected")
    expect(terminal).to_be_hidden()
    return dialog, inputs


def _check_link(page: Page, dialog: Locator, url: str) -> None:
    link = dialog.get_by_role("link")
    expect(link).to_have_attribute("href", url)
    copy = dialog.get_by_role("button", name="Copy link", exact=True)
    for control in (dialog, link, copy):
        expect(control).to_be_in_viewport(ratio=1)
    assert dialog.evaluate("el => el.scrollWidth <= el.clientWidth")
    copy.tap()
    assert page.evaluate("navigator.clipboard.readText()") == url
    with page.expect_popup() as popup:
        link.tap()
    expect(popup.value).to_have_url(url)
    popup.value.close()
    page.bring_to_front()


def test_codex_copy_and_cancel(page: Page, chat_session_contract: ChatSessionContract) -> None:
    dialog, inputs = _open_login(
        page,
        chat_session_contract,
        "codex",
        f"{DEVICE}\r\n2. Enter this one-time code\r\nFAKE-CODE\r\n",
    )
    _check_link(page, dialog, DEVICE)
    expect(dialog.get_by_text("FAKE-CODE", exact=True)).to_be_in_viewport(ratio=1)
    copy = dialog.get_by_role("button", name="Copy code", exact=True)
    cancel = dialog.get_by_role("button", name="Cancel", exact=True)
    for control in (copy, cancel):
        expect(control).to_be_in_viewport(ratio=1)
    copy.tap()
    assert page.evaluate("navigator.clipboard.readText()") == "FAKE-CODE"
    dialog.get_by_role("button", name="Show terminal", exact=True).tap()
    expect(dialog.get_by_test_id("terminal-view")).to_be_visible()
    dialog.get_by_role("button", name="Hide terminal", exact=True).tap()
    assert page.evaluate("window.loginSockets.length") == 1
    cancel.tap()
    expect(dialog.get_by_role("button", name=re.compile("^Sign in to "))).to_be_enabled()
    page.wait_for_function("window.loginSockets[0].readyState === WebSocket.CLOSED")
    assert not inputs


def test_claude_paste_and_submit(page: Page, chat_session_contract: ChatSessionContract) -> None:
    dialog, inputs = _open_login(
        page, chat_session_contract, "claude", f"{AUTHORIZE}\r\nPaste code: "
    )
    _check_link(page, dialog, AUTHORIZE)
    field = dialog.get_by_label("Code from Claude")
    submit = dialog.get_by_role("button", name="Submit code", exact=True)
    for control in (field, submit, dialog.get_by_role("button", name="Cancel")):
        control.scroll_into_view_if_needed()
        expect(control).to_be_in_viewport(ratio=1)
    page.evaluate("navigator.clipboard.writeText('synthetic-code')")
    field.press("Control+v")
    expect(field).to_have_value("synthetic-code")
    assert not inputs
    submit.tap()
    expect(field).to_have_value("")
    assert inputs == [b"synthetic-code\r"]
    assert page.evaluate("window.loginSockets[0].readyState === WebSocket.OPEN")
