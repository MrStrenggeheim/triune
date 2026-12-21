# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Verify Pi and Qwen recordings against the committed conversation before launch."""

from __future__ import annotations

import json
import os
from collections.abc import Callable
from pathlib import Path
from typing import Literal

from omnigent.harnesses.resume_checkpoint import has_checkpoint, previous_prefix, save_checkpoint
from omnigent.harnesses.resume_policy import (
    ResumeAction,
    ResumeUnavailable,
    decide_resume,
    has_context,
)
from omnigent.util.json_types import JsonObject

_Harness = Literal["pi-native", "qwen-native"]


def _plain_messages(items: list[JsonObject]) -> list[tuple[str, str]] | None:
    """Only adopt native appends we can compare completely, in order."""
    messages = []
    for item in items:
        if item.get("type") == "resource_event":
            continue
        role = item.get("role")
        blocks = item.get("content")
        if (
            item.get("type") != "message"
            or role not in ("user", "assistant")
            or item.get("interrupted")
            or not isinstance(blocks, list)
            or len(blocks) != 1
            or not isinstance(blocks[0], dict)
            or blocks[0].get("type") != ("input_text" if role == "user" else "output_text")
        ):
            return None
        text = blocks[0].get("text")
        if not isinstance(text, str) or not text:
            return None
        messages.append((str(role), text))
    return messages


def _matches_append(
    path: Path,
    harness: _Harness,
    session: str,
    cwd: str,
    offset: int,
    items: list[JsonObject],
) -> bool:
    """Verify a complete linear chain, including the link to any trusted prefix."""
    expected = _plain_messages(items)
    if not expected or expected[-1][0] != "assistant":
        return False
    pi = harness == "pi-native"
    parent = None
    seen: set[str] = set()
    matched = 0
    try:
        with path.open("rb") as stream:
            if pi:
                header = json.loads(stream.readline())
                if (
                    not isinstance(header, dict)
                    or header.get("type") != "session"
                    or header.get("id") != session
                    or header.get("version") != 3
                    or header.get("cwd") != cwd
                ):
                    return False
            for line in stream:
                row = json.loads(line)
                if not isinstance(row, dict) or not line.endswith(b"\n"):
                    return False
                key = row.get("id" if pi else "uuid")
                if (
                    not isinstance(key, str)
                    or not key
                    or key in seen
                    or row.get("parentId" if pi else "parentUuid") != parent
                ):
                    return False
                seen.add(key)
                parent = key
                if stream.tell() <= offset:
                    continue
                if pi and row.get("type") in ("model_change", "thinking_level_change"):
                    continue
                if matched >= len(expected):
                    return False
                role, text = expected[matched]
                message = row.get("message")
                if not isinstance(message, dict):
                    return False
                if pi:
                    if (
                        row.get("type") != "message"
                        or message.get("role") != role
                        or message.get("content") != [{"type": "text", "text": text}]
                        or message.get("stopReason") in ("aborted", "error")
                    ):
                        return False
                elif (
                    row.get("sessionId") != session
                    or row.get("cwd") != cwd
                    or row.get("type") != role
                    or message.get("role") != ("model" if role == "assistant" else "user")
                    or message.get("parts") != [{"text": text}]
                ):
                    return False
                matched += 1
    except (OSError, ValueError):
        return False
    return matched == len(expected)


def _recording_stat(path: Path) -> os.stat_result | None:
    try:
        return path.stat()
    except FileNotFoundError:
        return None


def _identity(stat: os.stat_result | None) -> tuple[int, ...] | None:
    if stat is None:
        return None
    return stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns


def restore_jsonl(
    harness: _Harness,
    path: Path,
    items: list[JsonObject],
    *,
    session_id: str,
    external_session_id: str,
    workspace: str | Path,
    settings: tuple[object, ...],
    build: Callable[[], list[JsonObject]],
    write: Callable[[list[JsonObject]], object],
    discoverable: bool = True,
) -> Path | None:
    """Reuse a checked recording or atomically rebuild it on a worker thread."""
    cwd = os.path.realpath(workspace)
    scope = json.dumps([harness, external_session_id, cwd, settings])
    initial = _recording_stat(path)
    verified = False
    exact = False
    if initial and discoverable:
        prefix = previous_prefix(path, session_id=session_id, items=items, scope=scope)
        exact = prefix == (len(items), initial.st_size)
        index, offset = prefix or (0, 0)
        verified = exact or (
            (prefix is not None or not has_checkpoint(path))
            and _matches_append(path, harness, external_session_id, cwd, offset, items[index:])
        )
    action = decide_resume(harness, has_history=has_context(items), verified=verified)
    if action == ResumeAction.FRESH:
        if initial:
            raise ResumeUnavailable("A local recording exists but the server history is empty.")
        return None
    records = build() if action == ResumeAction.REBUILD else None
    if _identity(_recording_stat(path)) != _identity(initial):
        raise ResumeUnavailable("Native history changed during restore. Retry when idle.")
    if records is not None:
        write(records)
        initial = path.stat()
    if not exact:
        save_checkpoint(
            path, session_id=session_id, items=items, scope=scope, expected_stat=initial
        )
    return path
