# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""A rebuilt chat keeps every message unless its own conversation was really compacted."""

from __future__ import annotations

import inspect
import json
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest

from omnigent.entities import NewConversationItem
from omnigent.entities.conversation import parse_item_data
from omnigent.harnesses.claude_native.main import _claude_transcript_records_from_session_items
from omnigent.harnesses.codex_native.main import _codex_rollout_records_from_session_items
from omnigent.harnesses.pi_native.resume import pi_session_records_from_session_items
from omnigent.harnesses.qwen_native.resume import _qwen_dialogue
from omnigent.harnesses.replay_budget import budget_history
from omnigent.harnesses.resume_text import render_history
from omnigent.runner.session_history import build_session_history
from omnigent.stores.conversation_store.sqlalchemy_store import SqlAlchemyConversationStore

_NATIVE_PLACEHOLDER = "[Claude Code compaction — context was compacted in the terminal]"
_SDK_PLACEHOLDER = "[Claude Code compaction — context was automatically compacted]"
_CLAUDE_SUMMARY = (
    "This session is being continued from a previous conversation that ran out of context. "
    "The summary below covers the earlier portion: the first turns built a parser."
)


def _sdk(store: SqlAlchemyConversationStore, session_id: str, _tmp: Path) -> object:
    dependencies: dict[str, Any] = {
        name: set() if name == "_background_tasks" else {}
        for name in inspect.signature(build_session_history).parameters
    }
    return build_session_history(**dependencies).convert_raw_items_to_input(
        _items(store, session_id)
    )


def _claude(store: SqlAlchemyConversationStore, session_id: str, tmp: Path) -> object:
    return _claude_transcript_records_from_session_items(
        _items(store, session_id),
        session_id=session_id,
        external_session_id="02857840-6362-408f-b41f-309e396ed7c6",
        cwd=tmp,
        bridge_dir=tmp,
    )


def _codex(store: SqlAlchemyConversationStore, session_id: str, tmp: Path) -> object:
    records = _codex_rollout_records_from_session_items(
        _items(store, session_id),
        session_id=session_id,
        external_session_id="019e96aa-0be2-7343-8d3b-6f914d60936b",
        cwd=tmp,
        model_provider="test",
        cli_version="0.136.0",
    )
    # Each message is also mirrored as a display event.
    return [record for record in records if record["type"] != "event_msg"]


def _pi(store: SqlAlchemyConversationStore, session_id: str, tmp: Path) -> object:
    return pi_session_records_from_session_items(
        _items(store, session_id),
        session_id=session_id,
        external_session_id="019efdb8-54c8-7c02-be27-875eb2620635",
        cwd=tmp,
    )


def _tight_budget(store: SqlAlchemyConversationStore, session_id: str, _tmp: Path) -> object:
    # Small enough to shorten tool output, large enough for every message.
    kept = budget_history(_items(store, session_id), context_window=8_000)
    assert "omitted for context budget" in json.dumps(kept)
    return [item for item in kept if item["type"] != "compaction"]


_REBUILDS: dict[str, Callable[[SqlAlchemyConversationStore, str, Path], object]] = {
    "sdk": _sdk,
    "claude-native": _claude,
    "codex-native": _codex,
    "pi-native": _pi,
    "qwen-native": lambda store, sid, _tmp: _qwen_dialogue(_items(store, sid), sid),
    "text-only": lambda store, sid, _tmp: render_history(_items(store, sid)),
    "tight-budget": _tight_budget,
}


def _items(store: SqlAlchemyConversationStore, session_id: str) -> list[dict[str, Any]]:
    page = store.list_items(session_id, limit=1000, order="asc")
    assert not page.has_more
    return [item.to_api_dict() for item in page.data]


class _Chat:
    """A stored native Claude chat, with what Claude's own reader returns for it."""

    def __init__(self, db_uri: str) -> None:
        self.store = SqlAlchemyConversationStore(db_uri)
        self.id = self.store.create_conversation().id
        self.texts: list[str] = []
        self.recorded: list[dict[str, Any]] = []
        self.last_id = ""

    def _append(self, kind: str, data: dict[str, Any]) -> None:
        [item] = self.store.append(
            self.id,
            [
                NewConversationItem(
                    type=kind,
                    response_id=f"turn-{len(self.texts)}",
                    data=parse_item_data(kind, data),
                )
            ],
        )
        self.last_id = item.id

    def say(self, role: str, *, mid_turn: bool = False) -> None:
        text = f"{role} message {len(self.texts):02d}."
        self.texts.append(text)
        kind = "input_text" if role == "user" else "output_text"
        self._append(
            "message",
            {
                "role": role,
                "content": [{"type": kind, "text": text}],
                **({"agent": "claude-native-ui"} if role == "assistant" else {}),
            },
        )
        # Claude records a message sent mid-turn as an attachment, which its reader skips.
        if not mid_turn:
            self.recorded.append({"type": "message", "role": role, "content": text})

    def run_tool(self) -> None:
        call_id = f"call-{len(self.texts)}"
        self._append(
            "function_call",
            {
                "agent": "claude-native-ui",
                "call_id": call_id,
                "name": "Bash",
                "arguments": json.dumps({"command": "ls"}),
            },
        )
        self._append("function_call_output", {"call_id": call_id, "output": "file listing " * 400})

    def turn(self) -> None:
        self.say("user")
        self.say("assistant")
        self.run_tool()
        self.say("user", mid_turn=True)
        self.say("assistant")

    def mark_compacted(
        self, summary: str, snapshot: list[dict[str, Any]] | None, **extra: object
    ) -> None:
        self._append(
            "compaction",
            {
                "summary": summary,
                "last_item_id": self.last_id,
                "token_count": 0,
                "compacted_messages": snapshot,
                **extra,
            },
        )


@pytest.fixture
def chat(db_uri: str) -> _Chat:
    return _Chat(db_uri)


@pytest.mark.parametrize("forked", [False, True], ids=["original", "fork"])
@pytest.mark.parametrize("rebuild", _REBUILDS.values(), ids=_REBUILDS.keys())
def test_background_worker_compactions_never_drop_messages(
    chat: _Chat,
    tmp_path: Path,
    rebuild: Callable[[SqlAlchemyConversationStore, str, Path], object],
    forked: bool,
) -> None:
    """Older versions stored each worker's compaction in the main chat with its full history."""
    chat.turn()
    for worker_compactions in (1, 3, 2):
        chat.turn()
        for _ in range(worker_compactions):
            chat.mark_compacted(_NATIVE_PLACEHOLDER, list(chat.recorded))
    chat.turn()
    chat.mark_compacted(_SDK_PLACEHOLDER, list(chat.recorded))
    # Without a readable snapshot the marker holds nothing that could replace a message.
    chat.mark_compacted(_NATIVE_PLACEHOLDER, None)
    chat.turn()
    session_id = chat.store.fork_conversation(chat.id).id if forked else chat.id

    rebuilt = json.dumps(rebuild(chat.store, session_id, tmp_path))

    positions = [rebuilt.find(text) for text in chat.texts]
    assert [text for text, at in zip(chat.texts, positions, strict=True) if at < 0] == []
    assert positions == sorted(positions)
    assert [text for text in chat.texts if rebuilt.count(text) != 1] == []


@pytest.mark.parametrize(
    ("summary", "identity"),
    [(_NATIVE_PLACEHOLDER, None), (_CLAUDE_SUMMARY, None), (_CLAUDE_SUMMARY, "summary-uuid")],
    ids=["stored-without-summary", "stored-with-summary", "stored-with-identity"],
)
# Codex and Pi only accept a snapshot in their own format.
@pytest.mark.parametrize("name", ["claude-native", "qwen-native", "sdk", "text-only"])
def test_a_real_compaction_still_replaces_what_it_summarizes(
    chat: _Chat, tmp_path: Path, name: str, summary: str, identity: str | None
) -> None:
    for _ in range(3):
        chat.turn()
    kept = chat.recorded[-1]
    snapshot = [{"type": "message", "role": "user", "content": _CLAUDE_SUMMARY}, kept]
    chat.mark_compacted(summary, snapshot, **({"compaction_id": identity} if identity else {}))
    # A worker compacts later: the real compaction must stay in effect.
    chat.mark_compacted(
        _NATIVE_PLACEHOLDER, [{"type": "message", "role": "user", "content": "uncompacted"}]
    )
    chat.turn()

    rebuilt = json.dumps(_REBUILDS[name](chat.store, chat.id, tmp_path))

    assert "the first turns built a parser" in rebuilt
    assert "uncompacted" not in rebuilt
    assert chat.texts[0] not in rebuilt
    assert [text for text in (kept["content"], *chat.texts[-4:]) if text not in rebuilt] == []
