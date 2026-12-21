# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Verify Codex's native history and limit the fallback model input."""

from __future__ import annotations

import json
import logging
import tomllib
from pathlib import Path

from omnigent.harnesses.codex_native.app_server import _codex_model_catalog_entry
from omnigent.harnesses.replay_budget import budget_history
from omnigent.harnesses.resume_checkpoint import previous_prefix, save_checkpoint
from omnigent.util.json_types import JsonObject

_logger = logging.getLogger(__name__)


def rollout_scope(
    thread_id: str, cwd: Path, provider: str, model: str | None, window: int | None
) -> str:
    """Keep checkpoints local to the same Codex thread, model and workspace."""
    return json.dumps(["codex", thread_id, str(cwd.resolve()), provider, model, window])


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


def budget_codex_history(items: list[JsonObject], window: int | None) -> list[JsonObject]:
    """Exclude Triune's display-only diff pairs and budget the remaining input."""
    captures = {
        item["call_id"]
        for item in items
        if item.get("type") == "function_call"
        and item.get("model", item.get("agent")) in ("codex-native-ui", "codex")
        and item.get("name") == "turn_diff"
        and isinstance(response := item.get("response_id"), str)
        and response.startswith("codex_")
        and item.get("call_id") == "codex_turn_diff_" + response.removeprefix("codex_")
    }
    return budget_history(
        [
            item
            for item in items
            if item.get("type") not in ("function_call", "function_call_output")
            or not isinstance(item.get("call_id"), str)
            or item.get("call_id") not in captures
        ],
        context_window=window,
    )


def _message_text(content: object) -> str:
    if not isinstance(content, list):
        return ""
    return "".join(
        block["text"]
        for block in content
        if isinstance(block, dict) and isinstance(block.get("text"), str)
    )


def _matches_turn(path: Path, offset: int, turn_id: str, items: list[JsonObject]) -> bool:
    """Accept exactly one complete native turn after the trusted prefix."""
    messages = []
    for item in items:
        kind = item.get("type")
        if kind == "resource_event":
            continue
        if item.get("response_id") != f"codex_{turn_id}" or item.get("interrupted"):
            return False
        if kind in ("function_call", "function_call_output"):
            continue
        content = item.get("content")
        if kind != "message" or not isinstance(content, list):
            return False
        text = _message_text(content)
        if not text:
            return False
        messages.append((item.get("role"), text))
    if not messages or messages[0][0] != "user" or messages[-1][0] != "assistant":
        return False

    started = has_context = completed = False
    native = []
    model_messages = []
    with path.open("rb") as stream:
        stream.seek(offset)
        for line in stream:
            record = json.loads(line)
            if not isinstance(record, dict) or not isinstance(
                payload := record.get("payload"), dict
            ):
                return False
            kind = record.get("type")
            if kind == "session_meta" and offset == 0 and not started:
                continue
            event = payload.get("type")
            if kind == "event_msg" and event == "thread_settings_applied":
                continue
            if kind == "event_msg" and event == "task_started":
                if started or payload.get("turn_id") != turn_id:
                    return False
                started = True
            if not started or completed or kind == "compacted":
                return False
            if kind == "turn_context":
                if payload.get("turn_id") != turn_id:
                    return False
                has_context = True
            # Codex inserts its environment as a user message before turn_context.
            # After that marker compare actual input as well as visible events.
            if kind == "response_item" and event == "message" and has_context:
                role = payload.get("role")
                if role in ("user", "assistant"):
                    blocks = payload.get("content")
                    if not isinstance(blocks, list):
                        return False
                    model_messages.append((role, _message_text(blocks)))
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
    return completed and native == model_messages == messages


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
    from omnigent.harnesses.codex_native.forwarder import codex_rollout_last_turn_model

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
