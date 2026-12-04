# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Avoid repeating a child result already present in an idle native parent's context."""

import hashlib
import json
from datetime import datetime
from pathlib import Path
from typing import Any

from omnigent.harnesses.codex_native.bridge import CodexNativeBridgeState
from omnigent.native.communication import NATIVE_CHILD_RESUME

_TAIL_BYTES = 512 * 1024


def _rollout_tail(home: Path, thread: str) -> list[dict[str, Any]]:
    from omnigent.harnesses.codex_native.main import _find_codex_rollout

    path = _find_codex_rollout(home, thread)
    if path is None:
        return []
    with path.open("rb") as stream:
        size = stream.seek(0, 2)
        stream.seek(max(0, size - _TAIL_BYTES))
        lines = stream.read(_TAIL_BYTES).splitlines()
    if size > _TAIL_BYTES:
        lines = lines[1:]  # The first line can be partial.
    records = [json.loads(line) for line in lines]
    return records if all(isinstance(row, dict) for row in records) else []


def _idle_results(records: list[dict[str, Any]]) -> dict[tuple[str, str], datetime]:
    available = {}
    idle = False
    for row in records:
        payload = row.get("payload")
        if not isinstance(payload, dict):
            continue
        if row.get("type") == "compacted" or (
            row.get("type") == "event_msg"
            and payload.get("type")
            in {"task_started", "task_complete", "turn_aborted", "thread_rolled_back"}
        ):
            available.clear()
            idle = payload.get("type") == "task_complete"
            continue
        if not idle or row.get("type") != "response_item" or payload.get("role") != "user":
            continue
        meta = payload.get("internal_chat_message_metadata_passthrough")
        if not isinstance(meta, dict) or meta.get("content_item_kinds") != [
            "multi_agent.subagent_notification"
        ]:
            continue
        if meta.get("content_item_metadata") != [
            {"provenance": {"type": "tool", "namespace": "multi_agent_v1"}}
        ]:
            continue
        blocks = payload.get("content")
        if not isinstance(blocks, list) or len(blocks) != 1 or not isinstance(blocks[0], dict):
            continue
        text = blocks[0].get("text")
        if (
            not isinstance(text, str)
            or not text.startswith("<subagent_notification>")
            or not text.endswith("</subagent_notification>")
        ):
            continue
        body = json.loads(
            text.removeprefix("<subagent_notification>").removesuffix("</subagent_notification>")
        )
        status = body.get("status")
        completed = status.get("completed") if isinstance(status, dict) else None
        if isinstance(body.get("agent_path"), str) and isinstance(completed, str) and completed:
            digest = hashlib.sha256(completed.encode()).hexdigest()
            available[body["agent_path"], digest] = datetime.fromisoformat(row["timestamp"])
    return available


def _child_returned(home: Path, thread: str, turn: str, digest: str, notice_at: datetime) -> bool:
    for row in reversed(_rollout_tail(home, thread)):
        payload = row.get("payload")
        if row.get("type") != "event_msg" or not isinstance(payload, dict):
            continue
        if payload.get("type") not in {"task_started", "task_complete"}:
            continue
        if datetime.fromisoformat(row["timestamp"]) > notice_at:
            continue
        answer = payload.get("last_agent_message")
        return (
            payload.get("type") == "task_complete"
            and payload.get("turn_id") == turn
            and isinstance(answer, str)
            and hashlib.sha256(answer.encode()).hexdigest() == digest
        )
    return False


def _collaboration_results(
    records: list[dict[str, Any]], parent_thread: str
) -> dict[tuple[str, str, str], datetime]:
    """Join Codex's path-addressed FINAL_ANSWER to its native spawn and terminal turn."""
    spawns: dict[str, str | None] = {}
    pending: dict[str, set[str]] = {}
    available: dict[tuple[str, str, str], datetime] = {}
    idle = False
    final_turn = None
    for row in records:
        kind, payload = row.get("type"), row.get("payload")
        if not isinstance(payload, dict):
            return {}
        event = payload.get("type")
        if kind == "compacted" or (kind == "event_msg" and event == "thread_rolled_back"):
            spawns.clear()
            pending.clear()
            available.clear()
            idle, final_turn = False, None
        elif kind == "event_msg" and event in {"task_started", "task_complete", "turn_aborted"}:
            idle = event == "task_complete"
            if not (idle and final_turn and final_turn == payload.get("turn_id")):
                available.clear()
            final_turn = None
        elif (
            kind == "event_msg"
            and event == "item_completed"
            and payload.get("thread_id") == parent_thread
        ):
            item = payload.get("item")
            if not isinstance(item, dict) or item.get("type") != "SubAgentActivity":
                continue
            path, thread = item.get("agent_path"), item.get("agent_thread_id")
            if not isinstance(path, str) or not isinstance(thread, str):
                continue
            if item.get("kind") == "started":
                # The envelope names a path only. A path rebound to a different
                # thread cannot disambiguate a delayed result from its old owner.
                if spawns.setdefault(path, thread) != thread:
                    pending.pop(path, None)
                    spawns[path] = None
            elif item.get("kind") == "completed" and spawns.get(path) == thread:
                item_id = item.get("id")
                if isinstance(item_id, str) and item_id.startswith("subagent-completed-"):
                    pending.setdefault(path, set()).add(
                        item_id.removeprefix("subagent-completed-")
                    )
        elif kind == "response_item":
            meta = payload.get("internal_chat_message_metadata_passthrough")
            if not isinstance(meta, dict):
                continue
            if (
                event == "message"
                and payload.get("role") == "assistant"
                and payload.get("phase") == "final_answer"
            ):
                # Codex can drain its mailbox after writing the final answer and
                # just before task_complete. Expose that receipt only once idle.
                final_turn = meta.get("turn_id")
                idle = False
                available.clear()
            elif event == "agent_message" and meta.get("content_item_metadata") == [
                {"provenance": {"type": "tool", "namespace": "collaboration"}}
            ]:
                sender, recipient = payload.get("author"), payload.get("recipient")
                if (
                    not isinstance(sender, str)
                    or recipient != "/root"
                    or sender.rpartition("/")[0] != recipient
                ):
                    continue
                turns = pending.get(sender)
                child = spawns.get(sender)
                if not child or not turns or len(turns) != 1:
                    continue
                blocks = payload.get("content")
                if (
                    not isinstance(blocks, list)
                    or len(blocks) != 1
                    or not isinstance(blocks[0], dict)
                    or blocks[0].get("type") != "input_text"
                ):
                    continue
                text = blocks[0].get("text")
                header = (
                    f"Message Type: FINAL_ANSWER\nTask name: {recipient}\n"
                    f"Sender: {sender}\nPayload:\n"
                )
                if not isinstance(text, str) or not text.startswith(header):
                    continue
                turn = turns.pop()
                if idle or (final_turn and final_turn == meta.get("turn_id")):
                    digest = hashlib.sha256(text.removeprefix(header).encode()).hexdigest()
                    available[child, turn, digest] = datetime.fromisoformat(row["timestamp"])
    return available if idle else {}


def wake_model_content(
    state: CodexNativeBridgeState,
    blocks: list[dict[str, Any]],
    refs: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Keep each durable fallback unless both native rollouts identify the same full result."""
    if (
        state.active_turn_id
        or len(blocks) != len(refs) + 1
        or not blocks
        or blocks[0] != {"type": "input_text", "text": NATIVE_CHILD_RESUME}
    ):
        return blocks
    home = Path(state.codex_home)
    try:
        records = _rollout_tail(home, state.thread_id)
        available = _idle_results(records)
        collaboration = _collaboration_results(records, state.thread_id)
        output = [blocks[0]]
        for ref, block in zip(refs, blocks[1:], strict=True):
            thread, turn, digest = (
                ref.get("thread_id"),
                ref.get("turn_id"),
                ref.get("result_sha256"),
            )
            if (
                ref.get("outcome") == "completed"
                and isinstance(thread, str)
                and isinstance(turn, str)
                and isinstance(digest, str)
                and (
                    stamp := collaboration.get((thread, turn, digest))
                    or available.get((thread, digest))
                )
                is not None
                and _child_returned(home, thread, turn, digest, stamp)
            ):
                continue
            output.append(block)
        return output
    except (
        OSError,
        ValueError,
        UnicodeError,
        KeyError,
        TypeError,
        AttributeError,
        RecursionError,
    ):
        # Older, compacted, truncated or concurrently rewritten history supplies no proof.
        return blocks
