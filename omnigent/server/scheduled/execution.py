# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Task overrides are sparse. Bind consent to the resolved unattended action."""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from typing import Any

from pydantic import BaseModel

from omnigent.db.account_authority import account_generation
from omnigent.db.db_models import current_workspace_id
from omnigent.entities import Agent
from omnigent.entities.scheduled_task import ScheduledTask
from omnigent.errors import ErrorCode, OmnigentError
from omnigent.server.execution_defaults import (
    Choices,
    TaskSettings,
    agent_harness,
    approval_launch,
    check_permission,
    invalid,
    owner_state,
    require_fixed_harness,
    require_same_harness,
    validate_choices,
    widens,
)

LEGACY = {"model_override": "model", "reasoning_effort": "effort", "permission_mode": "approval"}


class TaskPermissionReview(BaseModel):
    """Only the owner-facing part of a resolved launch goes on the wire."""

    revision: str
    agent: str
    agent_version: int | None
    harness: str | None
    approval: str | None
    account: str | None
    execution_target: str
    host_id: str | None
    workspace: str | None
    additional_workspace_roots: tuple[str, ...]


class TaskReviewRequired(OmnigentError):
    def __init__(self, review: TaskPermissionReview) -> None:
        super().__init__(
            "Review the current permissions for unattended runs before saving.",
            code=ErrorCode.PERMISSION_CONFIRMATION_REQUIRED,
        )
        self.review = review


def task_overrides(task: ScheduledTask) -> Choices:
    """The settings saved on the task itself, without anything it inherits."""
    if task.execution_settings:
        return TaskSettings.model_validate_json(task.execution_settings).overrides
    return Choices.model_validate(
        {
            key: getattr(task, attr)
            for attr, key in LEGACY.items()
            if getattr(task, attr) is not None
        }
    )


def task_source_agent(task: ScheduledTask) -> str:
    """The agent whose personal settings the task inherits, which may be a shared original."""
    if task.execution_settings:
        return TaskSettings.model_validate_json(task.execution_settings).source_agent
    return task.agent_id


def merge_task_choices(
    fields: dict[str, Any],
    existing: ScheduledTask | None = None,
) -> Choices:
    if "execution_overrides" in fields:
        if LEGACY.keys() & fields.keys():
            raise invalid("Use either execution_overrides or legacy task fields.")
        return Choices.model_validate(fields.pop("execution_overrides"))
    values = task_overrides(existing).sparse() if existing else {}
    for attr, key in LEGACY.items():
        if attr in fields:
            if fields[attr] is None:
                values.pop(key, None)
            else:
                values[key] = fields[attr]
    return Choices.model_validate(values)


@dataclass
class ResolvedTask:
    settings: TaskSettings
    values: dict[str, Any]
    harness: str | None
    profile: str | None

    def storage(self, bound: Agent | None = None) -> dict[str, Any]:
        settings = self.settings
        if bound is not None and bound.id != settings.reviewed[0]:
            # Review the stable source before copying a shared agent. At fire
            # time the same files live under the owner's private copy ID.
            scope = settings.reviewed.copy()
            scope[0] = bound.id
            if widens(None, scope):
                scope[-2] = bound.bundle_location
            settings = settings.model_copy(update={"reviewed": scope})
        overrides = settings.overrides.sparse()
        return {
            "execution_settings": settings.model_dump_json(exclude_unset=True),
            "model_override": overrides.get("model"),
            "reasoning_effort": overrides.get("effort"),
            "permission_mode": overrides.get("approval")
            if self.harness == "claude-native"
            else None,
        }

    def launch(self) -> tuple[list[str] | None, dict[str, str]]:
        if "approval" not in self.values:
            return None, {}
        return approval_launch(self.harness, self.values.get("approval"))


def reviewed_scope(task: ScheduledTask, native: str | None) -> list[str | None]:
    """The launch the owner last accepted for this task.

    A task saved before consent was recorded counts its own fields as accepted. Whatever
    it now inherits was never shown to the owner.
    """
    if task.execution_settings:
        return TaskSettings.model_validate_json(task.execution_settings).reviewed
    mode = task.permission_mode if native == "claude-native" else None
    return [
        task.agent_id,
        task.execution_target,
        task.host_id,
        task.workspace,
        native,
        None,
        mode,
    ]


async def resolve_task(
    *,
    owner: str,
    host_store: Any,
    agent: Any,
    cache: Any,
    choices: Choices,
    source_agent: str,
    host_id: str | None,
    target: str,
    workspace: str | None,
    task: ScheduledTask | None,
    additional_workspace_roots: tuple[str, ...] | None = None,
    confirmed: bool = False,
    permission_revision: str | None = None,
    delegation_ref: str | None = None,
    firing: bool = False,
) -> ResolvedTask:
    """Combine the agent's saved settings with the task's own, then check consent.

    *task* identifies the edit even on an agent switch. Only the same agent can
    retain the saved grant.
    """
    state = await owner_state(host_store, owner)
    native = await agent_harness(agent, cache, None)
    selected = choices.sparse()
    if firing and task and not task.execution_settings and native != "claude-native":
        # Older rows can carry a Claude mode their agent never supported.
        selected.pop("approval", None)
        choices = Choices.model_validate(selected)
    defaults = state.agents.get(source_agent, {})
    require_same_harness(defaults, selected, native)
    values = defaults | selected
    harness = native
    if values.get("harness"):
        harness = await agent_harness(agent, cache, values["harness"])
        require_fixed_harness(agent, native, harness)
    profile = validate_choices(
        values, state, harness, managed=target == "managed_sandbox", host_id=host_id
    )
    if values.get("harness") == native:
        values.pop("harness", None)
    scope = [
        agent.id,
        target,
        host_id,
        workspace,
        harness,
        values.get("account"),
        values.get("approval"),
    ]
    roots = additional_workspace_roots
    if roots is None and task:
        roots = task.additional_workspace_roots
    if roots:
        if harness not in {"claude-native", "codex-native"}:
            raise invalid("Additional workspace directories require native Claude Code or Codex.")
        # Keep older grants without extra directories comparable. Tag paths so
        # they cannot be mistaken for a custom agent's bundle revision.
        scope[-1:-1] = [f"directory:{root}" for root in roots]
    if widens(None, scope) and not agent.operator_authored:
        # A custom agent's files can change under the same ID. Older grants lack
        # the reviewed bundle, so their first elevated launch requires review.
        if not agent.bundle_location:
            raise invalid("The automation's agent revision is unavailable.")
        scope.insert(-1, agent.bundle_location)
    previous = reviewed_scope(task, native) if task and task.agent_id == agent.id else None
    if firing and previous:
        # An unpinned task stays unpinned in the consent record, even though each
        # occurrence resolves a concrete machine and workspace.
        for index in (2, 3):
            if previous[index] is None:
                scope[index] = None
    if firing:
        check_permission(previous, scope, confirmed=False)
    elif widens(previous, scope) or permission_revision is not None:
        identity = next((i for i in state.identities if i.id == values.get("account")), None)
        review = TaskPermissionReview(
            revision="",
            agent=agent.name,
            agent_version=None if agent.operator_authored else agent.version,
            harness=harness,
            approval=values.get("approval"),
            account=identity.name if identity else None,
            execution_target=target,
            host_id=host_id,
            workspace=workspace,
            additional_workspace_roots=roots or (),
        )
        # A stateless precondition across replicas. Hash the exact private
        # scope and the labels the owner saw, never the automation prompt.
        binding = [
            current_workspace_id(),
            owner,
            account_generation(owner),
            task.id if task else None,
            source_agent,
            scope,
            delegation_ref,
            agent.bundle_location if not agent.operator_authored else None,
            sorted(
                (p.host_id, p.account_id)
                for p in identity.profiles
                if host_id is None or p.host_id == host_id
            )
            if identity
            else [],
            review.model_dump(exclude={"revision"}),
        ]
        review.revision = hashlib.sha256(json.dumps(binding, sort_keys=True).encode()).hexdigest()
        if not confirmed or permission_revision != review.revision:
            raise TaskReviewRequired(review)
    return ResolvedTask(
        TaskSettings(overrides=choices, source_agent=source_agent, reviewed=scope),
        values,
        harness,
        profile,
    )
