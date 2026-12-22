"""Regression coverage for the operator fixture's rewritten session response."""

import gzip

import httpx

from tests._helpers.operator_agents import _with_session_id


def test_rewritten_session_response_uses_fresh_representation_headers() -> None:
    request = httpx.Request("POST", "http://localhost/v1/sessions")
    response = httpx.Response(
        201,
        request=request,
        headers={"Content-Encoding": "gzip", "X-Request-ID": "req"},
        content=gzip.compress(b'{"id":"abc","status":"ready"}'),
    )
    rewritten = _with_session_id(response)
    assert rewritten.request is request
    assert rewritten.status_code == 201
    assert rewritten.headers["x-request-id"] == "req"
    assert "content-encoding" not in rewritten.headers
    assert int(rewritten.headers["content-length"]) == len(rewritten.content)
    assert rewritten.json() == {"id": "abc", "session_id": "abc", "status": "ready"}
