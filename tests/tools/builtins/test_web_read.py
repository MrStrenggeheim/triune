"""Tests for the unified ``web_read`` built-in tool."""

from __future__ import annotations

import json
import os
from unittest.mock import MagicMock, patch

import httpx
import pytest

from omnigent.tools.base import ToolContext
from omnigent.tools.builtins import get_builtin_tool
from omnigent.tools.builtins.web_read import WebReadTool

# ── Registry ─────────────────────────────────────────


def test_get_builtin_tool_returns_web_read() -> None:
    """``get_builtin_tool("web_read")`` returns a WebReadTool."""
    tool = get_builtin_tool("web_read")
    assert isinstance(tool, WebReadTool), f"Expected WebReadTool, got {type(tool).__name__}."


def test_get_builtin_tool_unknown_returns_none() -> None:
    """``get_builtin_tool`` returns ``None`` for unregistered names."""
    assert get_builtin_tool("nonexistent") is None


def test_tool_name_is_web_read() -> None:
    """Tool name is 'web_read'."""
    assert WebReadTool.name() == "web_read"


# ── Schema ───────────────────────────────────────────


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b58222a427928b"
)
def test_schema_is_function_with_required_url() -> None:
    """Schema is a standard function schema requiring a ``url`` param."""
    tool = WebReadTool()
    schema = tool.get_schema()
    assert schema["type"] == "function"
    func = schema["function"]
    assert func["name"] == "web_read"
    assert "url" in func["parameters"]["required"]
    assert "url" in func["parameters"]["properties"]


def test_is_sync() -> None:
    """``web_read`` always runs synchronously in the parent tool loop."""
    assert WebReadTool(config={"read_provider": "jina"}).is_async() is False


# ── Argument validation ──────────────────────────────


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-e2b014b98553c5"
)
def test_missing_url_returns_error(tool_ctx: ToolContext) -> None:
    """Tool returns error when the url param is missing."""
    tool = WebReadTool(config={"read_provider": "jina"})
    result = tool.invoke(json.dumps({}), tool_ctx)
    assert "Error" in result and "url" in result.lower()


def test_invalid_arguments_return_error(tool_ctx: ToolContext) -> None:
    """Malformed and non-object JSON return tool errors instead of raising."""
    tool = WebReadTool(config={"read_provider": "jina"})
    malformed = tool.invoke("{", tool_ctx)
    non_object = tool.invoke("[]", tool_ctx)
    assert "Error" in malformed and "malformed JSON" in malformed
    assert "Error" in non_object and "JSON object" in non_object


@pytest.mark.parametrize("url", [123, True, "  ", ""])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-5b7b0d835a556f"
)
def test_invalid_url_returns_error(tool_ctx: ToolContext, url: object) -> None:
    """Empty / non-string urls are rejected before backend selection."""
    tool = WebReadTool(config={"read_provider": "jina"})
    result = tool.invoke(json.dumps({"url": url}), tool_ctx)
    assert "Error" in result and "url" in result.lower()


@pytest.mark.parametrize("url", ["ftp://example.com", "file:///etc/passwd", "example.com"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-a9fe335d865365"
)
def test_non_http_url_rejected(tool_ctx: ToolContext, url: str) -> None:
    """Only http:// and https:// URLs are accepted."""
    tool = WebReadTool(config={"read_provider": "jina"})
    result = tool.invoke(json.dumps({"url": url}), tool_ctx)
    assert "Error" in result and "http" in result.lower()


@pytest.mark.parametrize(
    "url",
    [
        "https://user:pass@example.com/page",
        "https://user@example.com/page",
        "http://admin:secret@internal.host/",
    ],
)
def test_url_with_embedded_credentials_rejected(tool_ctx: ToolContext, url: str) -> None:
    """
    A URL carrying userinfo is rejected before any backend call — otherwise the
    credentials would be sent to the third-party retrieval service and echoed
    back in the Source header.
    """
    tool = WebReadTool(config={"read_provider": "jina"})
    result = tool.invoke(json.dumps({"url": url}), tool_ctx)
    assert result.startswith("Error:") and "credential" in result.lower()


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-2ec07a75a7565a"
)
def test_url_with_lone_surrogate_rejected(tool_ctx: ToolContext) -> None:
    """
    A non-UTF-8-encodable URL (lone surrogate) is rejected up front rather than
    raising deep in a backend, preserving the never-raises contract.
    """
    tool = WebReadTool(config={"read_provider": "jina"})
    result = tool.invoke(json.dumps({"url": "https://example.com/\ud800"}), tool_ctx)
    assert result.startswith("Error:") and "invalid characters" in result


# ── No read_provider set ───────────────────────────


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-02c3b52d5cefa3"
)
def test_no_read_provider_fails_loudly(tool_ctx: ToolContext) -> None:
    """
    Without ``read_provider``, web_read returns a loud, helpful error
    naming the available engines rather than silently picking one — so it is
    always explicit which engine ran.
    """
    tool = WebReadTool()
    result = tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)
    assert result.startswith("web_read error: no read_provider")
    # The error names every available engine so the choice is explicit.
    assert "jina" in result.lower()
    assert "nimble" in result.lower()
    assert "firecrawl" in result.lower()


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-64b623c59435f1"
)
def test_unknown_read_provider_fails_loudly(tool_ctx: ToolContext) -> None:
    """An unrecognized ``read_provider`` names the valid engines."""
    tool = WebReadTool(config={"read_provider": "bogus"})
    result = tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)
    assert result.startswith("web_read error: unknown read_provider 'bogus'")
    assert "jina" in result.lower()


@pytest.mark.parametrize("provider", ["Jina", "JINA", "  jina  "])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-a78ee9f2cdaff1"
)
def test_read_provider_is_case_and_whitespace_insensitive(
    tool_ctx: ToolContext, provider: str
) -> None:
    """
    ``read_provider`` is normalized (trimmed + lowercased) before lookup, so a
    natural capitalization like ``Jina`` resolves rather than failing as unknown.
    """
    fake_response = MagicMock()
    fake_response.text = "Hello world."
    tool = WebReadTool(config={"read_provider": provider})
    with patch("omnigent.tools.builtins.web_read_jina.httpx.get") as mock_get:
        mock_get.return_value = fake_response
        result = tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)
    assert not result.startswith("web_read error:")
    assert "Hello world." in result


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-ca6c0408defff6"
)
def test_unknown_read_provider_echoes_original_spelling(tool_ctx: ToolContext) -> None:
    """An unknown provider is echoed back as the user spelled it (post-normalization lookup)."""
    tool = WebReadTool(config={"read_provider": "Bogus"})
    result = tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)
    assert result.startswith("web_read error: unknown read_provider 'Bogus'")


# ── config-key validation (no silent-ignore footgun) ─


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-6917225928faaf"
)
def test_other_backends_option_on_jina_is_rejected(tool_ctx: ToolContext) -> None:
    """
    A key that belongs to a different backend (e.g. Nimble's ``output_format``)
    set under ``jina`` fails loudly and names the backend it applies to —
    rather than being silently ignored.
    """
    tool = WebReadTool(config={"read_provider": "jina", "output_format": "html"})
    result = tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)
    assert result.startswith("web_read error:")
    assert "output_format" in result
    assert "nimble" in result


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-11f3f0d47f78c7"
)
def test_firecrawl_proxy_on_nimble_is_rejected(tool_ctx: ToolContext) -> None:
    """Firecrawl's ``proxy`` set under ``nimble`` is rejected and names firecrawl."""
    tool = WebReadTool(config={"read_provider": "nimble", "api_key": "k", "proxy": "auto"})
    result = tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)
    assert result.startswith("web_read error:")
    assert "proxy" in result
    assert "firecrawl" in result


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-c00cefb22cb6dd"
)
def test_unknown_config_key_is_rejected(tool_ctx: ToolContext) -> None:
    """A key no backend recognizes (e.g. a typo) fails loudly with the allowed set."""
    tool = WebReadTool(config={"read_provider": "nimble", "api_key": "k", "drier": "vx10"})
    result = tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)
    assert result.startswith("web_read error: unknown config key 'drier'")


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-eb4273c1bc81ad"
)
def test_backend_own_options_are_accepted(tool_ctx: ToolContext) -> None:
    """A backend's own options (nimble driver/output_format) pass validation."""
    fake_response = MagicMock()
    fake_response.json.return_value = {"data": {"markdown": "body"}}
    tool = WebReadTool(
        config={
            "read_provider": "nimble",
            "api_key": "k",
            "driver": "vx10",
            "output_format": "markdown",
        }
    )
    with patch("omnigent.tools.builtins.web_read_nimble.httpx.post") as mock_post:
        mock_post.return_value = fake_response
        result = tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)
    assert not result.startswith("web_read error:")
    assert "body" in result


# ── read_provider: jina (keyless) ──────────────────


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-1c58b01ec8af0e"
)
def test_jina_backend_keyless(tool_ctx: ToolContext) -> None:
    """
    With read_provider=jina and no api_key, the tool hits Jina Reader
    keyless and returns its markdown; it must NOT error on a missing key.
    """
    fake_response = MagicMock()
    fake_response.text = "# Example\n\nHello world."

    tool = WebReadTool(config={"read_provider": "jina"})
    with patch("omnigent.tools.builtins.web_read_jina.httpx.get") as mock_get:
        mock_get.return_value = fake_response
        result = tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)

    assert "Hello world." in result
    assert "api_key" not in result  # no "missing api_key" error


def test_jina_url_is_percent_encoded(tool_ctx: ToolContext) -> None:
    """
    The target URL is percent-encoded so its own query string is not parsed
    as r.jina.ai's — a URL with ``?q=x`` must survive intact.
    """
    fake_response = MagicMock()
    fake_response.text = "content"

    tool = WebReadTool(config={"read_provider": "jina"})
    with patch("omnigent.tools.builtins.web_read_jina.httpx.get") as mock_get:
        mock_get.return_value = fake_response
        tool.invoke(json.dumps({"url": "https://example.com/p?q=x&n=2"}), tool_ctx)

    url = mock_get.call_args.args[0]
    headers = mock_get.call_args.kwargs["headers"]
    # Scheme + path slashes stay literal (Jina's canonical form); the query
    # separators are encoded so they bind to the target, not to r.jina.ai.
    assert url.endswith("/https://example.com/p%3Fq%3Dx%26n%3D2")
    assert "?" not in url.split("r.jina.ai", 1)[-1]  # no bare '?' reaches Reader
    assert headers["Accept"] == "text/markdown"
    assert "Authorization" not in headers  # keyless


def test_jina_api_key_sets_bearer(tool_ctx: ToolContext) -> None:
    """When an api_key is present, Jina gets a Bearer header to lift the rate limit."""
    fake_response = MagicMock()
    fake_response.text = "content"

    tool = WebReadTool(config={"read_provider": "jina", "api_key": "jina-key"})
    with patch("omnigent.tools.builtins.web_read_jina.httpx.get") as mock_get:
        mock_get.return_value = fake_response
        tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)

    headers = mock_get.call_args.kwargs["headers"]
    assert headers["Authorization"] == "Bearer jina-key"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-3081e06dbe73e7"
)
def test_jina_rate_limit_hint(tool_ctx: ToolContext) -> None:
    """A 429 from keyless Jina suggests setting an api_key."""
    fake_response = MagicMock()
    fake_response.status_code = 429
    tool = WebReadTool(config={"read_provider": "jina"})
    with patch("omnigent.tools.builtins.web_read_jina.httpx.get") as mock_get:
        mock_get.side_effect = httpx.HTTPStatusError(
            "429", request=MagicMock(), response=fake_response
        )
        result = tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)
    assert "429" in result
    assert "api_key" in result


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-a13e5bfeec49c3"
)
def test_jina_empty_content_message(tool_ctx: ToolContext) -> None:
    """Empty Jina output yields the no-content message, not a blank string."""
    fake_response = MagicMock()
    fake_response.text = "   "
    tool = WebReadTool(config={"read_provider": "jina"})
    with patch("omnigent.tools.builtins.web_read_jina.httpx.get") as mock_get:
        mock_get.return_value = fake_response
        result = tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)
    assert "no content extracted" in result


# ── read_provider: nimble ──────────────────────────


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-85d845e7a20506"
)
def test_nimble_backend_via_spec_config(tool_ctx: ToolContext) -> None:
    """With read_provider=nimble and api_key, the tool returns extracted content."""
    fake_response = MagicMock()
    # Nimble nests the body under ``data`` — markdown for the markdown format.
    fake_response.json.return_value = {"data": {"markdown": "The page body."}}

    tool = WebReadTool(config={"read_provider": "nimble", "api_key": "nimble-key"})
    with patch("omnigent.tools.builtins.web_read_nimble.httpx.post") as mock_post:
        mock_post.return_value = fake_response
        result = tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)

    assert "The page body." in result


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-ddb0a7771ea523"
)
def test_nimble_falls_back_to_html_when_markdown_absent(tool_ctx: ToolContext) -> None:
    """With markdown requested but only ``data.html`` present, html is used."""
    fake_response = MagicMock()
    fake_response.json.return_value = {"data": {"html": "<p>Body.</p>"}}

    tool = WebReadTool(config={"read_provider": "nimble", "api_key": "k"})
    with patch("omnigent.tools.builtins.web_read_nimble.httpx.post") as mock_post:
        mock_post.return_value = fake_response
        result = tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)

    assert "<p>Body.</p>" in result


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-27f9e64a11095b"
)
def test_nimble_empty_markdown_falls_back_to_html(tool_ctx: ToolContext) -> None:
    """
    An empty ``data.markdown`` (present but blank — e.g. Readability stripped
    everything) must not mask real content in ``data.html``: the reader falls
    back to the non-empty field rather than reporting "no content".
    """
    fake_response = MagicMock()
    fake_response.json.return_value = {"data": {"markdown": "", "html": "<p>real content</p>"}}

    tool = WebReadTool(config={"read_provider": "nimble", "api_key": "k"})
    with patch("omnigent.tools.builtins.web_read_nimble.httpx.post") as mock_post:
        mock_post.return_value = fake_response
        result = tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)

    assert "real content" in result
    assert "no content extracted" not in result


def test_nimble_short_page_mentioning_cdn_is_not_blocked(tool_ctx: ToolContext) -> None:
    """
    A short legitimate page that merely mentions a CDN name (a "secured by
    Cloudflare" footer) is NOT a challenge page and its content is returned —
    block detection matches challenge-page phrases, not bare vendor names.
    """
    body = "Status: all systems operational. Secured by Cloudflare. Updated 2m ago."
    assert len(body) < 500
    fake_response = MagicMock()
    fake_response.json.return_value = {"data": {"markdown": body}}

    tool = WebReadTool(config={"read_provider": "nimble", "api_key": "k"})
    with patch("omnigent.tools.builtins.web_read_nimble.httpx.post") as mock_post:
        mock_post.return_value = fake_response
        result = tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)

    assert "challenge/denied response" not in result
    assert "all systems operational" in result


def test_nimble_detects_cloudflare_challenge_page(tool_ctx: ToolContext) -> None:
    """A genuine Cloudflare block interstitial is still detected as a challenge."""
    body = (
        "Sorry, you have been blocked. Checking your browser before access. Cloudflare Ray ID: 8a."
    )
    assert len(body) < 500
    fake_response = MagicMock()
    fake_response.json.return_value = {"data": {"markdown": body}}

    tool = WebReadTool(config={"read_provider": "nimble", "api_key": "k"})
    with patch("omnigent.tools.builtins.web_read_nimble.httpx.post") as mock_post:
        mock_post.return_value = fake_response
        result = tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)

    assert "challenge/denied response" in result


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-100b409dc0470c"
)
def test_nimble_html_format_prefers_data_html(tool_ctx: ToolContext) -> None:
    """
    With output_format=html, the reader takes ``data.html`` even when the
    response also carries a ``data.markdown`` field (respect the request).
    """
    fake_response = MagicMock()
    fake_response.json.return_value = {
        "data": {"markdown": "wrong (markdown)", "html": "<p>right</p>"}
    }

    tool = WebReadTool(config={"read_provider": "nimble", "api_key": "k", "output_format": "html"})
    with patch("omnigent.tools.builtins.web_read_nimble.httpx.post") as mock_post:
        mock_post.return_value = fake_response
        tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)
        result = tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)

    assert "<p>right</p>" in result
    assert "wrong (markdown)" not in result
    # html format must not request the markdown Readability backend
    body = mock_post.call_args.kwargs["json"]
    assert body["formats"] == ["html"]
    assert "markdown_backend" not in body


def test_nimble_requests_formats_array_and_main_content(tool_ctx: ToolContext) -> None:
    """
    The request body uses Nimble's ``formats`` array and asks for the
    Readability ``main_content`` markdown backend (not a scalar output_format).
    """
    fake_response = MagicMock()
    fake_response.json.return_value = {"data": {"markdown": "body"}}

    tool = WebReadTool(config={"read_provider": "nimble", "api_key": "k"})
    with patch("omnigent.tools.builtins.web_read_nimble.httpx.post") as mock_post:
        mock_post.return_value = fake_response
        tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)

    body = mock_post.call_args.kwargs["json"]
    assert body["formats"] == ["markdown"]
    assert body["markdown_backend"] == "main_content"
    assert "output_format" not in body


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-597da6ea11614d"
)
def test_nimble_missing_key_returns_error(tool_ctx: ToolContext) -> None:
    """With read_provider=nimble but no api_key, returns error."""
    tool = WebReadTool(config={"read_provider": "nimble"})
    result = tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)
    assert "api_key" in result


def test_nimble_spec_config_used_in_http_call(tool_ctx: ToolContext) -> None:
    """api_key is a Bearer header; the body carries url / driver / render."""
    fake_response = MagicMock()
    fake_response.json.return_value = {"data": {"markdown": "body"}}

    tool = WebReadTool(config={"read_provider": "nimble", "api_key": "spec-nimble"})
    with patch("omnigent.tools.builtins.web_read_nimble.httpx.post") as mock_post:
        mock_post.return_value = fake_response
        tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)

    headers = mock_post.call_args.kwargs["headers"]
    assert headers["Authorization"] == "Bearer spec-nimble"
    body = mock_post.call_args.kwargs["json"]
    assert body["url"] == "https://example.com"
    # Default driver vx8 renders JavaScript.
    assert body["driver"] == "vx8"
    assert body["render"] is True


def test_nimble_sends_x_client_source_header(tool_ctx: ToolContext) -> None:
    """Every request carries the ``X-Client-Source`` header identifying Omnigent."""
    fake_response = MagicMock()
    fake_response.json.return_value = {"data": {"markdown": "body"}}

    tool = WebReadTool(config={"read_provider": "nimble", "api_key": "spec-nimble"})
    with patch("omnigent.tools.builtins.web_read_nimble.httpx.post") as mock_post:
        mock_post.return_value = fake_response
        tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)

    headers = mock_post.call_args.kwargs["headers"]
    assert headers["X-Client-Source"] == "omnigent"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-3e95ff5d2152c3"
)
def test_nimble_rejects_unsupported_driver(tool_ctx: ToolContext) -> None:
    """An unsupported ``driver`` is rejected with a clear error, no HTTP call."""
    tool = WebReadTool(config={"read_provider": "nimble", "api_key": "k", "driver": "vx99"})
    with patch("omnigent.tools.builtins.web_read_nimble.httpx.post") as mock_post:
        result = tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)
    assert "driver" in result
    assert mock_post.call_count == 0, "Must not call the API for an invalid driver."


@pytest.mark.parametrize("driver", ["vx6", "media-vx6", "fast-vx6"])
def test_nimble_http_only_drivers_disable_render(tool_ctx: ToolContext, driver: str) -> None:
    """The plain-HTTP tiers (vx6 / media-vx6 / fast-vx6) do not render JS."""
    fake_response = MagicMock()
    fake_response.json.return_value = {"data": {"markdown": "body"}}
    tool = WebReadTool(config={"read_provider": "nimble", "api_key": "k", "driver": driver})
    with patch("omnigent.tools.builtins.web_read_nimble.httpx.post") as mock_post:
        mock_post.return_value = fake_response
        tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)

    body = mock_post.call_args.kwargs["json"]
    assert body["driver"] == driver
    assert body["render"] is False
    assert body["formats"] == ["markdown"]


@pytest.mark.parametrize("driver", ["vx8", "vx8-pro", "vx10", "vx10-pro", "vx12", "vx12-pro"])
def test_nimble_rendering_drivers_enable_render(tool_ctx: ToolContext, driver: str) -> None:
    """Every browser tier renders JS (render True) and is accepted by the allowlist."""
    fake_response = MagicMock()
    fake_response.json.return_value = {"data": {"markdown": "body"}}
    tool = WebReadTool(config={"read_provider": "nimble", "api_key": "k", "driver": driver})
    with patch("omnigent.tools.builtins.web_read_nimble.httpx.post") as mock_post:
        mock_post.return_value = fake_response
        tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)

    body = mock_post.call_args.kwargs["json"]
    assert body["driver"] == driver
    assert body["render"] is True


def test_nimble_auto_driver_sends_render_auto(tool_ctx: ToolContext) -> None:
    """The ``auto`` driver sends ``render: "auto"`` so Nimble picks and escalates."""
    fake_response = MagicMock()
    fake_response.json.return_value = {"data": {"markdown": "body"}}
    tool = WebReadTool(config={"read_provider": "nimble", "api_key": "k", "driver": "auto"})
    with patch("omnigent.tools.builtins.web_read_nimble.httpx.post") as mock_post:
        mock_post.return_value = fake_response
        tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)

    body = mock_post.call_args.kwargs["json"]
    assert body["driver"] == "auto"
    assert body["render"] == "auto"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d4d3b802f708c0"
)
def test_nimble_http_error_returns_error_string(tool_ctx: ToolContext) -> None:
    """An HTTP error (e.g. 401) is returned as a string, never raised."""
    fake_response = MagicMock()
    fake_response.status_code = 401
    tool = WebReadTool(config={"read_provider": "nimble", "api_key": "k"})
    with patch("omnigent.tools.builtins.web_read_nimble.httpx.post") as mock_post:
        mock_post.side_effect = httpx.HTTPStatusError(
            "401", request=MagicMock(), response=fake_response
        )
        result = tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)
    assert "Nimble read error" in result
    assert "401" in result


def test_nimble_detects_block_page(tool_ctx: ToolContext) -> None:
    """A short body that is only a captcha/denied marker is reported as blocked."""
    fake_response = MagicMock()
    fake_response.json.return_value = {"data": {"markdown": "Access denied. Are you a robot?"}}

    tool = WebReadTool(config={"read_provider": "nimble", "api_key": "k"})
    with patch("omnigent.tools.builtins.web_read_nimble.httpx.post") as mock_post:
        mock_post.return_value = fake_response
        result = tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)

    assert "challenge/denied response" in result


def test_nimble_block_detection_boundary_at_500(tool_ctx: ToolContext) -> None:
    """A body >= 500 chars is NOT block-flagged even if it mentions a marker."""
    # A legitimate article that merely discusses captchas, padded past 500 chars.
    body = "This article explains how captcha systems work. " + ("detail " * 80)
    assert len(body) >= 500
    fake_response = MagicMock()
    fake_response.json.return_value = {"data": {"markdown": body}}

    tool = WebReadTool(config={"read_provider": "nimble", "api_key": "k"})
    with patch("omnigent.tools.builtins.web_read_nimble.httpx.post") as mock_post:
        mock_post.return_value = fake_response
        result = tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)

    assert "challenge/denied response" not in result
    assert "captcha systems work" in result


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-52bbb0503ec698"
)
def test_nimble_empty_content_suggests_stronger_driver(tool_ctx: ToolContext) -> None:
    """Empty extracted content suggests trying a stronger driver."""
    fake_response = MagicMock()
    fake_response.json.return_value = {"data": {"markdown": ""}}

    tool = WebReadTool(config={"read_provider": "nimble", "api_key": "k"})
    with patch("omnigent.tools.builtins.web_read_nimble.httpx.post") as mock_post:
        mock_post.return_value = fake_response
        result = tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)

    assert "no content extracted" in result
    assert "vx10" in result


# ── read_provider: firecrawl ───────────────────────


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-1a0603db564f6c"
)
def test_firecrawl_backend_via_spec_config(tool_ctx: ToolContext) -> None:
    """With read_provider=firecrawl and api_key, the tool returns the markdown."""
    fake_response = MagicMock()
    fake_response.json.return_value = {"success": True, "data": {"markdown": "# Page\n\nBody."}}

    tool = WebReadTool(config={"read_provider": "firecrawl", "api_key": "fc-key"})
    with patch("omnigent.tools.builtins.web_read_firecrawl.httpx.post") as mock_post:
        mock_post.return_value = fake_response
        result = tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)

    assert "Body." in result


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-93337fc9083036"
)
def test_firecrawl_missing_key_returns_error(tool_ctx: ToolContext) -> None:
    """With read_provider=firecrawl but no api_key, returns error."""
    tool = WebReadTool(config={"read_provider": "firecrawl"})
    result = tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)
    assert "api_key" in result


def test_firecrawl_spec_config_used_in_http_call(tool_ctx: ToolContext) -> None:
    """api_key is a Bearer header; the body carries url / formats / proxy."""
    fake_response = MagicMock()
    fake_response.json.return_value = {"success": True, "data": {"markdown": "body"}}

    tool = WebReadTool(config={"read_provider": "firecrawl", "api_key": "spec-fc"})
    with patch("omnigent.tools.builtins.web_read_firecrawl.httpx.post") as mock_post:
        mock_post.return_value = fake_response
        tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)

    headers = mock_post.call_args.kwargs["headers"]
    assert headers["Authorization"] == "Bearer spec-fc"
    body = mock_post.call_args.kwargs["json"]
    assert body["url"] == "https://example.com"
    assert body["formats"] == ["markdown"]
    # Default proxy escalates on block.
    assert body["proxy"] == "auto"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-00794a723c7eaf"
)
def test_firecrawl_rejects_unsupported_proxy(tool_ctx: ToolContext) -> None:
    """An unsupported ``proxy`` is rejected with a clear error, no HTTP call."""
    tool = WebReadTool(config={"read_provider": "firecrawl", "api_key": "k", "proxy": "turbo"})
    with patch("omnigent.tools.builtins.web_read_firecrawl.httpx.post") as mock_post:
        result = tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)
    assert "proxy" in result
    assert mock_post.call_count == 0, "Must not call the API for an invalid proxy."


def test_firecrawl_accepts_enhanced_proxy(tool_ctx: ToolContext) -> None:
    """``enhanced`` is a valid proxy tier (the residential/harder-target one)."""
    fake_response = MagicMock()
    fake_response.json.return_value = {"success": True, "data": {"markdown": "body"}}
    tool = WebReadTool(config={"read_provider": "firecrawl", "api_key": "k", "proxy": "enhanced"})
    with patch("omnigent.tools.builtins.web_read_firecrawl.httpx.post") as mock_post:
        mock_post.return_value = fake_response
        tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)
    assert mock_post.call_args.kwargs["json"]["proxy"] == "enhanced"


def test_firecrawl_accepts_stealth_proxy(tool_ctx: ToolContext) -> None:
    """``stealth`` (Firecrawl's legacy name for ``enhanced``) is accepted and passed through."""
    fake_response = MagicMock()
    fake_response.json.return_value = {"success": True, "data": {"markdown": "body"}}
    tool = WebReadTool(config={"read_provider": "firecrawl", "api_key": "k", "proxy": "stealth"})
    with patch("omnigent.tools.builtins.web_read_firecrawl.httpx.post") as mock_post:
        mock_post.return_value = fake_response
        tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)
    assert mock_post.call_args.kwargs["json"]["proxy"] == "stealth"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-6d42b8d4203945"
)
def test_firecrawl_missing_success_treated_as_failure(tool_ctx: ToolContext) -> None:
    """A response with no ``success`` field is treated as a failure, not content."""
    fake_response = MagicMock()
    fake_response.json.return_value = {"data": {"markdown": "leaked"}}  # no "success"
    tool = WebReadTool(config={"read_provider": "firecrawl", "api_key": "k"})
    with patch("omnigent.tools.builtins.web_read_firecrawl.httpx.post") as mock_post:
        mock_post.return_value = fake_response
        result = tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)
    assert "was not retrieved successfully" in result


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-6bb6c87e6be642"
)
def test_firecrawl_http_error_returns_error_string(tool_ctx: ToolContext) -> None:
    """An HTTP error (e.g. 402 quota) is returned as a string, never raised."""
    fake_response = MagicMock()
    fake_response.status_code = 402
    tool = WebReadTool(config={"read_provider": "firecrawl", "api_key": "k"})
    with patch("omnigent.tools.builtins.web_read_firecrawl.httpx.post") as mock_post:
        mock_post.side_effect = httpx.HTTPStatusError(
            "402", request=MagicMock(), response=fake_response
        )
        result = tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)
    assert "Firecrawl read error" in result
    assert "402" in result


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-af5cea3516df09"
)
def test_firecrawl_empty_content_message(tool_ctx: ToolContext) -> None:
    """Empty Firecrawl markdown yields the no-content message."""
    fake_response = MagicMock()
    fake_response.json.return_value = {"success": True, "data": {"markdown": ""}}
    tool = WebReadTool(config={"read_provider": "firecrawl", "api_key": "k"})
    with patch("omnigent.tools.builtins.web_read_firecrawl.httpx.post") as mock_post:
        mock_post.return_value = fake_response
        result = tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)
    assert "no content extracted" in result


# ── Finalize: source header + central truncation ─────


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-22f2065b647af8"
)
def test_success_prepends_source_header(tool_ctx: ToolContext) -> None:
    """A successful read is prefixed with a ``Source: <url>`` line for grounding."""
    fake_response = MagicMock()
    fake_response.text = "The article body."
    tool = WebReadTool(config={"read_provider": "jina"})
    with patch("omnigent.tools.builtins.web_read_jina.httpx.get") as mock_get:
        mock_get.return_value = fake_response
        result = tool.invoke(json.dumps({"url": "https://example.com/a"}), tool_ctx)
    assert result.startswith("Source: https://example.com/a\n\n")
    assert result.endswith("The article body.")


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-f17db4cc25ba0e"
)
def test_error_returns_have_no_source_header(tool_ctx: ToolContext) -> None:
    """Error/notice returns are passed through verbatim (no Source header)."""
    fake_response = MagicMock()
    fake_response.text = "   "  # empty → no-content notice
    tool = WebReadTool(config={"read_provider": "jina"})
    with patch("omnigent.tools.builtins.web_read_jina.httpx.get") as mock_get:
        mock_get.return_value = fake_response
        result = tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)
    assert not result.startswith("Source:")
    assert result.startswith("web_read:")


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-c51fe322987a2b"
)
def test_content_starting_like_a_diagnostic_is_still_content(tool_ctx: ToolContext) -> None:
    """
    A real page whose body starts with words that resemble a diagnostic
    ("Error:", or text containing "read error:") is treated as content — it
    gets the Source header — because the backend returns it in the content slot,
    not because the dispatcher inspects the string. This is the case the old
    prefix-sniffing misclassified.
    """
    body = "Error: the remote API returned 500. This guide explains read error: handling."
    fake_response = MagicMock()
    fake_response.text = body
    tool = WebReadTool(config={"read_provider": "jina"})
    with patch("omnigent.tools.builtins.web_read_jina.httpx.get") as mock_get:
        mock_get.return_value = fake_response
        result = tool.invoke(json.dumps({"url": "https://example.com/a"}), tool_ctx)
    assert result.startswith("Source: https://example.com/a\n\n")
    assert body in result


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-c343c94c9ddcc5"
)
def test_firecrawl_malformed_data_is_distinct_error(tool_ctx: ToolContext) -> None:
    """A success:true response with a non-dict ``data`` reports a malformed error."""
    fake_response = MagicMock()
    fake_response.json.return_value = {"success": True, "data": "not-a-dict"}
    tool = WebReadTool(config={"read_provider": "firecrawl", "api_key": "k"})
    with patch("omnigent.tools.builtins.web_read_firecrawl.httpx.post") as mock_post:
        mock_post.return_value = fake_response
        result = tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)
    assert result.startswith("Firecrawl read error:")
    assert "malformed" in result
    assert not result.startswith("Source:")


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-a18673c3cd9802"
)
def test_content_truncated_centrally(tool_ctx: ToolContext) -> None:
    """Content beyond the cap is truncated once, centrally, with a marker."""
    huge = "x" * 60_000
    fake_response = MagicMock()
    fake_response.text = huge
    tool = WebReadTool(config={"read_provider": "jina"})
    with patch("omnigent.tools.builtins.web_read_jina.httpx.get") as mock_get:
        mock_get.return_value = fake_response
        result = tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)
    assert result.endswith("[content truncated]")
    assert "x" * 50_000 in result
    assert len(result) < 60_000  # actually shortened


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-2ff9e6569e15d4"
)
def test_unicode_content_preserved(tool_ctx: ToolContext) -> None:
    """Multibyte unicode (CJK, emoji, RTL) survives intact."""
    body = "# 你好\n\nHello 🌍 مرحبا"
    fake_response = MagicMock()
    fake_response.text = body
    tool = WebReadTool(config={"read_provider": "jina"})
    with patch("omnigent.tools.builtins.web_read_jina.httpx.get") as mock_get:
        mock_get.return_value = fake_response
        result = tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)
    assert "你好" in result and "🌍" in result and "مرحبا" in result


@pytest.mark.parametrize(
    "exc",
    [
        httpx.ConnectError("refused"),
        httpx.ReadTimeout("slow"),
        httpx.TooManyRedirects("loop"),
        httpx.RemoteProtocolError("bad frame"),
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-29fd4fc0e7dcb4"
)
def test_jina_request_errors_never_raise(tool_ctx: ToolContext, exc: Exception) -> None:
    """Every httpx.RequestError subclass is caught and returned as a string."""
    tool = WebReadTool(config={"read_provider": "jina"})
    with patch("omnigent.tools.builtins.web_read_jina.httpx.get") as mock_get:
        mock_get.side_effect = exc
        result = tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)
    assert result.startswith("Jina read error:")


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-f1377b66b4ec7b"
)
def test_content_starting_with_error_word_is_not_misclassified(tool_ctx: ToolContext) -> None:
    """
    A real page whose text merely starts with the word "Error" (no colon) is
    treated as content — it gets the Source header, not swallowed as an error.
    """
    fake_response = MagicMock()
    fake_response.text = "Error handling in Python: a practical guide to try/except."
    tool = WebReadTool(config={"read_provider": "jina"})
    with patch("omnigent.tools.builtins.web_read_jina.httpx.get") as mock_get:
        mock_get.return_value = fake_response
        result = tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)
    assert result.startswith("Source: https://example.com")
    assert "practical guide" in result


@pytest.mark.parametrize(
    "bad_url", ["https://example.com\n\nSource: https://evil.com", "https://ex\tample.com"]
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-6a0d3182b8c3eb"
)
def test_url_with_control_chars_rejected(tool_ctx: ToolContext, bad_url: str) -> None:
    """A URL with an embedded newline/tab is rejected (no forged Source header)."""
    tool = WebReadTool(config={"read_provider": "jina"})
    result = tool.invoke(json.dumps({"url": bad_url}), tool_ctx)
    assert result.startswith("Error:")
    assert "control characters" in result


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b5cad4e5e0f2e3"
)
def test_nimble_request_error_returns_string(tool_ctx: ToolContext) -> None:
    """A Nimble timeout/connect error is returned as a string, never raised."""
    tool = WebReadTool(config={"read_provider": "nimble", "api_key": "k"})
    with patch("omnigent.tools.builtins.web_read_nimble.httpx.post") as mock_post:
        mock_post.side_effect = httpx.ReadTimeout("slow")
        result = tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)
    assert result.startswith("Nimble read error:")


def test_firecrawl_request_error_returns_string(tool_ctx: ToolContext) -> None:
    """A Firecrawl timeout/connect error is returned as a string, never raised."""
    tool = WebReadTool(config={"read_provider": "firecrawl", "api_key": "k"})
    with patch("omnigent.tools.builtins.web_read_firecrawl.httpx.post") as mock_post:
        mock_post.side_effect = httpx.ConnectError("refused")
        result = tool.invoke(json.dumps({"url": "https://example.com"}), tool_ctx)
    assert result.startswith("Firecrawl read error:")


@pytest.mark.parametrize(
    ("provider", "patch_target", "response_attr", "response_value"),
    [
        ("jina", "web_read_jina.httpx.get", "text", "Body."),
        ("nimble", "web_read_nimble.httpx.post", "json", {"data": {"markdown": "Body."}}),
        (
            "firecrawl",
            "web_read_firecrawl.httpx.post",
            "json",
            {"success": True, "data": {"markdown": "Body."}},
        ),
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-ae964f4c271b4b"
)
def test_source_header_on_all_backends(
    tool_ctx: ToolContext,
    provider: str,
    patch_target: str,
    response_attr: str,
    response_value: object,
) -> None:
    """Every backend's successful content gets the same ``Source:`` header."""
    fake_response = MagicMock()
    if response_attr == "text":
        fake_response.text = response_value
    else:
        fake_response.json.return_value = response_value

    config = {"read_provider": provider}
    if provider != "jina":
        config["api_key"] = "k"
    tool = WebReadTool(config=config)
    with patch(f"omnigent.tools.builtins.{patch_target}") as mock_http:
        mock_http.return_value = fake_response
        result = tool.invoke(json.dumps({"url": "https://example.com/x"}), tool_ctx)
    assert result.startswith("Source: https://example.com/x\n\n")
    assert result.rstrip().endswith("Body.")
