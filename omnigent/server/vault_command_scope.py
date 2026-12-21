# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Scope a credential grant to a chat or a specific automation definition."""

import hashlib
import json

from omnigent.entities import Conversation, ScheduledTask

SCHEDULE_SCOPE_LABEL = "omnigent.scheduled_command_scope"


def _digest(*values: object) -> str:
    return hashlib.sha256(json.dumps(values, separators=(",", ":")).encode()).hexdigest()


def session_scope(chat: Conversation) -> str:
    return _digest(chat.id, chat.agent_id, chat.host_id, chat.workspace, chat.project_id)


def schedule_scope(task: ScheduledTask) -> str:
    """Names and last-run bookkeeping cannot change what runs or where."""
    return _digest(
        task.id,
        task.agent_id,
        task.prompt,
        task.rrule,
        task.timezone,
        task.model_override,
        task.reasoning_effort,
        task.permission_mode,
        task.max_cost_usd,
        task.workspace,
        task.base_branch,
        task.execution_target,
        task.host_id,
        task.project_id,
        task.delegation_ref,
        task.additional_workspace_roots,
        task.catch_up_seconds,
    )
