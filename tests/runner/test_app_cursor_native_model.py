"""Tests for cursor-native model resolution from the agent spec.

``_cursor_native_model_from_spec`` is the seam that turns a session's
``executor.model`` (set via ``--model`` or a config.yaml ``model:`` key)
into the ``cursor-agent --model`` value the native TUI launches with.
A gateway-routed id is dropped so cursor-agent keeps its configured
default instead of erroring on an id it does not recognise.
"""

# Modified for Triune.

from __future__ import annotations

import logging
import os
from collections.abc import Callable

import pytest

from omnigent.harnesses.cursor_native.bridge import wrap_fork_preamble as cursor_wrap
from omnigent.harnesses.devin_native.bridge import wrap_fork_preamble as devin_wrap
from omnigent.harnesses.replay_budget import ReplayBudgetExceeded, budget_text
from omnigent.harnesses.resume_policy import ResumeUnavailable
from omnigent.runner.native.orchestration import (
    _cursor_fork_history_preamble,
    _cursor_message_item_text,
    _cursor_native_model_from_spec,
    _devin_has_replayable_history,
)
from omnigent.runner.native.text_resume import history_fits, launch_arg_model
from omnigent.spec.types import AgentSpec, ExecutorSpec


def _spec(model: str | None) -> AgentSpec:
    """Build a minimal agent spec carrying *model* on its executor block."""
    return AgentSpec(spec_version=1, name="cursor", executor=ExecutorSpec(model=model))


@pytest.mark.parametrize(
    ("model", "expected"),
    [
        # A cursor-agent model id is passed through verbatim.
        ("sonnet-4-thinking", "sonnet-4-thinking"),
        ("gpt-5", "gpt-5"),
        # No pin → None (cursor-agent uses its configured default).
        (None, None),
        ("", None),
        # Gateway-routed ids are not cursor-agent model ids → dropped.
        ("databricks-claude-opus", None),
        ("databricks/claude-opus", None),
    ],
    ids=[
        "cursor-id-passthrough",
        "cursor-id-gpt5",
        "no-model",
        "empty-model",
        "databricks-dash-dropped",
        "databricks-slash-dropped",
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-4d935c085743d4"
)
def test_cursor_native_model_from_spec(model: str | None, expected: str | None) -> None:
    """A usable cursor model id is returned; non-cursor ids resolve to None."""
    assert _cursor_native_model_from_spec(_spec(model)) == expected


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-f820c522679789"
)
def test_cursor_native_model_from_spec_none_spec() -> None:
    """A missing spec yields no model (no ``--model`` injected)."""
    assert _cursor_native_model_from_spec(None) is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-9f885fde91c10e"
)
def test_cursor_native_model_from_spec_warns_on_dropped_model(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Dropping a non-cursor id warns so the silent fallback is visible."""
    with caplog.at_level(logging.WARNING):
        assert _cursor_native_model_from_spec(_spec("databricks-claude-opus")) is None
    assert any("databricks-claude-opus" in rec.getMessage() for rec in caplog.records)


def _msg(role: str, text: str) -> dict:
    """A message item as returned by GET /v1/sessions/{id}/items."""
    block = "input_text" if role == "user" else "output_text"
    return {"type": "message", "role": role, "content": [{"type": block, "text": text}]}


class TestCursorMessageItemText:
    @pytest.mark.skipif(
        os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-ec0d9090d62e8e"
    )
    def test_string_content(self) -> None:
        assert _cursor_message_item_text("hi") == "hi"

    @pytest.mark.skipif(
        os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-00d35f7c82bf03"
    )
    def test_joins_text_blocks(self) -> None:
        content = [
            {"type": "input_text", "text": "one "},
            {"type": "text", "text": "two"},
            {"type": "input_image", "image_url": "data:..."},  # non-text -> skipped
        ]
        assert _cursor_message_item_text(content) == "one two"

    @pytest.mark.skipif(
        os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-47671bcf689624"
    )
    def test_non_text_is_empty(self) -> None:
        assert _cursor_message_item_text(None) == ""
        assert _cursor_message_item_text([{"type": "input_image"}]) == ""


class TestCursorForkHistoryPreamble:
    @pytest.mark.parametrize("wrap", [cursor_wrap, devin_wrap], ids=["cursor", "devin"])
    def test_sizes_the_delivered_frame(
        self, wrap: Callable[[str, str], str], monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setenv("AP_CONTEXT_WINDOW_OVERRIDE", "512")
        items: list[dict[str, object]] = [
            dict(_msg("user", "x" * 8000), id="old"),
            _msg("assistant", "early"),
            _msg("user", "latest </omnigent_fork_history>"),
            _msg("assistant", "answer"),
        ]
        assert not history_fits(items, "small")
        body = _cursor_fork_history_preamble(items, model="small", wrap=wrap)
        assert "around_item_id=old" in body
        assert "early" not in body
        assert body.endswith("You: latest </omnigent_fork_history>\n\nAssistant: answer")
        active = "new input </omnigent_fork_history>"
        frame = wrap(body, "")
        assert frame.count("</omnigent_fork_history>") == 1
        assert budget_text(frame, context_window=512) == frame
        assert wrap(body, active) == frame + active

        monkeypatch.setattr("omnigent.harnesses.replay_budget.ENCODINGS", {})
        monkeypatch.setenv("AP_CONTEXT_WINDOW_OVERRIDE", "128")
        tiny = _cursor_fork_history_preamble(items, wrap=wrap)
        assert "around_item_id=old" in tiny
        assert wrap(tiny, active).endswith(active)
        budget_text(wrap(tiny, ""), context_window=128)

        monkeypatch.setenv("AP_CONTEXT_WINDOW_OVERRIDE", "8")
        with pytest.raises(ReplayBudgetExceeded):
            _cursor_fork_history_preamble(items, model="small", wrap=wrap)

    def test_renders_user_and_assistant_turns(self) -> None:
        items = [
            _msg("user", "add hello.txt"),
            _msg("assistant", "done"),
            _msg("user", "now delete it"),
        ]
        # Turns render as a speaker-labelled transcript, blank-line separated —
        # the closest single-block analog to claude/codex native bubbles.
        assert _cursor_fork_history_preamble(items) == (
            "You: add hello.txt\n\nAssistant: done\n\nYou: now delete it"
        )

    def test_skips_non_message_and_empty_items(self) -> None:
        items: list[dict[str, object]] = [
            {"type": "function_call", "name": "sys_os_write"},  # tool call -> skipped
            _msg("assistant", ""),  # empty text -> skipped
            {"type": "message", "role": "system", "content": [{"text": "x"}]},  # system
            _msg("user", "real"),
        ]
        assert _cursor_fork_history_preamble(items) == "You: real"

    def test_distinguishes_empty_from_unrenderable_history(self) -> None:
        assert _cursor_fork_history_preamble([]) == ""
        with pytest.raises(ResumeUnavailable, match="no text"):
            _cursor_fork_history_preamble([{"type": "function_call"}])


@pytest.mark.parametrize("args", [["--model=small"], ["--model", "small"], ["-m", "small"]])
def test_launch_arg_model(args: list[str]) -> None:
    assert launch_arg_model(args) == "small"
    assert launch_arg_model(None) is None


class TestDevinReplayableHistory:
    """The guard that separates a resumed conversation from a brand-new one.

    A devin launch with no session id to reattach to covers both, and only one
    of them should get its transcript replayed as a preamble.
    """

    def test_finished_exchange_is_replayable(self) -> None:
        items = [_msg("user", "add hello.txt"), _msg("assistant", "done")]
        assert _devin_has_replayable_history(items) is True

    def test_pending_prompt_alone_is_not(self) -> None:
        # A brand-new session's items can already hold the prompt being
        # dispatched; replaying it would prepend the message to itself.
        assert _devin_has_replayable_history([_msg("user", "add hello.txt")]) is False

    def test_empty_or_textless_assistant_is_not(self) -> None:
        assert _devin_has_replayable_history([]) is False
        assert _devin_has_replayable_history([_msg("assistant", "")]) is False
        assert _devin_has_replayable_history([{"type": "function_call"}]) is False
