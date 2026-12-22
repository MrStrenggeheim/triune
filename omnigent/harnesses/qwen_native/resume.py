# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Restore Qwen history from the current conversation before a cold launch."""

from __future__ import annotations

import asyncio
import uuid
from pathlib import Path

import httpx

from omnigent.harnesses.claude_native.replay import select_history
from omnigent.harnesses.jsonl_resume import restore_jsonl
from omnigent.harnesses.qwen_native.bridge import (
    qwen_session_recording_path,
    qwen_session_records_from_session_items,
    write_qwen_session_recording,
)
from omnigent.harnesses.replay_budget import budget_history
from omnigent.harnesses.resume_policy import ResumeUnavailable, fetch_history
from omnigent.harnesses.resume_text import _plain, _render_message
from omnigent.harnesses.terminal_history import prior_history
from omnigent.llms.context_window import get_model_context_window
from omnigent.util.json_types import JsonObject


def _qwen_dialogue(items: list[JsonObject], session_id: str) -> list[JsonObject]:
    """Project only the messages the recording can carry, before sizing them."""
    # A text snapshot cannot prove it retained a file or branch instruction.
    # Earlier snapshots are still eligible when the reference is in the tail.
    for index, item in enumerate(items):
        if item.get("type") == "message" and (
            item.get("response_id") == "branch_reference_boundary"
            or not _plain(item.get("content"))
        ):
            items = items[:index] + [
                row for row in items[index:] if row.get("type") != "compaction"
            ]
            break

    def compatible(rows: list[JsonObject]) -> bool:
        return all(
            row.get("type") in (None, "message")
            and row.get("role") in ("user", "assistant")
            and _plain(row.get("content"))
            and _render_message(row.get("content"))
            for row in rows
        )

    marker, snapshot, tail = select_history(items, session_id, compatible)
    dialogue: list[JsonObject] = []
    for index, row in enumerate([*snapshot, *tail]):
        if index < len(snapshot) and marker:
            row = {**row, "type": "message", "id": marker.get("id")}
        if row.get("type") != "message":
            continue
        role = row.get("role")
        if role not in ("user", "assistant"):
            raise ResumeUnavailable("Qwen cannot restore this saved message role.")
        content = row.get("content")
        if isinstance(content, str):
            text = content
        elif isinstance(content, list) and _plain(content):
            text = "".join(block["text"] for block in content)
        else:
            text = _render_message(content)
        if text:
            kind = "input_text" if role == "user" else "output_text"
            dialogue.append({**row, "content": [{"type": kind, "text": text}]})
    return dialogue


async def ensure_local_qwen_resume_session(
    client: httpx.AsyncClient | None,
    *,
    session_id: str,
    external_session_id: str,
    workspace: Path | str,
    model: str = "",
    pending_item_id: str | None = None,
) -> Path | None:
    """Return a verified recording, or None only for an empty conversation."""
    try:
        canonical = str(uuid.UUID(external_session_id))
    except ValueError as exc:
        raise ResumeUnavailable("Invalid Qwen session id.") from exc
    if external_session_id != canonical:
        raise ResumeUnavailable("Invalid Qwen session id.")
    items = prior_history(await fetch_history(client, session_id), pending_item_id=pending_item_id)
    target = qwen_session_recording_path(external_session_id, workspace)
    window = await asyncio.to_thread(get_model_context_window, model) if model else None

    def build() -> list[JsonObject]:
        dialogue = budget_history(_qwen_dialogue(items, session_id), context_window=window)
        if not dialogue:
            raise ResumeUnavailable("Qwen cannot restore any messages from the saved history.")
        # The bridge trims unanswered prompts. Keep committed user rows (including
        # branch instructions) by removing a temporary terminator after conversion.
        trailing_user = dialogue[-1]["role"] == "user"
        if trailing_user:
            dialogue.append(
                {
                    "type": "message",
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": "end"}],
                }
            )
        records = qwen_session_records_from_session_items(
            dialogue, qwen_session_id=external_session_id, cwd=workspace, model=model
        )
        if len(records) != len(dialogue):
            raise ResumeUnavailable("Qwen could not restore all selected messages.")
        if trailing_user:
            records.pop()
        return records

    return await asyncio.to_thread(
        restore_jsonl,
        "qwen-native",
        target,
        items,
        session_id=session_id,
        external_session_id=external_session_id,
        workspace=workspace,
        settings=(model, window),
        build=build,
        write=lambda records: write_qwen_session_recording(
            external_session_id, workspace, records
        ),
        discoverable=target.with_suffix(".runtime.json").is_file()
        and (target.parent.parent / "meta.json").is_file(),
    )
