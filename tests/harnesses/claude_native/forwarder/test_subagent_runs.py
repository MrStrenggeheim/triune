# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""A Claude sub-agent counts as working until evidence shows that it stopped."""

from __future__ import annotations

import json
import subprocess
import time
import uuid
from collections.abc import Iterator
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import httpx
import pytest

import omnigent.harnesses.claude_native.forwarder as forwarder
from tests.harnesses.claude_native.forwarder._support import _seed_subagent_on_disk

_SESSION = "0c7be5a4-5f0e-4a51-9a55-0f4a3b0a6c11"
_LIMIT = "You've hit your limit · resets 8pm (UTC)"


class _Claude:
    """A stand-in Claude process with its entry in Claude's session registry."""

    def __init__(self, config: Path, session: str, *, started_s_ago: float) -> None:
        self.process = subprocess.Popen(["sleep", "600"])
        stat = Path(f"/proc/{self.process.pid}/stat").read_text(encoding="utf-8")
        self.record = config / "sessions" / f"{self.process.pid}.json"
        self.record.parent.mkdir(parents=True, exist_ok=True)
        self._payload = {
            "pid": self.process.pid,
            "procStart": stat.rsplit(")", 1)[-1].split()[19],
            "startedAt": int((time.time() - started_s_ago) * 1000),
        }
        self.open_session(session)

    def open_session(self, session: str) -> None:
        self.record.write_text(json.dumps({**self._payload, "sessionId": session}))

    def kill(self) -> None:
        self.process.kill()
        self.process.wait()

    def exit(self) -> None:
        """A clean exit also removes the registry entry."""
        self.kill()
        self.record.unlink(missing_ok=True)


class _Chat:
    """One Claude chat on disk, forwarded to a server that only records events."""

    def __init__(self, root: Path) -> None:
        self.config = root / "claude"
        self.project = self.config / "projects" / "work"
        self.project.mkdir(parents=True)
        self.bridge_dir = root / "bridge"
        self.transcript = self.project / f"{_SESSION}.jsonl"
        self.transcript.touch()
        self.state = forwarder.SubagentForwardState(subagents={})
        self.events: list[tuple[str, dict[str, Any]]] = []
        self.processes: list[_Claude] = []
        self.status_code = 202
        self.capability = forwarder._SubagentStatusCapability()

    def claude(self, *, started_s_ago: float = 3600, session: str = _SESSION) -> _Claude:
        process = _Claude(self.config, session, started_s_ago=started_s_ago)
        self.processes.append(process)
        return process

    def agent(self, name: str = "worker", *, parent_log: Path | None = None) -> Path:
        return _seed_subagent_on_disk(
            transcript_path=self.transcript,
            subagent_id=name,
            agent_type="general-purpose",
            description=f"{name} task",
            tool_use_id=f"toolu_{name}",
            spawn_transcript_path=parent_log,
        )

    async def tick(self, count: int = 1) -> None:
        def handler(request: httpx.Request) -> httpx.Response:
            session = request.url.path.split("/")[3]
            body = json.loads(request.content)
            for event in body if isinstance(body, list) else [body]:
                if event["type"] == "external_subagent_start":
                    child = f"conv_{event['data']['subagent_id']}"
                    return httpx.Response(202, json={"child_session_id": child})
                if event["type"] in {"external_session_status", "subagent.status"}:
                    if self.status_code >= 400:
                        return httpx.Response(self.status_code, json={})
                    self.events.append((session, event))
            items = [{"item_id": "item"}] * len(body) if isinstance(body, list) else {}
            return httpx.Response(202, json=items)

        async with httpx.AsyncClient(
            transport=httpx.MockTransport(handler), base_url="http://ap"
        ) as client:
            for _ in range(count):
                self.state = await forwarder._forward_available_subagents(
                    client=client,
                    parent_session_id="conv_parent",
                    bridge_dir=self.bridge_dir,
                    transcript_path=self.transcript,
                    state=self.state,
                    agent_name="claude-native-ui",
                    start_retry_tracker=forwarder._PostRetryTracker(),
                    item_retry_tracker=forwarder._PostRetryTracker(),
                    status_retry_tracker=forwarder._PostRetryTracker(base_delay_s=0.0),
                    status_capability=self.capability,
                )

    def restart_forwarder(self) -> None:
        self.state = forwarder._read_subagent_forward_state(self.bridge_dir)
        self.capability = forwarder._SubagentStatusCapability()

    def reported(self, name: str = "worker") -> list[str]:
        """The states posted for one agent, with an end's outcome instead of ``idle``."""
        return [
            (event["data"].get("run") or {}).get("outcome")
            or event["data"].get("status")
            or "idle"
            for session, event in self.events
            if session == f"conv_{name}"
        ]

    def run(self, index: int = -1, name: str = "worker") -> dict[str, Any]:
        return [e["data"]["run"] for session, e in self.events if session == f"conv_{name}"][index]


@pytest.fixture
def chat(tmp_path: Path) -> Iterator[_Chat]:
    chat = _Chat(tmp_path)
    yield chat
    for process in chat.processes:
        process.kill()


def _append(log: Path, *records: dict[str, Any], s_ago: float = 0) -> None:
    stamp = datetime.fromtimestamp(time.time() - s_ago, UTC).isoformat().replace("+00:00", "Z")
    with log.open("a", encoding="utf-8") as handle:
        for record in records:
            row = {"isSidechain": True, "uuid": uuid.uuid4().hex, "timestamp": stamp, **record}
            handle.write(json.dumps(row) + "\n")


def _prompt(text: str = "Run the suite", **fields: Any) -> dict[str, Any]:
    return {"type": "user", "message": {"role": "user", "content": text}, **fields}


def _resume(text: str = "Continue") -> dict[str, Any]:
    return _prompt(text, isMeta=True, origin={"kind": "coordinator"})


def _call(name: str = "Bash", call_id: str = "toolu_step") -> dict[str, Any]:
    block = {"type": "tool_use", "id": call_id, "name": name, "input": {"command": "pytest"}}
    return {
        "type": "assistant",
        "message": {"role": "assistant", "content": [block], "stop_reason": "tool_use"},
    }


def _result(call_id: str = "toolu_step", *, is_error: bool = False) -> dict[str, Any]:
    block = {"type": "tool_result", "tool_use_id": call_id, "content": "ok", "is_error": is_error}
    return {"type": "user", "message": {"role": "user", "content": [block]}}


def _answer(text: str = "All tests pass", *, stop_reason: str = "end_turn") -> dict[str, Any]:
    block = {"type": "text", "text": text}
    return {
        "type": "assistant",
        "message": {"role": "assistant", "content": [block], "stop_reason": stop_reason},
    }


def _limit() -> dict[str, Any]:
    return {
        **_answer(_LIMIT, stop_reason="stop_sequence"),
        "isApiErrorMessage": True,
        "error": "rate_limit",
    }


def _notice(
    status: str | None, summary: str = "finished", *, call_id: str | None = "toolu_worker"
) -> dict[str, Any]:
    text = "<task-notification>\n<task-id>worker</task-id>\n"
    text += f"<tool-use-id>{call_id}</tool-use-id>\n" if call_id else ""
    text += f"<status>{status}</status>\n" if status else ""
    text += f'<summary>Agent "worker task" {summary}</summary>\n'
    text += "<result><status>failed</status> was the text to find</result>\n</task-notification>"
    return {"type": "queue-operation", "operation": "enqueue", "content": text}


def _waits(**fields: Any) -> dict[str, Any]:
    return _notice("completed", "is waiting on its own background work", **fields)


def _stop_order(name: str = "worker") -> dict[str, Any]:
    result = {"task_id": name, "task_type": "local_agent", "message": "Successfully stopped task"}
    return {**_result("toolu_stop"), "toolUseResult": result}


def _wake() -> dict[str, Any]:
    return _prompt("Your command ended", isMeta=True, origin={"kind": "task-notification"})


@pytest.mark.parametrize(
    "records",
    [
        pytest.param([_prompt(), _call()], id="long-command"),
        pytest.param([_prompt()], id="long-first-model-response"),
        pytest.param([_prompt(), _call(), _result()], id="long-later-model-response"),
    ],
)
async def test_silent_agent_stays_working(chat: _Chat, records: list[dict[str, Any]]) -> None:
    """Commands and model responses write no log line for minutes."""
    chat.claude()
    _append(chat.agent(), *records, s_ago=900)

    await chat.tick(4)

    assert set(chat.reported()) == {"running"}


async def test_resumed_agent_is_a_new_run(chat: _Chat) -> None:
    chat.claude()
    log = chat.agent()
    _append(log, _prompt(), _call(), _result(), _answer(), s_ago=300)
    await chat.tick(2)
    assert chat.reported()[-1] == "completed"

    _append(log, _resume(), _call(), s_ago=200)
    await chat.tick(2)
    assert chat.reported()[-1] == "running"

    _append(log, _result(), _answer(), s_ago=100)
    await chat.tick(2)
    assert chat.reported() == ["completed", "running", "completed"]
    assert chat.run(0)["id"] != chat.run(1)["id"] == chat.run(2)["id"]


async def test_compacting_agent_stays_working(chat: _Chat) -> None:
    """A compaction is silent for minutes, and its summary can predate the current run."""
    chat.claude()
    log = chat.agent()
    _append(log, _prompt(), _call(), _result(), _answer(), s_ago=900)
    _append(chat.transcript, _notice("completed"), s_ago=900)
    await chat.tick(2)
    _append(log, _resume(), _call(), _result(), s_ago=600)
    await chat.tick(2)
    resumed = chat.run()["id"]
    chat.capability.open_runs_sent_at.clear()

    _append(log, {"type": "system", "subtype": "compact_boundary"}, s_ago=300)
    _append(log, _prompt("The conversation so far", isCompactSummary=True), s_ago=1200)
    await chat.tick(2)

    assert chat.reported() == ["completed", "running", "running"]
    assert chat.run()["id"] == resumed


async def test_agent_stopped_by_the_usage_limit_and_resumed(chat: _Chat) -> None:
    chat.claude()
    log = chat.agent()
    _append(log, _prompt(), _call(), _result(), s_ago=300)
    await chat.tick()
    _append(log, _limit(), s_ago=200)
    _append(chat.transcript, _notice("failed"), s_ago=200)
    await chat.tick()
    assert chat.reported() == ["running", "failed"]
    assert chat.run()["reason"] == _LIMIT
    assert chat.run()["report_call_id"] == "toolu_worker"

    _append(log, _resume("The limit was reset"), s_ago=100)
    await chat.tick(3)
    assert chat.reported() == ["running", "failed", "running"]

    # The second failure is a report of its own, so the first receipt cannot confirm it.
    _append(log, _limit(), s_ago=50)
    _append(chat.transcript, _notice("failed", call_id="toolu_message"), s_ago=50)
    await chat.tick()
    assert chat.reported()[-1] == "failed"
    assert chat.run()["report_call_id"] == "toolu_message"


async def test_failure_without_a_notice_waits_briefly_then_reports(chat: _Chat) -> None:
    """The parent's notice names the failed run, so give Claude a moment to write it."""
    chat.claude()
    _append(chat.agent("fresh"), _prompt(), _limit(), s_ago=4)
    _append(chat.agent("older"), _prompt(), _limit(), s_ago=60)
    await chat.tick()
    assert chat.reported("fresh") == []
    assert chat.reported("older") == ["failed"]
    assert "report_call_id" not in chat.run(name="older")


async def test_foreground_failure_was_received_as_the_tool_result(chat: _Chat) -> None:
    chat.claude()
    log = chat.agent()
    _append(log, _prompt(), _limit(), s_ago=60)
    _append(chat.transcript, _result("toolu_worker", is_error=True), s_ago=59)
    await chat.tick()
    assert chat.run()["report_received"] is True


@pytest.mark.parametrize("clean", [True, False], ids=["exit", "kill"])
async def test_agent_ends_with_its_claude_process(chat: _Chat, clean: bool) -> None:
    claude = chat.claude()
    _append(chat.agent(), _prompt(), _call(), s_ago=900)
    await chat.tick(2)
    assert set(chat.reported()) == {"running"}

    claude.exit() if clean else claude.kill()
    await chat.tick()
    assert chat.reported()[-1] == "cancelled"
    assert "Claude" in chat.run()["reason"]


async def test_parent_restart_ends_the_old_run_and_a_resume_opens_a_new_one(chat: _Chat) -> None:
    old = chat.claude(started_s_ago=3600)
    log = chat.agent()
    _append(log, _prompt(), _call(), s_ago=900)
    await chat.tick()
    old.exit()
    chat.claude(started_s_ago=300)
    chat.restart_forwarder()

    # Claude appends housekeeping after a restart; it is not work.
    _append(log, {"type": "attachment", "attachment": {"type": "queued_command"}}, s_ago=290)
    await chat.tick(2)
    assert chat.reported()[-1] == "cancelled"
    count = len(chat.events)
    await chat.tick(2)
    assert len(chat.events) == count

    _append(log, _resume(), s_ago=100)
    await chat.tick()
    assert chat.reported()[-1] == "running"


async def test_restarted_parent_is_noticed_without_an_earlier_observation(chat: _Chat) -> None:
    """The forwarder can first see an agent after its process was replaced."""
    chat.claude(started_s_ago=300)
    _append(chat.agent(), _prompt(), _call(), s_ago=900)
    await chat.tick()
    assert chat.reported()[-1] == "cancelled"


async def test_unknown_process_is_no_evidence_of_a_stop(chat: _Chat) -> None:
    _append(chat.agent(), _prompt(), _call(), s_ago=900)
    await chat.tick(3)
    assert set(chat.reported()) == {"running"}


async def test_forwarder_restart_reasserts_the_same_open_run(chat: _Chat) -> None:
    """The server may have lost the state while the runner was away."""
    chat.claude()
    log = chat.agent()
    _append(log, _prompt(), _call(), s_ago=900)
    await chat.tick()
    chat.restart_forwarder()
    await chat.tick()
    assert chat.reported() == ["running", "running"]
    assert chat.run(0) == chat.run(1)


async def test_open_run_is_reasserted_at_an_interval(chat: _Chat) -> None:
    chat.claude()
    _append(chat.agent(), _prompt(), _call(), s_ago=900)
    await chat.tick(3)
    assert chat.reported() == ["running"]
    chat.capability.open_runs_sent_at["conv_worker"] -= forwarder._SUBAGENT_RUN_REPEAT_S
    await chat.tick(3)
    assert chat.reported() == ["running", "running"]


async def test_failed_post_is_retried(chat: _Chat) -> None:
    chat.claude()
    _append(chat.agent(), _prompt(), _call(), _result(), _answer(), s_ago=900)
    chat.status_code = 503
    await chat.tick(2)
    assert chat.reported() == []
    chat.status_code = 202
    await chat.tick(2)
    assert chat.reported() == ["completed"]


async def test_stopped_by_the_parent_or_user(chat: _Chat) -> None:
    chat.claude()
    log = chat.agent()
    _append(log, _prompt(), _call(), s_ago=100)
    await chat.tick()
    interrupted = {"type": "text", "text": "[Request interrupted by user for tool use]"}
    _append(
        log,
        _result(is_error=True),
        {"type": "user", "message": {"role": "user", "content": [interrupted]}},
        s_ago=50,
    )
    await chat.tick()
    assert chat.reported() == ["running", "cancelled"]


async def test_agent_waiting_for_its_own_command_stays_working(chat: _Chat) -> None:
    """Claude moves a long command to the background and wakes the agent when it ends."""
    chat.claude()
    log = chat.agent()
    _append(log, _prompt(), _call(), _result(), _answer("Waiting for the suite"), s_ago=600)
    _append(chat.transcript, _waits(), s_ago=600)
    await chat.tick(3)
    chat.restart_forwarder()
    await chat.tick(2)
    assert set(chat.reported()) == {"running"}

    _append(log, _wake(), _call(), s_ago=300)
    await chat.tick(2)
    assert set(chat.reported()) == {"running"}

    _append(log, _result(), _answer(), s_ago=60)
    _append(chat.transcript, _notice("completed", call_id=None), s_ago=60)
    await chat.tick(2)
    assert chat.reported()[-1] == "completed"
    assert chat.reported().count("completed") == 1
    assert chat.run(0)["id"] == chat.run()["id"]


@pytest.mark.parametrize("ending", ["order", "notice", "terminal", "process"])
async def test_waiting_agent_that_is_stopped(chat: _Chat, ending: str) -> None:
    """Nothing in the agent's own log tells that it will never be woken."""
    claude = chat.claude()
    log = chat.agent()
    _append(log, _prompt(), _call(), _result(), _answer("Waiting for the suite"), s_ago=600)
    _append(chat.transcript, _waits(), s_ago=600)
    await chat.tick(2)
    assert set(chat.reported()) == {"running"}

    if ending == "order":
        _append(chat.transcript, _stop_order(), s_ago=60)
    elif ending == "notice":
        _append(chat.transcript, _notice("killed", "was stopped by Claude"), s_ago=60)
    elif ending == "terminal":
        meta = log.with_suffix(".meta.json")
        meta.write_text(json.dumps({**json.loads(meta.read_text()), "stoppedByUser": True}))
    else:
        claude.exit()
    await chat.tick()
    assert chat.reported()[-1] == "cancelled"


@pytest.mark.parametrize(
    ("notice", "outcome", "reason"),
    [
        pytest.param(
            _notice("completed", "stopped at its 40-turn limit (partial result; continue it)"),
            "cancelled",
            "Stopped at its 40-turn limit.",
            id="turn-limit",
        ),
        pytest.param(
            _notice("failed", "failed: out of memory"), "failed", "out of memory", id="crash"
        ),
        pytest.param(_notice("killed", "was stopped by Claude"), "cancelled", None, id="stopped"),
        pytest.param(
            _notice("stopped", "didn't finish before the previous session ended", call_id=None),
            "cancelled",
            "Claude was closed or restarted while this agent was working.",
            id="restart",
        ),
    ],
)
async def test_end_missing_from_the_agents_log(
    chat: _Chat, notice: dict[str, Any], outcome: str, reason: str | None
) -> None:
    chat.claude()
    log = chat.agent()
    _append(log, _prompt(), _call(), _result(), s_ago=300)
    await chat.tick()
    _append(chat.transcript, notice, s_ago=200)
    await chat.tick(2)
    assert chat.reported() == ["running", outcome]
    assert chat.run().get("reason") == reason

    _append(log, _resume(), _call(), s_ago=100)
    await chat.tick()
    assert chat.reported()[-1] == "running"
    assert chat.run(0)["id"] != chat.run()["id"]


async def test_notice_about_an_earlier_run_ends_nothing(chat: _Chat) -> None:
    """A busy chat reads a notice long after Claude wrote it."""
    chat.claude()
    log = chat.agent()
    _append(log, _prompt(), _answer(), _resume(), _call(), s_ago=300)
    text = _notice("completed")["content"]
    _append(chat.transcript, _prompt(text, origin={"kind": "task-notification"}), s_ago=100)
    _append(chat.transcript, {**_notice("completed"), "operation": "remove"}, s_ago=100)
    _append(chat.transcript, _notice(None, "was resumed by the user", call_id=None), s_ago=100)
    await chat.tick(2)
    assert set(chat.reported()) == {"running"}


async def test_agent_waiting_for_its_own_agent_stays_working(chat: _Chat) -> None:
    """Claude announces nothing about an agent while agents it started still work."""
    chat.claude()
    outer = chat.agent("outer")
    inner = chat.agent("inner", parent_log=outer)
    _append(outer, _prompt(), _answer("Waiting for the inner agent"), s_ago=300)
    _append(inner, _prompt(), _call(), s_ago=300)
    await chat.tick(3)
    assert set(chat.reported("inner")) == set(chat.reported("outer")) == {"running"}

    _append(inner, _result(), _answer(), s_ago=60)
    await chat.tick()
    assert chat.reported("inner")[-1] == "completed"
    _append(outer, _wake(), _answer(), s_ago=59)
    await chat.tick(2)
    assert chat.reported("outer")[-1] == "completed"
    assert chat.reported("outer").count("completed") == 1


async def test_handback_ends_the_run_despite_later_results(chat: _Chat) -> None:
    chat.claude()
    log = chat.agent()
    _append(log, _prompt(), _call(), _call("SubagentHandback", "toolu_report"), s_ago=100)
    await chat.tick()
    assert chat.reported() == ["running"]
    _append(log, _result("toolu_report"), _result(), s_ago=50)
    await chat.tick(2)
    assert chat.reported() == ["running", "completed"]


async def test_rejected_handback_keeps_the_run_open(chat: _Chat) -> None:
    chat.claude()
    log = chat.agent()
    _append(log, _prompt(), _call("SubagentHandback", "toolu_report"), s_ago=100)
    _append(log, _result("toolu_report", is_error=True), s_ago=90)
    await chat.tick(2)
    assert set(chat.reported()) == {"running"}


async def test_answer_followed_by_a_reminder_does_not_flicker(chat: _Chat) -> None:
    """Claude can send a finished agent straight back to work."""
    chat.claude()
    log = chat.agent()
    _append(log, _prompt(), _call(), _result(), s_ago=60)
    await chat.tick()
    _append(log, _answer())
    await chat.tick(2)
    assert chat.reported() == ["running"]
    _append(log, _prompt("Report your result", isMeta=True))
    await chat.tick(2)
    assert set(chat.reported()) == {"running"}


async def test_agents_are_judged_independently(chat: _Chat) -> None:
    chat.claude()
    for name, records in {
        "busy": [_prompt(), _call()],
        "done": [_prompt(), _answer()],
        "limited": [_prompt(), _limit()],
        "resumed": [_prompt(), _limit(), _resume()],
    }.items():
        _append(chat.agent(name), *records, s_ago=600)
    await chat.tick(3)
    assert {name: chat.reported(name)[-1] for name in ("busy", "done", "limited", "resumed")} == {
        "busy": "running",
        "done": "completed",
        "limited": "failed",
        "resumed": "running",
    }


async def test_half_written_line_is_read_once_complete(chat: _Chat) -> None:
    chat.claude()
    log = chat.agent()
    _append(log, _prompt(), _call(), s_ago=60)
    await chat.tick()
    row = json.dumps({"uuid": "last", "timestamp": "2026-01-01T00:00:00Z", **_answer()})
    with log.open("a", encoding="utf-8") as handle:
        handle.write(row[:40])
    await chat.tick()
    assert chat.reported() == ["running"]
    with log.open("a", encoding="utf-8") as handle:
        handle.write(row[40:] + "\n")
    await chat.tick()
    assert chat.reported() == ["running", "completed"]


async def test_checkpoint_from_an_older_release_is_read_from_the_log(chat: _Chat) -> None:
    """An older checkpoint only knows that the log was quiet."""
    chat.claude()
    log = chat.agent()
    _append(log, _prompt(), _limit(), _resume(), _call(), s_ago=600)
    old = forwarder.SubagentEntry(
        subagent_id="worker",
        child_conversation_id="conv_worker",
        byte_offset=log.stat().st_size,
        last_status="idle",
    )
    forwarder._write_subagent_forward_state(
        chat.bridge_dir, forwarder.SubagentForwardState(subagents={"worker": old})
    )
    path = chat.bridge_dir / forwarder._SUBAGENT_STATE_FILE
    saved = json.loads(path.read_text())
    saved["subagents"]["worker"].pop("run", None)
    path.write_text(json.dumps(saved))
    chat.restart_forwarder()
    await chat.tick()
    assert chat.reported() == ["running"]


async def test_agent_outlives_a_cleared_chat(chat: _Chat) -> None:
    """``/clear`` keeps the process; Claude continues the agent's log in the next session."""
    claude = chat.claude()
    log = chat.agent()
    _append(chat.agent("done"), _prompt(), _answer(), s_ago=900)
    _append(log, _prompt(), _call(), s_ago=900)
    await chat.tick()

    following = "5f3f4f0e-8f55-4a0c-8a0d-3e0a5f1d2c44"
    claude.open_session(following)
    chat.transcript = chat.project / f"{following}.jsonl"
    chat.transcript.touch()
    chat.state = await forwarder._keep_open_subagents(chat.bridge_dir)
    chat.capability.open_runs_sent_at.clear()
    assert list(chat.state.subagents) == ["worker"]
    await chat.tick()
    assert chat.reported() == ["running", "running"]

    continued = chat.project / following / "subagents" / log.name
    continued.parent.mkdir(parents=True)
    _append(continued, _result(), _answer(), s_ago=60)
    await chat.tick()
    assert chat.reported() == ["running", "running", "completed"]
    assert chat.run(0)["id"] == chat.run()["id"]
