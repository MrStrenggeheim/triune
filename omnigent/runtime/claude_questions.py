"""Shared schema for durable native Claude question requests.

SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""

from __future__ import annotations

from pydantic import BaseModel, ConfigDict, Field, field_validator

CLAUDE_QUESTION_TOOL = "request_user_input_async"
CLAUDE_QUESTION_EVENT = "external_claude_async_question"


class ClaudeQuestionOption(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    label: str = Field(min_length=1, max_length=128)
    description: str | None = Field(default=None, max_length=512)
    preview: str | None = Field(default=None, max_length=4096)


class ClaudeQuestion(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    title: str = Field(min_length=1, max_length=512)
    options: list[str | ClaudeQuestionOption] = Field(default_factory=list, max_length=8)
    multi_select: bool = False

    @field_validator("options")
    @classmethod
    def validate_options(
        cls, options: list[str | ClaudeQuestionOption]
    ) -> list[str | ClaudeQuestionOption]:
        labels = [option if isinstance(option, str) else option.label for option in options]
        if any(not 0 < len(label) <= 128 for label in labels):
            raise ValueError("Options must contain 1–128 characters")
        if len(labels) != len(set(labels)):
            raise ValueError("Options must be unique")
        return options


class ClaudeQuestions(BaseModel):
    model_config = ConfigDict(extra="forbid")

    questions: list[ClaudeQuestion] = Field(min_length=1, max_length=8)


def claude_question_tool_schema() -> dict[str, object]:
    """Advertise a question form that does not keep a native tool call open."""
    return {
        "name": CLAUDE_QUESTION_TOOL,
        "description": (
            "Send one batch of questions to the user and return immediately. You may offer "
            "choices or ask for free text. Set multi_select to allow multiple choices. "
            "A choice can include a description and a Markdown preview. "
            "Stop this turn if you need answers before continuing. "
            "The user's submission arrives as a subsequent message. Never request credentials."
        ),
        "parameters": ClaudeQuestions.model_json_schema(),
    }
