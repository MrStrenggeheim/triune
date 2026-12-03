"""Unit tests for Codex ``/side`` follow-up routing.

Covers the two pure-ish seams that carry a user's follow-up turn into the side
chat's Codex thread: the server redirect (`_forward_codex_side_chat_turn`) and
the runner's message-text extraction (`_side_chat_text_from_content`).
"""

from __future__ import annotations

import json
import os
from types import SimpleNamespace
from typing import Any

import pytest

from omnigent.errors import OmnigentError
from omnigent.native.child_controls import NATIVE_CHILD_HEADER
from omnigent.server.schemas import SessionEventInput

_JsonObject = dict[str, Any]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-f7086700b2dd9d"
)
def test_side_chat_text_from_content_joins_text_blocks() -> None:
    from omnigent.runner.app import _side_chat_text_from_content

    assert _side_chat_text_from_content([{"type": "input_text", "text": "and why?"}]) == "and why?"
    assert (
        _side_chat_text_from_content(
            [
                {"type": "text", "text": "a"},
                {"type": "image", "url": "x"},  # non-text block ignored
                {"type": "input_text", "text": "b"},
            ]
        )
        == "a\nb"
    )
    assert _side_chat_text_from_content("nope") == ""  # not a list
    assert _side_chat_text_from_content([]) == ""


class _FakeResp:
    def __init__(self, status_code: int = 202, payload: _JsonObject | None = None) -> None:
        self.status_code = status_code
        self._payload = payload or {}

    def json(self) -> _JsonObject:
        return self._payload


class _FakeRunnerClient:
    def __init__(self, resp: _FakeResp | None = None) -> None:
        self.posts: list[tuple[str, _JsonObject, dict[str, str]]] = []
        self._resp = resp or _FakeResp()

    async def post(
        self, url: str, *, json: _JsonObject, headers: dict[str, str], timeout: float
    ) -> _FakeResp:
        self.posts.append((url, json, headers))
        return self._resp


@pytest.mark.asyncio
async def test_forward_side_chat_turn_uses_the_mapped_child_on_the_parent_runner() -> None:
    from omnigent.server.routes._sessions import orchestration as orch
    from omnigent.server.routes._sessions.common import _CODEX_NATIVE_SUBAGENT_THREAD_ID_LABEL_KEY

    conv = SimpleNamespace(
        id="conv_child",
        parent_conversation_id="conv_parent",
        kind="sub_agent",
        title="Side chat",
        sub_agent_name="Side chat",
        live_status="idle",
        labels={
            "omnigent.wrapper": "codex-native-ui-subagent",
            _CODEX_NATIVE_SUBAGENT_THREAD_ID_LABEL_KEY: "thread_side",
        },
    )
    body = SessionEventInput(
        type="message", data={"content": [{"type": "input_text", "text": "and why?"}]}
    )
    client = _FakeRunnerClient()

    result = await orch._forward_codex_side_chat_turn(conv, body, client)

    assert result is not None and result.item_id is None  # no AP-side persist
    assert len(client.posts) == 1
    url, payload, headers = client.posts[0]
    assert url == "/v1/sessions/conv_parent/native-children/conv_child/control"
    assert (
        json.loads(headers[NATIVE_CHILD_HEADER])["labels"][
            _CODEX_NATIVE_SUBAGENT_THREAD_ID_LABEL_KEY
        ]
        == "thread_side"
    )
    assert payload["action"] == "message"
    assert payload["content"] == [{"type": "input_text", "text": "and why?"}]


@pytest.mark.asyncio
async def test_forward_side_chat_turn_refuses_a_child_without_a_parent() -> None:
    from omnigent.server.routes._sessions import orchestration as orch

    body = SessionEventInput(type="message", data={"content": []})
    client = _FakeRunnerClient()
    conv = SimpleNamespace(parent_conversation_id=None)

    with pytest.raises(OmnigentError, match="native_child_mapping_missing"):
        await orch._forward_codex_side_chat_turn(conv, body, client)

    assert client.posts == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("status", "payload", "code", "text"),
    [
        (
            409,
            {"detail": "direct app-server input is not allowed for multi-agent v2 sub-agents"},
            "conflict",
            "cannot take direct input",
        ),
        (404, {"detail": "thread not found: t"}, "not_found", "thread not found"),
        (
            503,
            {"detail": "The Codex app-server connection was lost"},
            "runner_unavailable",
            "lost",
        ),
        (500, {}, "runner_unavailable", "could not accept"),
    ],
)
async def test_forward_side_chat_turn_translates_runner_errors(
    status: int, payload: _JsonObject, code: str, text: str
) -> None:
    from omnigent.server.routes._sessions import orchestration as orch
    from omnigent.server.routes._sessions.common import _CODEX_NATIVE_SUBAGENT_THREAD_ID_LABEL_KEY

    conv = SimpleNamespace(
        id="conv_child",
        parent_conversation_id="conv_parent",
        kind="sub_agent",
        title="Side chat",
        sub_agent_name="Side chat",
        live_status="idle",
        labels={
            "omnigent.wrapper": "codex-native-ui-subagent",
            _CODEX_NATIVE_SUBAGENT_THREAD_ID_LABEL_KEY: "thread_side",
        },
    )
    body = SessionEventInput(
        type="message", data={"content": [{"type": "input_text", "text": "hi"}]}
    )
    client = _FakeRunnerClient(_FakeResp(status, payload))

    with pytest.raises(OmnigentError) as excinfo:
        await orch._forward_codex_side_chat_turn(conv, body, client)

    assert excinfo.value.code == code
    assert text in str(excinfo.value)
