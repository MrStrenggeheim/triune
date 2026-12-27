"""Persist native Claude question cards and enqueue the resolved answer atomically.

SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import re
from typing import Any

from pydantic import ValidationError

from omnigent.entities.communication import MessageCommunication
from omnigent.entities.conversation import Conversation
from omnigent.errors import ErrorCode, OmnigentError
from omnigent.runtime import session_stream
from omnigent.runtime.claude_questions import ClaudeQuestions
from omnigent.server.approval_deliveries import record_question_receipt_resource
from omnigent.server.message_queue_store import MessageQueueStore
from omnigent.server.routes._question_receipts import (
    build_question_receipt_payload,
    question_resolution_lock,
)
from omnigent.server.schemas import ElicitationResult, SessionEventInput
from omnigent.stores import ConversationStore

QUESTION_PREFIX = "elicit_claude_async_"


def _queue(app: Any):
    queue = getattr(getattr(app.state, "startup_inputs", None), "message_queue", None)
    if queue is None:
        raise OmnigentError(
            "Durable question storage is unavailable", code=ErrorCode.RUNNER_UNAVAILABLE
        )
    return queue


def pending_claude_questions(store: ConversationStore, session_id: str) -> list[dict[str, Any]]:
    """Restore the outstanding cards independently of the current runner process."""
    state = MessageQueueStore(store).read(session_id)
    return [
        entry["event"]
        for entry in state.get("claude_questions", {}).values()
        if not entry.get("resolved")
    ]


def _claude_question_event(elicitation_id: str, batch: ClaudeQuestions) -> dict[str, Any]:
    return {
        "type": "response.elicitation_request",
        "elicitation_id": elicitation_id,
        "params": {
            "mode": "form",
            "message": "Claude needs input",
            "phase": "claude_request_user_input",
            "ask_user_question": {
                "isBlocking": False,
                "questions": [
                    {
                        "id": f"question_{index}",
                        "question": question.title,
                        "options": [
                            {"label": option}
                            if isinstance(option, str)
                            else option.model_dump(exclude_none=True)
                            for option in question.options
                        ],
                        **({"multiSelect": True} if question.multi_select else {}),
                        "isOther": True,
                    }
                    for index, question in enumerate(batch.questions)
                ],
            },
        },
    }


async def publish_claude_question(app: Any, session: Conversation, data: dict[str, Any]) -> str:
    """Persist and publish a question before acknowledging the tool invocation."""
    from omnigent.server.routes._sessions.helpers import _publish_elicitation_request_to_ancestors

    identity = data.get("request_id")
    if not isinstance(identity, str) or re.fullmatch(r"[0-9a-f]{32}", identity) is None:
        raise OmnigentError("Invalid async question request id", code=ErrorCode.INVALID_INPUT)
    try:
        batch = ClaudeQuestions.model_validate({"questions": data.get("questions")})
    except ValidationError as exc:
        raise OmnigentError("Invalid async question form", code=ErrorCode.INVALID_INPUT) from exc
    queue = _queue(app)
    elicitation_id = QUESTION_PREFIX + identity
    event = _claude_question_event(elicitation_id, batch)

    def reserve(state: dict[str, Any], _: Any) -> bool:
        questions = state.setdefault("claude_questions", {})
        existing = questions.get(elicitation_id)
        if existing is not None:
            if existing["event"] != event:
                raise OmnigentError(
                    "Question request id is already in use", code=ErrorCode.CONFLICT
                )
            return not existing.get("resolved")
        if sum(not entry.get("resolved") for entry in questions.values()) >= 32:
            raise OmnigentError("There are too many unanswered questions", code=ErrorCode.CONFLICT)
        retired = [
            key
            for key, entry in questions.items()
            if entry.get("resolved") and not entry.get("receipt")
        ]
        for key in retired[:-128]:
            questions.pop(key)
        questions[elicitation_id] = {"event": event}
        return True

    async with question_resolution_lock(session.id, elicitation_id):
        if await asyncio.to_thread(
            queue.store.mutate, session.id, "reserve_claude_question", reserve
        ):
            session_stream.publish(session.id, event)
            await asyncio.to_thread(
                _publish_elicitation_request_to_ancestors,
                queue.startup.conversations,
                session.id,
                event,
            )
    return elicitation_id


def _question_answer(
    event: dict[str, Any], result: ElicitationResult
) -> tuple[str, dict[str, Any]]:
    questions = event["params"]["ask_user_question"]["questions"]
    supplied = (
        result.content if result.action == "accept" and isinstance(result.content, dict) else {}
    )
    answers = []
    for question in questions:
        value = supplied.get(question["id"])
        if value is None:
            continue
        if question.get("multiSelect"):
            if (
                not isinstance(value, list)
                or len(value) > len(question["options"]) + 1
                or any(not isinstance(choice, str) or len(choice) > 4096 for choice in value)
            ):
                raise OmnigentError(
                    "Multi-select answer must be a list of choices or custom text",
                    code=ErrorCode.INVALID_INPUT,
                )
        elif not isinstance(value, str) or len(value) > 4096:
            raise OmnigentError(
                "Question answer must be text of at most 4096 characters",
                code=ErrorCode.INVALID_INPUT,
            )
        answers.append({"question": question["question"], "answer": value})
    text = json.dumps(
        {
            "event": "question_submission",
            "request_id": event["elicitation_id"],
            "action": result.action,
            "answers": answers,
        },
        ensure_ascii=False,
    )
    if len(text) > 16000:
        raise OmnigentError("Question answers exceed the size limit", code=ErrorCode.INVALID_INPUT)
    return text, {"action": result.action, "content": supplied}


async def resolve_claude_question(
    app: Any,
    session: Conversation,
    elicitation_id: str,
    body: dict[str, Any],
    user_id: str | None,
) -> bool:
    """Accept one verdict and its new input in the same queue transaction."""
    if not elicitation_id.startswith(QUESTION_PREFIX):
        return False
    from omnigent.server.message_queue import execution_scope
    from omnigent.server.routes._sessions.common import (
        _session_active_response_cache,
        _session_status_cache,
    )
    from omnigent.server.routes._sessions.helpers import (
        _publish_elicitation_resolved,
        _publish_elicitation_resolved_to_ancestors,
    )
    from omnigent.server.session_live_state import submit

    try:
        result = ElicitationResult.model_validate(body)
    except ValidationError as exc:
        raise OmnigentError("Invalid question submission", code=ErrorCode.INVALID_INPUT) from exc
    queue = _queue(app)
    blocked = queue.has_blocking_elicitation(session, exclude=elicitation_id)
    status = _session_status_cache.get(session.id, session.live_status)
    turn = _session_active_response_cache.get(session.id)
    stable_id = hashlib.sha256(f"claude-question-answer:{elicitation_id}".encode()).hexdigest()[
        :32
    ]

    def resolve(state: dict[str, Any], _: Any) -> dict[str, Any] | None:
        questions = state.get("claude_questions", {})
        entry = questions.get(elicitation_id)
        if entry is None:
            raise OmnigentError(
                "Question does not belong to this session", code=ErrorCode.INVALID_INPUT
            )
        event = entry["event"]
        text, answer = _question_answer(event, result)
        fingerprint = hashlib.sha256(text.encode()).hexdigest()
        if entry.get("resolved"):
            if entry["resolved"] != fingerprint:
                raise OmnigentError(
                    "Question already has a different answer", code=ErrorCode.CONFLICT
                )
            return entry.get("receipt")
        if len(state["messages"]) >= 100:
            raise OmnigentError("Message queue is full", code=ErrorCode.CONFLICT)
        message = SessionEventInput(
            type="message",
            data={
                "role": "user",
                "content": [{"type": "input_text", "text": text}],
                "stable_id": stable_id,
            },
        )
        receipt = build_question_receipt_payload(
            session.id, elicitation_id, event["params"], answer
        )
        if result.action == "decline":
            # The application wakes Claude with a control message, even though no answer was sent.
            assert receipt is not None
            receipt["source"]["framework_input_id"] = stable_id
            message.data["communication"] = MessageCommunication(
                kind="system",
                message_id=stable_id,
                source_agent_name="System",
                source_title="Question request declined",
                destination_conversation_id=session.id,
                delivery_state="queued",
                receipt="accepted",
            ).model_dump()
        if not state["messages"] and not state["inflight"]:
            state["turn"] = turn or state.get("turn")
            state["ready"] = status == "idle" and not blocked
        state["messages"].append(
            {
                "queueId": f"q_{stable_id}",
                "stableId": stable_id,
                "text": text,
                "event": message.model_dump(),
                "author": user_id,
                "scope": execution_scope(session),
                "headers": {},
                "error": None,
            }
        )
        entry["resolved"] = fingerprint
        entry["receipt"] = receipt
        return entry["receipt"]

    async with question_resolution_lock(session.id, elicitation_id):
        receipt = await asyncio.to_thread(
            queue.store.mutate, session.id, "answer_claude_question", resolve
        )
        if receipt is not None:
            await persist_claude_question_receipt(queue, session.id, elicitation_id, receipt)
        _publish_elicitation_resolved(session.id, elicitation_id, action=result.action)
        await asyncio.to_thread(
            _publish_elicitation_resolved_to_ancestors,
            queue.startup.conversations,
            session.id,
            elicitation_id,
            result.action,
        )
        # The queue must see the resolved count, not the pre-verdict SQL snapshot.
        await asyncio.wrap_future(submit("claude_question_count_barrier", lambda: None))
        queue.watch(app, session.id)
        await queue.recover(app, session.id)
    return True


async def persist_claude_question_receipt(
    queue: Any, session_id: str, elicitation_id: str, resource: dict[str, Any]
) -> None:
    item = await record_question_receipt_resource(
        queue.startup.conversations, session_id, resource
    )
    if item is not None:
        session_stream.publish(session_id, {"type": "response.output_item.done", "item": item})

    def release(state: dict[str, Any], _: Any) -> None:
        state["claude_questions"][elicitation_id].pop("receipt", None)

    await asyncio.to_thread(
        queue.store.mutate, session_id, "release_claude_question_receipt", release
    )
