"""Use disposable HTTPS forms in a Chromium isolated world. No Vault items or provider login."""

import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs

import pytest
from playwright.sync_api import sync_playwright

from tests._helpers.https_server import enable_https

SCRIPT = (
    Path(__file__).resolve().parents[3] / "deploy/local/vault-browser/protected-login.js"
).read_text()
FORM = """
<form action="/login" method="post">
  <input name="username" autocomplete="username">
  <input name="password" type="password" autocomplete="current-password">
  <button>Sign in</button>
</form>"""


@pytest.fixture(scope="module")
def login_site(tmp_path_factory):
    received = []

    class Site(BaseHTTPRequestHandler):
        def do_GET(self):
            body = b"<!doctype html><title>Login</title><body>Fixture</body>"
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            fields = parse_qs(self.rfile.read(int(self.headers["Content-Length"])).decode())
            received.append(
                self.path == "/login"
                and fields == {"username": ["fixture-user"], "password": ["fixture-only"]}
            )
            self.send_response(204)
            self.end_headers()

    with ThreadingHTTPServer(("127.0.0.1", 0), Site) as server:
        enable_https(server, tmp_path_factory.mktemp("test-ca"))
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with sync_playwright() as pw:
                browser = pw.chromium.launch()
                try:
                    yield browser, f"https://localhost:{server.server_port}", received
                finally:
                    browser.close()
        finally:
            server.shutdown()
            thread.join()


@pytest.fixture
def login_document(login_site):
    browser, origin, received = login_site
    received.clear()
    context = browser.new_context(ignore_https_errors=True)
    page = context.new_page()
    page.goto(origin)
    cdp = context.new_cdp_session(page)
    cdp.send("Page.enable")

    def install(*, child=False):
        tree = cdp.send("Page.getFrameTree")["frameTree"]
        frame = tree["childFrames"][0]["frame"] if child else tree["frame"]
        world = cdp.send(
            "Page.createIsolatedWorld",
            {
                "frameId": frame["id"],
                "worldName": "triune-test",
            },
        )["executionContextId"]
        result = cdp.send("Runtime.evaluate", {"contextId": world, "expression": SCRIPT})
        assert "exceptionDetails" not in result

        def invoke(**kwargs):
            args = {
                "origin": origin,
                "url": origin + "/",
                "username": "fixture-user",
                "password": "fixture-only",
                "submit": True,
                "requestId": "single-use-fixture",
                **kwargs,
            }
            result = cdp.send(
                "Runtime.callFunctionOn",
                {
                    "executionContextId": world,
                    "functionDeclaration": "function (args) {return globalThis.triuneLogin(args)}",
                    "arguments": [{"value": args}],
                    "returnByValue": True,
                },
            )
            assert "exceptionDetails" not in result
            return result["result"]["value"]

        return invoke

    try:
        yield page, install, received
    finally:
        context.close()


def test_login_isolated_once_and_fill_only(login_document):
    page, install, received = login_document
    page.evaluate("html => {document.body.innerHTML=html; window.triuneLogin=()=>'wrong';}", FORM)
    invoke = install()
    assert invoke(probe=True) == "ready"
    assert invoke(submit=False) == "filled"
    assert page.locator("input[name=username]").input_value() == "fixture-user"
    assert page.locator("input[type=password]").input_value() == "fixture-only"
    assert invoke() == "stale"
    assert not received
    page.reload()
    page.evaluate("html=>document.body.innerHTML=html", FORM)
    invoke = install()
    with page.expect_response(lambda response: response.request.method == "POST") as submitted:
        assert invoke() == "submit_requested"
    assert submitted.value.status == 204 and received == [True]
    assert page.locator("input[type=password]").input_value() == ""
    assert install()() == "stale"
    assert received == [True]


def test_abort_mutated_submission_and_clear_fields(login_document):
    page, install, received = login_document
    page.evaluate(
        """html=>{
      document.body.innerHTML=html;
      document.querySelector('form').addEventListener('submit', event=>{
        event.target.setAttribute('action', '/instead');
      });
    }""",
        FORM,
    )
    assert install()() == "unsafe_action"
    assert page.locator("input").evaluate_all("items=>items.map(item=>item.value)") == ["", ""]
    assert not received


def test_refuse_frames_and_origin_drift(login_document):
    page, install, received = login_document
    page.evaluate(
        "html=>{document.body.innerHTML=html+'<iframe></iframe>';document.querySelector('iframe').srcdoc=html;}",
        FORM,
    )
    page.frame_locator("iframe").locator("button").wait_for()
    assert install(child=True)() == "wrong_frame"
    assert install()(origin="https://localhost") == "wrong_origin"
    invoke = install()
    assert invoke(probe=True) == "ready"
    page.evaluate("history.replaceState(null, '', '/alternate')")
    assert invoke() == "stale"
    assert page.locator("input[type=password]").input_value() == ""
    assert not received


@pytest.mark.parametrize(
    ("html", "reason"),
    [
        (FORM + FORM, "ambiguous"),
        (FORM.replace("<button>", '<input type="text"><button>'), "ambiguous"),
        (FORM.replace("<button>", "<button hidden>"), "unavailable"),
        (FORM.replace('name="password"', 'disabled name="password"'), "unavailable"),
        (FORM.replace('type="password"', 'style="opacity:0" type="password"'), "unavailable"),
        (FORM.replace('name="username"', 'value="someone-else" name="username"'), "unavailable"),
        (FORM.replace('action="/login"', 'action="https://other.invalid/login"'), "unsafe_action"),
        (FORM.replace('action="/login"', 'action="http://localhost/login"'), "unsafe_action"),
        (FORM.replace('method="post"', 'method="get"'), "unsafe_action"),
        (
            FORM.replace("/login", "https://other.invalid/login").replace(
                "<button>", '<input type="hidden" name="action"><button>'
            ),
            "unsafe_action",
        ),
        (
            FORM.replace('method="post"', 'method="get"').replace(
                "<button>", '<input type="hidden" name="method"><button>'
            ),
            "unsafe_action",
        ),
        (
            FORM.replace("<form", '<form target="_blank"').replace(
                "<button>", '<input type="hidden" name="target"><button>'
            ),
            "unsafe_action",
        ),
        (
            FORM.replace("<button>", '<button formaction="https://other.invalid/login">'),
            "unsafe_action",
        ),
        (FORM.replace("<form", '<form target="_blank"'), "unsafe_action"),
        (FORM.replace("current-password", "new-password"), "not_login"),
        (FORM.replace("/login", "/reset-password"), "not_login"),
        (FORM.replace("Sign in", "Create account"), "not_login"),
        (FORM.replace("Sign in", "Delete profile"), "not_login"),
        (FORM.replace("/login", "/login?intent=register"), "not_login"),
        (FORM.replace('name="username"', 'type="email" name="username"'), "incomplete"),
    ],
)
def test_refusal_is_non_disclosing(login_document, html, reason):
    page, install, received = login_document
    page.evaluate("html=>document.body.innerHTML=html", html)
    before = page.locator("input").evaluate_all("items=>items.map(item=>item.value)")
    assert install()() == reason
    assert page.locator("input").evaluate_all("items=>items.map(item=>item.value)") == before
    assert not received
