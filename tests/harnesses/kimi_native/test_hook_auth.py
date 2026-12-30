# Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Kimi's approval callback renews only on its own Triune server."""

import io
import json
from functools import partial
from pathlib import Path

import httpx
import pytest

from triune.harnesses.kimi_native import hook
from triune.harnesses.kimi_native.bridge import APPROVE_KEY, write_hook_config


@pytest.mark.parametrize("challenge", [401, 403, 307])
def test_approval_auth_is_scoped_to_one_server(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, challenge: int
) -> None:
    base = "https://triune.example/team"
    write_hook_config(
        tmp_path,
        server_url=base + "/",
        headers={
            "Authorization": "Bearer expired",
            "X-Triune-Slice-Key": "old-host",
            "X-Triune-Installation-Id": "old-id",
        },
        session_id="conv_test",
    )
    monkeypatch.setenv("DO_NOT_TRACK", "1")
    monkeypatch.delenv("TRIUNE_HOST_SLICE_KEY_ENABLED", raising=False)
    monkeypatch.setattr("sys.stdin", io.StringIO('{"tool_name":"Bash"}'))
    requests: list[httpx.Request] = []
    renewals: list[str] = []
    keys: list[str] = []

    def factory(server_url: str):
        renewals.append(server_url)
        return lambda: "fresh"

    def respond(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        assert str(request.url) == f"{base}/v1/sessions/conv_test/hooks/permission-request"
        assert "X-Triune-Slice-Key" not in request.headers
        assert "X-Triune-Installation-Id" not in request.headers
        if len(requests) == 1:
            assert request.headers["Authorization"] == "Bearer expired"
            return httpx.Response(challenge, headers={"Location": "https://other.example/"})
        assert request.headers["Authorization"] == "Bearer fresh"
        assert json.loads(request.content) == json.loads(requests[0].content)
        return httpx.Response(
            200, json={"hookSpecificOutput": {"decision": {"behavior": "allow"}}}
        )

    monkeypatch.setattr("triune.runner._entry._make_auth_token_factory", factory)
    monkeypatch.setattr(
        httpx, "Client", partial(httpx.Client, transport=httpx.MockTransport(respond))
    )
    monkeypatch.setattr(
        hook, "inject_approval_keystroke", lambda _, *, key, timeout_s: keys.append(key)
    )
    assert hook.main(["permission-request", "--bridge-dir", str(tmp_path)]) == 0
    assert renewals == ([base] if challenge == 401 else [])
    assert len(requests) == (2 if challenge == 401 else 1)
    assert keys == ([APPROVE_KEY] if challenge == 401 else [])
