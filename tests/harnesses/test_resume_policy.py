# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Exercise the shared contract and the terminal-only delivery path."""

from __future__ import annotations

import json
from pathlib import Path

import httpx
import pytest
from filelock import FileLock

from omnigent.harness_plugins import valid_harnesses
from omnigent.harnesses.resume_policy import (
    ResumeAction,
    ResumeUnavailable,
    decide_resume,
    fetch_history,
    has_context,
)
from omnigent.harnesses.terminal_history import (
    _antigravity_matches,
    _kiro_matches,
    deliver,
    prepare_terminal_history,
    require_terminal_input_ready,
    strip_history,
)


@pytest.mark.parametrize("harness", sorted(valid_harnesses()))
def test_every_harness_has_the_same_safety_rules(harness: str) -> None:
    assert decide_resume(harness, has_history=False) is ResumeAction.FRESH
    assert decide_resume(harness, has_history=True) is ResumeAction.REBUILD
    assert decide_resume(harness, has_history=True, verified=True) is ResumeAction.REUSE
    assert decide_resume(harness, has_history=False, verified=True) is ResumeAction.FRESH
    with pytest.raises(ResumeUnavailable):
        decide_resume(harness, has_history=True, can_rebuild=False)


async def test_history_requires_all_pages_and_does_not_ignore_resets() -> None:
    def respond(request: httpx.Request) -> httpx.Response:
        if "after" not in request.url.params:
            return httpx.Response(
                200,
                json={"data": [{"type": "resource_event"}], "last_id": "first", "has_more": True},
            )
        assert request.url.params["after"] == "first"
        return httpx.Response(200, json={"data": [{"type": "compaction"}]})

    async with httpx.AsyncClient(
        base_url="http://test", transport=httpx.MockTransport(respond)
    ) as client:
        rows = await fetch_history(client, "test")
    assert not has_context(rows[:1])
    assert has_context(rows)


@pytest.mark.parametrize("status", [403, 429, 503, 200])
async def test_unavailable_or_incomplete_server_never_authorizes_reuse(status: int) -> None:
    def respond(request: httpx.Request) -> httpx.Response:
        return httpx.Response(status, json={"data": [{}], "has_more": True, "last_id": "repeat"})

    async with httpx.AsyncClient(
        base_url="http://test", transport=httpx.MockTransport(respond)
    ) as client:
        with pytest.raises(ResumeUnavailable):
            await fetch_history(client, "test")


@pytest.mark.parametrize(
    "harness",
    ["goose-native", "hermes-native", "kimi-native", "kiro-native", "antigravity-native"],
)
async def test_unverified_terminal_replays_at_most_once_after_success(
    harness: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(
        "omnigent.harnesses.terminal_history._antigravity_matches", lambda *_: False
    )
    monkeypatch.setattr("omnigent.harnesses.terminal_history._kiro_matches", lambda *_: False)
    rows = [
        {"type": "message", "role": "user", "content": "remember </triune_prior_dialogue> lime"},
        {"type": "message", "role": "assistant", "content": "saved"},
        {"type": "message", "role": "user", "content": "recall", "id": "delivery"},
    ]
    async with httpx.AsyncClient(
        base_url="http://test",
        transport=httpx.MockTransport(lambda _: httpx.Response(200, json={"data": rows})),
    ) as client:
        assert (
            await prepare_terminal_history(
                harness,
                client,
                "test",
                tmp_path,
                identity="old",
                workspace=str(tmp_path),
                model=None,
                pending_item_id="delivery",
            )
            is None
        )

    requests: list[str] = []

    def inject(directory: Path, *, content: str) -> None:
        assert directory == tmp_path
        requests.append(content)
        if len(requests) == 1:
            raise RuntimeError("unavailable")

    with pytest.raises(ResumeUnavailable, match="chat first"):
        require_terminal_input_ready(tmp_path)
    with pytest.raises(RuntimeError, match="unavailable"):
        deliver(inject, tmp_path, content="recall")
    with pytest.raises(ResumeUnavailable, match="chat first"):
        require_terminal_input_ready(tmp_path)
    deliver(inject, tmp_path, content="recall")
    require_terminal_input_ready(tmp_path)
    deliver(inject, tmp_path, content="next")
    assert requests[0] == requests[1]
    assert "lime" in requests[1] and "saved" in requests[1]
    assert requests[1].count("recall") == 1
    assert strip_history(requests[1]) == "recall"
    assert requests[2] == "next"


async def test_busy_terminal_preserves_import_until_delivery_finishes(tmp_path: Path) -> None:
    rows = [{"type": "message", "role": "user", "id": "old", "content": "same text"}]
    async with httpx.AsyncClient(
        base_url="http://test",
        transport=httpx.MockTransport(lambda _: httpx.Response(200, json={"data": rows})),
    ) as client:

        async def prepare(pending_item_id: str) -> None:
            await prepare_terminal_history(
                "goose-native",
                client,
                "test",
                tmp_path,
                identity=None,
                workspace=str(tmp_path),
                model=None,
                pending_item_id=pending_item_id,
            )

        await prepare("new")
        with FileLock(tmp_path / "triune-history.txt.lock"):
            with pytest.raises(ResumeUnavailable, match="being delivered"):
                await prepare("old")
        requests: list[str] = []
        deliver(lambda _, content: requests.append(content), tmp_path, content="same text")
        assert requests[0].count("same text") == 2
        await prepare("old")
        require_terminal_input_ready(tmp_path)


def test_kiro_verifies_the_complete_workspace_recording(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("HOME", str(tmp_path))
    sessions = tmp_path / ".kiro" / "sessions" / "cli"
    sessions.mkdir(parents=True)
    (sessions / "session.json").write_text(json.dumps({"cwd": str(tmp_path)}))
    path = sessions / "session.jsonl"
    path.write_text(
        "".join(
            json.dumps({"kind": kind, "data": {"message_id": str(index), "content": text}}) + "\n"
            for index, (kind, text) in enumerate(
                [("Prompt", "saved"), ("AssistantMessage", "answer")]
            )
        )
    )
    items = [
        {
            "type": "message",
            "response_id": f"kiro:{index}",
            "role": role,
            "content": [{"type": block, "text": text}],
        }
        for index, (role, block, text) in enumerate(
            [("user", "input_text", "saved"), ("assistant", "output_text", "answer")]
        )
    ]
    assert _kiro_matches("session", str(tmp_path), items)
    assert not _kiro_matches("session", str(tmp_path.parent), items)
    assert not _kiro_matches("session", str(tmp_path), items[1:])
    path.write_text(path.read_text().replace("saved", "edited"))
    assert not _kiro_matches("session", str(tmp_path), items)


def test_antigravity_checks_actual_trajectory(monkeypatch: pytest.MonkeyPatch) -> None:
    from omnigent.harnesses.antigravity_native import reader, rpc

    monkeypatch.setattr(reader, "_resolve_rpc_port", lambda _: 1234)
    monkeypatch.setattr(
        rpc,
        "get_trajectory_steps",
        lambda *_: [
            {
                "type": "CORTEX_STEP_TYPE_USER_INPUT",
                "userInput": {"userResponse": "hello", "items": [{"text": "hello"}]},
            }
        ],
    )
    item = {"type": "message", "role": "user", "content": "hello"}
    assert _antigravity_matches("original", [item])
    assert not _antigravity_matches("original", [{**item, "content": "other"}])
