# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Exercise the headless prompt builders at their historical replay boundary."""

from base64 import b64encode
from copy import deepcopy
from functools import partial

import pytest

from omnigent.harnesses.replay_budget import ReplayBudgetExceeded, budget_text
from omnigent.inner.acp_executor import AcpExecutor
from omnigent.inner.antigravity_executor import _seed_prompt
from omnigent.inner.codex_executor import _prompt_for_turn, _to_codex_input_items
from omnigent.inner.copilot_executor import _build_copilot_prompt
from omnigent.inner.cursor_executor import _build_cursor_prompt
from omnigent.inner.executor import Message
from omnigent.inner.goose_executor import GooseExecutor
from omnigent.inner.pi_executor import _build_pi_prompt, _split_pi_prompt
from omnigent.inner.qwen_executor import QwenExecutor
from omnigent.inner.resume import check_prompt_argument, cli_prompt

HEADER = "Conversation so far:\n"
END = "\n\nRespond to the latest user message, using the conversation above as context."
LARGE = "x" * 150_000


@pytest.mark.parametrize(
    ("build", "prefix", "suffix"),
    [
        (partial(_prompt_for_turn, is_new_thread=True), "", END),
        (partial(_build_pi_prompt, is_first_turn=True), "", END),
        (partial(_build_copilot_prompt, is_first_turn=True), "", END),
        (
            partial(_build_cursor_prompt, is_first_turn=True, system_prompt="instructions"),
            "instructions\n\n",
            END,
        ),
        (partial(cli_prompt, "hermes", live=False), "", ""),
        (partial(cli_prompt, "kimi", live=False), "", ""),
    ],
)
def test_protect_pending_and_instructions(build, prefix: str, suffix: str) -> None:
    messages: list[Message] = [
        {"role": "developer", "content": "rules"},
        {"role": "user", "content": "before", "metadata": {"item_id": "historic"}},
        {"role": "assistant", "content": "answer"},
        {"role": "user", "content": "pending"},
    ]
    assert build(messages) == (
        prefix
        + HEADER
        + "developer: rules\nuser: before\nassistant: answer\nuser: pending"
        + suffix
    )
    messages[1]["content"] = LARGE
    original = deepcopy(messages)
    prompt = build(messages)
    assert prompt.startswith(prefix + HEADER + "developer: rules")
    assert "omitted for context budget" in prompt and "around_item_id=historic" in prompt
    assert prompt.count("pending") == 1 and prompt.endswith("user: pending" + suffix)
    assert messages == original
    budget_text(prompt)
    messages[-1]["content"] = LARGE
    with pytest.raises(ReplayBudgetExceeded):
        build(messages)
    assert messages[-1]["content"] == LARGE


@pytest.mark.parametrize("executor", [AcpExecutor, GooseExecutor, QwenExecutor])
def test_prefix_only_replay(executor) -> None:
    prior = [{"role": "user", "content": "before"}]
    assert executor._history_prefix(prior) == HEADER + "user: before" + END
    prior[0]["content"] = LARGE
    prefix = executor._history_prefix(prior)
    assert prefix.startswith(HEADER + "user: ") and prefix.endswith(END)
    assert "omitted for context budget" in prefix
    with pytest.raises(ReplayBudgetExceeded):
        executor._history_prefix(prior, system_prompt="rules", pending=LARGE)


def test_seed_preserves_wrapper_and_latest_input() -> None:
    prior: list[Message] = [{"role": "assistant", "content": "before"}]
    suffix = "\n\nRespond to the latest user message:\nuser: pending"
    assert _seed_prompt(prior, "pending") == HEADER + "assistant: before" + suffix
    prior[0]["content"] = LARGE
    prompt = _seed_prompt(prior, "pending")
    assert "omitted for context budget" in prompt and prompt.endswith(suffix)


def test_long_dialogue_keeps_boundary_and_newest_complete_exchange() -> None:
    messages: list[Message] = [
        {
            "role": "user",
            "metadata": {"response_id": "branch_reference_boundary"},
            "content": "branch instructions",
        }
    ]
    for index in range(250):
        messages.extend(
            [
                {"role": "user", "content": f"question {index} " + "x" * 500},
                {"role": "assistant", "content": f"answer {index}"},
            ]
        )
    messages.append({"role": "user", "content": "pending"})
    prompt = _build_copilot_prompt(messages, is_first_turn=True)
    budget_text(prompt)
    assert prompt.count("omitted for context budget") == 1
    assert "branch instructions" in prompt and "answer 0" not in prompt
    assert prompt.index("question 249") < prompt.index("answer 249") < prompt.index("pending")


def test_cli_argument_bytes_limit_prose_even_when_tokens_fit() -> None:
    prose = "short words " * 12_000
    budget_text(prose)
    messages: list[Message] = [
        {"role": "system", "content": "rules"},
        {"role": "user", "content": prose},
        {"role": "user", "content": "recent"},
        {"role": "assistant", "content": "answer"},
        {"role": "user", "content": "pending"},
    ]
    prompt = cli_prompt("kimi", messages, live=False)
    check_prompt_argument("kimi", prompt)
    assert "omitted for context budget" in prompt and "system: rules" in prompt
    assert prompt.endswith("user: recent\nassistant: answer\nuser: pending")
    assert cli_prompt("kimi", messages, live=True) == "pending"


@pytest.mark.parametrize("codex", [True, False])
def test_native_blocks_retain_pending_media_and_reference_large_file(codex: bool) -> None:
    image = {"type": "input_image", "image_url": "data:image/png;base64,QUJD"}
    file = {"type": "input_file", "filename": "notes.txt", "file_data": LARGE}
    pending = {"type": "input_text", "text": "pending"}
    messages: list[Message] = [
        {"role": "user", "content": [file], "id": "historic"},
        {"role": "user", "content": [image, pending]},
    ]
    original = deepcopy(messages)
    if codex:
        blocks = _prompt_for_turn(messages, is_new_thread=True)
        assert isinstance(blocks, list)
        wire = _to_codex_input_items(blocks)
        text = "\n".join(item["text"] for item in wire if item["type"] == "text")
        assert text.endswith(END.strip())
    else:
        blocks = _build_pi_prompt(messages, is_first_turn=True)
        assert isinstance(blocks, list)
        text, images = _split_pi_prompt(blocks)
        assert len(images) == 1 and text.endswith("pending")
    assert messages == original
    assert blocks.count(image) == blocks.count(pending) == 1
    assert "notes.txt" in text and "around_item_id=historic" in text
    assert LARGE not in text and image["image_url"] not in text
    budget_text(text)
    messages.reverse()
    with pytest.raises(ReplayBudgetExceeded):
        if codex:
            _prompt_for_turn(messages, is_new_thread=True)
        else:
            _build_pi_prompt(messages, is_first_turn=True)
    assert messages[-1]["content"] == [file]


@pytest.mark.parametrize("codex", [True, False])
def test_charge_decoded_prose_and_preserve_file_block(codex: bool) -> None:
    encoded = b64encode(b"short words " * 8000).decode()
    file = {"type": "input_file", "file_data": "data:text/plain;base64," + encoded}
    messages: list[Message] = [
        {"role": "assistant", "content": "recent"},
        {"role": "user", "content": [file]},
    ]
    blocks = (
        _prompt_for_turn(messages, is_new_thread=True)
        if codex
        else _build_pi_prompt(messages, is_first_turn=True)
    )
    assert isinstance(blocks, list) and blocks.count(file) == 1
