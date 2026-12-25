# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Tell from Claude Code's own files whether a sub-agent works or how it stopped.

A *run* lasts from the prompt that starts an agent to its end, and a message to a stopped agent
starts another run. Most ends are in the agent's own log. The others are in Claude's notices to the
chat, or follow from the end of the Claude process. An agent that answered still works while Claude
keeps it for background work it started. A quiet log is no evidence: commands and model responses
can take minutes without writing a line.
"""

from __future__ import annotations

import contextlib
import json
import os
import re
from collections.abc import Iterator, Mapping
from dataclasses import asdict, dataclass, field, replace
from datetime import datetime
from pathlib import Path
from typing import Any, Literal

from omnigent.harnesses.claude_native.status_file import SessionProcess, live_session_processes
from omnigent.inner.hook_scripts.subagent_router import AGENT_TOOL_NAMES

RunOutcome = Literal["completed", "failed", "cancelled"]
_OUTCOMES = frozenset({"completed", "failed", "cancelled"})

HOST_ENDED_REASON = "Claude was closed or restarted while this agent was working."

# The tool an agent calls to deliver its report; its accepted result ends the run.
_HANDBACK_TOOL = "SubagentHandback"
_INTERRUPTION_PREFIX = "[Request interrupted by user"
# These end a response without ending the agent's work.
_CONTINUING_STOP_REASONS = frozenset({None, "tool_use", "pause_turn"})

_ANNOUNCED_OUTCOMES: dict[str, RunOutcome] = {
    "completed": "completed",
    "failed": "failed",
    "killed": "cancelled",
    "stopped": "cancelled",
}
_WAITING_SUMMARY = "is waiting on its own background work"
_TURN_LIMIT_RE = re.compile(r"stopped at its (\d+)-turn limit")
_SPAWN_CALL_RE = re.compile(rb'"name":\s*"(?:%s)"' % "|".join(sorted(AGENT_TOOL_NAMES)).encode())
_RESULT_ID_RE = re.compile(rb'"tool_use_id":\s*"([^"]+)"')


@dataclass(frozen=True)
class SubagentRun:
    """The newest run in one agent's log and the position up to which the log was judged.

    :param run_id: ``uuid`` of the record that started the run, or ``None`` before the first one.
    :param evidence_at: Unix time of the newest record that decided the state.
    :param outcome: How the run ended, or ``None`` while it is open.
    :param reason: Why it failed or was stopped, when the evidence says so.
    :param waiting: The agent answered, and Claude wakes it when background work it started ends.
    :param receipt: How the parent learned of the end, as fields for the server, once known.
    :param handback_id: Unanswered report call that ends the run once Claude accepts it.
    :param host: Claude process that hosts the run, once observed.
    :param byte_offset: Log bytes already judged.
    """

    run_id: str | None = None
    evidence_at: float = 0.0
    outcome: RunOutcome | None = None
    reason: str | None = None
    waiting: bool = False
    receipt: dict[str, object] | None = None
    handback_id: str | None = None
    host: SessionProcess | None = None
    byte_offset: int = 0

    @property
    def is_open(self) -> bool:
        return self.run_id is not None and (self.outcome is None or self.waiting)

    @property
    def has_ended(self) -> bool:
        return self.outcome is not None and not self.waiting

    def to_json(self) -> dict[str, object]:
        return asdict(self)

    @classmethod
    def from_json(cls, raw: object) -> SubagentRun:
        """Restore a saved run; anything unreadable starts over from the log."""
        if not isinstance(raw, dict):
            return cls()
        host = raw.get("host")
        try:
            saved: dict[str, Any] = {**raw, "host": SessionProcess(**host) if host else None}
            run = cls(**saved)
        except TypeError:
            return cls()
        valid = (
            isinstance(run.run_id, (str, type(None)))
            and isinstance(run.evidence_at, (int, float))
            and (run.outcome is None or run.outcome in _OUTCOMES)
            and isinstance(run.byte_offset, int)
            and run.byte_offset >= 0
        )
        return run if valid else cls()


@dataclass(frozen=True)
class RunNotice:
    """What the log of a chat or of a parent agent says about an agent's run.

    :param at: Unix time of the record.
    :param outcome: How the run ended, or ``None`` while the agent waits for background work.
    :param reason: Why the run ended early, when the record says so.
    :param receipt: How the parent learned of the end, as fields for the server.
    """

    at: float
    outcome: RunOutcome | None
    reason: str | None = None
    receipt: dict[str, object] = field(default_factory=dict)


class NoticeLog:
    """Follows one log for the newest notice about each agent.

    Claude announces the end of every background agent in the chat's log. The result of a
    foreground call and an order to stop are in the log of whoever made the call.
    """

    def __init__(self, path: Path) -> None:
        self._path = path
        self._byte_offset = 0
        self._spawn_calls: set[str] = set()
        self._newest: dict[str, RunNotice] = {}

    def read(self) -> dict[str, RunNotice]:
        """Return the newest notices by agent id, or by call id for a foreground agent."""
        for end, line in _read_lines(self._path, self._byte_offset):
            if end <= self._byte_offset:
                self._spawn_calls.clear()
                self._newest.clear()
            self._byte_offset = end
            if (
                b"<task-notification>" in line
                or b'"task_type"' in line
                or _SPAWN_CALL_RE.search(line)
                or any(i.decode() in self._spawn_calls for i in _RESULT_ID_RE.findall(line))
            ):
                self._add(_load(line))
        return self._newest

    def _add(self, record: dict[str, object]) -> None:
        at = _timestamp(record) or 0.0
        if record.get("type") == "queue-operation":
            # Claude logs the notice again when a busy chat finally reads it.
            if record.get("operation") == "enqueue":
                self._add_announcement(at, str(record.get("content") or ""))
            return
        result = record.get("toolUseResult")
        details = result if isinstance(result, dict) else {}
        for block in _blocks(record):
            call_id = str(block.get("tool_use_id"))
            if block.get("type") == "tool_use" and block.get("name") in AGENT_TOOL_NAMES:
                self._spawn_calls.add(str(block.get("id")))
            elif block.get("type") != "tool_result":
                continue
            elif details.get("task_type"):
                self._newest[str(details.get("task_id"))] = RunNotice(at, "cancelled")
            elif call_id in self._spawn_calls and not details.get("isAsync"):
                outcome: RunOutcome = "failed" if block.get("is_error") else "completed"
                self._newest[call_id] = RunNotice(at, outcome, receipt={"report_received": True})

    def _add_announcement(self, at: float, text: str) -> None:
        head = text.split("<result>", 1)[0]
        agent_id, status, summary, call_id = (
            match[1] if (match := re.search(rf"<{tag}>\s*(.*?)\s*</{tag}>", head, re.S)) else ""
            for tag in ("task-id", "status", "summary", "tool-use-id")
        )
        outcome, reason = _ANNOUNCED_OUTCOMES.get(status), None
        if outcome is None:
            return
        if limit := _TURN_LIMIT_RE.search(summary):
            outcome, reason = "cancelled", f"Stopped at its {limit[1]}-turn limit."
        elif "session ended" in summary:
            reason = HOST_ENDED_REASON
        elif outcome == "failed":
            reason = summary.partition('" failed: ')[2] or None
        self._newest[agent_id] = RunNotice(
            at,
            None if summary.endswith(_WAITING_SUMMARY) else outcome,
            reason,
            {"report_call_id": call_id} if call_id else {},
        )


def current_run(
    log: Path,
    run: SubagentRun,
    transcript: Path,
    notices: Mapping[str, RunNotice],
    *,
    reported: bool = False,
    has_working_agent: bool = False,
) -> SubagentRun:
    """Bring *run* up to date with what Claude recorded about the agent.

    :param log: The agent's own transcript.
    :param run: The state after the previous call.
    :param transcript: Transcript of the chat, which names the Claude session and its config.
    :param notices: Newest notices, see :meth:`NoticeLog.read`.
    :param reported: The server knows the end of *run*, so only another run matters.
    :param has_working_agent: An agent started by this one still works.
    """
    earlier, run = run, _read_log(log, run)
    if run.run_id is None or (reported and run.run_id == earlier.run_id):
        return run
    meta_path = log.with_suffix(".meta.json")
    meta: dict[str, object] = {}
    stopped_at = 0.0
    with contextlib.suppress(OSError):
        meta = _load(meta_path.read_bytes())
        stopped_at = meta_path.stat().st_mtime if meta.get("stoppedByUser") else 0.0
    keys = (log.stem.removeprefix("agent-"), str(meta.get("toolUseId")))
    found = [notices[key] for key in keys if key in notices]
    run = _apply_notice(run, max(found, key=lambda notice: notice.at, default=None))
    if has_working_agent and run.outcome == "completed":
        run = replace(run, waiting=True)
    if run.is_open and stopped_at > run.evidence_at:
        run = replace(run, outcome="cancelled", waiting=False)
    return _check_host(run, transcript) if run.is_open else run


def _apply_notice(run: SubagentRun, notice: RunNotice | None) -> SubagentRun:
    run = replace(run, waiting=False)
    # Claude writes its notice and the agent's last record in the same moment, in either order.
    if notice is None or notice.at < run.evidence_at - 1:
        return run
    if notice.outcome is None:
        return replace(run, waiting=run.outcome == "completed")
    is_newer = notice.at > run.evidence_at
    unseen = run.outcome is None or (run.outcome, notice.outcome) == ("completed", "cancelled")
    if is_newer and unseen:
        run = replace(run, evidence_at=notice.at, outcome=notice.outcome, reason=notice.reason)
    return replace(run, receipt=notice.receipt) if run.outcome is not None else run


def _read_log(log: Path, run: SubagentRun) -> SubagentRun:
    for end, line in _read_lines(log, run.byte_offset):
        if end <= run.byte_offset:
            run = SubagentRun()
        run = replace(_judge(run, line), byte_offset=end)
    return run


def _read_lines(path: Path, offset: int) -> Iterator[tuple[int, bytes]]:
    """Yield each complete line after *offset* and the position behind it.

    A file that became shorter was replaced, so its lines are yielded from the start.
    """
    with contextlib.suppress(FileNotFoundError), path.open("rb") as handle:
        offset = offset if os.fstat(handle.fileno()).st_size >= offset else 0
        handle.seek(offset)
        for line in handle:
            if not line.endswith(b"\n"):
                return
            offset += len(line)
            yield offset, line


def _load(line: bytes) -> dict[str, object]:
    try:
        record = json.loads(line)
    except ValueError:
        return {}
    return record if isinstance(record, dict) else {}


def _blocks(record: dict[str, object]) -> list[dict[str, object]]:
    message = record.get("message")
    content = message.get("content") if isinstance(message, dict) else None
    if isinstance(content, str):
        return [{"type": "text", "text": content}]
    return [b for b in content if isinstance(b, dict)] if isinstance(content, list) else []


def _judge(run: SubagentRun, line: bytes) -> SubagentRun:
    """Apply one log record. Records other than messages are bookkeeping, not work."""
    record = _load(line)
    message = record.get("message")
    if not isinstance(message, dict) or record.get("type") not in {"user", "assistant"}:
        return run
    blocks = _blocks(record)
    text = "\n".join(str(b.get("text") or "") for b in blocks if b.get("type") == "text").strip()
    if record["type"] == "assistant":
        if record.get("isApiErrorMessage"):
            return _end(run, record, "failed", text)
        if message.get("model") == "<synthetic>":
            return run  # Claude's own filler after an interruption.
        calls = [block for block in blocks if block.get("type") == "tool_use"]
        if not calls and message.get("stop_reason") not in _CONTINUING_STOP_REASONS:
            return _end(run, record, "completed")
        handback = [call.get("id") for call in calls if call.get("name") == _HANDBACK_TOOL]
        run = _work(run, record)
        return replace(run, handback_id=str(handback[0])) if handback else run
    results = [block for block in blocks if block.get("type") == "tool_result"]
    if results:
        # Results of parallel calls can follow the end of a run.
        if not run.is_open:
            return run
        accepted = [r.get("tool_use_id") for r in results if not r.get("is_error")]
        if run.handback_id is not None and run.handback_id in accepted:
            return _end(run, record, "completed")
        return _work(run, record)
    if text.startswith(_INTERRUPTION_PREFIX):
        return _end(run, record, "cancelled")
    return _work(run, record) if blocks else run


def _work(run: SubagentRun, record: dict[str, object]) -> SubagentRun:
    at = _timestamp(record) or run.evidence_at
    if run.is_open:
        return replace(run, evidence_at=max(at, run.evidence_at), outcome=None, waiting=False)
    run_id = str(record.get("uuid") or f"{at}")
    return SubagentRun(run_id=run_id, evidence_at=at, byte_offset=run.byte_offset)


def _end(
    run: SubagentRun, record: dict[str, object], outcome: RunOutcome, reason: str | None = None
) -> SubagentRun:
    if not run.is_open and run.outcome != outcome:
        run = _work(run, record)
    at = _timestamp(record) or run.evidence_at
    return replace(
        run,
        evidence_at=at,
        outcome=outcome,
        reason=reason or None,
        waiting=False,
        receipt=None,
        handback_id=None,
    )


def _timestamp(record: dict[str, object]) -> float | None:
    raw = record.get("timestamp")
    try:
        return datetime.fromisoformat(raw).timestamp() if isinstance(raw, str) else None
    except ValueError:
        return None


def _check_host(run: SubagentRun, transcript: Path) -> SubagentRun:
    """End an open run whose Claude process is gone; a process nobody recorded proves nothing."""
    if run.host is not None:
        gone = not run.host.is_running()
    else:
        processes = live_session_processes(transcript.stem, config_dir=transcript.parents[2])
        host = next((p for p in processes if p.started_at <= run.evidence_at), None)
        if host is not None:
            return replace(run, host=host)
        gone = bool(processes)
    if not gone:
        return run
    return replace(run, outcome="cancelled", reason=HOST_ENDED_REASON, waiting=False)
