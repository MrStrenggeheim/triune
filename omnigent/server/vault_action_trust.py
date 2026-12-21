# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Treat owner rules and verified live browser submissions as distinct authority."""

from __future__ import annotations

import hashlib
import json
import os
import secrets
import time
from collections import OrderedDict
from dataclasses import dataclass
from typing import Any

from fastapi import Request

from omnigent.db.db_models import current_workspace_id
from omnigent.entities import Conversation
from omnigent.entities.conversation import MessageData
from omnigent.runner.identity import RUNNER_TUNNEL_TOKEN_HEADER
from omnigent.server.auth import RESERVED_USER_LOCAL
from omnigent.server.schemas import SessionEventInput
from omnigent.server.vault_command_scope import session_scope
from omnigent.server.vault_commands.models import Operation
from omnigent.stores.conversation_store import SCHEDULED_TASK_ORIGIN_LABEL_KEY, ConversationStore


def digest(*values: object) -> str:
    wire = json.dumps(
        values, sort_keys=True, ensure_ascii=False, separators=(",", ":"), allow_nan=False
    )
    return hashlib.sha256(wire.encode()).hexdigest()


@dataclass(frozen=True)
class Receipt:
    stable_id: str
    content_hash: str
    expires: float
    revision: str
    resumes: str | None = None


def owner_browser(request: Request) -> bool:
    expected = os.environ.get("PREVIEW_ORIGIN")
    return bool(
        expected
        and request.headers.get("sec-fetch-site") == "same-origin"
        and request.headers.get("origin", expected if request.method == "GET" else "") == expected
        and not request.headers.get(RUNNER_TUNNEL_TOKEN_HEADER)
        and not request.headers.get("authorization")
    )


class OwnerReceipts:
    """Keep only digests of accepted owner messages in this app instance."""

    def __init__(self) -> None:
        self._latest: OrderedDict[tuple[int, str, str | None], Receipt] = OrderedDict()

    def remember(
        self,
        request: Request,
        chat_id: str,
        user: str | None,
        event: SessionEventInput,
        stable_id: str | None,
    ) -> None:
        if not owner_browser(request):
            return
        key = (current_workspace_id(), chat_id, user)
        prior = self._latest.pop(key, None)
        revision = secrets.token_hex(16)
        self._latest[key] = Receipt("", "", 0, revision)
        if len(self._latest) > 1024:
            self._latest.popitem(last=False)
        data = event.data
        content = data.get("content")
        if (
            event.type != "message"
            or data.get("role") != "user"
            or not stable_id
            or data.get("communication")
            or data.get("is_meta")
            or data.get("continuation_of")
            or not isinstance(content, list)
            or len(content) != 1
            or not isinstance(content[0], dict)
            or content[0].get("type") != "input_text"
            or not isinstance(content[0].get("text"), str)
        ):
            return
        text = content[0]["text"]
        resuming = text.strip().lower().removesuffix(".") in {
            "continue",
            "please continue",
            "resume",
        }
        self._latest[key] = Receipt(
            stable_id,
            digest(text),
            time.monotonic() + 300,
            revision,
            prior.revision if prior and resuming else None,
        )

    def get(self, chat_id: str, user: str | None) -> Receipt | None:
        return self._latest.get((current_workspace_id(), chat_id, user))


def note_submission(
    request: Request,
    chat_id: str,
    user: str | None,
    event: SessionEventInput,
    stable_id: str | None,
) -> None:
    receipts = getattr(request.app.state, "vault_owner_receipts", None)
    if receipts is not None:
        receipts.remember(request, chat_id, user, event, stable_id)


@dataclass(frozen=True)
class Intent:
    id: str
    text: str


def current_intent(
    store: ConversationStore, chat: Conversation, user: str | None, receipt: Receipt | None
) -> Intent | None:
    """Correlate the trusted submission with the current, still active transcript."""
    if (
        not receipt
        or receipt.expires <= time.monotonic()
        or chat.live_status != "running"
        or chat.parent_conversation_id
        or SCHEDULED_TASK_ORIGIN_LABEL_KEY in chat.labels
    ):
        return None
    for item in store.list_items(chat.id, type="message", limit=16, order="desc").data:
        data = item.data
        if not isinstance(data, MessageData) or data.interrupted or item.status != "completed":
            return None
        if data.role == "assistant" and data.phase == "commentary":
            continue
        if (
            data.role != "user"
            or not data.user_authored
            or data.communication
            or data.is_meta
            or data.subagent_return_id
            or data.process_receipt
            or (item.created_by or RESERVED_USER_LOCAL) != (user or RESERVED_USER_LOCAL)
            or receipt.stable_id not in {item.id, data.input_stable_id}
            or len(data.content) != 1
            or data.content[0].get("type") != "input_text"
        ):
            return None
        text = data.content[0].get("text")
        if isinstance(text, str) and digest(text) == receipt.content_hash:
            return Intent(item.id, text)
        return None
    return None


def category(operation: Operation) -> str:
    if operation.payment:
        return "payment"
    if operation.kind in {"http", "https_get"}:
        return "unknown"
    return operation.risk


def exact_write(operation: Operation) -> bool:
    return operation.kind == "cli" and not operation.parameters and category(operation) == "write"


def matches_request(text: str, title: str, action: Operation, arguments: dict[str, Any]) -> bool:
    """Recognize whole requests only. A qualification or negation makes the match fail."""
    clean = text.strip()
    if clean.startswith(("Please ", "please ")):
        clean = clean[7:]
    clean = clean.removesuffix(".")
    if not clean:
        return False
    clean = clean[0].upper() + clean[1:]
    forms = [f"Run {title}", f"Run Vault command {title}"]
    if arguments:
        for phrase in forms:
            if clean.startswith(phrase + " with "):
                try:
                    given = json.loads(clean[len(phrase) + 6 :], object_pairs_hook=_unique_object)
                    return digest(given) == digest(arguments)
                except (ValueError, TypeError, RecursionError):
                    return False
        forms = []
    if action.kind == "github_repo":
        forms.extend(
            [
                f"Show GitHub repository summary for {action.target}",
                f"Show the GitHub repository summary for {action.target}",
            ]
        )
    elif action.kind == "github_branches":
        forms.append(f"List GitHub branches for {action.target}")
    elif action.kind == "git_ls_remote":
        forms.append(f"List Git refs for {action.target}")
    elif action.kind == "cli" and set(action.arguments) == {"repository", "number"}:
        from omnigent.server.vault_commands.catalog import definition_for

        definition = definition_for(action)
        name = {"github-issue": "issue", "github-pull": "pull request"}.get(action.target)
        kind = {"issue": "issues", "pull request": "pulls"}.get(name or "")
        if (
            name
            and definition.host == "api.github.com"
            and definition.argv[-1]
            == f"https://api.github.com/repos/{{repository}}/{kind}/{{number}}"
        ):
            target = f"{name} {action.arguments['number']} in {action.arguments['repository']}"
            forms.extend([f"Read {target}", f"Show {target}"])
    return clean in forms


def _unique_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("Duplicate input")
    return result


@dataclass(frozen=True)
class Decision:
    category: str
    reason: str
    ask: bool
    once: str | None = None


def decide(
    meta: dict[str, Any],
    template: Operation,
    action: Operation,
    args: dict[str, Any],
    chat: Conversation,
    intent: Intent | None,
) -> Decision:
    effect = category(action)
    if effect == "payment":
        return Decision(effect, "A payment always requires your approval.", True)
    if meta["mode"] == "ask":
        return Decision(effect, "You chose to review every use of this action.", True)
    if meta["mode"] in {"session", "schedule"}:
        if not action.writes and action.kind != "http":
            return Decision(effect, "Your saved rule permits this read.", False)
        if meta.get("allow_exact_write") and exact_write(template):
            occurrence = (
                chat.id
                if meta["mode"] == "schedule"
                else (
                    intent.id
                    if intent and matches_request(intent.text, meta["title"], action, args)
                    else None
                )
            )
            if occurrence:
                return Decision(
                    effect,
                    "Your saved rule permits this exact change.",
                    False,
                    digest(session_scope(chat), occurrence),
                )
    if effect == "unknown":
        return Decision(
            effect, "This HTTP endpoint's effects cannot be verified automatically.", True
        )
    if effect == "write":
        return Decision(effect, "This change needs your approval for these exact inputs.", True)
    if intent and matches_request(intent.text, meta["title"], action, args):
        return Decision(
            effect,
            "Your current request names this read.",
            False,
            digest(session_scope(chat), intent.id),
        )
    return Decision(effect, "No unambiguous owner request covers this read.", True)
