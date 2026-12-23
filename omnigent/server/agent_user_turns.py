# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Project bounded, session-local persisted items onto genuine human prompts."""

from __future__ import annotations

import json
import re
import uuid
from collections import defaultdict
from dataclasses import dataclass
from typing import Any

from omnigent.entities import (
    ConversationItem,
    FunctionCallData,
    FunctionCallOutputData,
    MessageData,
    synthesize_conversation_title,
)
from omnigent.inner.native_attachments import ATTACHMENT_MARKER_STRIP_PATTERN
from omnigent.stores.conversation_store import NON_TRANSCRIPT_RESPONSE_IDS

_MAX_TURNS = 20
_NATIVE_AGENTS = {"codex-native-ui", "codex"}
_UNRESOLVED_RESPONSES = {"", "codex_native", *NON_TRANSCRIPT_RESPONSE_IDS}
_ATTACHMENT_LINE = re.compile(rf"^\s*(?:{ATTACHMENT_MARKER_STRIP_PATTERN})\s*$")
_LEGACY_SYSTEM = re.compile(
    r"^(?:\[System: [^\n]+\]|\[Request interrupted by user(?: for tool use)?\])(?:\n|$)"
)


@dataclass
class RecordedUserTurns:
    """Newest-first prompt rows, legacy response aliases and chronological receipt items."""

    turns: list[dict[str, Any]]
    aliases: dict[str, str]
    members: dict[str, list[ConversationItem]]
    overlapping_responses: set[str]
    input_aliases: dict[str, str]
    shared_responses: set[str]

    def resolve(self, requested: str) -> str | None:
        if requested in self.members:
            return requested
        return self.aliases.get(requested) or self.input_aliases.get(requested)


def _legacy_wake(data: MessageData) -> bool:
    """Recognize historical framework envelopes only when human authorship is unknown."""
    if data.user_authored or any(block.get("type") != "input_text" for block in data.content):
        return False
    texts = [
        block["text"].strip()
        for block in data.content
        if isinstance(block.get("text"), str) and block["text"].strip()
    ]
    return bool(texts) and all(
        _LEGACY_SYSTEM.match(text)
        or (
            text.startswith("<task-notification>")
            and text.endswith("</task-notification>")
            and "<task-id>" in text
        )
        or (
            (text.startswith("<teammate-message ") and text.endswith("</teammate-message>"))
            or (text.startswith("<agent-message ") and text.endswith("</agent-message>"))
        )
        for text in texts
    )


def is_genuine_user_prompt(item: ConversationItem) -> bool:
    """Require the same positive human provenance as the transcript UI."""
    data = item.data
    return (
        isinstance(data, MessageData)
        and item.response_id not in NON_TRANSCRIPT_RESPONSE_IDS
        and data.role == "user"
        and data.user_authored is True
        and not data.is_meta
        and data.communication is None
        and not data.process_receipt
        and data.subagent_return_id is None
    )


def _excerpt(data: MessageData) -> str:
    text = synthesize_conversation_title(data.content, limit=160)
    if text:
        return text
    if any(block.get("type") in {"input_image", "input_file"} for block in data.content):
        return "Attachment-only prompt"
    return "User prompt (no text)"


def _initiating_message(item: ConversationItem) -> dict[str, str]:
    assert isinstance(item.data, MessageData)
    parts = []
    for block in item.data.content:
        text = block.get("text")
        if block.get("type") == "input_text" and isinstance(text, str):
            parts.append(
                "\n".join(
                    line for line in text.split("\n") if not _ATTACHMENT_LINE.fullmatch(line)
                )
            )
    # Preserve formatting and exclude other block types and generated attachment references.
    text = "\n".join(parts)
    bounded = text.encode("utf-8", errors="replace")[:4096].decode("utf-8", errors="ignore")
    return {"item_id": item.id, "excerpt": _excerpt(item.data), "text": bounded}


def _structural_wake(item: ConversationItem, session_id: str) -> bool:
    data = item.data
    if not isinstance(data, MessageData) or data.role != "user":
        return False
    if data.communication is not None:
        return (
            data.communication.kind == "system"
            and data.communication.destination_conversation_id == session_id
        )
    return data.is_meta or _legacy_wake(data)


def _continuation_anchor(item: ConversationItem, session_id: str) -> bool:
    data = item.data
    return _structural_wake(item, session_id) or (
        isinstance(data, MessageData)
        and data.role == "assistant"
        and data.communication is None
        and not data.is_meta
        and not data.process_receipt
    )


def _capture_call(item: ConversationItem) -> bool:
    data = item.data
    return (
        isinstance(data, FunctionCallData)
        and item.status == "completed"
        and data.agent in _NATIVE_AGENTS
        and data.name == "turn_diff"
        and data.call_id == f"codex_turn_diff_{item.response_id.removeprefix('codex_')}"
    )


def _edit_call(item: ConversationItem) -> bool:
    data = item.data
    return (
        isinstance(data, FunctionCallData)
        and item.status == "completed"
        and data.agent == "codex-native-ui"
        and data.name == "apply_patch"
    )


def _pointer_owner(
    item: ConversationItem,
    session_id: str,
    indexed: dict[str, tuple[ConversationItem, str | None]],
    has_direct_prompt: bool,
) -> tuple[bool, str | None]:
    """Return (pointer present, proven owner) for a native capture call."""
    if not _capture_call(item) or not isinstance(item.data, FunctionCallData):
        return False, None
    if len(item.data.arguments) > 1024:
        return True, None
    try:
        arguments = json.loads(item.data.arguments)
    except (ValueError, RecursionError):
        return True, None
    if not isinstance(arguments, dict):
        return True, None
    if "initiating_source_id" not in arguments:
        return False, None
    source = arguments["initiating_source_id"]
    if not isinstance(source, str) or not 0 < len(source) <= 256:
        return True, None

    def external_id(source_id: str) -> str:
        return uuid.uuid5(
            uuid.NAMESPACE_URL, f"omnigent-external-item:{session_id}:{source_id}"
        ).hex

    match = indexed.get(external_id(source))
    if match is None:
        # thread/read can reconstruct a positional item-N instead of the live user ID.
        # Trust the response's direct inputs only if the stored call proves that same
        # session, thread and turn. Never use a positional ID to infer a continuation.
        positional = re.fullmatch(r"([^:]+):([^:]+):item-[0-9]+", source)
        if (
            has_direct_prompt
            and positional
            and item.data.agent == "codex-native-ui"
            and item.response_id == f"codex_{positional[2]}"
            and item.id == external_id(f"{positional[1]}:{positional[2]}:turn-diff:call")
        ):
            return False, None
        return True, None
    target, owner = match
    if is_genuine_user_prompt(target):
        return True, target.id
    if target.response_id == item.response_id and _structural_wake(target, session_id):
        return True, owner
    return True, None


def group_recorded_user_turns(
    items: list[ConversationItem], session_id: str, *, requested: set[str] | None = None
) -> RecordedUserTurns:
    """Group one authorized session's bounded newest-first transcript slice.

    Canonical persisted positions supersede arrival timestamps when available.
    A native receipt by itself never establishes a new response or prompt.
    """
    chronological = (
        sorted(items, key=lambda item: item.position or 0)
        if all(item.position is not None for item in items)
        else list(reversed(items))
    )
    prompts: dict[str, ConversationItem] = {}
    direct: dict[str, set[str]] = defaultdict(set)
    stable_owners: dict[str, set[str]] = defaultdict(set)
    first_seen: dict[str, tuple[int, str | None]] = {}
    continuation: dict[str, set[str]] = defaultdict(set)
    foreign_inputs: set[str] = set()
    ownership_barriers: set[str] = set()
    indexed: dict[str, tuple[ConversationItem, str | None]] = {}
    active: str | None = None
    for index, item in enumerate(chronological):
        response = item.response_id
        if is_genuine_user_prompt(item):
            active = item.id
            prompts[item.id] = item
            direct[response].add(item.id)
            if isinstance(item.data, MessageData) and item.data.input_stable_id:
                stable_owners[item.data.input_stable_id].add(item.id)
        elif (
            response not in NON_TRANSCRIPT_RESPONSE_IDS
            and isinstance(item.data, MessageData)
            and item.data.role == "user"
            and not _structural_wake(item, session_id)
            and not item.data.process_receipt
            and item.data.subagent_return_id is None
            and (item.data.communication is None or item.data.communication.kind == "external")
        ):
            # An unconfirmed input may be another human prompt. Neither its
            # response nor subsequent unanchored continuations have a proven owner.
            active = None
            ownership_barriers.add(response)
        indexed[item.id] = (item, active)
        first_seen.setdefault(response, (index, active))
        if (
            isinstance(item.data, MessageData)
            and item.data.role == "user"
            and item.data.communication is not None
            and not _structural_wake(item, session_id)
        ):
            foreign_inputs.add(response)
        if active is not None and _continuation_anchor(item, session_id):
            continuation[response].add(active)

    explicit: dict[str, set[str | None]] = defaultdict(set)
    for item in chronological:
        present, owner = _pointer_owner(item, session_id, indexed, item.response_id in direct)
        if present:
            explicit[item.response_id].add(owner)

    aliases: dict[str, str] = {}
    shared: set[str] = set()
    for response, (_, first_owner) in first_seen.items():
        if (
            response in _UNRESOLVED_RESPONSES
            or response in ownership_barriers
            or response in foreign_inputs
        ):
            continue
        owners = direct.get(response)
        pointed = explicit.get(response)
        if owners:
            if first_owner not in owners:
                continue
            if len(owners) > 1:
                # Only the native response identifies a patch spanning multiple inputs.
                if (
                    requested
                    and response in requested
                    and response.startswith("codex_")
                    and response not in prompts
                    and (pointed is None or pointed == {first_owner})
                ):
                    shared.add(response)
                continue
            owner = next(iter(owners))
        else:
            # An exact source pointer can establish continuation ownership even
            # when the human input has a different response ID.
            if first_owner is None or (
                first_owner not in continuation.get(response, set()) and pointed != {first_owner}
            ):
                continue
            owner = first_owner
        if pointed is not None and pointed != {owner}:
            continue
        aliases[response] = owner

    # A canonical message ID is always selected directly, never as a conflicting alias.
    for item_id in prompts:
        if item_id in aliases and aliases[item_id] != item_id:
            del aliases[item_id]

    # A browser submission may have a different ID from the committed native input.
    # Only unique persisted aliases can select a prompt or scope runner observations.
    input_aliases = {
        stable: next(iter(owners))
        for stable, owners in stable_owners.items()
        if len(owners) == 1
        and stable not in prompts
        and (stable not in first_seen or aliases.get(stable) in owners)
    }
    recent = list(prompts.values())[-_MAX_TURNS:][::-1]
    retained = {item.id for item in recent}
    if requested:
        # A pinned answer can predate the Chat menu. Keep the same bounded transcript
        # and workspace boundary, but select that exact interval without its neighbours.
        selected = {input_aliases.get(key, aliases.get(key, key)) for key in requested}
        selected.intersection_update(prompts)
        if shared or not selected.issubset(retained):
            recent = [item for item in reversed(prompts.values()) if item.id in selected]
            retained = selected | shared
        aliases.update({response: response for response in shared})
    aliases = {key: value for key, value in aliases.items() if value in retained}
    input_aliases = {key: value for key, value in input_aliases.items() if value in retained}

    calls: dict[tuple[str, str], list[ConversationItem]] = defaultdict(list)
    outputs: dict[tuple[str, str], list[ConversationItem]] = defaultdict(list)
    for item in chronological:
        if item.response_id not in aliases:
            continue
        data = item.data
        if isinstance(data, FunctionCallData):
            calls[(item.response_id, data.call_id)].append(item)
        elif (
            isinstance(data, FunctionCallOutputData)
            and item.status == "completed"
            and data.subagent_return_id is None
        ):
            outputs[(item.response_id, data.call_id)].append(item)

    members: dict[str, list[ConversationItem]] = {key: [] for key in retained}
    emitted: set[tuple[str, str]] = set()
    last_call: dict[str, int] = {}
    captured: set[str] = set()
    for index, item in enumerate(chronological):
        owner = aliases.get(item.response_id)
        data = item.data
        if owner is None or not isinstance(data, FunctionCallData):
            continue
        key = (item.response_id, data.call_id)
        if key in emitted or not (_capture_call(item) or _edit_call(item)):
            continue
        # Conflicting call identities cannot establish trustworthy output pairing.
        if any(other.data != data for other in calls[key]):
            continue
        emitted.add(key)
        members[owner].append(item)
        last_call[item.response_id] = index
        if _capture_call(item):
            captured.add(item.response_id)
            # Keep conflicting receipt bodies for the downstream capture
            # validator, which must mark ambiguous content partial.
            members[owner].extend(outputs.get(key, ()))

    # Flag actual overlap, not merely a delayed output after another response.
    # The caller can intersect affected paths before composing those captures.
    overlapping: set[str] = set()
    latest_end: tuple[int, str] | None = None
    for response, (start, _) in first_seen.items():
        if response not in captured:
            continue
        end = last_call[response]
        if latest_end is not None and start < latest_end[0]:
            overlapping.update((response, latest_end[1]))
        if latest_end is None or end > latest_end[0]:
            latest_end = (end, response)

    changed = {
        aliases[response]
        for (response, call_id), results in outputs.items()
        if (response, call_id) in emitted
        and response in captured
        and any(_capture_call(call) for call in calls[(response, call_id)])
        and len(
            {
                result.data.output
                for result in results
                if isinstance(result.data, FunctionCallOutputData)
            }
        )
        == 1
        and isinstance(results[0].data, FunctionCallOutputData)
        and results[0].data.output.strip()
    }
    for response in shared:
        del aliases[response]
        if response not in changed:
            del members[response]
    shared.intersection_update(changed)
    finished = {
        aliases[item.response_id]
        for item in chronological
        if item.response_id in aliases
        and item.status == "completed"
        and isinstance(item.data, MessageData)
        and item.data.role == "assistant"
        and item.data.phase != "commentary"
        and item.data.communication is None
        and not item.data.is_meta
        and not item.data.process_receipt
    }
    turns: list[dict[str, Any]] = [
        {
            "id": response,
            "label": "Shared Codex turn",
            "finished": True,
            "created_at": members[response][0].created_at,
            "has_changes": True,
        }
        for response in shared
    ]
    for item in recent:
        assert isinstance(item.data, MessageData)
        turns.append(
            {
                "id": item.id,
                "label": "User turn",
                "created_at": item.created_at,
                "finished": item.id in finished
                or any(
                    isinstance(member.data, FunctionCallOutputData) for member in members[item.id]
                ),
                "has_changes": item.id in changed,
                "initiating_message": _initiating_message(item),
            }
        )
    return RecordedUserTurns(turns, aliases, members, overlapping, input_aliases, shared)
