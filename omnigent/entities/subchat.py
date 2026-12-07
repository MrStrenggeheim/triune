# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Presentation and first-question policy for durable, human-created subchats."""

from __future__ import annotations

import re
from collections.abc import Mapping
from typing import Any

from omnigent.entities.branch import conversation_branch
from omnigent.util.uuid import normalize_uuid

SUBCHAT_POLICY_LABEL = "omnigent.subchat.conversation_id"
SUBCHAT_HISTORY_LABEL = "omnigent.subchat.inherited_last_item_id"
QUOTE_SUBCHAT_HISTORY_LABEL = "omnigent.subchat.quote_source_item_id"
SUBCHAT_PARENT_LABEL = "omnigent.subchat.sidebar_parent_id"
SIDEBAR_PARENT_LABEL = "omnigent.sidebar.parent_id"
SUBCHAT_LABEL_KEYS = frozenset(
    {
        SUBCHAT_POLICY_LABEL,
        SUBCHAT_HISTORY_LABEL,
        QUOTE_SUBCHAT_HISTORY_LABEL,
        SUBCHAT_PARENT_LABEL,
    }
)


def is_durable_subchat(conversation_id: str, labels: Mapping[str, str]) -> bool:
    return labels.get(SUBCHAT_POLICY_LABEL) == conversation_id


def is_human_subchat(conversation_id: str, labels: Mapping[str, str]) -> bool:
    """Recognize both durable subchats and older shared-runner side chats."""
    if (
        is_durable_subchat(conversation_id, labels)
        or labels.get("omnigent.side_chat") == "1"
        or labels.get("omnigent.side_chat.source_id")
    ):
        return True
    quote_source = labels.get(QUOTE_SUBCHAT_HISTORY_LABEL)
    if not quote_source:
        return False
    branch = conversation_branch(labels)
    return branch is not None and branch.source_item_id == quote_source


def is_sidebar_placement_chat(
    conversation_id: str,
    labels: Mapping[str, str],
    agent_id: str | None,
    parent_conversation_id: str | None,
) -> bool:
    """Allow ordinary root chats and legacy human branches, not rooms or delegates."""
    if parent_conversation_id is not None:
        return False
    if agent_id is not None:
        return True
    branch = conversation_branch(labels)
    source = normalize_uuid(branch.source_conversation_id) if branch else None
    return bool(source and source != conversation_id and is_human_subchat(conversation_id, labels))


def subchat_sidebar_parent(
    conversation_id: str, labels: Mapping[str, str], parent_conversation_id: str | None = None
) -> str | None:
    """Resolve placement separately from branch provenance."""
    if parent_conversation_id is None and SIDEBAR_PARENT_LABEL in labels:
        parent = normalize_uuid(labels[SIDEBAR_PARENT_LABEL])
        return parent if parent and parent != conversation_id else None
    branch = conversation_branch(labels, parent_conversation_id=parent_conversation_id)
    if (
        branch is None
        or branch.source_conversation_id == conversation_id
        or not (parent_conversation_id or is_human_subchat(conversation_id, labels))
    ):
        return None
    if SUBCHAT_PARENT_LABEL in labels:
        parent = labels[SUBCHAT_PARENT_LABEL]
    else:
        parent = branch.source_conversation_id
    parent = normalize_uuid(parent)
    return parent if parent and parent != conversation_id else None


def subchat_question_content(content: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Exclude captured context and Markdown quotes from the naming question."""
    result = []
    for block in content:
        if (
            not isinstance(block, dict)
            or block.get("type") != "input_text"
            or not isinstance(block.get("text"), str)
        ):
            continue
        text = re.sub(
            r"\[Chat context snapshot\].*?\[/Chat context snapshot\]",
            "",
            block["text"],
            flags=re.DOTALL,
        )
        text = "\n".join(line for line in text.splitlines() if not line.lstrip().startswith(">"))
        if text.strip():
            result.append({"type": "input_text", "text": text.strip()})
    return result
