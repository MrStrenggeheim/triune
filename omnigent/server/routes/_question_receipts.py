# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Build and persist durable receipts for answered question batches."""

from __future__ import annotations

import asyncio
import hashlib
import json
from typing import Any
from weakref import WeakValueDictionary

from omnigent.db.workspace_cache import WorkspaceScopedCache
from omnigent.entities import NewConversationItem, ResourceEventData
from omnigent.harnesses.codex_native.async_questions import (
    async_question_answer_client_id,
    async_question_framework_input_id,
)
from omnigent.harnesses.codex_native.elicitation import codex_elicitation_id, is_codex_request_id
from omnigent.stores import ConversationStore

_ASK_USER_QUESTION_PREFIX = "AskUserQuestion("
_resolution_locks: WorkspaceScopedCache[tuple[str, str], asyncio.Lock] = WorkspaceScopedCache(
    WeakValueDictionary
)


def question_resolution_lock(session_id: str, elicitation_id: str) -> asyncio.Lock:
    """Serialize persistence and wakeup for competing answers to one request."""
    key = (session_id, elicitation_id)
    lock = _resolution_locks.get(key)
    if lock is None:
        lock = asyncio.Lock()
        _resolution_locks[key] = lock
    return lock


def _canonical_json(value: object) -> str:
    """Return a deterministic JSON representation for receipt identities."""
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=True)


def _preview_ask_user_question(params: dict[str, Any]) -> dict[str, Any] | None:
    preview = params.get("content_preview")
    if not isinstance(preview, str):
        return None
    text = preview.strip()
    if not text.startswith(_ASK_USER_QUESTION_PREFIX) or not text.endswith(")"):
        return None
    try:
        parsed = json.loads(text[len(_ASK_USER_QUESTION_PREFIX) : -1])
    except json.JSONDecodeError:
        return None
    return parsed if isinstance(parsed, dict) else None


def _ask_user_question(params: dict[str, Any]) -> dict[str, Any] | None:
    structured = params.get("ask_user_question")
    if isinstance(structured, dict):
        return structured
    if params.get("tool_name") != "AskUserQuestion":
        return None
    return _preview_ask_user_question(params)


def _receipt_request(params: dict[str, Any], *, has_secret_questions: bool) -> dict[str, Any]:
    """Copy request params without persisting secret text defaults."""
    copied = json.loads(_canonical_json(params))

    def sanitize(value: object) -> None:
        if isinstance(value, dict):
            if value.get("isSecret") is True:
                text_input = value.get("textInput")
                if isinstance(text_input, dict):
                    text_input.pop("default", None)
            for nested in value.values():
                sanitize(nested)
        elif isinstance(value, list):
            for nested in value:
                sanitize(nested)

    sanitize(copied)
    # A legacy preview duplicates the complete question JSON as text, where a
    # structural sanitizer cannot safely remove only secret defaults.
    if has_secret_questions:
        copied.pop("content_preview", None)
    return copied


def _submission_id(session_id: str, elicitation_id: str, request: dict[str, Any]) -> str:
    identity = {"session_id": session_id, "elicitation_id": elicitation_id, "request": request}
    digest = hashlib.sha256(_canonical_json(identity).encode()).hexdigest()
    return f"question_submission_{digest[:32]}"


def build_question_receipt_payload(
    session_id: str,
    elicitation_id: str,
    params: dict[str, Any],
    result: dict[str, Any],
) -> dict[str, Any] | None:
    """Build a question-batch resource, or ``None`` for non-question elicitations.

    ``params`` must be the trusted pending-elicitation params captured before
    resolution drains the registry. The returned mapping is the
    ``ResourceEventData.resource`` payload, not a conversation item.
    """
    ask_payload = _ask_user_question(params)
    questions_raw = ask_payload.get("questions") if ask_payload is not None else None
    action = result.get("action")
    if not isinstance(questions_raw, list) or not questions_raw:
        return None
    if action not in {"accept", "decline", "cancel"}:
        return None

    content = result.get("content")
    answers = content if action == "accept" and isinstance(content, dict) else {}
    questions: list[dict[str, Any]] = []
    has_secret_questions = False
    for index, raw_question in enumerate(questions_raw):
        if not isinstance(raw_question, dict):
            continue
        question_text = raw_question.get("question")
        if not isinstance(question_text, str) or not question_text:
            continue
        explicit_id = raw_question.get("id")
        question_id = (
            explicit_id if isinstance(explicit_id, str) and explicit_id else f"question_{index}"
        )
        answer_key = explicit_id if isinstance(explicit_id, str) and explicit_id else question_text
        is_secret = raw_question.get("isSecret") is True
        has_secret_questions = has_secret_questions or is_secret
        question: dict[str, Any] = {
            "id": question_id,
            "question": question_text,
            "answered": answer_key in answers,
        }
        header = raw_question.get("header")
        if isinstance(header, str) and header:
            question["header"] = header
        if answer_key in answers:
            if is_secret:
                question["redacted"] = True
            else:
                question["answer"] = answers[answer_key]
        questions.append(question)
    if not questions:
        return None

    receipt_request = _receipt_request(params, has_secret_questions=has_secret_questions)
    source = {
        key: params[key]
        for key in (
            "thread_id",
            "turn_id",
            "item_id",
            "codex_request_id",
            "tool_use_id",
            "call_id",
            "tool_call_id",
        )
        if key in params and params[key] is not None
    }
    if (
        params.get("codex_method") == "item/completed"
        and isinstance(source.get("thread_id"), str)
        and isinstance(source.get("item_id"), str)
    ):
        source["native_client_id"] = async_question_answer_client_id(
            source["thread_id"], source["item_id"]
        )
        source["framework_input_id"] = async_question_framework_input_id(
            source["thread_id"], source["item_id"]
        )
    return {
        "version": 1,
        "session_id": session_id,
        "elicitation_id": elicitation_id,
        "submission_id": _submission_id(session_id, elicitation_id, receipt_request),
        "questions": questions,
        "action": action,
        "source": source,
        "request": receipt_request,
    }


def _receipt_item_id(submission_id: str) -> str:
    return hashlib.sha256(submission_id.encode()).hexdigest()[:32]


def codex_question_already_answered(
    store: ConversationStore, session_id: str, elicitation_id: str, params: dict[str, Any]
) -> bool:
    """A repeated hook knows the original request, so use its exact receipt key."""
    questions = params["ask_user_question"]["questions"]
    request = _receipt_request(
        params, has_secret_questions=any(q.get("isSecret") is True for q in questions)
    )
    submission_id = _submission_id(session_id, elicitation_id, request)
    item = store.get_item(session_id, _receipt_item_id(submission_id))
    return (
        item is not None
        and item.response_id == submission_id
        and isinstance(item.data, ResourceEventData)
        and item.data.event_type == "session.question.answered"
        and item.data.resource_type == "question_batch"
        and item.data.resource_id == elicitation_id
        and item.data.resource is not None
        and item.data.resource.get("submission_id") == submission_id
    )


def matches_codex_question_receipt(
    store: ConversationStore, session_id: str, elicitation_id: str, result: dict[str, Any]
) -> bool:
    """Check a lost acknowledgement against an existing answer without replaying it."""
    if result.get("_meta"):
        return False  # Question receipts do not attest to optional policy choices.
    # The receipt item key depends on the original request, which a stale
    # client lacks. Only positive evidence on one recent page can settle it.
    page = store.list_items(session_id, type="resource_event", order="desc", limit=100)
    for item in page.data:
        data = item.data
        if not (
            isinstance(data, ResourceEventData)
            and data.resource_type == "question_batch"
            and data.event_type == "session.question.answered"
            and data.resource_id == elicitation_id
            and data.resource is not None
        ):
            continue
        params = data.resource.get("request")
        if not isinstance(params, dict) or params.get("codex_method") not in (
            "item/tool/requestUserInput",
            "item/completed",
        ):
            return False
        request_id = params.get("codex_request_id")
        if (
            not is_codex_request_id(request_id)
            or codex_elicitation_id(session_id, params["codex_method"], request_id)
            != elicitation_id
        ):
            return False
        expected = build_question_receipt_payload(session_id, elicitation_id, params, result)
        if expected is None or _canonical_json(expected) != _canonical_json(data.resource):
            return False
        # A redacted value or an extra key cannot prove an identical answer.
        answers = {q["id"]: q["answer"] for q in expected["questions"] if "answer" in q}
        return (
            item.response_id == expected["submission_id"]
            and item.id == _receipt_item_id(item.response_id)
            and _canonical_json(answers) == _canonical_json(result.get("content") or {})
        )
    return False


async def record_question_receipt(
    conversation_store: ConversationStore,
    session_id: str,
    elicitation_id: str,
    params: dict[str, Any],
    result: dict[str, Any],
) -> dict[str, Any] | None:
    """Persist one idempotent receipt and return its flat API item.

    The caller publishes the returned mapping as the ``item`` of a normal
    ``response.output_item.done`` event. ``None`` means the elicitation was not
    an actual AskUserQuestion batch or this submission was already stored.
    """
    resource = build_question_receipt_payload(session_id, elicitation_id, params, result)
    if resource is None:
        return None
    submission_id = str(resource["submission_id"])
    stable_id = _receipt_item_id(submission_id)
    item = NewConversationItem(
        type="resource_event",
        response_id=submission_id,
        stable_id=stable_id,
        data=ResourceEventData(
            resource_type="question_batch",
            event_type="session.question.answered",
            resource_id=elicitation_id,
            resource=resource,
        ),
    )
    persisted = (await asyncio.to_thread(conversation_store.append, session_id, [item]))[0]
    if persisted.deduplicated:
        return None
    return persisted.to_api_dict()
