# Modified for Triune.
"""An explicit Codex credential command takes precedence over stale shell keys."""

from __future__ import annotations

import http.server
import json
import shlex
import threading
from pathlib import Path
from typing import Any

import pytest

from tests.e2e._harness_probes import cli_unavailable_reason
from triune.inner.codex_executor import CodexExecutor
from triune.inner.executor import ExecutorError, TurnComplete
from triune.spec.types import RetryPolicy

STALE_BEARER = "stale-shell-bearer-token"
FRESH_TOKEN = "fresh-command-token"


class _FakeGateway(http.server.ThreadingHTTPServer):
    """Loopback Responses endpoint that accepts only the command credential."""

    def __init__(self) -> None:
        self.auth_headers_seen: list[str] = []
        super().__init__(("127.0.0.1", 0), _FakeGatewayHandler)

    @property
    def host(self) -> str:
        return f"http://127.0.0.1:{self.server_address[1]}"


class _FakeGatewayHandler(http.server.BaseHTTPRequestHandler):
    server: _FakeGateway

    def _send(self, status: int, content_type: str, body: bytes) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        # codex polls /models on startup; an empty list keeps it quiet.
        self._send(200, "application/json", json.dumps({"models": []}).encode())

    def do_POST(self) -> None:
        length = int(self.headers.get("Content-Length", 0))
        self.rfile.read(length)
        auth = self.headers.get("Authorization", "")
        self.server.auth_headers_seen.append(auth)
        if auth != f"Bearer {FRESH_TOKEN}":
            body = json.dumps({"error_code": "403", "message": "Invalid Token"}).encode()
            self._send(403, "application/json", body)
            return
        self._send(200, "text/event-stream", _sse_text_response("gateway says hello"))

    def log_message(self, *args: object) -> None:  # keep pytest output clean
        pass


def _sse_text_response(text: str) -> bytes:
    """Minimal Responses-API SSE stream: created -> message -> completed."""
    message_item = {
        "id": "msg-1",
        "type": "message",
        "role": "assistant",
        "status": "completed",
        "content": [{"type": "output_text", "text": text}],
    }
    completed = {
        "id": "resp-1",
        "object": "response",
        "status": "completed",
        "output": [message_item],
        "usage": {
            "input_tokens": 1,
            "input_tokens_details": None,
            "output_tokens": 1,
            "output_tokens_details": None,
            "total_tokens": 2,
        },
    }
    events: list[tuple[str, dict[str, Any]]] = [
        ("response.created", {"response": {"id": "resp-1"}}),
        ("response.output_item.done", {"item": message_item}),
        ("response.completed", {"response": completed}),
    ]
    return "".join(
        f"event: {evt}\ndata: {json.dumps({'type': evt, **payload})}\n\n"
        for evt, payload in events
    ).encode()


@pytest.mark.posix_only
@pytest.mark.timeout(120)
async def test_stale_ambient_bearer_does_not_poison_codex_gateway_auth(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Only the credential command can supply the token accepted by the gateway."""
    reason = cli_unavailable_reason("codex")
    if reason is not None:
        pytest.skip(f"requires a runnable 'codex' CLI; {reason}")

    gateway = _FakeGateway()
    threading.Thread(target=gateway.serve_forever, daemon=True).start()
    try:
        mint_marker = tmp_path / "command-used"
        command = f"touch {shlex.quote(str(mint_marker))} && printf %s {FRESH_TOKEN}"

        workspace = tmp_path / "workspace"
        workspace.mkdir()
        codex_home = tmp_path / "codex-home"
        codex_home.mkdir()

        monkeypatch.setenv("OPENAI_API_KEY", STALE_BEARER)
        monkeypatch.setenv("CODEX_HOME", str(codex_home))
        # Keep any corporate proxy out of the loopback gateway path.
        monkeypatch.setenv("NO_PROXY", "127.0.0.1,localhost")
        monkeypatch.setenv("no_proxy", "127.0.0.1,localhost")

        executor = CodexExecutor(
            cwd=str(workspace),
            gateway=True,
            base_url_override=f"{gateway.host}/v1",
            gateway_auth_command=command,
            model="mock-model",
            enable_web_search=False,
            skills_filter="none",
            retry_policy=RetryPolicy(max_retries=1, backoff_base_s=0.1, backoff_max_s=0.5),
        )

        events: list[Any] = []
        try:
            async for event in executor.run_turn(
                [{"role": "user", "content": "hello?", "session_id": "session-1"}],
                [],
                "You are a test assistant.",
            ):
                events.append(event)
        finally:
            await executor.close()

        errors = [e for e in events if isinstance(e, ExecutorError)]
        completions = [e for e in events if isinstance(e, TurnComplete)]
        assert not errors, errors
        assert mint_marker.exists()
        assert f"Bearer {STALE_BEARER}" not in gateway.auth_headers_seen
        assert len(completions) == 1, events
        assert completions[0].response == "gateway says hello"
        # The completed turn must have authenticated with a working token,
        # not the stale shell bearer.
        assert f"Bearer {FRESH_TOKEN}" in gateway.auth_headers_seen
    finally:
        gateway.shutdown()
        gateway.server_close()
