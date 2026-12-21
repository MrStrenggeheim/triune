"""Tests for opencode-native resume helpers (transcript render + rehydration)."""

# Modified for Triune.

from __future__ import annotations

from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import pytest

import omnigent.runner.app as app
from omnigent.harnesses.replay_budget import ReplayBudgetExceeded
from omnigent.harnesses.resume_policy import ResumeUnavailable
from omnigent.harnesses.resume_text import matches_history, render_history
from omnigent.runner.native.text_resume import prior_history, verified_opencode

_ITEMS: list[dict[str, Any]] = [
    {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "hi"}]},
    {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "yo"}]},
]


class _Resp:
    status_code = 200

    def __init__(self, data: list[dict[str, Any]]) -> None:
        self._data = data

    def raise_for_status(self) -> None:
        return None

    def json(self) -> dict[str, Any]:
        return {"data": self._data}


class _FakeServerClient:
    def __init__(self, items: list[dict[str, Any]]) -> None:
        self._items = items

    async def get(self, url: str, **kwargs: Any) -> _Resp:
        return _Resp(self._items)


class _FakeOpenCodeClient:
    def __init__(self) -> None:
        self.seeded: tuple[str, str, str | None, str | None] | None = None

    async def seed_context(
        self,
        session_id: str,
        text: str,
        *,
        provider_id: str | None = None,
        model_id: str | None = None,
    ) -> bool:
        self.seeded = (session_id, text, provider_id, model_id)
        return True


# ── _render_opencode_transcript_text ────────────────────────────────────────


def test_render_transcript_extracts_user_assistant_text() -> None:
    assert app._render_opencode_transcript_text(_ITEMS) == "User: hi\n\nAssistant: yo"


def test_render_transcript_skips_non_message_and_other_roles() -> None:
    items = [
        {"type": "reasoning", "text": "ignored"},
        {"type": "message", "role": "tool", "content": [{"text": "ignored"}]},
        {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "hi"}]},
    ]
    assert app._render_opencode_transcript_text(items) == "User: hi"


# ── _rehydrate_opencode_session_from_transcript ─────────────────────────────


async def test_rehydrate_seeds_transcript_with_model() -> None:
    oc = _FakeOpenCodeClient()
    ok = await app._rehydrate_opencode_session_from_transcript(
        opencode_client=oc,
        opencode_session_id="ses_1",
        omnigent_session_id="conv_1",
        server_client=_FakeServerClient(_ITEMS),
        model_override="anthropic/claude-sonnet-4-5",
    )
    assert ok is True
    assert oc.seeded is not None
    session_id, text, provider_id, model_id = oc.seeded
    assert session_id == "ses_1"
    assert "User: hi" in text and "Assistant: yo" in text
    assert (provider_id, model_id) == ("anthropic", "claude-sonnet-4-5")

    client = AsyncMock()
    client.get_session.return_value = SimpleNamespace(id="ses_1")
    client.list_messages.return_value = [
        {"info": {"id": "seed", "role": "user"}, "parts": [{"type": "text", "text": text}]},
        {"info": {"id": "next", "role": "user"}, "parts": [{"type": "text", "text": "more"}]},
    ]
    history = [
        *_ITEMS,
        {"type": "message", "response_id": "next", "role": "user", "content": "more"},
    ]
    assert await verified_opencode(client, "ses_1", history)
    history[0] = dict(_ITEMS[0], content="edited")
    assert not await verified_opencode(client, "ses_1", history)


async def test_rehydrate_preserves_protected_text_on_overflow() -> None:
    oc = _FakeOpenCodeClient()
    items = [{"type": "message", "role": "user", "content": [{"text": "x" * 150_000}]}]
    with pytest.raises(ReplayBudgetExceeded):
        await app._rehydrate_opencode_session_from_transcript(
            opencode_client=oc,
            opencode_session_id="ses_1",
            omnigent_session_id="conv_1",
            server_client=_FakeServerClient(items),
            model_override=None,
        )
    assert oc.seeded is None


async def test_rehydrate_no_server_client_rejects_unverified_history() -> None:
    oc = _FakeOpenCodeClient()
    with pytest.raises(ResumeUnavailable, match="server"):
        await app._rehydrate_opencode_session_from_transcript(
            opencode_client=oc,
            opencode_session_id="s",
            omnigent_session_id="c",
            server_client=None,
            model_override=None,
        )
    assert oc.seeded is None


async def test_rehydrate_empty_transcript_returns_false() -> None:
    oc = _FakeOpenCodeClient()
    ok = await app._rehydrate_opencode_session_from_transcript(
        opencode_client=oc,
        opencode_session_id="s",
        omnigent_session_id="c",
        server_client=_FakeServerClient([]),
        model_override=None,
    )
    assert ok is False
    assert oc.seeded is None


@pytest.mark.parametrize("problem", [None, "stale", "missing", "incomplete", "extra"])
async def test_opencode_checks_messages_before_resume(problem: str | None) -> None:
    client = AsyncMock()
    client.get_session.return_value = None if problem == "missing" else SimpleNamespace(id="s")
    client.list_messages.return_value = [
        {"info": {"id": "m1", "role": "user"}, "parts": [{"type": "text", "text": "hi"}]},
        {
            "info": {
                "id": "m2",
                "role": "assistant",
                "time": {} if problem == "incomplete" else {"completed": 23},
            },
            "parts": [{"type": "text", "text": "other" if problem == "stale" else "yo"}],
        },
    ]
    items = [dict(_ITEMS[0], response_id="m1"), dict(_ITEMS[1], response_id="m2")]
    if problem == "extra":
        items.append(items[0])
    assert await verified_opencode(client, "s", items) == (problem is None)


def test_opencode_skips_interrupted_turn_and_respects_compaction() -> None:
    items = [
        *_ITEMS,
        {"type": "compaction", "summary": "saved summary"},
        dict(_ITEMS[0], response_id="cancelled"),
        dict(_ITEMS[1], response_id="cancelled", interrupted=True),
        {"type": "message", "role": "user", "content": "continued"},
    ]
    assert (
        app._render_opencode_transcript_text(items) == "Summary: saved summary\n\nUser: continued"
    )
    assert prior_history(_ITEMS[:1], external_id=None, fork=False) == []
    assert prior_history(_ITEMS[:1], external_id="old", fork=False) == _ITEMS[:1]


async def test_opencode_rejected_seed_stops_recovery() -> None:
    client = AsyncMock()
    client.seed_context.return_value = False
    with pytest.raises(ResumeUnavailable, match="did not accept"):
        await app._rehydrate_opencode_session_from_transcript(
            opencode_client=client,
            opencode_session_id="s",
            omnigent_session_id="c",
            server_client=_FakeServerClient(_ITEMS),
            model_override=None,
        )


def test_text_resume_preserves_attachment_reference_and_rejects_missing_files() -> None:
    attachment = {"type": "input_image", "file_id": "file_example"}
    item = dict(_ITEMS[0], content=[*_ITEMS[0]["content"], attachment])
    assert not matches_history([item], _ITEMS[:1])
    history = [item, {"type": "compaction", "summary": "generic summary"}, _ITEMS[1]]
    text = render_history(history)
    assert "User: hi" in text and "file_example" in text and "omitted" in text
    attachment.pop("file_id")
    with pytest.raises(ResumeUnavailable, match="attachment"):
        render_history(history)


def test_text_resume_uses_raw_history_for_incomplete_compaction() -> None:
    opaque = {
        "type": "compaction",
        "compacted_messages": [
            {"type": "compaction", "encrypted_content": "opaque"},
            {"type": "message", "role": "user", "content": "partial context"},
        ],
    }
    assert render_history([*_ITEMS, opaque]) == "User: hi\n\nAssistant: yo"
    with pytest.raises(ResumeUnavailable, match="opaque"):
        render_history([opaque, *_ITEMS])


def test_text_resume_preserves_turns_before_snapshot_was_saved() -> None:
    history = [
        dict(_ITEMS[0], id="first"),
        dict(_ITEMS[1], id="later"),
        {"type": "compaction", "summary": "greeting", "last_item_id": "first"},
    ]
    assert render_history(history) == "Summary: greeting\n\nAssistant: yo"
