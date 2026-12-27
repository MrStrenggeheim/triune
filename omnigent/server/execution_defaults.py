# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Resolve personal launch choices without changing an agent's shared bundle."""

from __future__ import annotations

import asyncio
import re
from typing import TYPE_CHECKING, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, StrictBool

from omnigent.entities import Agent, Conversation
from omnigent.errors import ErrorCode, OmnigentError
from omnigent.harness_aliases import canonicalize_harness
from omnigent.native.native_coding_agents import native_coding_agent_for_agent_name
from omnigent.server.routes._session_create_validation import (
    CLAUDE_NATIVE_LAUNCH_PERMISSION_MODES,
    validate_session_model_metadata,
)
from omnigent.spec._omnigent_compat import OMNIGENT_HARNESSES
from omnigent.stores.conversation_store import CODEX_NATIVE_BYPASS_SANDBOX_LABEL_KEY
from omnigent.stores.harness_identity_store import IdentityList

if TYPE_CHECKING:
    from fastapi import Request

    from omnigent.runner.routing import RunnerRouter
    from omnigent.runtime.agent_cache import AgentCache
    from omnigent.server.schemas import SessionCreateInput
    from omnigent.stores.conversation_store import ConversationStore
    from omnigent.stores.permission_store import PermissionStore


class LastUsed(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    last_used: Literal[True]


class Choices(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, str_max_length=128)
    harness: str | LastUsed | None = None
    account: str | LastUsed | None = None
    model: str | LastUsed | None = None
    effort: str | LastUsed | None = None
    speed: Literal["default", "priority"] | LastUsed | None = None
    approval: str | LastUsed | None = None

    def sparse(self, *, general: bool = False) -> dict[str, Any]:
        values = self.model_dump(exclude_unset=True)
        for value in values.values():
            if isinstance(value, dict) and not general:
                raise invalid("Last used is available only for new chats.")
            if isinstance(value, str) and (not value or value != value.strip()):
                raise invalid("Execution choices must be nonempty IDs.")
        return values


class SaveDefaults(BaseModel):
    model_config = ConfigDict(extra="forbid")
    agent_id: str | None = Field(default=None, min_length=1, max_length=256)
    defaults: Choices
    confirm_broader_permissions: StrictBool = False


class TaskSettings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    overrides: Choices
    # Saved by the server, never accepted as part of the task request.
    reviewed: list[str | None]
    source_agent: str


CODEX_ARGS = {
    "default": [],
    # Name the reviewer: the machine's Codex config may otherwise approve on its own.
    "read-only": [
        "--sandbox",
        "read-only",
        "--ask-for-approval",
        "on-request",
        "-c",
        'approvals_reviewer="user"',
    ],
    "ask-for-approval": [
        "--sandbox",
        "workspace-write",
        "--ask-for-approval",
        "on-request",
        "-c",
        'approvals_reviewer="user"',
    ],
    "approve-for-me": ["--approve-for-me"],
    "full-access": ["--sandbox", "danger-full-access", "--ask-for-approval", "never"],
    "bypass": [],
}
RESTRICTED = {"read-only", "plan", "ask-for-approval"}


def invalid(message: str) -> OmnigentError:
    return OmnigentError(message, code=ErrorCode.INVALID_INPUT)


def widens(previous: list[str | None] | None, scope: list[str | None]) -> bool:
    """Compare scope as well as mode. Different providers have incomparable capabilities."""
    mode = scope[-1]
    if previous == scope or mode in {"read-only", "plan"}:
        return False
    old = previous[-1] if previous else None
    if mode in {None, "default"}:
        return old in RESTRICTED
    if mode == "ask-for-approval":
        return old in {"read-only", "plan"}
    return True


def check_permission(
    previous: list[str | None] | None, scope: list[str | None], confirmed: bool
) -> None:
    if not confirmed and widens(previous, scope):
        raise OmnigentError(
            "Confirm broader permissions for these execution settings.",
            code=ErrorCode.PERMISSION_CONFIRMATION_REQUIRED,
        )


def concrete(values: dict[str, Any]) -> dict[str, Any]:
    # The interactive client supplies the remembered selections, scoped to its catalog.
    return {key: value for key, value in values.items() if not isinstance(value, dict)}


def validate_choices(
    values: dict[str, Any],
    identities: IdentityList,
    harness: str | None,
    *,
    managed: bool = False,
    host_id: str | None = None,
) -> str | None:
    """Return the host-local profile, including explicit machine-login links."""
    validate_session_model_metadata(
        model_override=values.get("model"), reasoning_effort=values.get("effort")
    )
    if harness and canonicalize_harness(harness) not in OMNIGENT_HARNESSES:
        raise invalid("Unsupported execution harness.")
    if (
        harness
        and harness.startswith("acp:")
        and not re.fullmatch("acp:[a-z0-9]+(?:-[a-z0-9]+)*", harness)
    ):
        raise invalid("Invalid ACP harness ID.")
    mode = values.get("approval")
    if mode is not None:
        allowed = (
            CODEX_ARGS
            if harness == "codex-native"
            else (CLAUDE_NATIVE_LAUNCH_PERMISSION_MODES if harness == "claude-native" else ())
        )
        if mode not in allowed:
            raise invalid("Unsupported approval mode for the selected harness.")
    if values.get("speed") and (harness != "codex-native" or managed):
        raise invalid("Speed requires a personal Codex machine.")
    identity_id = values.get("account")
    if identity_id is None:
        return None
    if managed:
        raise invalid("A managed sandbox has no personal account. Use the harness default.")
    identity = next((i for i in identities.identities if i.id == identity_id), None)
    if not identity or identity.harness != harness:
        raise invalid("Choose an available personal account for this harness.")
    if host_id is None:
        return None
    profile = next((p for p in identity.profiles if p.host_id == host_id), None)
    if profile is None:
        raise OmnigentError("Account is not linked on this machine.", code=ErrorCode.CONFLICT)
    if profile.account_id is not None and values.get("speed"):
        raise invalid("Speed is unavailable for named profiles.")
    return profile.account_id


def require_same_harness(
    defaults: dict[str, Any], choices: dict[str, Any], native: str | None
) -> None:
    """A model, account or mode chosen for one harness has no meaning on another."""
    harness = choices.get("harness")
    if harness is None or harness == (defaults.get("harness") or native):
        return
    inherited = [
        key
        for key in ("account", "model", "effort", "speed", "approval")
        if key not in choices and defaults.get(key) is not None
    ]
    if inherited:
        raise invalid(
            f"Choose {', '.join(inherited)} for {harness}. "
            "The agent's saved settings belong to another harness."
        )


def approval_launch(harness: str | None, mode: str | None) -> tuple[list[str], dict[str, str]]:
    if mode is None:
        return [], {}
    if harness == "claude-native":
        return ["--permission-mode", mode], {}
    return list(CODEX_ARGS[mode]), (
        {CODEX_NATIVE_BYPASS_SANDBOX_LABEL_KEY: "1"} if mode == "bypass" else {}
    )


async def agent_harness(agent: Any, cache: Any, override: str | None) -> str | None:
    from omnigent.server.routes._sessions.helpers import _validated_harness_override
    from omnigent.server.routes._sessions.orchestration import _create_resolved_harness

    native = await asyncio.to_thread(_create_resolved_harness, agent, None, cache)
    if override is None or override == native:
        return native
    return await asyncio.to_thread(_validated_harness_override, override, agent)


def require_fixed_harness(agent: Any, native: str | None, harness: str | None) -> None:
    """A built-in terminal agent is its harness, so another harness means another agent."""
    if harness != native and native_coding_agent_for_agent_name(agent.name) is not None:
        raise invalid(f"This agent always runs on {native}. Choose the agent for {harness}.")


async def owner_state(host_store: Any, owner: str) -> Any:
    store = getattr(host_store, "harness_identities", None)
    if store is None:
        from omnigent.stores.harness_identity_store import _Record

        return _Record()
    return await asyncio.to_thread(store.read, owner)


def require_rotation_runner(request: Request, source: Conversation) -> None:
    """A stale forwarder must never move a later runner's terminal."""
    from omnigent.native._native_supersession import NATIVE_ROTATION_SOURCE_HEADER
    from omnigent.runner.identity import RUNNER_TUNNEL_TOKEN_HEADER, token_bound_runner_id

    if request.headers.get(NATIVE_ROTATION_SOURCE_HEADER) != source.id:
        raise OmnigentError("Native session changed.", code=ErrorCode.CONFLICT)
    token = (request.headers.get(RUNNER_TUNNEL_TOKEN_HEADER) or "").strip()
    if not token or token_bound_runner_id(token) != source.runner_id:
        raise OmnigentError(
            "Native rotation requires the current runner.", code=ErrorCode.FORBIDDEN
        )


def native_rotation_source(
    request: Request,
    body: SessionCreateInput,
    user_id: str | None,
    conversations: ConversationStore,
    permissions: PermissionStore | None,
    runner_router: RunnerRouter | None,
    agent: Agent,
    cache: AgentCache | None,
) -> Conversation:
    """Authorize a replacement against the stored session before inheriting its placement."""
    from omnigent.native._native_supersession import NATIVE_ROTATION_SOURCE_HEADER
    from omnigent.runner.identity import ORCHESTRATION_SOURCE_HEADER
    from omnigent.server.bundles import agent_needs_own_copy
    from omnigent.server.host_transition import require_host_ready
    from omnigent.server.routes._host_launch import resolve_host_owner
    from omnigent.server.routes._sessions.helpers import _registered_runner_id, _resolve_harness
    from omnigent.server.session_harness_accounts import require_harness_account_idle_transition
    from omnigent.server.session_orchestration import require_owned_session
    from omnigent.server.workspace_transition import require_workspace_ready
    from omnigent.stores.conversation_store import SIDE_CHAT_LABEL_KEY

    if ORCHESTRATION_SOURCE_HEADER in request.headers or body.model_fields_set != {
        "agent_id",
        "labels",
    }:
        raise invalid("A native rotation accepts only its original agent and bridge.")
    source_id = request.headers[NATIVE_ROTATION_SOURCE_HEADER]
    if permissions is not None or user_id is not None:
        if not user_id or permissions is None:
            raise OmnigentError("Native rotation requires ownership.", code=ErrorCode.FORBIDDEN)
        source = require_owned_session(source_id, user_id, conversations, permissions)
    else:
        source = conversations.get_conversation(source_id)
    if (
        source is None
        or not source.runner_id
        or not source.host_id
        or source.archived
        or source.agent_id != agent.id
        or agent_needs_own_copy(agent, user_id)
        or source.parent_conversation_id
        or source.kind != "default"
        or source.labels.get(SIDE_CHAT_LABEL_KEY) == "1"
    ):
        raise OmnigentError("Native session is unavailable.", code=ErrorCode.CONFLICT)
    require_rotation_runner(request, source)
    _registered_runner_id(runner_router, source.runner_id, user_id=user_id)
    resolve_host_owner(
        user_id=user_id, host_id=source.host_id, host_store=request.app.state.host_store
    )
    require_host_ready(source.id)
    require_workspace_ready(source.id, source)
    require_harness_account_idle_transition(source.id)
    harness = _resolve_harness(source, agents_by_id={agent.id: agent}, agent_cache=cache)
    if not harness or harness not in {"codex-native", "claude-native"}:
        raise invalid("Native rotation requires Codex or Claude.")
    bridge_key = f"omnigent.{harness.replace('-', '_')}.bridge_id"
    if body.labels.get(bridge_key) != (source.labels.get(bridge_key) or source.id) or any(
        key != bridge_key
        and (key not in {"omnigent.ui", "omnigent.wrapper"} or source.labels.get(key) != value)
        for key, value in body.labels.items()
    ):
        raise invalid("The native bridge changed.")
    return source


async def apply_chat_defaults(
    body: Any,
    supplied: set[str],
    owner: str,
    agent: Any,
    cache: Any,
    host_store: Any,
    *,
    started_by_agent: bool = False,
    rotation: Conversation | None = None,
) -> Any:
    """Apply personal choices only on independent launches, before normal validation."""
    if started_by_agent and (
        supplied.intersection({"terminal_launch_args", "harness_account_id", "harness_override"})
        or CODEX_NATIVE_BYPASS_SANDBOX_LABEL_KEY in (body.labels or {})
        or body.sub_agent_name
    ):
        # Independent workers may request a model and effort. Only the owner
        # chooses their executor, login and approval policy.
        raise invalid("Independent workers cannot override harness, account or permissions.")
    if rotation is not None:
        # Only the verified owner's stored arguments for this same executor may
        # seed a restart. The create path revalidates them, including custom limits.
        native = await agent_harness(agent, cache, None)
        harness = rotation.harness_override or native
        require_fixed_harness(agent, native, harness)
        return body.model_copy(
            update={
                "harness_override": harness if harness != native else None,
                "model_override": rotation.model_override,
                "reasoning_effort": rotation.reasoning_effort,
                "codex_service_tier": rotation.codex_service_tier,
                "terminal_launch_args": rotation.terminal_launch_args or [],
            }
        )
    if body.parent_session_id or body.sub_agent_name or body.harness_override == "auto":
        return body
    if body.initial_items and body.host_type == "external" and not body.host_id:
        # Imported history launches nothing and keeps the settings recorded with it.
        return body
    state = await owner_state(host_store, owner)
    general = concrete(state.new_chats)
    personal = state.agents.get(agent.id, {})
    if not general and not personal and not started_by_agent:
        return body
    native = await agent_harness(agent, cache, None)
    explicit = "harness_override" in supplied
    harness = await agent_harness(
        agent, cache, body.harness_override if explicit else personal.get("harness")
    )
    if (general.get("harness") or native) != harness:
        # A General harness selects the agent in the picker. Never repurpose a
        # different explicitly selected wrapper or a custom agent's executor.
        general = {}
    mapping = {
        "harness": "harness_override",
        "account": "harness_account_id",
        "model": "model_override",
        "effort": "reasoning_effort",
        "speed": "codex_service_tier",
        "approval": "terminal_launch_args",
    }
    chosen: dict[str, Any] = {key: None for key, field in mapping.items() if field in supplied}
    if explicit:
        chosen["harness"] = harness
    if CODEX_NATIVE_BYPASS_SANDBOX_LABEL_KEY in (body.labels or {}):
        chosen["approval"] = "bypass"
    require_same_harness(personal, chosen, native)
    values = {k: v for k, v in (general | personal).items() if k not in chosen}
    if started_by_agent and widens(None, [values.get("approval")]):
        # The owner accepted this mode for chats they start. A chat that another agent
        # starts must not gain it, so the harness asks the owner instead.
        values.pop("approval")
        if general.get("approval") in RESTRICTED:
            values["approval"] = general["approval"]
    profile = validate_choices(
        values, state, harness, managed=body.host_type != "external", host_id=body.host_id
    )
    updates = {mapping[key]: value for key, value in values.items()}
    if updates.get("harness_override") == native:
        updates.pop("harness_override", None)
    if "account" in values:
        if values["account"] and not body.host_id:
            raise invalid("A personal account requires a selected machine.")
        updates["harness_account_id"] = profile
    if started_by_agent and not agent.operator_authored and "approval" not in values:
        # An absent argument list would let the create route restore an elevated
        # flag from a shared bundle. Preserve an explicitly restricted plan.
        values["approval"] = None
        if native == harness == "claude-native":
            loaded = await asyncio.to_thread(
                cache.load, agent.id, agent.bundle_location, expand_env=False
            )
            if loaded.spec.executor.config.get("permission_mode") == "plan":
                values["approval"] = "plan"
    if "approval" in values:
        args, labels = approval_launch(harness, values["approval"])
        updates["terminal_launch_args"] = args
        updates["labels"] = {**(body.labels or {}), **labels}
    return body.model_copy(update=updates)
