"""Shared schema for durable native Claude question requests.

SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""

from __future__ import annotations

from pydantic import BaseModel, ConfigDict, Field, field_validator

CLAUDE_QUESTION_TOOL = "request_user_input_async"
CLAUDE_QUESTION_EVENT = "external_claude_async_question"


class ClaudeQuestion(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    title: str = Field(min_length=1, max_length=512)
    options: list[str] = Field(default_factory=list, max_length=8)

    @field_validator("options")
    @classmethod
    def validate_options(cls, options: list[str]) -> list[str]:
        if any(not 0 < len(option) <= 128 for option in options):
            raise ValueError("Options must contain 1–128 characters")
        if len(options) != len(set(options)):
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
            "choices or ask for free text. Stop this turn if you need answers before continuing. "
            "The user's submission arrives as a subsequent message. Never request credentials."
        ),
        "parameters": ClaudeQuestions.model_json_schema(),
    }
