# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Verify Codex's native history and limit the fallback model input."""

from __future__ import annotations

import json
import logging
import tomllib
from dataclasses import dataclass
from pathlib import Path

from triune.entities.compaction import replaces_history
from triune.harnesses.codex_native.app_server import _codex_model_catalog_entry
from triune.harnesses.resume_checkpoint import previous_prefix, save_checkpoint
from triune.harnesses.resume_policy import ResumeUnavailable
from triune.util.json_types import JsonObject

_logger = logging.getLogger(__name__)


def rollout_scope(
    thread_id: str, cwd: Path, provider: str, model: str | None, window: int | None
) -> str:
    """Keep checkpoints local to the same Codex thread, model and workspace."""
    # Older checkpoints verified dialogue only and could contain uncommitted tools.
    return json.dumps(["codex", 3, thread_id, str(cwd.resolve()), provider, model, window])


def replay_settings(home: Path, model: str | None) -> tuple[str | None, int | None]:
    """Read the launch override or the selected model's local catalog window."""
    try:
        config = tomllib.loads((home / "config.toml").read_text())
    except FileNotFoundError:
        config = {}
    except (OSError, ValueError):
        _logger.warning("Cannot read Codex replay settings", exc_info=True)
        return model, None
    override = config.get("model_context_window")
    if not model and isinstance(config.get("model"), str):
        model = config["model"]
    catalog = config.get("model_catalog_json", "models_cache.json")
    entry: JsonObject = {}
    if model and isinstance(catalog, str):
        try:
            data = json.loads((home / Path(catalog).expanduser()).read_bytes())
            entry = _codex_model_catalog_entry(data, model) or {}
        except FileNotFoundError:
            pass
        except (OSError, ValueError):
            _logger.warning("Cannot read Codex model catalog for replay", exc_info=True)
    window = override or entry.get("context_window")
    percent = entry.get("effective_context_window_percent", 95)
    if not isinstance(window, int) or not isinstance(percent, (int, float)):
        return model, None
    if not 0 < percent <= 100 or window <= 0:
        return model, None
    return model, int(window * percent / 100)


@dataclass
class RolloutHistory:
    """The selected native snapshot and committed items outside its coverage."""

    compaction: JsonObject | None
    snapshot: list[JsonObject]
    tail: list[JsonObject]


def _display_diff(item: JsonObject) -> bool:
    response = item.get("response_id")
    return (
        item.get("type") == "function_call"
        and item.get("model", item.get("agent")) in ("codex-native-ui", "codex")
        and item.get("name") == "turn_diff"
        and isinstance(response, str)
        and response.startswith("codex_")
        and item.get("call_id") == "codex_turn_diff_" + response.removeprefix("codex_")
    )


def _snapshot_supported(rows: list[JsonObject]) -> bool:
    """Only replace a committed prefix when the whole snapshot can be replayed."""
    calls: dict[str, str] = {}
    for row in rows:
        kind = row.get("type")
        if "_custom_tool" in row or (
            "encrypted_content" in row and kind not in ("compaction", "reasoning")
        ):
            return False
        if kind == "compaction":
            if not isinstance(row.get("encrypted_content"), str) or not row["encrypted_content"]:
                return False
        elif kind == "reasoning":
            if not isinstance(row.get("summary"), list) and not row.get("encrypted_content"):
                return False
        elif kind == "additional_tools":
            tools = row.get("tools")
            if not isinstance(tools, list) or not all(isinstance(tool, dict) for tool in tools):
                return False
        elif kind in ("web_search_call", "image_generation_call"):
            continue
        elif kind == "message":
            role = row.get("role")
            content = row.get("content")
            if role not in ("user", "assistant", "developer", "system"):
                return False
            if not isinstance(content, list) or not content:
                return False
            for block in content:
                if not isinstance(block, dict):
                    return False
                if block.get("type") == "input_image" and role == "user":
                    continue
                if block.get("type") not in ("input_text", "output_text") or not isinstance(
                    block.get("text"), str
                ):
                    return False
        elif kind in ("function_call", "custom_tool_call"):
            call = row.get("call_id")
            field = "input" if kind == "custom_tool_call" else "arguments"
            if (
                not isinstance(call, str)
                or not call
                or call in calls
                or not isinstance(row.get("name"), str)
                or not row["name"]
                or not isinstance(row.get(field), str)
            ):
                return False
            calls[call] = f"{kind}_output"
        elif kind in ("function_call_output", "custom_tool_call_output"):
            call = row.get("call_id")
            if (
                not isinstance(call, str)
                or calls.get(call) != kind
                or not isinstance(row.get("output"), (str, list))
            ):
                return False
            calls[call] = "completed"
        else:
            return False
    return True


def select_rollout_history(items: list[JsonObject], session_id: str) -> RolloutHistory:
    """Resolve coverage against committed IDs before filtering or fetching attachments."""
    positions = {
        row_id: index
        for index, row in enumerate(items)
        if isinstance(row_id := row.get("id"), str)
    }
    rows = list(items)
    for row in items:
        snapshot = row.get("compacted_messages")
        if row.get("type") == "compaction" and isinstance(snapshot, list):
            rows.extend(entry for entry in snapshot if isinstance(entry, dict))
    interrupted = {
        response
        for row in rows
        if row.get("interrupted") and isinstance(response := row.get("response_id"), str)
    }

    def excluded(row: JsonObject) -> bool:
        response = row.get("response_id")
        return bool(row.get("interrupted")) or (
            isinstance(response, str) and response in interrupted
        )

    ignored = [row for row in rows if excluded(row) or _display_diff(row)]
    ids = {value for row in ignored if isinstance(value := row.get("id"), str)}
    calls = {value for row in ignored if isinstance(value := row.get("call_id"), str)}

    def allowed(row: JsonObject) -> bool:
        return not (
            excluded(row)
            or (isinstance(key := row.get("id"), str) and key in ids)
            or (isinstance(call := row.get("call_id"), str) and call in calls)
        )

    baseline: list[JsonObject] = []
    compaction = None
    boundary = -1
    missing_prefix = False
    for index, row in enumerate(items):
        if row.get("type") != "compaction" or not allowed(row) or not replaces_history(row):
            continue
        snapshot = row.get("compacted_messages")
        if not snapshot:
            continue
        through = row.get("last_item_id")
        cutoff = index - 1
        if through:
            if not isinstance(through, str):
                continue
            cutoff = positions.get(through, -1)
            if cutoff >= index or (
                cutoff < 0
                and any(
                    prior.get("type") in ("message", "function_call", "compaction")
                    for prior in items[:index]
                )
            ):
                continue
        if cutoff < boundary:
            continue
        candidate = (
            [entry for entry in snapshot if allowed(entry)]
            if isinstance(snapshot, list) and all(isinstance(entry, dict) for entry in snapshot)
            else []
        )
        if not candidate or not _snapshot_supported(candidate):
            if not baseline and not any(
                prior.get("type") == "message" and allowed(prior) for prior in items[: cutoff + 1]
            ):
                missing_prefix = True
            continue
        baseline = candidate
        compaction = row
        boundary = cutoff

    if missing_prefix and not baseline:
        raise ResumeUnavailable("Cannot restore an incompatible Codex snapshot.")
    from triune.entities.triune_coverage import project_snapshot

    covered, baseline = project_snapshot(session_id, baseline)
    tail = [
        dict(row)
        for row in items[boundary + 1 :]
        if row.get("id") not in covered
        if row.get("type") in ("message", "function_call", "function_call_output") and allowed(row)
    ]
    if compaction is not None:
        # A provider summary cannot establish the child-local reference boundary.
        for row in reversed(items[: boundary + 1]):
            if row.get("response_id") != "branch_reference_boundary" or not allowed(row):
                continue
            for index, entry in enumerate(baseline):
                if entry.get("role") == "user" and entry.get("content") == row.get("content"):
                    baseline[index] = {**entry, "response_id": row["response_id"]}
                    break
            else:
                tail.insert(0, dict(row))
        # Earlier snapshots may be the only remaining source of a delayed call.
        pending: dict[str, JsonObject] = {}
        for row in items[: boundary + 1]:
            entries = row.get("compacted_messages") if row.get("type") == "compaction" else None
            for entry in entries if isinstance(entries, list) else [row]:
                if not isinstance(entry, dict) or not allowed(entry):
                    continue
                call = entry.get("call_id")
                if isinstance(call, str):
                    if entry.get("type") == "function_call":
                        pending[call] = entry
                    elif entry.get("type") == "function_call_output":
                        pending.pop(call, None)
        outputs = {
            row["call_id"]
            for row in tail
            if row.get("type") == "function_call_output" and isinstance(row.get("call_id"), str)
        }
        represented = {
            row.get("call_id") for row in baseline if isinstance(row.get("call_id"), str)
        }
        baseline.extend(
            row for call, row in pending.items() if call in outputs and call not in represented
        )
    if not tail and not baseline and ignored:
        tail.append(
            {
                "type": "message",
                "role": "assistant",
                "content": [
                    {"type": "output_text", "text": "[Prior work omitted. Check before retrying.]"}
                ],
            }
        )
    return RolloutHistory(compaction, baseline, tail)


def _message_text(content: object) -> str:
    if not isinstance(content, list):
        return ""
    return "".join(
        block["text"]
        for block in content
        if isinstance(block, dict) and isinstance(block.get("text"), str)
    )


def _checkpoint_record(row: JsonObject) -> tuple[object, ...] | None:
    """Compare only representations that can be verified without resolving files."""
    kind = row.get("type")
    if "encrypted_content" in row:
        return None
    if kind == "message":
        role = row.get("role")
        blocks = row.get("content")
        if role not in ("user", "assistant") or not isinstance(blocks, list):
            return None
        expected = "input_text" if role == "user" else "output_text"
        if not blocks or any(
            not isinstance(block, dict)
            or block.get("type", expected) != expected
            or not isinstance(block.get("text"), str)
            for block in blocks
        ):
            return None
        return kind, role, tuple(block["text"] for block in blocks), row.get("phase")
    call = row.get("call_id")
    if not isinstance(call, str) or not call:
        return None
    if kind == "function_call":
        if not isinstance(row.get("name"), str) or not isinstance(row.get("arguments"), str):
            return None
        return kind, call, row.get("namespace"), row["name"], row["arguments"]
    if kind == "function_call_output" and isinstance(row.get("output"), str):
        return kind, call, row["output"]
    return None


def _native_preamble(row: JsonObject, seen: set[str]) -> bool:
    """Recognize only the tagged setup blocks written before the turn context."""
    blocks = row.get("content")
    if row.get("type") != "message" or not isinstance(blocks, list) or not blocks:
        return False
    for block in blocks:
        if not isinstance(block, dict) or block.get("type") != "input_text":
            return False
        text = block.get("text")
        if not isinstance(text, str):
            return False
        tag = text.partition("\n")[0]
        role = {
            "<skills_instructions>": "developer",
            "<permissions instructions>": "developer",
            "<environment_context>": "user",
        }.get(tag)
        if not role or row.get("role") != role or tag in seen:
            return False
        closing = "</" + tag[1:]
        if not text.endswith(closing) or text.count(closing) != 1:
            return False
        seen.add(tag)
    return True


def _matches_turn(path: Path, offset: int, turn_id: str, items: list[JsonObject]) -> bool:
    """Accept exactly one complete native turn after the trusted prefix."""
    messages = []
    expected = []
    calls: dict[str, bool] = {}
    for item in items:
        kind = item.get("type")
        if kind == "resource_event":
            continue
        if item.get("response_id") != f"codex_{turn_id}" or item.get("interrupted"):
            return False
        record_key = _checkpoint_record(item)
        if record_key is None:
            return False
        expected.append(record_key)
        if kind in ("function_call", "function_call_output"):
            call = str(item["call_id"])
            if kind == "function_call":
                if call in calls:
                    return False
                calls[call] = True
            elif not calls.get(call):
                return False
            else:
                calls[call] = False
            continue
        content = item.get("content")
        if kind != "message" or not isinstance(content, list):
            return False
        text = _message_text(content)
        if not text:
            return False
        messages.append((item.get("role"), text))
    if (
        any(calls.values())
        or not messages
        or messages[0][0] != "user"
        or messages[-1][0] != "assistant"
    ):
        return False

    started = has_context = completed = False
    preamble: set[str] = set()
    native = []
    observed = []
    with path.open("rb") as stream:
        stream.seek(offset)
        for line in stream:
            record = json.loads(line)
            if not isinstance(record, dict) or not isinstance(
                payload := record.get("payload"), dict
            ):
                return False
            kind = record.get("type")
            if kind == "session_meta" and offset == 0 and stream.tell() == len(line):
                continue
            event = payload.get("type")
            if kind == "event_msg" and event == "thread_settings_applied":
                continue
            if kind == "event_msg" and event == "task_started":
                if started or payload.get("turn_id") != turn_id:
                    return False
                started = True
            if not started or completed:
                return False
            if kind in ("world_state", "token_usage_record"):
                continue
            if kind not in ("turn_context", "response_item", "event_msg"):
                return False
            if kind == "turn_context":
                if has_context or payload.get("turn_id") != turn_id:
                    return False
                has_context = True
            if kind == "response_item":
                if not has_context and _native_preamble(payload, preamble):
                    continue
                record_key = _checkpoint_record(payload)
                if not has_context or record_key is None:
                    return False
                observed.append(record_key)
            if kind == "event_msg":
                if event in ("error", "turn_aborted", "thread_rolled_back"):
                    return False
                # Fresh threads can use typed completed items instead of
                # the user_message / agent_message records used on resume.
                if event == "item_completed":
                    item = payload.get("item")
                    if not isinstance(item, dict) or payload.get("turn_id") != turn_id:
                        return False
                    if item.get("type") in ("UserMessage", "AgentMessage"):
                        role = "user" if item["type"] == "UserMessage" else "assistant"
                        native.append((role, _message_text(item.get("content"))))
                if event in ("user_message", "agent_message"):
                    message = payload.get("message")
                    if not isinstance(message, str):
                        return False
                    native.append(("user" if event == "user_message" else "assistant", message))
                if event == "task_complete":
                    completed = payload.get("turn_id") == turn_id and not payload.get("error")
                    if not completed:
                        return False
    return completed and native == messages and observed == expected


def checkpoint_turn(
    path: Path,
    *,
    home: Path,
    session_id: str,
    thread_id: str,
    turn_id: str,
    items: list[JsonObject],
) -> None:
    """Advance the checkpoint only after matching the full committed turn."""
    from triune.harnesses.codex_native.forwarder import codex_rollout_last_turn_model

    before = path.stat()
    with path.open("rb") as stream:
        header = json.loads(stream.readline())
    if not isinstance(header, dict) or header.get("type") != "session_meta":
        return
    meta = header.get("payload")
    if not isinstance(meta, dict) or meta.get("id") != thread_id:
        return
    cwd, provider = meta.get("cwd"), meta.get("model_provider")
    if not isinstance(cwd, str) or not isinstance(provider, str):
        return
    model, window = replay_settings(home, codex_rollout_last_turn_model(path))
    scope = rollout_scope(thread_id, Path(cwd), provider, model, window)
    prefix = previous_prefix(path, session_id=session_id, items=items, scope=scope)
    start, offset = prefix or (0, 0)
    if _matches_turn(path, offset, turn_id, items[start:]):
        save_checkpoint(
            path, session_id=session_id, items=items, scope=scope, expected_stat=before
        )
