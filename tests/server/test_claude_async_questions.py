"""Async Claude questions share the standard Inbox question payload."""

import json
import os

import pytest

from omnigent.errors import OmnigentError
from omnigent.runner.tool_dispatch import build_native_relay_tool_schemas
from omnigent.runtime.claude_questions import CLAUDE_QUESTION_TOOL, ClaudeQuestions
from omnigent.server.claude_questions import _claude_question_event, _question_answer
from omnigent.server.schemas import ElicitationResult


def test_claude_async_question_carries_choice_previews_and_multiple_answers():
    batch = ClaudeQuestions.model_validate(
        {
            "questions": [
                {
                    "title": "Which changes should ship?",
                    "multi_select": True,
                    "options": ["One", {"label": "Two", "preview": "**Summary**"}],
                },
                {"title": "When?", "options": ["Now"]},
            ]
        },
    )
    event = _claude_question_event("question-batch", batch)
    multiple, single = event["params"]["ask_user_question"]["questions"]
    assert multiple["multiSelect"] is True
    assert multiple["options"] == [{"label": "One"}, {"label": "Two", "preview": "**Summary**"}]
    assert single["options"] == [{"label": "Now"}]
    assert "multiSelect" not in single

    submission = ElicitationResult(
        action="accept", content={"question_0": ["One", "Two"], "question_1": "Now"}
    )
    text, _ = _question_answer(event, submission)
    assert json.loads(text)["answers"] == [
        {"question": "Which changes should ship?", "answer": ["One", "Two"]},
        {"question": "When?", "answer": "Now"},
    ]
    with pytest.raises(OmnigentError, match="Multi-select"):
        _question_answer(event, ElicitationResult(action="accept", content={"question_0": "One"}))


def test_claude_async_question_rejects_duplicate_labels_across_option_formats():
    with pytest.raises(ValueError, match="Options must be unique"):
        ClaudeQuestions.model_validate(
            {"questions": [{"title": "Choose", "options": ["One", {"label": "One"}]}]}
        )


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-3442fa3685efc2"
)
def test_only_the_native_claude_relay_advertises_the_async_question_schema():
    claude = build_native_relay_tool_schemas(None, effective_harness="claude-native")
    options = next(
        schema["parameters"] for schema in claude if schema["name"] == CLAUDE_QUESTION_TOOL
    )
    assert options == ClaudeQuestions.model_json_schema()
    codex = build_native_relay_tool_schemas(None, effective_harness="codex-native")
    assert CLAUDE_QUESTION_TOOL not in {schema["name"] for schema in codex}
