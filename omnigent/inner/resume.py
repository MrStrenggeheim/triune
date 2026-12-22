# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Restore only the context missing from a live headless executor."""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass

from omnigent.harnesses.replay_budget import budget_text
from omnigent.harnesses.resume_policy import ResumeAction, ResumeUnavailable, decide_resume
from omnigent.inner.executor import Message, MessageSplit


def needs_replay(harness: str, *, prior: bool, live: bool) -> bool:
    """A fresh provider must receive history even if it contains only one user turn."""
    return decide_resume(harness, has_history=prior, verified=live) is ResumeAction.REBUILD


def recorded_call_id(message: Message) -> str | None:
    """Read the identity carried by tool calls and results in executor history."""
    metadata = message.get("metadata")
    call_id = metadata.get("call_id") if isinstance(metadata, dict) else None
    return call_id if isinstance(call_id, str) and call_id else None


def active_turn_start(split: MessageSplit) -> int:
    """Keep the request, its tool exchanges, and any trailing notices together."""
    messages = split.persisted
    boundary = len(messages)
    for index in reversed(range(len(messages))):
        if messages[index].get("role") == "user":
            boundary = index
            break
    # A steer can arrive between a call and its result.
    active_ids = {
        key
        for msg in messages[boundary:]
        if msg.get("role") == "tool_result" and (key := recorded_call_id(msg))
    }
    if active_ids:
        for index, msg in enumerate(messages[:boundary]):
            if msg.get("role") == "tool_call" and recorded_call_id(msg) in active_ids:
                return index
    return boundary


@dataclass(frozen=True)
class HistoryPrefix:
    """Bind the in-memory provider cursor to the input that actually reached it."""

    length: int
    digest: bytes

    @classmethod
    def capture(cls, messages: list[Message]) -> HistoryPrefix:
        digest = hashlib.sha256()
        for message in messages:
            content = message.get("content")
            if (
                isinstance(content, list)
                and len(content) == 1
                and isinstance(content[0], dict)
                and content[0].get("type") in ("text", "input_text", "output_text")
            ):
                content = content[0].get("text")
            data = [message.get("role"), content]
            if message.get("role") in ("tool_call", "tool_result"):
                data.append(recorded_call_id(message))
            digest.update(json.dumps(data, sort_keys=True, default=str).encode())
            digest.update(b"\n")
        return cls(len(messages), digest.digest())

    def matches(self, messages: list[Message], *, exact: bool = False) -> bool:
        return self == self.capture(messages if exact else messages[: self.length])


def require_text_input(harness: str, messages: list[Message]) -> None:
    """Do not silently remove user attachments from a text-only request."""
    for message in messages:
        content = message.get("content")
        if message.get("role") != "user" or not isinstance(content, list):
            continue
        if any(
            not isinstance(part, dict) or not isinstance(part.get("text"), str) for part in content
        ):
            raise ResumeUnavailable(
                f"{harness} accepts text only. Choose a harness that supports these attachments."
            )


def cli_prompt(
    harness: str, messages: list[Message], *, live: bool, system_prompt: str | None = None
) -> str:
    """Build the single text argument accepted by Hermes and Kimi."""
    from omnigent.inner.prompt_history import HEADER, render_history

    if not messages or not any(msg.get("role") == "user" for msg in messages):
        return ""
    if messages[-1].get("role") != "user":
        raise ResumeUnavailable(f"{harness} needs a new user message after this history.")
    replay = needs_replay(harness, prior=len(messages) > 1, live=live)
    prefix = f"{system_prompt}\n\n" if system_prompt and not live else ""
    lines = []
    for message in messages if replay else messages[-1:]:
        content = message.get("content")
        if isinstance(content, list) and all(
            isinstance(part, dict)
            and part.get("type") in ("text", "input_text", "output_text")
            and isinstance(part.get("text"), str)
            for part in content
        ):
            content = "\n".join(part["text"] for part in content)
        if not isinstance(content, str):
            raise ResumeUnavailable(
                f"{harness} accepts text only. Choose a harness that supports these attachments."
            )
        if not replay:
            if not content or system_prompt is None:
                return content
            return budget_text(prefix + content)
        lines.append(f"{message['role']}: {content}")
    return render_history(messages, lines, prefix=prefix + HEADER + "\n", suffix="", argument=True)


def check_prompt_argument(harness: str, prompt: str) -> None:
    """Check Linux's per-argument limit independently of the model token budget."""
    if "\x00" in prompt or len(prompt.encode()) >= 128 * 1024:
        raise ResumeUnavailable(
            f"{harness} cannot send this conversation as one command argument. "
            "The original transcript is intact. Choose a harness with a structured input channel."
        )
