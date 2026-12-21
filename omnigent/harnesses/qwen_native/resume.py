# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Restore Qwen history from the current conversation before a cold launch."""

from __future__ import annotations

import asyncio
import json
import uuid
from pathlib import Path

import httpx

from omnigent.harnesses.jsonl_resume import restore_jsonl
from omnigent.harnesses.qwen_native.bridge import (
    qwen_session_recording_path,
    qwen_session_records_from_session_items,
    write_qwen_session_recording,
)
from omnigent.harnesses.replay_budget import budget_text
from omnigent.harnesses.resume_policy import ResumeUnavailable, fetch_history
from omnigent.llms.context_window import get_model_context_window
from omnigent.util.json_types import JsonObject


async def ensure_local_qwen_resume_session(
    client: httpx.AsyncClient | None,
    *,
    session_id: str,
    external_session_id: str,
    workspace: Path | str,
    model: str = "",
) -> Path | None:
    """Return a verified recording, or None only for an empty conversation."""
    try:
        canonical = str(uuid.UUID(external_session_id))
    except ValueError as exc:
        raise ResumeUnavailable("Invalid Qwen session id.") from exc
    if external_session_id != canonical:
        raise ResumeUnavailable("Invalid Qwen session id.")
    items = await fetch_history(client, session_id)
    target = qwen_session_recording_path(external_session_id, workspace)

    def build() -> list[JsonObject]:
        records = qwen_session_records_from_session_items(
            items, qwen_session_id=external_session_id, cwd=workspace, model=model
        )
        if not records:
            raise ResumeUnavailable("Qwen cannot restore any messages from the saved history.")
        budget_text(
            json.dumps(records, ensure_ascii=False),
            context_window=get_model_context_window(model) if model else None,
        )
        return records

    return await asyncio.to_thread(
        restore_jsonl,
        "qwen-native",
        target,
        items,
        session_id=session_id,
        external_session_id=external_session_id,
        workspace=workspace,
        settings=(model,),
        build=build,
        write=lambda records: write_qwen_session_recording(
            external_session_id, workspace, records
        ),
        discoverable=target.with_suffix(".runtime.json").is_file()
        and (target.parent.parent / "meta.json").is_file(),
    )
