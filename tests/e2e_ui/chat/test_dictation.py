# Modified for Triune.
"""e2e: server-side dictation streams transcripts into the composer.

Drives the full loop the unit tests can't: mic capture (Chromium's fake
media device) → AudioWorklet 16 kHz PCM frames → ``WS /v1/dictation/stream``
→ the server's fake engine (``TRIUNE_DICTATION_ENGINE=fake``, set by the
``live_server`` fixture) → transcript events → live text in the composer
textarea. The fake engine reveals one word of its script per 100 ms of
audio received, so a second of fake-mic streaming produces the full
sentence, finalized by the engine, without any ASR model.

The tests cover missing Web Speech support and browsers with a recognizer.
When the server advertises dictation, even a browser service that would
deny a request must receive zero starts.

A failure here means one of:

- ``/v1/info`` stopped advertising ``dictation_available`` (capability
  plumbing in ``triune/server/app.py`` or ``web/src/lib/capabilities.ts``).
- The WebSocket route broke (``triune/server/routes/dictation.py``).
- The capture pipeline broke (``web/src/lib/dictation.ts`` worklet/socket).
- The composer stopped applying interim/final updates, or stopped inserting
  them at the caret (``ComposerMicButton.tsx`` / ``useDictationInsert.ts`` /
  ``ChatPage.tsx``).
"""

from __future__ import annotations

import re
from typing import Any

import pytest
from playwright.sync_api import Browser, BrowserContext, Page, expect

from tests.e2e_ui.conftest import seed_committed_turn
from triune.server.dictation import FAKE_SCRIPT as _FAKE_SCRIPT

# The capability probe caches per page load; the worklet chunks audio at
# 100 ms; CI machines are slow — a generous ceiling keeps this deflaked.
_TRANSCRIPT_TIMEOUT_MS = 20_000


def _open_server_dictation_page(
    browser: Browser,
    browser_context_args: dict[str, Any],
    base_url: str,
    session_id: str,
) -> tuple[BrowserContext, Page]:
    """Open a chat with microphone permission and no Web Speech API.

    The caller owns closing the context.
    """
    # Spread the plugin's context args so --video/--tracing keep working
    # even though each test builds its own context for the mic permission.
    context = browser.new_context(**browser_context_args, permissions=["microphone"])
    page = context.new_page()
    page.add_init_script(
        "Object.defineProperty(window, 'SpeechRecognition',"
        " { value: undefined, configurable: true });"
        "Object.defineProperty(window, 'webkitSpeechRecognition',"
        " { value: undefined, configurable: true });"
    )
    page.goto(f"{base_url}/c/{session_id}")
    return context, page


def test_dictation_streams_transcript_into_composer(
    browser: Browser,
    browser_context_args: dict[str, Any],
    seeded_session: tuple[str, str],
) -> None:
    """Click the mic, speak (fake device), watch the transcript form."""
    base_url, session_id = seeded_session
    context, page = _open_server_dictation_page(
        browser, browser_context_args, base_url, session_id
    )
    try:
        composer = page.get_by_placeholder("Send a message…")
        expect(composer).to_be_visible()

        # The button only renders once /v1/info reports dictation_available,
        # so its visibility already asserts the capability plumbing.
        mic = page.get_by_role("button", name="Voice dictation")
        expect(mic).to_be_visible()

        mic.click()
        expect(mic).to_have_attribute("aria-pressed", "true")

        # The fake engine finalizes its script after ~0.5 s of audio; the
        # finalized sentence must land in the composer verbatim.
        expect(composer).to_have_value(
            re.compile(re.escape(_FAKE_SCRIPT)),
            timeout=_TRANSCRIPT_TIMEOUT_MS,
        )

        mic.click()
        expect(mic).to_have_attribute("aria-pressed", "false")
        # Stopping must not clobber the finalized text.
        expect(composer).to_have_value(re.compile(re.escape(_FAKE_SCRIPT)))
    finally:
        context.close()


@pytest.mark.parametrize("surface", ["session", "landing", "side-chat"])
@pytest.mark.parametrize("speech_api", ["SpeechRecognition", "webkitSpeechRecognition"])
def test_server_dictation_bypasses_browser_recognition(
    page: Page,
    seeded_session: tuple[str, str],
    surface: str,
    speech_api: str,
) -> None:
    """The configured server handles the whole take even when Web Speech exists."""
    base_url, session_id = seeded_session
    parent_reply = "Ready to fork this conversation."
    if surface == "side-chat":
        # A durable fork needs a confirmed history boundary in its parent.
        seed_committed_turn(session_id, prompt="Prepare a subchat.", reply=parent_reply)
    page.context.grant_permissions(["microphone"])
    page.add_init_script(
        f'const speechApi = "{speech_api}";\n'
        """window.speechRecognitionStarts = 0;
        class BrowserRecognition extends EventTarget {
            start() {
                window.speechRecognitionStarts += 1;
                if (speechApi === "SpeechRecognition") {
                    this.dispatchEvent(new Event("start"));
                    return;
                }
                this.dispatchEvent(Object.assign(new Event("error"), {
                    error: "service-not-allowed",
                }));
                this.dispatchEvent(new Event("end"));
            }
            stop() { this.dispatchEvent(new Event("end")); }
        }
        window.SpeechRecognition = undefined;
        window.webkitSpeechRecognition = undefined;
        window[speechApi] = BrowserRecognition;
        """
    )
    with page.expect_response("**/v1/info") as server_info:
        page.goto(f"{base_url}/" if surface == "landing" else f"{base_url}/c/{session_id}")
    assert server_info.value.json()["dictation_available"] is True
    composer = page.get_by_placeholder(
        "Describe a task to start a new session…" if surface == "landing" else "Send a message…"
    )
    expect(composer).to_be_visible()
    mic = page.get_by_role("button", name="Voice dictation")
    if surface == "side-chat":
        expect(page.get_by_text(parent_reply, exact=True)).to_be_visible()
        page.get_by_test_id("composer-attach").click()
        with page.expect_response(f"**/v1/sessions/{session_id}/fork") as fork:
            page.get_by_test_id("composer-side-chat-action").click()
        assert fork.value.ok, fork.value.text()
        child_id = fork.value.json()["id"]
        # A durable subchat uses the same composer as its parent.
        child = page.locator(f'[data-conversation-scope="{child_id}"]')
        composer = child.get_by_label("Message the agent")
        mic = child.get_by_role("button", name="Voice dictation")
    expect(mic).to_have_attribute("data-server-dictation-available", "true")
    mic.click()

    assert page.evaluate("window.speechRecognitionStarts") == 0
    expect(composer).to_have_value(_FAKE_SCRIPT, timeout=_TRANSCRIPT_TIMEOUT_MS)
    expect(mic).to_have_attribute("aria-pressed", "true")
    page.keyboard.press("Enter")
    expect(mic).to_have_attribute("aria-pressed", "false")
    expect(mic).to_have_attribute("aria-busy", "false")
    expect(composer).to_have_value(_FAKE_SCRIPT)
    assert page.evaluate("window.speechRecognitionStarts") == 0


def test_hotkey_toggles_dictation(
    browser: Browser,
    browser_context_args: dict[str, Any],
    seeded_session: tuple[str, str],
) -> None:
    """⌘⌥V (Ctrl+Alt+V on CI's Linux) starts and stops dictation.

    The chord is matched on the physical ``KeyV`` code, so this exercises
    the same window keydown path a real keyboard drives — not the mic
    button's onClick. Mirrors the Ctrl+Alt chord coverage in
    ``tests/e2e_ui/hotkeys/test_sidebar_hotkeys.py``.
    """
    base_url, session_id = seeded_session
    context, page = _open_server_dictation_page(
        browser, browser_context_args, base_url, session_id
    )
    try:
        expect(page.get_by_placeholder("Send a message…")).to_be_visible()
        mic = page.get_by_role("button", name="Voice dictation")
        expect(mic).to_be_visible()
        expect(mic).to_have_attribute("aria-pressed", "false")

        # Start via the hotkey — server handshake flips aria-pressed once
        # audio flows.
        page.keyboard.press("Control+Alt+KeyV")
        expect(mic).to_have_attribute("aria-pressed", "true", timeout=_TRANSCRIPT_TIMEOUT_MS)

        # Stop via the hotkey.
        page.keyboard.press("Control+Alt+KeyV")
        expect(mic).to_have_attribute("aria-pressed", "false")
    finally:
        context.close()


def test_enter_while_listening_commits_text(
    browser: Browser,
    browser_context_args: dict[str, Any],
    seeded_session: tuple[str, str],
) -> None:
    """Enter ends dictation but keeps the dictated text in the composer."""
    base_url, session_id = seeded_session
    context, page = _open_server_dictation_page(
        browser, browser_context_args, base_url, session_id
    )
    try:
        composer = page.get_by_placeholder("Send a message…")
        expect(composer).to_be_visible()
        # Normalize the starting draft so the assertions are exact.
        composer.fill("")

        mic = page.get_by_role("button", name="Voice dictation")
        mic.click()
        expect(mic).to_have_attribute("aria-pressed", "true")
        expect(composer).to_have_value(
            re.compile(re.escape(_FAKE_SCRIPT)),
            timeout=_TRANSCRIPT_TIMEOUT_MS,
        )

        # Enter commits: dictation ends and the text stays. The capture-phase
        # handler also preempts the composer's Enter-to-send, so the draft is
        # not submitted — asserting the text is still present proves both.
        page.keyboard.press("Enter")
        expect(mic).to_have_attribute("aria-pressed", "false")
        expect(composer).to_have_value(re.compile(re.escape(_FAKE_SCRIPT)))
    finally:
        context.close()


def test_transcript_lands_at_the_caret(
    browser: Browser,
    browser_context_args: dict[str, Any],
    seeded_session: tuple[str, str],
) -> None:
    """Dictation inserts at the caret, not at the end of the draft.

    The reported flow: paste a block of context, click above it, dictate the
    instructions that should lead. Drives the real caret through the browser
    (click + Ctrl+Home) rather than calling the hook, so it also covers the
    composer's ``onFocus`` wiring and the caret surviving the mic button
    taking focus on click.
    """
    base_url, session_id = seeded_session
    context, page = _open_server_dictation_page(
        browser, browser_context_args, base_url, session_id
    )
    try:
        composer = page.get_by_placeholder("Send a message…")
        expect(composer).to_be_visible()

        # Paste a block of context, then put the caret at the very top.
        composer.fill("PASTED CONTEXT")
        composer.click()
        page.keyboard.press("Control+Home")

        mic = page.get_by_role("button", name="Voice dictation")
        mic.click()
        expect(mic).to_have_attribute("aria-pressed", "true")
        expect(composer).to_have_value(
            re.compile(re.escape(_FAKE_SCRIPT)),
            timeout=_TRANSCRIPT_TIMEOUT_MS,
        )

        mic.click()
        expect(mic).to_have_attribute("aria-pressed", "false")
        # The dictated words lead and the pasted block still trails them.
        expect(composer).to_have_value(f"{_FAKE_SCRIPT} PASTED CONTEXT")

        # Second take with the caret moved back to the top: the caret must be
        # honoured again rather than the text chaining onto the first take.
        # (The related empty-interim-clear regression can't be reached here —
        # the fake engine always finalizes a non-empty tail, so the mic takes
        # the onTranscript branch instead of onInterim(""). That path is
        # covered in web/src/hooks/useDictationInsert.test.tsx.)
        composer.click()
        page.keyboard.press("Control+Home")
        mic.click()
        expect(mic).to_have_attribute("aria-pressed", "true")
        expect(composer).to_have_value(
            f"{_FAKE_SCRIPT} {_FAKE_SCRIPT} PASTED CONTEXT",
            timeout=_TRANSCRIPT_TIMEOUT_MS,
        )
        mic.click()
        expect(mic).to_have_attribute("aria-pressed", "false")
    finally:
        context.close()


def test_escape_while_listening_discards_text(
    browser: Browser,
    browser_context_args: dict[str, Any],
    seeded_session: tuple[str, str],
) -> None:
    """Esc ends dictation and reverts the composer to its pre-dictation text."""
    base_url, session_id = seeded_session
    context, page = _open_server_dictation_page(
        browser, browser_context_args, base_url, session_id
    )
    try:
        composer = page.get_by_placeholder("Send a message…")
        expect(composer).to_be_visible()
        # Empty snapshot at voice start, so a correct discard empties it again.
        composer.fill("")

        mic = page.get_by_role("button", name="Voice dictation")
        mic.click()
        expect(mic).to_have_attribute("aria-pressed", "true")
        expect(composer).to_have_value(
            re.compile(re.escape(_FAKE_SCRIPT)),
            timeout=_TRANSCRIPT_TIMEOUT_MS,
        )

        # Esc discards: dictation ends and the dictated text is dropped,
        # reverting to the empty pre-dictation snapshot.
        page.keyboard.press("Escape")
        expect(mic).to_have_attribute("aria-pressed", "false")
        expect(composer).to_have_value("")
    finally:
        context.close()
