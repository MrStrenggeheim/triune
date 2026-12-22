# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Verify history delivery across the headless harness registry."""

import json
from copy import deepcopy
from unittest.mock import AsyncMock, Mock

import pytest

from omnigent.acp_cli_harnesses import ACP_CLI_HARNESSES
from omnigent.harness_plugins import harness_modules, native_harnesses, valid_harnesses
from omnigent.harnesses.resume_policy import ResumeUnavailable
from omnigent.inner.acp_executor import AcpAgentConfig, AcpExecutor
from omnigent.inner.claude_sdk_executor import ClaudeSDKExecutor
from omnigent.inner.codex_executor import _prompt_for_turn
from omnigent.inner.copilot_executor import _build_copilot_prompt
from omnigent.inner.cursor_executor import _build_cursor_prompt
from omnigent.inner.executor import Message
from omnigent.inner.pi_executor import _build_pi_prompt
from omnigent.inner.resume import check_prompt_argument, cli_prompt


@pytest.mark.parametrize("harness", ["acp", *ACP_CLI_HARNESSES])
@pytest.mark.asyncio
async def test_acp_restart_and_live_followup(harness: str) -> None:
    assert harness_modules()[harness] == "omnigent.inner.acp_harness"
    executor = AcpExecutor(AcpAgentConfig(command=harness, omnigent_mcp=False))
    executor._proc = Mock(returncode=None)
    executor._ensure_initialized = AsyncMock()
    executor._ensure_session = AsyncMock(return_value="s1")
    executor._apply_model_override = AsyncMock()
    prompts = []

    async def send(prompt: dict) -> None:
        prompts.append(json.dumps(prompt["params"]["prompt"]))
        executor._pending[prompt["id"]].set_result({"result": {"stopReason": "end_turn"}})

    executor._send = AsyncMock(side_effect=send)
    messages = [
        {"role": "assistant", "content": "inherited"},
        {"role": "user", "content": "check"},
    ]
    for _ in range(2):
        _events = [event async for event in executor.run_turn(messages, [], "")]
        messages.extend(
            [{"role": "assistant", "content": "answer"}, {"role": "user", "content": "next"}]
        )
    assert prompts[0].count("inherited") == prompts[0].count("check") == 1
    assert "inherited" not in prompts[1] and prompts[1].count("next") == 1


@pytest.mark.parametrize("harness", ["claude-sdk", "codex", "pi", "cursor", "copilot"])
def test_headless_single_user_with_inherited_context(harness: str) -> None:
    messages: list[Message] = [
        {"role": "assistant", "content": "inherited"},
        {"role": "user", "content": "check"},
    ]

    def prompt(live: bool) -> object:
        if harness == "claude-sdk":
            return ClaudeSDKExecutor._build_prompt(messages, resume_session=live)
        if harness == "codex":
            return _prompt_for_turn(messages, is_new_thread=not live)
        if harness == "pi":
            return _build_pi_prompt(messages, is_first_turn=not live)
        if harness == "cursor":
            return _build_cursor_prompt(messages, is_first_turn=not live, system_prompt="")
        return _build_copilot_prompt(messages, is_first_turn=not live)

    cold = str(prompt(False))
    assert cold.count("inherited") == cold.count("check") == 1
    assert prompt(True) == "check"


@pytest.mark.parametrize("harness", ["hermes", "kimi"])
def test_cli_resume_rejects_unrepresentable_input(harness: str) -> None:
    with pytest.raises(ResumeUnavailable, match="text only"):
        cli_prompt(
            harness,
            [
                {"role": "user", "content": [{"type": "input_image", "image_url": "file.png"}]},
                {"role": "user", "content": "describe"},
            ],
            live=False,
        )
    with pytest.raises(ResumeUnavailable, match="command argument"):
        check_prompt_argument(harness, "z" * 131072)


def test_configured_acp_command_cannot_override_the_history() -> None:
    with pytest.raises(ResumeUnavailable, match="resume flag"):
        AcpExecutor(AcpAgentConfig(command="agent --resume=unrelated"))


def test_rebuilt_pi_prompt_carries_images_once() -> None:
    image = {"type": "input_image", "image_url": "data:image/png;base64,AAAA"}
    prompt = _build_pi_prompt(
        [
            {"role": "assistant", "content": "earlier"},
            {"role": "user", "content": [image, {"type": "input_text", "text": "describe"}]},
        ],
        is_first_turn=True,
    )
    assert isinstance(prompt, list)
    assert prompt.count(image) == 1
    assert [part.get("text") for part in prompt].count("describe") == 1


@pytest.mark.parametrize(
    "adapter", ["open_responses_sdk", "openai_agents_sdk_executor", "claude_sdk_executor"]
)
@pytest.mark.parametrize("with_notice", [False, True])
def test_cold_budget_preserves_active_turn_through_tool_output(
    adapter: str, with_notice: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    from omnigent.harnesses.replay_budget import ReplayBudgetExceeded
    from omnigent.inner.open_responses_sdk import OpenResponsesExecutor
    from omnigent.inner.openai_agents_sdk_executor import (
        OpenAIAgentsSDKExecutor,
        _AgentsSessionState,
    )

    monkeypatch.setattr(f"omnigent.inner.{adapter}.get_model_context_window", lambda _: 1000)

    def build(messages: list[Message]) -> str:
        if adapter == "open_responses_sdk":
            executor = OpenResponsesExecutor(client=Mock())
            state = executor._get_or_create_session_state("test")
            return json.dumps(executor._build_delta_input(state, messages, model="test"))
        if adapter == "openai_agents_sdk_executor":
            agents = OpenAIAgentsSDKExecutor(client=Mock())
            return json.dumps(
                agents._build_input_for_turn(
                    _AgentsSessionState(sdk_session=Mock()),
                    messages,
                    allow_resume_without_new_input=False,
                    model="test",
                )
            )
        return str(ClaudeSDKExecutor._build_prompt(messages, resume_session=False, model="test"))

    messages: list[Message] = [
        {"role": "user", "content": "first"},
        {"role": "assistant", "content": "X" * 3000},
        {"role": "user", "content": "pending" * 30},
        {
            "role": "tool_call",
            "content": {"tool": "read", "args": {"file": "file_marker"}},
            "metadata": {"call_id": "read_1"},
        },
        {"role": "tool_result", "content": "result" * 30, "metadata": {"call_id": "read_1"}},
    ]
    if with_notice:
        messages.append({"role": "user", "content": "notice", "metadata": {"framework": True}})
    replay = build(messages)
    assert "X" * 3000 not in replay
    for marker in ["pending" * 30, "file_marker", "result" * 30]:
        assert replay.count(marker) == 1
    if with_notice:
        assert replay.count("notice") == 1
    for index in range(2, len(messages)):
        oversized = deepcopy(messages)
        if index == 3:
            oversized[index]["content"]["args"]["file"] = "Z" * 2000
        else:
            oversized[index]["content"] = "Z" * 2000
        original = deepcopy(oversized)
        with pytest.raises(ReplayBudgetExceeded):
            build(oversized)
        assert oversized == original


def test_headless_resume_inventory() -> None:
    assert valid_harnesses() - native_harnesses() == {
        "acp",
        "antigravity",
        "claude-sdk",
        "codex",
        "copilot",
        "cursor",
        "deepseek-harness",
        "goose",
        "grok",
        "hermes",
        "jcode",
        "kimi",
        "open-responses",
        "openai-agents",
        "pi",
        "qwen",
    }
