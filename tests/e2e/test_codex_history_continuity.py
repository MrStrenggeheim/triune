# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Exercise cold history reduction at the installed Codex provider boundary."""

from __future__ import annotations

import json
import re
import shutil
from pathlib import Path
from typing import Any

import pytest

from tests.e2e._codex_loopback_resume import run_cold_resume_turn, write_cold_resume_rollout
from tests.e2e._harness_probes import cli_unavailable_reason

_THREAD_ID = "019e96aa-0be2-7343-8d3b-6f914d60936d"
_SESSION_ID = "conv_history_continuity"
_PROMPT = "continue-pending-407"
_PAIRS = 800


def _message(turn: str, role: str, text: str) -> dict[str, Any]:
    block = "input_text" if role == "user" else "output_text"
    return {
        "id": f"msg_{turn}_{role}",
        "type": "message",
        "response_id": f"codex_{turn}",
        "role": role,
        "content": [{"type": block, "text": text}],
    }


def _history(case: str) -> list[dict[str, Any]]:
    items = [_message("initial", "user", "decision-513")]
    reply = _message("initial", "assistant", "acknowledged-513")
    if case == "files":
        # The items endpoint is the only permitted request. Even fetching these is a bug.
        reply["content"].extend(
            {
                "type": "output_file",
                "file_id": f"display_513_{i}",
                "filename": f"report_513_{i}.pdf",
            }
            for i in range(26)
        )
    elif case == "dialogue":
        reply["content"][0]["text"] += " historical discussion" * 25_000
    elif case == "tools":
        for i in range(_PAIRS):
            common = {"response_id": "codex_initial", "call_id": f"call_{i}"}
            items.extend(
                [
                    {
                        **common,
                        "type": "function_call",
                        "id": f"fc_{i}",
                        "name": "lookup",
                        "arguments": "{}",
                    },
                    {
                        **common,
                        "type": "function_call_output",
                        "id": f"fco_{i}",
                        "output": f"ok-{i}",
                    },
                ]
            )
    items.append(reply)
    for turn in ("recent", "latest"):
        items.append(_message(turn, "user", f"question-{turn}"))
        items.append(_message(turn, "assistant", f"answer-{turn}"))
    return items


@pytest.mark.posix_only
@pytest.mark.timeout(300)
@pytest.mark.parametrize("case", ["files", "dialogue", "tools"])
async def test_cold_history_continuity(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, case: str
) -> None:
    reason = cli_unavailable_reason("codex")
    if reason is not None:
        pytest.skip(reason)
    codex = shutil.which("codex")
    assert codex is not None
    for name in ("source", "codex", "workspace", "bridge", "home"):
        (tmp_path / name).mkdir()
    monkeypatch.setenv("CODEX_HOME", str(tmp_path / "source"))
    codex_home = tmp_path / "codex"
    (codex_home / "config.toml").write_text("model_context_window = 32000\n")
    items = _history(case)
    await write_cold_resume_rollout(
        items,
        session_id=_SESSION_ID,
        thread_id=_THREAD_ID,
        codex_home=codex_home,
        workspace=tmp_path / "workspace",
        codex_path=codex,
    )
    turn = await run_cold_resume_turn(
        codex_path=codex,
        codex_home=codex_home,
        bridge_dir=tmp_path / "bridge",
        workspace=tmp_path / "workspace",
        child_home=tmp_path / "home",
        thread_id=_THREAD_ID,
        session_id=_SESSION_ID,
        prompt=_PROMPT,
    )
    assert turn.terminal_event["method"] == "turn/completed"
    assert len(turn.provider_requests) == 1
    records = turn.model_input()
    payload = json.dumps(records)
    assert payload.count(_PROMPT) == 1
    messages = [
        (record["role"], block["text"])
        for record in records
        if record["type"] == "message"
        for block in record["content"]
        if "text" in block
    ]
    expected = [(row["role"], row["content"][0]["text"]) for row in items[-4:]]
    expected.append(("user", _PROMPT))
    assert [pair for pair in messages if pair in expected] == expected

    references = set(re.findall(r"around_item_id=([\w.:-]+)", payload))
    if case == "files":
        assert not references
        assert ("user", "decision-513") in messages
        assert ("assistant", "acknowledged-513") in messages
        assert "display_513_" not in payload and "report_513_" not in payload
        return

    assert references
    if case == "dialogue":
        assert references <= {row["id"] for row in items[:2]}
        assert payload.count("historical discussion") < 25_000
    else:
        calls = [row["call_id"] for row in records if row["type"] == "function_call"]
        outputs = [
            (row["call_id"], row["output"])
            for row in records
            if row["type"] == "function_call_output"
        ]
        assert 0 < len(calls) < _PAIRS
        retained = range(_PAIRS - len(calls), _PAIRS)
        assert calls == [f"call_{i}" for i in retained]
        assert outputs == [(f"call_{i}", f"ok-{i}") for i in retained]
        assert references <= {row["id"] for row in items[1 : 1 + 2 * retained.start]}
