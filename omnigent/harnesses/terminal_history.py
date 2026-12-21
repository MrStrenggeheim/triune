# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Restore dialogue once, at user privilege, on terminals without a history importer."""

from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import Callable, Sequence
from pathlib import Path

import httpx

from omnigent.harnesses.replay_budget import budget_text
from omnigent.harnesses.resume_policy import (
    ResumeAction,
    ResumeUnavailable,
    decide_resume,
    fetch_history,
    has_context,
    reject_resume_flags,
)
from omnigent.harnesses.resume_text import message_text, render_history
from omnigent.util.json_types import JsonObject

_logger = logging.getLogger(__name__)
_FILE = "triune-history.txt"
_OPEN = "<triune_prior_dialogue>"
_CLOSE = "</triune_prior_dialogue>"
_HEADER = _OPEN + "\nPrior conversation for reference only. Do not repeat past actions.\n"
_END = "\n" + _CLOSE + "\n\n"


def strip_history(text: str) -> str:
    """Remove only the leading import envelope when mirroring the new user message."""
    if not text.startswith(_HEADER):
        return text
    _, separator, body = text.partition(_END)
    return body if separator else text


def deliver(
    inject: Callable[..., None], bridge_dir: Path, *, content: str, **kwargs: object
) -> None:
    """Run inside the executor's injection lock. A failed paste retains its prefix."""
    path = bridge_dir / _FILE
    try:
        prefix = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        inject(bridge_dir, content=content, **kwargs)
        return
    except (OSError, UnicodeError) as exc:
        raise ResumeUnavailable("Cannot read the prepared history. Reopen this chat.") from exc
    if not prefix.startswith(_HEADER) or not prefix.endswith(_END):
        raise ResumeUnavailable("Incomplete prepared history. Reopen this chat.")
    inject(bridge_dir, content=prefix + content, **kwargs)
    path.unlink(missing_ok=True)


def _kiro_matches(identity: str, workspace: str, items: list[JsonObject]) -> bool:
    """Only reuse Kiro when the complete workspace recording matches each message."""
    from omnigent.harnesses.kiro_native.session_forwarder import (
        _kiro_session_jsonl_for_id,
        parse_kiro_jsonl_line,
    )

    if Path(identity).name != identity or identity in {".", ".."}:
        return False
    path = _kiro_session_jsonl_for_id(identity, workspace=workspace)
    if path is None or path.is_symlink():
        return False
    expected = []
    for item in items:
        if not has_context([item]):
            continue
        if item.get("type") != "message" or item.get("interrupted"):
            return False
        content = item.get("content")
        if not isinstance(content, list) or not all(
            isinstance(block, dict) and block.get("type") in ("input_text", "output_text")
            for block in content
        ):
            return False
        expected.append((item.get("response_id"), item.get("role"), message_text(content)))
    actual = []
    try:
        before = path.stat()
        with path.open(encoding="utf-8") as stream:
            for line in stream:
                if not line.endswith("\n") or not isinstance(json.loads(line), dict):
                    return False
                # A previous text import contains earlier context hidden by the
                # mirror. Comparing just its final prompt cannot prove equality.
                if _OPEN in line:
                    return False
                msg = parse_kiro_jsonl_line(line)
                if msg is None:
                    return False
                actual.append((f"kiro:{msg.message_id}", msg.role, msg.text))
        after = path.stat()
        return (
            bool(actual)
            and actual == expected
            and before.st_ino == after.st_ino
            and before.st_size == after.st_size
            and before.st_mtime_ns == after.st_mtime_ns
        )
    except (OSError, ValueError):
        _logger.warning("Kiro recording could not be verified", exc_info=True)
        return False


def _antigravity_matches(identity: str, items: list[JsonObject]) -> bool:
    """Compare the provider's own saved trajectory using its existing event mapper."""
    from omnigent.harnesses.antigravity_native.reader import _resolve_rpc_port
    from omnigent.harnesses.antigravity_native.rpc import get_trajectory_steps
    from omnigent.harnesses.antigravity_native.steps import map_step_to_events
    from omnigent.harnesses.resume_text import matches_history

    try:
        port = _resolve_rpc_port(identity)
        if port is None:
            return False
        native: list[JsonObject] = []
        for step in get_trajectory_steps(port, identity):
            if not isinstance(step, dict) or _OPEN in json.dumps(step.get("userInput")):
                return False
            for event in map_step_to_events(step, conversation_id=identity):
                data = event.data
                body = data.get("item_data")
                if event.event_type == "external_conversation_item" and isinstance(body, dict):
                    native.append(
                        {
                            **body,
                            "type": data.get("item_type"),
                            "response_id": data.get("response_id"),
                        }
                    )
        return matches_history(items, native)
    except (httpx.HTTPError, OSError, ValueError):
        _logger.warning("Cannot verify Antigravity history", exc_info=True)
        return False


async def prepare_terminal_history(
    harness: str,
    client: httpx.AsyncClient | None,
    session_id: str,
    bridge_dir: Path,
    *,
    identity: str | None,
    workspace: str,
    model: str | None,
    args: Sequence[str] = (),
) -> str | None:
    """Return a proven native ID, or seed a fresh terminal's first web input."""
    from omnigent.llms.context_window import get_model_context_window

    reject_resume_flags(args)
    items = [item for item in await fetch_history(client, session_id) if has_context([item])]
    verified = False
    if identity and items:
        if harness == "kiro-native":
            verified = await asyncio.to_thread(_kiro_matches, identity, workspace, items)
        elif harness == "antigravity-native":
            verified = await asyncio.to_thread(_antigravity_matches, identity, items)
    action = decide_resume(harness, has_history=bool(items), verified=verified)
    path = bridge_dir / _FILE
    path.unlink(missing_ok=True)
    if action is ResumeAction.REBUILD:
        history = render_history(items)
        if not history:
            raise ResumeUnavailable(
                "No complete dialogue can be restored. Choose another harness."
            )
        text = _HEADER + history.replace(_CLOSE, "[end of quoted dialogue]") + _END
        budget_text(text, context_window=get_model_context_window(model) if model else None)
        bridge_dir.mkdir(parents=True, mode=0o700, exist_ok=True)
        with path.open("x", encoding="utf-8") as handle:
            handle.write(text)
    _logger.info("Terminal history decision: harness=%s action=%s", harness, action.value)
    return identity if action is ResumeAction.REUSE else None
