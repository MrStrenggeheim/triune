# Modified for Triune.
"""Desktop setup-page connect flow (Electron shell).

The setup page defaults bare remote hosts to HTTPS and warns before an
explicit plain HTTP connection.

The setup page and the Electron main process share one module
(``web/electron/src/url.js``), loaded here as ``window.triuneUrl``, so the
same ``normalizeUrl`` the main process navigates with is also verified in the
browser — coverage the web-only harness cannot otherwise reach.

These tests drive only the static page plus that shared module; they do not need
the ``live_server`` triune backend.
"""

from __future__ import annotations

import json
import re
from collections.abc import Iterator, Sequence
from pathlib import Path
from urllib.parse import urlencode

import pytest
from playwright.sync_api import Page, Route, expect

# Repo-root-relative path to the Electron setup page. Loading it via file://
# resolves the page's relative ``<script src="../src/url.js">`` against
# web/electron/src/url.js, so window.triuneUrl is the real shared module.
_SETUP_PAGE = Path(__file__).resolve().parents[3] / "web" / "electron" / "setup" / "index.html"

# The setup page expects the Electron preload bridge (window.triuneSetup),
# which is absent in a plain browser. Stub it: reads feed page load, while
# setServerUrl/copyText record native actions without navigating or touching
# the system clipboard.
_PRELOAD_STUB = """
  window.__connectCalls = [];
  window.__probes = [];
  window.__copiedTexts = [];
  window.triuneSetup = {
    getServerUrl: () => Promise.resolve(""),
    getManagedServers: () => Promise.resolve(__MANAGED_SERVERS__),
    getRecentServers: () => Promise.resolve(__RECENT_SERVERS__),
    checkServer: async (value) => { window.__probes.push(value); },
    connectRunner: async (value) => { window.__probes.push(value); },
    setServerUrl: (value) => { window.__connectCalls.push(value); return Promise.resolve(); },
    copyText: (value) => { window.__copiedTexts.push(value); return Promise.resolve(); },
  };
"""

# With no saved URL, the page prefills the input with this default. Waiting for
# it to land keeps a later fill() from racing the async prefill.
_DEFAULT_PREFILL = "http://localhost:6767"


@pytest.fixture(autouse=True)
def _no_network(page: Page) -> Iterator[None]:
    """Only the native bridge may receive a connection request from this file page."""
    requests = []

    def block(route: Route) -> None:
        requests.append(route.request.url)
        route.abort()

    page.route(re.compile(r"^https?://"), block)
    yield
    assert requests == []
    assert page.evaluate("window.__probes") == []


def _open_setup_page(
    page: Page,
    recent_servers: Sequence[str] = (),
    managed_servers: Sequence[str] = (),
) -> None:
    """Load the setup page with the preload bridge stubbed and prefill settled.

    :param page: Playwright page fixture.
    """
    preload = _PRELOAD_STUB.replace(
        "__MANAGED_SERVERS__", json.dumps(list(managed_servers))
    ).replace("__RECENT_SERVERS__", json.dumps(list(recent_servers)))
    page.add_init_script(preload)
    page.goto(_SETUP_PAGE.as_uri())
    # getServerUrl() populates the input asynchronously; wait for that so the
    # per-test fill() below overwrites a settled value rather than racing it.
    expect(page.locator("#url")).to_have_value(_DEFAULT_PREFILL)


def test_bare_server_url_connects_without_http_warning(page: Page) -> None:
    """A schemeless ``<host>/path`` connects on the first click, no warning.

    Before the scheme default, a schemeless remote host was treated as
    ``http://`` and tripped the unencrypted-remote warning, forcing a second
    click. It now defaults to https, so the first click connects directly.
    """
    _open_setup_page(page)

    page.fill("#url", "chat.example.test/projects")
    page.click("#connect")

    page.wait_for_function("() => window.__connectCalls.length === 1")
    target = "https://chat.example.test/projects"
    expect(page.locator("#url")).to_have_value(target)
    assert page.evaluate("() => window.__connectCalls") == [target]
    expect(page.locator("#err")).to_have_text("")


@pytest.mark.parametrize(
    "url", ["http://chat.example.test/", "http://chat.example.test:8080/lab/"]
)
def test_explicit_http_remote_still_warns_then_proceeds(page: Page, url: str) -> None:
    """Remote servers that remain on HTTP warn once before connecting."""
    _open_setup_page(page)

    page.fill("#url", url)
    page.click("#connect")

    # First click: warned, not connected.
    expect(page.locator("#err")).to_contain_text("unencrypted")
    expect(page.locator("#url")).to_have_value(url)
    assert page.evaluate("() => window.__connectCalls") == []

    # Second click on the same value: proceeds past the warning.
    page.click("#connect")
    page.wait_for_function("() => window.__connectCalls.length === 1")
    assert page.evaluate("() => window.__connectCalls") == [url]


@pytest.mark.parametrize("port", ["", ":80"])
def test_explicit_http_does_not_silently_change_scheme(page: Page, port: str) -> None:
    """Even a standard port requires confirmation before sending plain HTTP."""
    _open_setup_page(page)
    url = f"http://chat.example.test{port}/projects"

    page.fill("#url", url)
    page.click("#connect")
    expect(page.locator("#err")).to_contain_text("unencrypted")
    assert page.evaluate("() => window.__connectCalls") == []
    expect(page.locator("#url")).to_have_value("http://chat.example.test/projects")

    # Confirmation for one mount never covers a sibling.
    other = "http://chat.example.test/other/"
    page.fill("#url", other)
    page.click("#connect")
    expect(page.locator("#err")).to_contain_text("unencrypted")
    assert page.evaluate("window.__connectCalls") == []
    page.click("#connect")
    assert page.evaluate("window.__connectCalls") == [other]


@pytest.mark.parametrize("address", ["localhost:6767", "127.0.0.1:6767/team/tools/"])
def test_loopback_connects_over_http_without_warning(page: Page, address: str) -> None:
    """A bare loopback host stays http:// and connects without a warning.

    Loopback is the local-dev case the scheme default intentionally leaves on
    http; it must connect on the first click with no unencrypted-remote warning.
    """
    _open_setup_page(page)

    page.fill("#url", address)
    page.click("#connect")

    page.wait_for_function("() => window.__connectCalls.length === 1")
    target = f"http://{address.rstrip('/')}/"
    expect(page.locator("#url")).to_have_value(target)
    assert page.evaluate("() => window.__connectCalls") == [target]
    expect(page.locator("#err")).to_have_text("")


def test_managed_server_is_offered_without_auto_connecting(page: Page) -> None:
    """An MDM server is separate from recents and connects with its exact path."""
    managed_url = "https://chat.example.test/team/ops/"
    recent_url = "https://chat.example.test/team/lab"
    _open_setup_page(page, [recent_url], [managed_url])

    managed = page.locator("#managed")
    expect(managed).to_be_visible()
    expect(managed.locator(".recents-title")).to_have_text("Provided by your organization")
    managed_button = page.locator("#managed-list .recent-btn")
    expect(managed_button).to_have_text(managed_url)
    expect(managed_button).to_have_attribute("title", managed_url)

    # MDM offers a choice; it never connects without the user's click.
    assert page.evaluate("() => window.__connectCalls") == []
    expect(page.locator("#recents")).to_be_visible()
    expect(page.locator("#recents-list .recent-btn")).to_have_text(recent_url)

    managed_button.click()
    page.wait_for_function("() => window.__connectCalls.length === 1")
    assert page.evaluate("() => window.__connectCalls") == [managed_url]
    expect(page.locator("#url")).to_have_value(managed_url)
    expect(page.locator("#err")).to_have_text("")


def test_recent_server_connect_and_copy_actions_are_independent(page: Page) -> None:
    """The URL connects immediately, while its clipboard icon only copies."""
    recent_url = "https://chat.example.test:8443/"
    _open_setup_page(page, [recent_url])

    recent = page.locator(".recent-btn")
    label = "chat.example.test:8443"
    expect(recent).to_have_text(label)
    expect(recent).to_have_attribute("title", label)

    page.click(".recent-copy")
    page.wait_for_function("() => window.__copiedTexts.length === 1")
    assert page.evaluate("() => window.__copiedTexts") == [recent_url]
    assert page.evaluate("() => window.__connectCalls") == []
    expect(page.locator(".recent-copy")).to_have_attribute("title", "Copied")
    expect(page.locator(".recent-copy")).to_have_attribute("data-copied", "true")

    recent.click()
    page.wait_for_function("() => window.__connectCalls.length === 1")
    assert page.evaluate("() => window.__connectCalls") == [recent_url]


@pytest.mark.parametrize(
    "address",
    [
        "https://user:private@chat.example.test/team",
        "http://chat.example.test/projects?tab=private",
        "chat.example.test/team#private",
        "https://chat.example.test/team/%2e%2e/private",
        "https://chat.example.test/team//private",
        "https://chat.example.test/team%2Fprivate",
        "https://chat.example.test/team/c/private",
        "https://chat.example.test/team/auth/private",
        "https://chat.example.test/private/settings",
    ],
)
def test_invalid_address_is_rejected_before_contact(page: Page, address: str) -> None:
    _open_setup_page(page)
    field = page.locator("#url")
    field.fill(address)
    field.press("Enter")
    expect(field).to_have_attribute("aria-invalid", "true")
    expect(field).to_have_value("")
    expect(field).to_be_focused()
    expect(page.locator("#err")).to_have_text(re.compile(r"\S"))
    expect(page.locator("body")).not_to_contain_text("private")
    assert page.evaluate("window.__connectCalls") == []

    corrected = "https://chat.example.test/team/"
    field.fill(corrected)
    page.get_by_role("button", name="Connect", exact=True).click()
    expect(page.locator("#err")).to_have_text("")
    assert page.evaluate("window.__connectCalls") == [corrected]


def test_managed_servers_require_https_even_on_loopback(page: Page) -> None:
    target = "https://chat.example.test/team/"
    _open_setup_page(
        page,
        managed_servers=["http://localhost:6767/team/", "http://chat.example.test/team/", target],
    )
    expect(page.locator("#managed-list .recent-btn")).to_have_text([target])
    expect(page.locator("#managed-list .recent-copy")).to_have_count(1)
    expect(page.locator("#err")).to_have_text(re.compile(r"\S"))
    assert page.evaluate("window.__connectCalls") == []


def test_cancel_and_retry_recent_preserves_exact_mount(page: Page) -> None:
    target = "https://chat.example.test/team/ops/"
    sibling = "https://chat.example.test/team/lab"
    _open_setup_page(page, [sibling, target])
    page.evaluate(
        """() => {
          const bridge = window.triuneSetup;
          const connect = bridge.setServerUrl;
          let pending;
          bridge.cancelServerConnection = async id => {
            if (!id || id !== pending?.requestId) return false;
            pending.resolve({cancelled: true});
            pending = null;
            return true;
          };
          bridge.setServerUrl = (url, {requestId}) => {
            connect(url);
            bridge.setServerUrl = connect;
            return new Promise(resolve => { pending = {requestId, resolve}; });
          };
        }"""
    )
    expect(page.locator("#recents-list .recent-btn")).to_have_text([sibling, target])
    page.get_by_text(target, exact=True).click()
    expect(page.locator("#url")).to_be_disabled()
    expect(page.locator("#url")).to_have_value(target)
    page.get_by_role("button", name="Cancel connection").click()
    expect(page.locator("#url")).to_be_enabled()
    expect(page.locator("#url")).to_have_value(target)
    page.get_by_role("button", name="Connect", exact=True).click()
    assert page.evaluate("window.__connectCalls") == [target, target]


def test_navigation_failure_retries_failed_mount_over_local_default(page: Page) -> None:
    _open_setup_page(page)
    target = "https://chat.example.test/team/ops/"
    query = urlencode({"url": target, "error": "Server unavailable"})
    page.goto(f"{_SETUP_PAGE.as_uri()}?{query}")
    expect(page.locator("#err")).to_have_text("Server unavailable")
    expect(page.locator("#url")).to_have_value(target)
    assert page.evaluate("window.__connectCalls") == []
    page.get_by_role("button", name="Connect", exact=True).click()
    expect(page.locator("#err")).to_have_text("")
    assert page.evaluate("window.__connectCalls") == [target]


def test_shared_url_module_defaults_scheme_in_browser(page: Page) -> None:
    """The shared url.js (also used by the main process) defaults the scheme.

    The setup page loads ``web/electron/src/url.js`` as
    ``window.triuneUrl`` — the exact module the Electron main process uses to
    normalize the URL it navigates to. Exercising it here covers the
    main-process scheme logic the web-only e2e harness cannot otherwise reach.
    """
    _open_setup_page(page)

    # A typed base path is part of the destination.
    assert (
        page.evaluate("() => window.triuneUrl.normalizeUrl('chat.example.test/team/tools/')")
        == "https://chat.example.test/team/tools/"
    )
    # Loopback stays http for local dev.
    assert (
        page.evaluate("() => window.triuneUrl.normalizeUrl('localhost:6767')")
        == "http://localhost:6767/"
    )
