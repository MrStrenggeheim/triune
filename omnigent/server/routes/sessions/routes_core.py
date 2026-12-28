# Modified for Triune.

"""Core session routes: create, list, get, update, fork."""

from __future__ import annotations

import asyncio
import contextlib
import dataclasses
import json
import os
import secrets
import time
from collections.abc import AsyncGenerator, Callable
from functools import cache
from typing import Any, Literal, cast

import anyio
import httpx
from fastapi import (
    APIRouter,
    Depends,
    HTTPException,
    Query,
    Request,
    WebSocket,
    WebSocketDisconnect,
    WebSocketException,
    status,
)
from fastapi.responses import Response
from pydantic import Field, ValidationError
from starlette.datastructures import UploadFile as StarletteUploadFile

from omnigent.codex_approval_modes import (
    CODEX_NATIVE_PERMISSION_VALUES,
    CODEX_NEXT_TURN_PATH,
    codex_next_turn_permission_mode,
)
from omnigent.db.utils import generate_agent_id, generate_file_id, shared_read_scope
from omnigent.debug_logging import add_audit_attrs, debug_event, set_current_runner_id
from omnigent.entities import (
    Agent,
    CommentsFingerprint,
    Conversation,
    PagedList,
    StoredFile,
    synthesize_conversation_title,
)
from omnigent.entities.permission import SessionPermission
from omnigent.entities.subchat import (
    SUBCHAT_HISTORY_LABEL,
    SUBCHAT_LABEL_KEYS,
    SUBCHAT_POLICY_LABEL,
    is_durable_subchat,
    subchat_question_content,
    subchat_sidebar_parent,
)
from omnigent.errors import ErrorCategory, ErrorCode, ErrorImpact, ErrorPhase, OmnigentError
from omnigent.models.model_override import validate_model_override
from omnigent.native._native_supersession import NATIVE_ROTATION_SOURCE_HEADER
from omnigent.runner.identity import (
    ORCHESTRATION_SOURCE_HEADER,
    RUNNER_TUNNEL_TOKEN_HEADER,
)
from omnigent.runner.routing import RunnerRouter, routing_host_id, routing_host_session
from omnigent.runner.session_init_protocol import build_runner_session_init_payload
from omnigent.runtime import (
    pending_elicitations,
    session_change_signal,
    session_stream,
    user_session_stream,
)
from omnigent.runtime.agent_cache import AgentCache
from omnigent.runtime.policies.approval import _ELICITATION_MODE
from omnigent.server._elicitation_registry import (
    _harness_elicitation_owners,
    _harness_elicitation_registry,
    _harness_parked_elicitations,
    _harness_pre_resolved_elicitations,
    _ParkedHarnessElicitation,
    _PreResolvedHarnessElicitation,
)
from omnigent.server.auth import (
    LEVEL_EDIT,
    LEVEL_MANAGE,
    LEVEL_OWNER,
    LEVEL_READ,
    AuthProvider,
)
from omnigent.server.background_session_titles import (
    BackgroundSessionTitleCoordinator,
    BackgroundTitleRequest,
)
from omnigent.server.bundles import agent_needs_own_copy, copy_agent_bundle, validate_agent_bundle
from omnigent.server.creation_logging import creation_metadata, creation_stage, session_created
from omnigent.server.descendant_activity import ActivityDescendants, activity_descendants_sync
from omnigent.server.host_registry import HostRegistry, RunnerExitReports
from omnigent.server.native_switch import (
    continued_approval,
    is_native_switch,
    require_switched_runner,
)
from omnigent.server.permissions import check_session_access
from omnigent.server.queue_attachments import QUEUE_AUTHOR
from omnigent.server.routes._auth_helpers import (
    get_permission_level as _get_permission_level,
)
from omnigent.server.routes._auth_helpers import (
    get_user_id as _get_user_id,
)
from omnigent.server.routes._auth_helpers import (
    require_access as _require_access,
)
from omnigent.server.routes._auth_helpers import (
    require_access_and_level as _require_access_and_level,
)
from omnigent.server.routes._auth_helpers import (
    require_user as _require_user,
)
from omnigent.server.routes._content_type import (
    require_json_content_type,
    require_json_or_multipart_content_type,
)
from omnigent.server.routes._errors import (
    STALE_CURSOR_RESPONSE,
    agent_removed,
)
from omnigent.server.routes._errors import session_not_found as _session_not_found
from omnigent.server.routes._origin import require_trusted_origin
from omnigent.server.routes._session_create_validation import validate_session_model_metadata
from omnigent.server.routes._sessions.common import (
    _CLAUDE_NATIVE_PERMISSION_MODE_LABEL_KEY,
    _CLAUDE_NATIVE_PERMISSION_MODES,
    _CLAUDE_NATIVE_UI_LABEL_KEY,
    _CLAUDE_NATIVE_UI_LABEL_VALUE,
    _CLAUDE_NATIVE_WRAPPER_LABEL_KEY,
    _CLAUDE_NATIVE_WRAPPER_LABEL_VALUE,
    _CODEX_NATIVE_APPROVAL_MODE_LABEL_KEY,
    _CODEX_NATIVE_COLLABORATION_MODE_LABEL_KEY,
    _CODEX_NATIVE_COLLABORATION_MODES,
    _CODEX_NATIVE_WRAPPER_LABEL_VALUE,
    _DEVIN_NATIVE_WRAPPER_LABEL_VALUE,
    _has_working_background_task,
    _logger,
    _session_background_tasks_cache,
    _session_terminal_pending_cache,
    get_server_runner_router,
    set_server_runner_router,
)
from omnigent.server.routes._sessions.helpers import (
    _TUI_INJECT_FORWARD_TIMEOUT_S,
    SessionLiveness,
    _agent_carries_cursor_fork_history,
    _agent_carries_native_fork_history,
    _announce_session_added,
    _apply_liveness_to_items,
    _authorize_bundled_parent_and_inherit_runner,
    _codex_plan_mode_enabled,
    _delete_stored_session_bundle_after_failure,
    _discovery_key,
    _enforce_filesystem_attachment_policy,
    _forward_session_change_to_runner,
    _get_runner_client,
    _grant_default_public,
    _live_settings_change,
    _LiveSettingsChange,
    _multipart_missing_detail,
    _native_coding_agent_for_agent,
    _note_settings_write,
    _notify_runner_of_bundled_child,
    _owner_from_grants,
    _parse_session_create_metadata,
    _permission_level_from_grants,
    _pin_claude_permission_launch_args,
    _presentation_labels_for_agent,
    _prune_session_read_state,
    _publish_codex_approval_mode,
    _publish_collaboration_mode,
    _publish_permission_mode,
    _publish_sandbox_status,
    _publish_terminal_pending,
    _read_state_entry,
    _reject_reserved_cost_control_label_seed,
    _reject_server_reserved_label_seed,
    _require_codex_approval_mode_forward,
    _require_collaboration_mode_forward,
    _require_cost_control_label_authority,
    _require_permission_mode_forward,
    _resolve_harness,
    _RunnerForwardResult,
    _same_provider_family,
    _session_status_cache,
    _session_status_from_cache,
    _set_read_state,
    _start_managed_launch_task,
    _surface_model_change_forward_failure,
    _title_content_from_item,
    _validate_terminal_launch_args,
    _validated_cost_control_mode_override,
    _validated_subagent_routing_override,
    reconcile_orphaned_running_status,
)
from omnigent.server.routes._sessions.orchestration import (
    _best_effort_stop,
    _build_session_list_item,
    _build_session_response,
    _cancel_pending_archive_stop,
    _create_session_from_bundle,
    _create_session_from_existing_agent,
    _ensure_native_terminal_ready,
    _ensure_runner_relay_ready,
    _ensure_runner_session_initialized,
    _get_session_snapshot,
    _is_native_terminal_session,
    _labels_for_viewer,
    _persist_model_change_note,
    _publish_runner_recovered_status,
    _run_managed_launch,
    _session_pending_count,
    _spawn_archive_stop,
    _validate_session_model_selection,
    ensure_runner_connected,
)
from omnigent.server.routes.sessions.create_receipts import (
    CREATE_TOKEN,
    Replay,
    create_once,
    web_create_token,
)
from omnigent.server.schemas import (
    ArchiveUndoRequest,
    ArchiveUndoResponse,
    AutomaticSessionRenameRequest,
    AutomaticSessionRenameResponse,
    CreatedSessionResponse,
    MoveSubchatRequest,
    PaginatedList,
    ProjectSessionCreateRequest,
    ReadStatePutRequest,
    ResetSessionModelOverrideRequest,
    ResetSessionModelOverrideResponse,
    SessionActivity,
    SessionActivityDescendant,
    SessionCreateInput,
    SessionCreateMetadata,
    SessionCreateRequest,
    SessionEventInput,
    SessionForkRequest,
    SessionHarnessAccount,
    SessionLabelsResponse,
    SessionList,
    SessionListItem,
    SessionProjectSummary,
    SessionResponse,
    SidebarDescendant,
    UpdateSessionRequest,
)
from omnigent.server.session_orchestration import require_orchestration_source
from omnigent.server.sidebar_error import SidebarError, sidebar_latest_errors
from omnigent.server.startup_inputs import wake_startup_worker
from omnigent.server.transcript_feed_mode import transcript_feed_mode
from omnigent.stores import AgentStore, ConversationStore
from omnigent.stores.artifact_store import ArtifactStore
from omnigent.stores.comment_store import CommentStore
from omnigent.stores.conversation_store import (
    CODEX_NATIVE_BYPASS_SANDBOX_LABEL_KEY as _CODEX_NATIVE_BYPASS_SANDBOX_LABEL_KEY,
)
from omnigent.stores.conversation_store import (
    NON_TRANSCRIPT_RESPONSE_IDS,
    PINNED_LABEL_KEY,
    PROJECT_LABEL_KEY,
    RUNNER_LIVENESS_TTL_S,
    SIDE_CHAT_LABEL_KEY,
    SIDE_CHAT_SOURCE_LABEL_KEY,
    ConversationNotFoundError,
    ForkCompactionBaseline,
    pinned_label_key,
    runner_seen_is_fresh,
)
from omnigent.stores.conversation_store.message_search import (
    MAX_SEARCH_QUERY,
    MessageFilter,
    MessageSearchPage,
)
from omnigent.stores.conversation_store.sqlalchemy_store import ForkFileIdMap, fork_item_file_ids
from omnigent.stores.conversation_store.transcript_journal import TranscriptJournal
from omnigent.stores.file_store import FileStore
from omnigent.stores.permission_store import PermissionStore
from omnigent.stores.project_store import ProjectStore
from omnigent.util.cost_plan import (
    reserved_cost_control_keys,
)
from omnigent.util.reasoning_effort import EFFORT_CLEAR_VALUES
from omnigent.util.session_lifecycle import (
    labels_with_closed_status,
)
from omnigent.util.uuid import uuid_to_bytes
from omnigent.version import VERSION


class NativeAgentSwitch(SessionHarnessAccount):
    """The target profile must be explicit, including the machine login."""

    agent_id: str = Field(pattern=r"^[0-9a-f]{32}$")
    confirm_broader_permissions: bool = False


def _published_fork_source_files(session_id: str, file_store: FileStore) -> dict[str, StoredFile]:
    """List source-owned files that have been published."""
    source_files: dict[str, StoredFile] = {}
    cursor: str | None = None
    while True:
        page = file_store.list(session_id, limit=1000, after=cursor, order="asc")
        for stored in page.data:
            if QUEUE_AUTHOR not in (stored.source_metadata or {}):
                source_files[stored.id] = stored
        if not page.has_more or not page.data:
            return source_files
        cursor = page.last_id


def _fork_boundary_item(
    store: ConversationStore, source_id: str, response_id: str | None
) -> str | None:
    """Freeze the current or response cutoff before attachment selection and copying."""
    cursor = None
    while True:
        page = store.list_items(
            source_id,
            order="desc",
            limit=1 if cursor is None else 100,
            after=cursor,
            response_id=response_id,
        )
        for item in page.data:
            if item.response_id in NON_TRANSCRIPT_RESPONSE_IDS:
                continue
            if response_id is not None and (
                item.response_id != response_id or item.status != "completed"
            ):
                raise OmnigentError("Fork response is incomplete", code=ErrorCode.INVALID_INPUT)
            return item.id
        if not page.has_more:
            break
        if not page.data or not page.last_id or cursor == page.last_id:
            raise OmnigentError("Could not read the fork boundary", code=ErrorCode.INVALID_INPUT)
        cursor = page.last_id
    if response_id is not None:
        raise OmnigentError(
            "Fork response not found in conversation", code=ErrorCode.INVALID_INPUT
        )
    return None


def _fork_source_files(
    session_id: str,
    target_agent: Agent,
    conversation_store: ConversationStore,
    file_store: FileStore,
    *,
    up_to_item_id: str,
) -> list[StoredFile]:
    """Select source-owned, published files referenced by retained items."""
    from omnigent.inner.native_attachments import (
        FILESYSTEM_ATTACHMENT_HARNESSES,
        uses_filesystem_delivery,
    )

    source_files = _published_fork_source_files(session_id, file_store)
    if not source_files:
        return []

    retained = False
    referenced_files: set[str] = set()
    message_files: set[str] = set()
    cursor: str | None = None
    while True:
        page = conversation_store.list_items(session_id, limit=1000, after=cursor, order="desc")
        for item in page.data:
            if item.response_id in NON_TRANSCRIPT_RESPONSE_IDS:
                continue
            if item.id == up_to_item_id:
                retained = True
            if retained:
                file_ids = fork_item_file_ids(item)
                referenced_files.update(file_ids)
                if item.type == "message":
                    message_files.update(file_ids)
        if not page.has_more or not page.data:
            break
        cursor = page.last_id

    selected = [stored for file_id, stored in source_files.items() if file_id in referenced_files]
    filesystem_sources = [
        stored
        for stored in selected
        if uses_filesystem_delivery(stored.filename, stored.source_metadata)
    ]
    replay_file = next(
        (stored for stored in filesystem_sources if stored.id in message_files), None
    )
    if replay_file is not None:
        native = _native_coding_agent_for_agent(target_agent)
        if native is None or native.harness not in FILESYSTEM_ATTACHMENT_HARNESSES:
            raise OmnigentError(
                f"This history includes '{replay_file.filename}', which requires "
                "Claude Code or Codex. Choose one of those harnesses, "
                "or fork from before the attachment was sent.",
                code=ErrorCode.INVALID_INPUT,
            )
    if filesystem_sources:
        _enforce_filesystem_attachment_policy(
            [stored.filename or "" for stored in filesystem_sources],
            session_id=None,
            file_store=file_store,
            sizes=[stored.bytes for stored in filesystem_sources],
        )
    return selected


async def _wake_runner_for_model_change(
    request: Request,
    conv: Conversation,
    conversation_store: ConversationStore,
    runner_router: RunnerRouter | None,
) -> Conversation:
    """Restore a sleeping native session before applying an explicit model pick."""
    if await _get_runner_client(conv.id, runner_router) is not None:
        return conv
    runner_client, conv = await ensure_runner_connected(
        session_id=conv.id,
        conv=conv,
        app_state=request.app.state,
        conversation_store=conversation_store,
        runner_router=runner_router,
        raise_host_refusal=True,
    )
    if runner_client is None:
        raise OmnigentError(
            "Cannot switch models while the session host is offline. Reconnect the host and retry.",
            code=ErrorCode.RUNNER_UNAVAILABLE,
        )
    terminal_ready = await _ensure_runner_session_initialized(
        conv.id,
        conv,
        runner_client,
        conversation_store,
        initializer=getattr(request.app.state, "runner_session_initializer", None),
        suppress_recovery_turn=True,
        require_success=True,
    )
    if not terminal_ready:
        outcome = await _ensure_native_terminal_ready(
            runner_client,
            conv.id,
            conv,
            persist_resource_event=False,
            runner_router=runner_router,
        )
        if outcome.error is not None:
            raise OmnigentError(outcome.error.message, code=ErrorCode.RUNNER_UNAVAILABLE)
    await _ensure_runner_relay_ready(
        conv.id, conv.runner_id, runner_client, conversation_store, conversation=conv
    )
    return conv


# Allow runtime recovery (15s), connect/catalog/update (12s), and confirmation
# mirroring/cleanup (6s) to finish before the server restores a selection.
_CODEX_SETTINGS_FORWARD_TIMEOUT_S = 40.0

_CODEX_SETTINGS_RESTORED_MESSAGE = (
    "The terminal did not apply the model and reasoning effort changes. "
    "The previous selections have been restored."
)


def _validated_selection(
    body: UpdateSessionRequest | SessionForkRequest,
) -> tuple[str | None, str | None]:
    """Resolve legacy clear aliases only on mutation, before forwarding literal IDs."""
    model, effort = validate_session_model_metadata(
        model_override=body.model_override, reasoning_effort=body.reasoning_effort
    )
    if model and not body.model_override_literal and model.lower() in EFFORT_CLEAR_VALUES:
        model = None
    if not body.reasoning_effort_literal and effort in EFFORT_CLEAR_VALUES:
        effort = None
    return model, effort


def _runner_reply_field(body: str, key: str) -> object:
    """Return *key* from a runner's JSON reply, or ``None`` when it has none."""
    try:
        result = json.loads(body)
    except ValueError:
        return None
    return result.get(key) if isinstance(result, dict) else None


async def _restore_refused_settings(
    conversation_store: ConversationStore,
    session_id: str,
    *,
    previous: Conversation,
    attempted: Conversation,
    restore_model: bool,
    live_change: _LiveSettingsChange | None,
    began: int,
    saved: int,
    restore_effort: bool = True,
) -> None:
    """Undo a refused live change, keeping newer writes and restoring what it replaced."""
    from omnigent.server.routes.sessions.routes_events import (
        _raise_if_runner_re_tunnelled_to_another_replica,
    )

    # A runner that re-tunnelled is ordered by its new replica, which may have applied
    # a newer selection; re-address the request there instead of undoing it here.
    await _raise_if_runner_re_tunnelled_to_another_replica(
        session_id, attempted.runner_id, conversation_store
    )
    restore = {"reasoning_effort": restore_effort, "model_override": restore_model}
    replaced = {
        "reasoning_effort": previous.reasoning_effort,
        "model_override": previous.model_override,
    }
    if live_change is not None:
        for key, wanted in restore.items():
            if wanted:
                restore[key], replaced[key] = live_change.restore_target(
                    key, replaced[key], began=began, saved=saved
                )
    await asyncio.to_thread(
        conversation_store.restore_session_settings_if_matches,
        session_id,
        previous=dataclasses.replace(previous, **replaced),
        attempted=attempted,
        restore_effort=restore["reasoning_effort"],
        restore_model=restore["model_override"],
    )


def _codex_update_unconfirmed(result: _RunnerForwardResult) -> bool:
    """Return whether Codex timed out before confirming a settings update it may still apply."""
    return _runner_reply_field(result.body, "error") == "codex_native_settings_update_timeout"


def _unsupported_selection_detail(
    result: _RunnerForwardResult | None, *, resetting_effort: bool = False
) -> str | None:
    """Distinguish a definitive harness rejection from a lost or late response."""
    if result is None:
        return None
    error = _runner_reply_field(result.body, "error")
    # A failed default lookup is a runner failure, not an invalid effort ID.
    if resetting_effort and error == "unsupported_reasoning_effort":
        return None
    if result.status_code not in {400, 422} and error != "claude_native_model_unsupported":
        return None
    detail = _runner_reply_field(result.body, "detail")
    if isinstance(detail, str) and detail:
        return detail
    return "This harness cannot apply the requested model or effort."


def _session_visibility_filters(
    user_id: str | None,
    visibility: str,
    include_archived: bool,
    project: str | None = None,
) -> dict[str, Any]:
    """Share session-list ownership and archive rules with message search."""
    # Map the visibility filter to store-level ACL params.
    # "mine": only sessions the caller owns — no accessible_by needed
    #   because owner-level implies access.
    # "shared": sessions accessible but not owned — shared_only=True
    #   computes the set difference (accessible − owned).
    # "all": all accessible sessions (legacy default). A project folder
    #   additionally gates on owned_by so a shared session with a
    #   like-named project stays out of the viewer's own folder.
    # mine/shared require an identity anchor (owned_by / accessible_by).
    # Passing None into the store's shared_only path raises ValueError.
    # "archived" carries no ownership semantics — preserve it in no-auth.
    effective_visibility = visibility
    if user_id is None and visibility in ("mine", "shared"):
        effective_visibility = "all"
    if effective_visibility == "mine":
        accessible_by_param: str | None = None
        owned_by_param: str | None = user_id
        shared_only_param = False
        include_archived_param = False
        archived_only_param = False
    elif effective_visibility == "shared":
        accessible_by_param = user_id
        owned_by_param = None
        shared_only_param = True
        include_archived_param = False
        archived_only_param = False
    elif effective_visibility == "archived":
        accessible_by_param = user_id
        owned_by_param = None
        shared_only_param = False
        # archived_only=True implies include_archived=True — the store
        # filters to archived=True regardless of include_archived.
        include_archived_param = True
        archived_only_param = True
    else:  # "all"
        accessible_by_param = user_id
        # A specific project folder ("My sessions"-only) must show only the
        # viewer's own sessions — a session shared with them but filed under a
        # like-named project belongs on "Shared with me", not in this folder.
        # Passing owned_by here also scopes the dual-read's first-class half:
        # the store resolves the project NAME to the caller's own project id.
        # The flat list (project=None) and Unfiled (project="") stay unscoped so
        # shared sessions still surface for the "Shared with me" tab.
        owned_by_param = user_id if project else None
        shared_only_param = False
        include_archived_param = include_archived
        archived_only_param = False
    return {
        "accessible_by": accessible_by_param,
        "owned_by": owned_by_param,
        "shared_only": shared_only_param,
        "include_archived": include_archived_param,
        "archived_only": archived_only_param,
    }


def register_core_routes(
    router: APIRouter,
    *,
    conversation_store: ConversationStore,
    agent_store: AgentStore,
    file_store: FileStore | None = None,
    artifact_store: ArtifactStore | None = None,
    runner_router: RunnerRouter | None = None,
    auth_provider: AuthProvider | None = None,
    permission_store: PermissionStore | None = None,
    agent_cache: AgentCache | None = None,
    liveness_lookup: Callable[[list[str]], dict[str, SessionLiveness]] | None = None,
    comment_store: CommentStore | None = None,
    runner_tunnel_tokens: frozenset[str] | None = None,
    runner_exit_reports: RunnerExitReports | None = None,
    host_registry: HostRegistry | None = None,
    project_store: ProjectStore | None = None,
    background_title_coordinator: BackgroundSessionTitleCoordinator | None = None,
) -> None:
    """Register the core session routes on router."""

    async def _check_initial_input(request: Request, event: SessionEventInput | None) -> None:
        """Refuse a malformed first input before the session exists."""
        from starlette.datastructures import UploadFile as FormUploadFile

        form = (
            await request.form()
            if request.headers.get("content-type", "").startswith("multipart/form-data")
            else None
        )
        files = form.getlist("initial_files") if form is not None else []
        if event is None:
            if files:
                raise OmnigentError(
                    "initial_files requires initial_input", code=ErrorCode.INVALID_INPUT
                )
            return
        if getattr(request.app.state, "startup_inputs", None) is None:
            raise OmnigentError(
                "durable initial input is not configured", code=ErrorCode.INVALID_INPUT
            )
        if files and (
            file_store is None or not all(isinstance(file, FormUploadFile) for file in files)
        ):
            raise OmnigentError(
                "initial_files must contain uploaded files", code=ErrorCode.INVALID_INPUT
            )

    async def _accept_initial_input(
        request: Request, session_id: str, event: SessionEventInput | None, user_id: str | None
    ) -> str | None:
        """Save a checked first input, deleting the new session if that fails."""
        if event is None:
            return None
        startup = request.app.state.startup_inputs
        try:
            form = (
                await request.form()
                if request.headers.get("content-type", "").startswith("multipart/form-data")
                else None
            )
            blocks = []
            for file in form.getlist("initial_files") if form is not None else []:
                assert file_store is not None  # _check_initial_input refused files without one
                resource = await request.app.state.initial_file_upload(request, session_id, file)
                stored = await asyncio.to_thread(
                    file_store.get, resource["id"], session_id=session_id
                )
                assert stored is not None
                blocks.append(
                    {
                        "type": "input_image"
                        if (stored.content_type or "").startswith("image/")
                        else "input_file",
                        "file_id": stored.id,
                        "filename": stored.filename,
                    }
                )
            if blocks:
                event = event.model_copy(
                    update={
                        "data": {
                            **event.data,
                            "content": [*blocks, *event.data.get("content", [])],
                        }
                    }
                )
            saved = await startup.enqueue(
                session_id, event, user_id=user_id, headers=request.headers
            )
            return saved.id
        except Exception:
            # The create fails, so leave no session (or uploaded file) for a retry
            # to duplicate.
            if file_store is not None:
                blob_keys = await asyncio.to_thread(file_store.delete_all_for_session, session_id)
                if artifact_store is not None:
                    for blob_key in blob_keys:
                        with contextlib.suppress(Exception):
                            await asyncio.to_thread(artifact_store.delete, blob_key)
            await conversation_store.delete_conversation(session_id)
            raise

    async def _schedule_managed_launch(
        request: Request,
        *,
        session_id: str,
        agent_id: str | None,
        user_id: str | None,
        sandbox_provider: str | None,
        workspaces: list[str],
        requested_host_id: str | None = None,
    ) -> None:
        """
        Provision a managed sandbox host for a just-created session.

        Shared by the two create paths and the fork path: the JSON create
        (an existing ``agent_id``), the multipart bundle create (a
        freshly-created session-scoped ``agent_id``), and a fork (the
        clone's own session-scoped ``agent_id``). Validates that managed
        hosts are configured and the provider is offered, records the
        repository workspace for relaunch, seeds the launch-progress
        indicator, and schedules the background ``_run_managed_launch`` —
        returning immediately, since provisioning takes tens of seconds
        and must not block the POST. Config problems and malformed repo
        workspaces fail the POST synchronously (4xx).

        :param request: The originating request (for ``app.state``
            lookups).
        :param session_id: The newly-created session id to bind the host
            to, e.g. ``"conv_abc123"``.
        :param agent_id: The session's bound agent id (built-in for the
            JSON create path, session-scoped for the bundle and fork
            paths); the managed runner fetches its spec over the tunnel
            either way.
        :param user_id: Authenticated caller, or ``None`` on an
            auth-disabled server (registers under the reserved local
            owner).
        :param sandbox_provider: Provider to provision, or ``None`` for
            the server's first configured provider.
        :param workspaces: Managed workspaces — git repository URLs
            (each optionally ``#<branch>``) cloned into the sandbox in
            parallel; empty for an empty sandbox. One repo becomes the
            session's working directory; several are cloned as siblings
            and the working directory is the parent that holds them.
        :param requested_host_id: Host id the caller chose for the sandbox
            host (already checked against existing hosts),
            or ``None`` to let the launch mint one.
        :raises OmnigentError: If managed hosts aren't configured or the
            provider isn't offered.
        """
        sandbox_config = getattr(request.app.state, "sandbox_config", None)
        host_store_for_managed = getattr(request.app.state, "host_store", None)
        managed_launches = getattr(request.app.state, "managed_launches", None)
        if sandbox_config is None or host_store_for_managed is None or managed_launches is None:
            raise OmnigentError(
                "managed hosts are not configured on this server — add a "
                "'sandbox:' section to the server config",
                code=ErrorCode.INVALID_INPUT,
            )
        from omnigent.server.auth import RESERVED_USER_LOCAL
        from omnigent.server.managed_hosts import (
            REQUESTED_HOST_ID_LABEL_KEY,
            managed_repo_labels,
            parse_repo_workspace,
        )

        # Reject an unconfigured provider on the POST rather than in the
        # background launch.
        if sandbox_provider is not None and sandbox_config.for_provider(sandbox_provider) is None:
            offered = ", ".join(sandbox_config.launchable_providers()) or "none"
            raise OmnigentError(
                f"sandbox provider '{sandbox_provider}' is not configured "
                f"on this server — available: {offered}",
                code=ErrorCode.INVALID_INPUT,
            )
        # Reject several repos on a provider that clones only one, with a clear
        # 4xx (the web picker already caps this per provider; this guards direct
        # API callers). Resolve the provider the launch will actually use.
        if len(workspaces) > 1:
            resolved = sandbox_provider or sandbox_config.default.provider
            caps = sandbox_config.provider_ui_capabilities().get(resolved or "", {})
            if not caps.get("multi_repo", False):
                raise OmnigentError(
                    f"sandbox provider '{resolved}' clones only one repository; "
                    "select a single repository or choose a provider that supports several",
                    code=ErrorCode.INVALID_INPUT,
                )
        # A managed workspace is a repository URL (schema-validated) the
        # launch clones inside the sandbox; parse each now so a malformed
        # URL is a synchronous 4xx, not a background failure.
        repos = [parse_repo_workspace(w) for w in workspaces]
        managed_labels: dict[str, str] = {}
        if requested_host_id is not None:
            managed_labels[REQUESTED_HOST_ID_LABEL_KEY] = requested_host_id
        if workspaces:
            # The session row's workspace is overwritten with the CLONED path at
            # bind time; record the raw request value(s) so a sandbox relaunch
            # can re-clone the same repositories. Stored one label per repo (not
            # a single joined value) so the 256-char label-value cap can't
            # silently truncate the list and drop repos on relaunch.
            managed_labels.update(managed_repo_labels(workspaces))
        if managed_labels:
            await asyncio.to_thread(
                conversation_store.set_labels,
                session_id,
                managed_labels,
            )
        if getattr(request.app.state, "startup_inputs", None) is not None:
            from omnigent.server.startup_inputs import STARTUP_LABEL

            await asyncio.to_thread(
                conversation_store.set_labels, session_id, {STARTUP_LABEL: "pending"}
            )
        managed_launches.begin(session_id)
        # Seed the launch-progress indicator before the background task
        # starts, so the first GET snapshot (the Web UI navigates to the
        # session page immediately after this 201) already carries the
        # "provisioning" stage and the provider being launched.
        _publish_sandbox_status(
            session_id,
            "provisioning",
            provider=sandbox_provider or sandbox_config.default.provider,
        )
        launch = _run_managed_launch(
            session_id=session_id,
            # On auth-disabled servers user_id is None; the sandbox
            # host registers under the reserved local owner.
            owner=user_id if user_id is not None else RESERVED_USER_LOCAL,
            sandbox_config=sandbox_config,
            repos=repos,
            tracker=managed_launches,
            conversation_store=conversation_store,
            host_store=host_store_for_managed,
            host_registry=getattr(request.app.state, "host_registry", None),
            tunnel_registry=getattr(request.app.state, "tunnel_registry", None),
            provider=sandbox_provider,
            agent_store=agent_store,
            agent_id=agent_id,
            host_id=requested_host_id,
        )
        _start_managed_launch_task(
            session_id,
            launch,
            conversation_store=conversation_store,
            tracker=managed_launches,
            startup=getattr(request.app.state, "startup_inputs", None),
        )

    async def _check_requested_host_id(
        request: Request, requested_host_id: str, user_id: str | None
    ) -> None:
        """
        Reject a caller-chosen managed host id the launch could not register.

        Not an idempotency key: the host row is written by the background
        launch, so a retry could not find the session it would replay.

        :param request: The originating request (for ``app.state`` lookups).
        :param requested_host_id: The create's ``requested_host_id``.
        :param user_id: The caller, who will own the host.
        :raises OmnigentError: ``ALREADY_EXISTS`` if a host already has the id,
            or one of the caller's hosts already has its derived name.
        """
        from omnigent.server.auth import RESERVED_USER_LOCAL
        from omnigent.server.managed_hosts import managed_host_name

        host_store = getattr(request.app.state, "host_store", None)
        if host_store is None:
            return
        name = managed_host_name(requested_host_id)
        if await asyncio.to_thread(
            host_store.host_identity_taken,
            host_id=requested_host_id,
            user_id=user_id if user_id is not None else RESERVED_USER_LOCAL,
            name=name,
        ):
            raise OmnigentError(
                f"host {requested_host_id} or its name {name} is already in use",
                code=ErrorCode.ALREADY_EXISTS,
            )

    async def _bind_and_launch_on_caller_host(
        request: Request,
        *,
        user_id: str | None,
        session_id: str,
        host_id: str,
        workspace: str | None,
        harness: str | None,
    ) -> tuple[str, bool] | None:
        from omnigent.server.routes._sessions.helpers import _relaunch_locks

        # A switch can win between creating the row and this launch. Read the
        # current binding under the same lock used by the switch.
        async with _relaunch_locks.setdefault(session_id, asyncio.Lock()):
            return await _bind_and_launch_on_caller_host_locked(
                request,
                user_id=user_id,
                session_id=session_id,
                host_id=host_id,
                workspace=workspace,
                harness=harness,
            )

    async def _bind_and_launch_on_caller_host_locked(
        request: Request,
        *,
        user_id: str | None,
        session_id: str,
        host_id: str,
        workspace: str | None,
        harness: str | None,
    ) -> tuple[str, bool] | None:
        """
        Bind a just-created session to a caller-supplied host and launch.

        Shared by both create forms of ``POST /v1/sessions``: the JSON
        path and the multipart bundle path, so a bundled create with
        ``metadata.host_id`` launches a runner exactly like the JSON
        create does. Authorizes via ``resolve_host_launch`` (caller must
        own the host AND the session — same path as
        ``POST /v1/hosts/{host_id}/runners``), atomically sets
        ``runner_id`` (WHERE runner_id IS NULL closes the TOCTOU), then
        sends the ``host.launch_runner`` frame and waits for the host's
        verdict.

        Lenient on every launch failure: the picker's readiness data can
        be stale (the user may have run ``omnigent setup`` since the host
        last connected), so the create is never blocked. The session
        keeps the binding; the first message drives the real runner
        start, and if the host still refuses there, that path consults
        the daemon and persists a transcript error (see post_event's
        relaunch branch). No create-time harness gating.

        :param request: The create request (for ``app.state`` lookups).
        :param user_id: Authenticated caller, or ``None`` when auth is
            disabled.
        :param session_id: The newly-created session id, whose row
            already carries ``host_id`` and ``workspace``.
        :param host_id: The caller-supplied host to launch on.
        :param workspace: The session's persisted workspace. ``None``
            is impossible for a schema-valid row (the check constraint
            requires it with ``host_id``) and raises.
        :param harness: Canonical harness for the host-side
            configuration check, or ``None`` to skip it.
        :returns: ``(runner_id, launch_failed)`` after the bind, or
            ``None`` when the server has no host registry/store wired
            (minimal test wirings — nothing was attempted).
        :raises OmnigentError: ``CONFLICT`` when a runner is already
            bound; ``INTERNAL_ERROR`` on a NULL workspace.
        :raises HTTPException: 403/404 from ``resolve_host_launch``.
        """
        host_registry = getattr(request.app.state, "host_registry", None)
        host_store_inst = getattr(request.app.state, "host_store", None)
        if host_registry is None or host_store_inst is None:
            return None
        from omnigent.host.frames import (
            HostLaunchRunnerFrame,
            encode_host_frame,
        )
        from omnigent.runner.identity import token_bound_runner_id
        from omnigent.server.routes._host_launch import (
            LAUNCH_TIMEOUT_ENV_VAR,
            resolve_host_launch,
            resolve_launch_timeout_s,
        )

        with creation_stage("create_acl_ms"):
            target = await asyncio.to_thread(
                resolve_host_launch,
                user_id=user_id,
                host_id=host_id,
                session_id=session_id,
                host_store=host_store_inst,
                host_registry=host_registry,
                conversation_store=conversation_store,
                permission_store=permission_store,
            )
        conn = target.conn
        from omnigent.server.session_harness_accounts import (
            selected_harness_account,
            validate_harness_account_on_connection,
        )

        account_id = selected_harness_account(target.conv.labels)
        if account_id is not None:
            if target.conv.host_id != conn.host_id or target.host.sandbox_provider is not None:
                raise OmnigentError("Chat machine binding changed", code=ErrorCode.CONFLICT)
            await validate_harness_account_on_connection(host_registry, conn, harness, account_id)
        await host_registry.admit_launch(conn, session_id)
        binding_token = secrets.token_urlsafe(32)
        runner_id = token_bound_runner_id(binding_token)
        # Atomic bind (WHERE runner_id IS NULL) closes the TOCTOU.
        bound = await asyncio.to_thread(
            conversation_store.set_runner_id,
            session_id,
            runner_id,
        )
        if not bound:
            raise OmnigentError(
                f"Session {session_id!r} already has a runner bound",
                code=ErrorCode.CONFLICT,
            )
        set_current_runner_id(runner_id)
        add_audit_attrs(runner_id=runner_id)
        _logger.info(
            "Session bound to runner",
            extra=debug_event(
                "session_runner_bound",
                session_id=session_id,
                runner_id=runner_id,
                operation="create",
                stage="runner_launch",
            ),
        )
        request_id = secrets.token_hex(8)
        future: asyncio.Future[dict[str, str | None]] = asyncio.get_running_loop().create_future()
        conn.pending_launches[request_id] = future
        if workspace is None:  # pragma: no cover — schema guards
            raise OmnigentError(
                "session has host_id but no workspace; "
                "schema constraint should have prevented this",
                code=ErrorCode.INTERNAL_ERROR,
            )
        launch_frame = encode_host_frame(
            HostLaunchRunnerFrame(
                request_id=request_id,
                binding_token=binding_token,
                workspace=workspace,
                session_id=session_id,
                # Lets the host refuse an unconfigured harness before
                # spawning. None (agent not resolvable) skips the
                # host-side check.
                harness=harness,
                harness_account_id=account_id,
                inference_config=(
                    target.conv.inference_snapshot["runtime_config"]
                    if target.conv.inference_snapshot
                    else None
                ),
                # The session had no runner bound, so nothing is superseded.
                superseded_runner_ids=(),
            )
        )
        launch_timeout_s = resolve_launch_timeout_s()
        try:
            host_registry.send_text(conn, launch_frame)
            launch_result = await asyncio.wait_for(future, timeout=launch_timeout_s)
        except ConnectionError as exc:
            launch_result = {"status": "failed", "error": str(exc)}
        except TimeoutError:
            launch_result = {
                "status": "failed",
                "error": (
                    f"host launch timed out after {launch_timeout_s:g}s "
                    f"(raise {LAUNCH_TIMEOUT_ENV_VAR} if this launch needs longer)"
                ),
            }
        finally:
            conn.pending_launches.pop(request_id, None)
            if not future.done():
                future.cancel()
        launch_failed = launch_result.get("status") == "failed"
        if launch_failed:
            # The runner failed to come up (generic launch-failure path with no
            # structured error_code), blocking the session at launch. A coded
            # deployment failure (harness_not_configured, etc.) is attributed
            # CONFIG where it raises as OmnigentError.
            _logger.warning(
                "Host %s failed to launch runner for session %s: %s",
                host_id,
                session_id,
                launch_result.get("error"),
                extra=debug_event(
                    "runner_launch_failed",
                    session_id=session_id,
                    runner_id=runner_id,
                    stage="runner_launch",
                    error_code=launch_result.get("error_code") or "host_launch_failed",
                    error_category=ErrorCategory.RUNNER.value,
                    error_impact=ErrorImpact.BLOCKING.value,
                    error_phase=ErrorPhase.RUNNER_LAUNCH.value,
                ),
            )
        return runner_id, launch_failed

    @router.post(
        "/sessions/orchestrated",
        status_code=201,
        response_model=None,
        include_in_schema=False,
        dependencies=[Depends(require_json_content_type), Depends(require_trusted_origin)],
    )
    async def create_orchestrated_session(
        request: Request,
    ) -> SessionResponse | CreatedSessionResponse:
        """Use a distinct route so unsupported servers reject before creation."""
        if not request.headers.get(ORCHESTRATION_SOURCE_HEADER):
            raise OmnigentError(
                "Independent sessions require an orchestration source", code=ErrorCode.FORBIDDEN
            )
        return await create_session(request)

    @router.post(
        "/sessions",
        status_code=201,
        response_model=None,
        # CSRF hardening: this route dispatches on Content-Type (JSON vs
        # multipart bundled-create), so reject text/plain and other simple
        # types up front while still allowing both legitimate body shapes.
        # The multipart shape is CORS-safelisted, so the content-type guard
        # alone can't stop a cross-site bundle upload — require_trusted_origin
        # closes that gap (allows absent Origin for non-browser SDK/runner
        # clients; in local mode a present Origin must be loopback).
        dependencies=[
            Depends(require_json_or_multipart_content_type),
            Depends(require_trusted_origin),
        ],
    )
    async def create_session(
        request: Request,
    ) -> SessionResponse | CreatedSessionResponse:
        """
        Create a session.

        ``application/json`` preserves the existing contract: bind to
        an already-registered agent by ``agent_id`` and return the full
        session snapshot. ``multipart/form-data`` is the Alpha
        runner-state create path: the request carries a JSON
        ``metadata`` part and a ``bundle`` file part, then the server
        stores the bundle and creates the conversation row plus
        session-scoped agent row in one database transaction.

        :param request: FastAPI request containing either JSON or
            multipart form data.
        :returns: :class:`SessionResponse` for JSON create, or
            :class:`CreatedSessionResponse` for bundled create.
        :raises OmnigentError: If metadata, bundle, or agent lookup
            validation fails, artifact storage is unavailable, or
            database creation fails.
        """
        user_id = _require_user(request, auth_provider)
        content_type = request.headers.get("content-type", "").split(";", 1)[0].lower()
        if (
            content_type == "multipart/form-data"
            and ORCHESTRATION_SOURCE_HEADER in request.headers
        ):
            raise OmnigentError(
                "Independent sessions require agent_id", code=ErrorCode.INVALID_INPUT
            )
        form = await request.form(max_files=21) if content_type == "multipart/form-data" else None
        if form is not None and (form.get("bundle") is not None or "initial_files" not in form):
            result = await _create_bundled_session_from_multipart(request, user_id)
            # Surface the freshly-minted session id (the request path has no
            # {session_id} on create); the middleware promotes a bag session_id
            # to the audit row's session_id column.
            add_audit_attrs(session_id=result.session_id, agent=result.agent_id)
            return result

        if form is not None and not isinstance(form.get("metadata"), str):
            raise HTTPException(status_code=422, detail=[_multipart_missing_detail("metadata")])
        try:
            payload = (
                json.loads(str(form.get("metadata", "{}")))
                if form is not None
                else await request.json()
            )
        except json.JSONDecodeError as exc:
            raise HTTPException(
                status_code=422,
                detail=[
                    {
                        "type": "json_invalid",
                        "loc": ["body"],
                        "msg": "Invalid JSON",
                        "input": None,
                    },
                ],
            ) from exc
        # A null project_id keeps the same request and error shape as an absent key.
        create_model = (
            ProjectSessionCreateRequest
            if isinstance(payload, dict) and payload.get("project_id") is not None
            else SessionCreateRequest
        )
        try:
            body = create_model.model_validate(payload)
        except ValidationError as exc:
            # Context can contain unserializable exceptions. Never echo a saved send's payload.
            token = web_create_token(payload.get("labels")) if isinstance(payload, dict) else None
            raise HTTPException(
                status_code=422,
                detail=exc.errors(include_context=False, include_input=token is None),
            ) from exc

        if (
            ORCHESTRATION_SOURCE_HEADER in request.headers
            or NATIVE_ROTATION_SOURCE_HEADER in request.headers
        ):
            return await _create_registered_session(request, user_id, body)
        result = await create_once(
            request,
            conversation_store,
            permission_store,
            user_id,
            body,
            lambda: _create_registered_session(request, user_id, body),
        )
        if not isinstance(result, Replay):
            return result
        conv = await _replay_conversation(result, user_id, body.labels[CREATE_TOKEN])
        snapshot = await _get_session_snapshot(
            conversation_store,
            conv.id,
            LEVEL_OWNER if user_id is not None else None,
            agent_store,
            agent_cache,
            conversation=conv,
            include_items=False,
            include_live_status=False,
            include_usage=False,
            viewer_id=user_id,
            request=request,
        )
        snapshot.initial_input_id = result.initial_input_id
        add_audit_attrs(session_id=conv.id, agent=result.agent_id)
        return snapshot

    async def _replay_conversation(
        receipt: Replay, user_id: str | None, token: str
    ) -> Conversation:
        try:
            conv = await owned_account_session(receipt.session_id, user_id)
        except OmnigentError as exc:
            if exc.code in {ErrorCode.FORBIDDEN, ErrorCode.NOT_FOUND}:
                raise _session_not_found() from exc
            raise
        if conv.labels.get(CREATE_TOKEN) != token or conv.agent_id != receipt.agent_id:
            raise OmnigentError("The original chat changed.", code=ErrorCode.CONFLICT)
        return conv

    async def _create_registered_session(
        request: Request, user_id: str | None, body: SessionCreateInput
    ) -> SessionResponse:
        orchestration_source = request.headers.get(ORCHESTRATION_SOURCE_HEADER)
        if orchestration_source is not None:
            source = await asyncio.to_thread(
                require_orchestration_source,
                request,
                user_id,
                conversation_store,
                permission_store,
            )
            if body.parent_session_id is not None:
                raise OmnigentError(
                    "Orchestration creates independent sessions", code=ErrorCode.INVALID_INPUT
                )
            if body.host_type == "managed":
                deployment = getattr(request.app.state, "sandbox_config", None)
                if deployment is None or not deployment.managed_launch_supported:
                    raise OmnigentError(
                        "Managed sandboxes are unavailable; configure a sandbox provider "
                        "or use placement='same_host'",
                        code=ErrorCode.INVALID_INPUT,
                    )

        # Checked before the session exists so a rejected create leaves nothing
        # behind.
        await _check_initial_input(request, body.initial_input)
        if body.requested_host_id is not None:
            await _check_requested_host_id(request, body.requested_host_id, user_id)
        if orchestration_source is not None:
            # Recheck source permissions and placement after asynchronous validation.
            source = await asyncio.to_thread(
                require_orchestration_source,
                request,
                user_id,
                conversation_store,
                permission_store,
            )
            if body.initial_items:
                raise OmnigentError(
                    "Use initial_input for the first task", code=ErrorCode.INVALID_INPUT
                )
            if body.initial_input is not None:
                from omnigent.server.session_orchestration import orchestration_message

                first = body.initial_input
                content = first.data.get("content")
                if (
                    first.type != "message"
                    or first.data.get("role") != "user"
                    or not isinstance(content, list)
                    or len(content) != 1
                    or not isinstance(content[0], dict)
                    or content[0].get("type") != "input_text"
                ):
                    raise OmnigentError(
                        "The first task must be text", code=ErrorCode.INVALID_INPUT
                    )
                body.initial_input = orchestration_message(source.id, content[0].get("text"))
            if body.host_type == "external":
                placement = await asyncio.to_thread(
                    routing_host_session, source, conversation_store
                )
                if placement is None or not placement.host_id or not placement.workspace:
                    raise OmnigentError(
                        "Sender needs a connected host and workspace", code=ErrorCode.INVALID_INPUT
                    )
                try:
                    body = type(body).model_validate(
                        {
                            **body.model_dump(exclude_unset=True),
                            "host_id": placement.host_id,
                            "workspace": placement.workspace,
                        }
                    )
                except ValidationError as exc:
                    raise OmnigentError(
                        "Sender host/workspace is invalid for independent creation",
                        code=ErrorCode.INVALID_INPUT,
                    ) from exc
        creation_metadata(parent_session_id=body.parent_session_id, host_type=body.host_type)
        resp, conv = await _create_session_from_existing_agent(
            conversation_store,
            agent_store,
            runner_router,
            body,
            request,
            agent_cache=agent_cache,
            user_id=user_id,
            permission_store=permission_store,
            liveness_lookup=liveness_lookup,
            file_store=file_store,
            artifact_store=artifact_store,
            background_title_coordinator=background_title_coordinator,
            project_store=project_store,
        )
        # Notify the runner about the new session so it can resolve
        # the spec and cache sub_agent_name before the first turn.
        # Without this, the runner doesn't know this session exists
        # until the first forwarded event.
        # Mark the terminal spin-up flag at creation — the earliest
        # possible point — for a host-launched terminal-first session
        # (claude-native / codex-native). The runner's own pending emit
        # arrives much later (after host launch, runner boot, spec
        # resolve, and harness spawn — each a round-trip), so the spinner
        # would otherwise only flash for the sub-second window before the
        # already-spawned terminal resolves. Gated on host_id because the
        # runner only auto-creates (and thus only clears) a terminal for
        # host-launched sessions; a CLI-bound terminal-first session
        # manages its own terminal and would strand the flag. Clears come
        # from the runner's finally, the relay's resource.created
        # self-heal, or the host-launch-failure path below.
        _terminal_first_create = (
            conv is not None
            and body.host_id is not None
            and conv.labels.get(_CLAUDE_NATIVE_UI_LABEL_KEY) == _CLAUDE_NATIVE_UI_LABEL_VALUE
        )
        if _terminal_first_create:
            _publish_terminal_pending(resp.id, True)
        # Native replacements initialize once, at the forwarder's bind PATCH,
        # after it has associated the fresh id with the live bridge.
        rotating = NATIVE_ROTATION_SOURCE_HEADER in request.headers
        _rc = (
            None
            if rotating
            else await _get_runner_client(
                resp.id,
                runner_router,
                conversation=conv,
            )
        )
        if _rc is not None and conv is not None:
            # Send the full session-init envelope (not the legacy id-only body)
            # so the runner seeds the first spawn from current session state —
            # notably the persisted /model override and a cross-harness
            # harness_override — rather than relying on a best-effort reverse
            # GET whose failure would silently reintroduce the first-turn
            # respawn. Older runners ignore the extra ``session_init`` key and
            # still read the top-level id fields.
            # A session not yet bound to an agent keeps the id-only body: the
            # envelope builder requires an agent_id.
            init_body: dict[str, Any] = {
                "session_id": resp.id,
                "agent_id": conv.agent_id,
                "sub_agent_name": conv.sub_agent_name,
            }
            if conv.agent_id is not None:
                try:
                    # ``initial_items`` are already persisted and forwarded by
                    # now, so suppress the runner's recovery turn or they run
                    # twice.
                    init_body = build_runner_session_init_payload(
                        conv,
                        server_version=VERSION,
                        suppress_recovery_turn=True,
                    )
                except Exception:
                    # Must not fail the create, but the degradation loses the
                    # seeded override — surface it instead of silently
                    # downgrading (a bare ValueError catch would swallow a
                    # pydantic ValidationError here).
                    _logger.warning(
                        "session-init envelope build failed for %s; falling back to the "
                        "id-only body (a model-pinned first turn may respawn)",
                        resp.id,
                        exc_info=True,
                    )
            try:
                await _rc.post("/v1/sessions", json=init_body, timeout=10.0)
            except (httpx.HTTPError, ConnectionError):
                _logger.warning(
                    "Failed to notify runner about session %s",
                    resp.id,
                    exc_info=True,
                )
        # Grant the creator ownership BEFORE any host launch so the
        # launch's session-ownership check (shared with
        # POST /v1/hosts/{host_id}/runners via resolve_host_launch)
        # sees the grant.
        if permission_store is not None and user_id is not None:
            with creation_stage("create_identity_ms"):
                await asyncio.to_thread(permission_store.ensure_user, user_id)
            with creation_stage("create_acl_ms"):
                grant = await asyncio.to_thread(
                    permission_store.grant,
                    user_id,
                    resp.id,
                    LEVEL_OWNER,
                )
            resp.permission_level = grant.level
        resp.initial_input_id = await _accept_initial_input(
            request, resp.id, body.initial_input, user_id
        )
        # Managed host: schedule a BACKGROUND sandbox provision bound
        # to this session and return immediately — provisioning takes
        # tens of seconds and must not block the create POST. The
        # background task binds host + workspace to the session row
        # and launches the runner once the sandbox host registers; a
        # message POST racing the provision rendezvouses on the
        # tracker entry registered here (see post_event). Config
        # problems and malformed repo workspaces still fail the POST
        # synchronously.
        launch_host_id = body.host_id
        try:
            if body.host_type == "managed" and resp.runner_id is None:
                await _schedule_managed_launch(
                    request,
                    session_id=resp.id,
                    agent_id=conv.agent_id if conv is not None else None,
                    user_id=user_id,
                    sandbox_provider=body.sandbox_provider,
                    workspaces=body.managed_repo_workspaces(),
                    requested_host_id=body.requested_host_id,
                )
        finally:
            # Push the new session to this user's other open tabs (see the
            # multipart path above for the rationale) once its managed labels
            # are written, so a tab that lists it on this push sees the row the
            # create returns. Still pushed when the managed guard fails: the
            # owned row stays visible either way (see the grant above).
            _announce_session_added(user_id, resp.id)

        # Host launch: if a host is targeted (caller-supplied or
        # managed) and no runner is bound yet, authorize (caller must
        # own the host AND the session), atomically bind, then launch.
        # Same authorization path as POST /v1/hosts/{host_id}/runners.
        if launch_host_id is not None and resp.runner_id is None:
            launched = await _bind_and_launch_on_caller_host(
                request,
                user_id=user_id,
                session_id=resp.id,
                host_id=launch_host_id,
                # Already written by _create_session_from_existing_agent;
                # only runner_id still needs the atomic set inside.
                workspace=resp.workspace,
                # Already canonical (see _resolve_harness).
                harness=resp.harness,
            )
            if launched is not None:
                runner_id, launch_failed = launched
                if launch_failed and _terminal_first_create:
                    # The runner never booted, so its pending=False clear
                    # will never fire. Clear the spin-up flag here so a
                    # failed launch doesn't strand the Terminal-pill
                    # spinner. No-op when we never set it.
                    _publish_terminal_pending(resp.id, False)
                resp.runner_id = runner_id
                resp.host_id = launch_host_id
            if body.initial_input is not None:
                request.app.state.startup_inputs.host_changed(request.app, launch_host_id)

        # Default-public grant only once every launch step has been accepted, so a
        # rejected request never leaves a public session behind. Sub-agent
        # children follow their parent's grants instead.
        if (
            user_id is not None
            and body.parent_session_id is None
            and orchestration_source is None
            and not rotating
        ):
            await _grant_default_public(
                request.app.state,
                permission_store,
                resp.id,
                managed=body.host_type == "managed",
                workspace=conv.workspace if conv is not None else None,
                host_id=launch_host_id,
            )
        add_audit_attrs(session_id=resp.id, agent=resp.agent_id)
        return resp

    async def _create_bundled_session_from_multipart(
        request: Request,
        user_id: str | None,
    ) -> CreatedSessionResponse:
        """
        Handle multipart ``POST /v1/sessions`` with inline agent upload.

        :param request: FastAPI request containing ``metadata`` and
            ``bundle`` form parts.
        :param user_id: Authenticated caller, e.g.
            ``"alice@example.com"``. Used to authorize
            ``metadata.parent_session_id`` and enforce
            runner ownership on parent inheritance.
        :returns: :class:`CreatedSessionResponse` with the new
            session id.
        :raises HTTPException: 422 when a required multipart part is
            absent.
        :raises OmnigentError: If metadata or bundle validation
            fails, or ``parent_session_id`` fails authorization.
        """
        if artifact_store is None:
            raise OmnigentError(
                "artifact store is not configured",
                code=ErrorCode.INTERNAL_ERROR,
            )
        form = await request.form()
        metadata = form.get("metadata")
        bundle = form.get("bundle")
        missing = [
            _multipart_missing_detail(field)
            for field, value in (("metadata", metadata), ("bundle", bundle))
            if value is None
        ]
        if missing:
            raise HTTPException(status_code=422, detail=missing)
        if not isinstance(metadata, str):
            raise HTTPException(status_code=422, detail=[_multipart_missing_detail("metadata")])
        if not isinstance(bundle, StarletteUploadFile):
            raise HTTPException(status_code=422, detail=[_multipart_missing_detail("bundle")])
        try:
            parsed_metadata = _parse_session_create_metadata(metadata)
        except OmnigentError as exc:
            # Pydantic's formatted error can quote the draft or attachment metadata.
            if CREATE_TOKEN not in metadata or not isinstance(exc.__cause__, ValidationError):
                raise
            first = exc.__cause__.errors(include_context=False, include_input=False)[0]
            field = ".".join(map(str, first["loc"])) or "metadata"
            raise OmnigentError(
                f"Invalid session {field}: {first['msg']}", code=exc.code
            ) from None
        result = await create_once(
            request,
            conversation_store,
            permission_store,
            user_id,
            parsed_metadata,
            lambda: _create_bundled_session(request, user_id, parsed_metadata, bundle),
        )
        if isinstance(result, CreatedSessionResponse):
            return result
        assert isinstance(result, Replay)
        await _replay_conversation(result, user_id, parsed_metadata.labels[CREATE_TOKEN])
        agent = await asyncio.to_thread(agent_store.get, result.agent_id)
        if agent is None:
            raise _session_not_found()
        return CreatedSessionResponse(
            session_id=result.session_id,
            agent_id=result.agent_id,
            agent_name=agent.name,
            initial_input_id=result.initial_input_id,
        )

    async def _create_bundled_session(
        request: Request,
        user_id: str | None,
        parsed_metadata: SessionCreateMetadata,
        bundle: StarletteUploadFile,
    ) -> CreatedSessionResponse:
        assert artifact_store is not None
        creation_metadata(
            parent_session_id=parsed_metadata.parent_session_id,
            host_type=parsed_metadata.host_type,
        )
        from omnigent.server.routes._session_create_validation import (
            resolve_project_session_create,
        )

        project_resolution = await resolve_project_session_create(
            body=parsed_metadata,
            user_id=user_id,
            project_store=project_store,
        )
        parsed_metadata = project_resolution.body
        await _check_initial_input(request, parsed_metadata.initial_input)
        creation_metadata(
            parent_session_id=parsed_metadata.parent_session_id,
            host_type=parsed_metadata.host_type,
        )
        _reject_reserved_cost_control_label_seed(parsed_metadata.labels)
        _reject_server_reserved_label_seed(parsed_metadata.labels)

        inherited_runner_id: str | None = None
        parent_conv = None
        if parsed_metadata.parent_session_id is not None:
            parent_conv, inherited_runner_id = await _authorize_bundled_parent_and_inherit_runner(
                parsed_metadata.parent_session_id,
                user_id=user_id,
                permission_store=permission_store,
                conversation_store=conversation_store,
                runner_router=runner_router,
            )

        bundle_bytes = await bundle.read()
        # Validate the bundle BEFORE any row exists: the external-host
        # branch below needs the spec's os_env.cwd for workspace
        # validation, and _create_session_from_bundle reuses the parsed
        # spec so the tarball isn't extracted twice.
        spec = await asyncio.to_thread(
            validate_agent_bundle,
            bundle_bytes,
            enforce_handler_allowlist=True,
        )

        if parsed_metadata.mcp_registry_services:
            from omnigent.mcp_selection import registry_selection_labels, selected_mcp_spec
            from omnigent.server.routes.session_mcp_servers import _require_registry_service

            for service_id in parsed_metadata.mcp_registry_services:
                await _require_registry_service(request, service_id, user_id)
            labels = {
                **parsed_metadata.labels,
                **registry_selection_labels(spec, parsed_metadata.mcp_registry_services),
            }
            parsed_metadata = parsed_metadata.model_copy(update={"labels": labels})
            spec = selected_mcp_spec(spec, labels)

        # Caller-supplied external host: validate the workspace against
        # the uploaded spec's os_env boundary BEFORE creating the row
        # (mirroring the JSON path — a bad workspace never produces a
        # session) and persist the canonical path the host returned.
        if parsed_metadata.host_id is not None:
            from omnigent.server.routes._session_create_validation import (
                validate_uploaded_bundle_host_workspace,
            )

            os_env = getattr(spec, "os_env", None)
            canonical_workspace = await validate_uploaded_bundle_host_workspace(
                user_id=user_id,
                host_id=parsed_metadata.host_id,
                workspace=parsed_metadata.workspace,
                spec_cwd=getattr(os_env, "cwd", None) if os_env is not None else None,
                host_store=getattr(request.app.state, "host_store", None),
                host_registry=getattr(request.app.state, "host_registry", None),
            )
            parsed_metadata = parsed_metadata.model_copy(update={"workspace": canonical_workspace})

        from omnigent.server.mcp_compatibility import (
            registry_services,
            require_registry_mcp_runtime,
        )

        require_registry_mcp_runtime(
            registry_services(spec),
            host_id=parsed_metadata.host_id,
            runner_id=inherited_runner_id,
            host_registry=getattr(request.app.state, "host_registry", None),
            tunnel_registry=getattr(request.app.state, "tunnel_registry", None),
        )

        from omnigent.server.routes.sandbox_inference import prepare_create_inference

        inference_snapshot, inference_model = await prepare_create_inference(
            request,
            parsed_metadata,
            spec,
            user_id,
            conversation_store,
            model_override=parsed_metadata.model_override,
        )
        from omnigent.models.model_catalog import spec_harness
        from omnigent.server.routes._session_harness_readiness import (
            validate_create_harness_readiness,
        )

        await validate_create_harness_readiness(
            harness=spec_harness(spec),
            host_id=parsed_metadata.host_id,
            parent_session_id=parsed_metadata.parent_session_id,
            inherited_runner_id=inherited_runner_id,
            user_id=user_id,
            conversation_store=conversation_store,
            host_store=getattr(request.app.state, "host_store", None),
            parent=parent_conv,
        )
        if parsed_metadata.codex_service_tier is not None and spec_harness(spec) != "codex-native":
            raise OmnigentError("Speed requires Codex native", code=ErrorCode.INVALID_INPUT)
        if parsed_metadata.harness_account_id is not None:
            from omnigent.server.session_harness_accounts import (
                HARNESS_ACCOUNT_LABEL,
                validate_session_harness_account,
            )

            await validate_session_harness_account(
                request,
                user_id=user_id,
                host_id=parsed_metadata.host_id,
                host_type=parsed_metadata.host_type,
                parent_session_id=parsed_metadata.parent_session_id,
                harness=spec_harness(spec),
                account_id=parsed_metadata.harness_account_id,
            )
            parsed_metadata = parsed_metadata.model_copy(
                update={
                    "labels": {
                        **parsed_metadata.labels,
                        HARNESS_ACCOUNT_LABEL: parsed_metadata.harness_account_id,
                    }
                }
            )
        with creation_stage("create_persistence_ms"):
            result = await asyncio.to_thread(
                _create_session_from_bundle,
                conversation_store,
                artifact_store,
                parsed_metadata,
                bundle_bytes,
                inherited_runner_id,
                spec,
                inference_snapshot,
                inference_model,
                created_by=user_id,
                agent_store=agent_store,
            )
        session_created(
            result.session_id,
            inherited_runner_id,
            parent_session_id=parsed_metadata.parent_session_id,
            agent_id=result.agent_id,
            harness=spec_harness(spec),
        )
        # Top-level creates (no inherited runner) skip the notify —
        # their runner registers itself later.
        if inherited_runner_id is not None:
            await _notify_runner_of_bundled_child(
                result.session_id,
                result.agent_id,
                runner_router,
            )
        # Grant the creator ownership BEFORE scheduling the managed
        # launch, mirroring the JSON path: a managed-guard failure
        # (misconfigured server, unconfigured provider) must not leave
        # the just-persisted session unowned and thus invisible to the
        # caller. Push to the caller's other open tabs, too.
        if permission_store is not None and user_id is not None:
            with creation_stage("create_identity_ms"):
                await asyncio.to_thread(permission_store.ensure_user, user_id)
            with creation_stage("create_acl_ms"):
                await asyncio.to_thread(
                    permission_store.grant, user_id, result.session_id, LEVEL_OWNER
                )
        result.initial_input_id = await _accept_initial_input(
            request, result.session_id, parsed_metadata.initial_input, user_id
        )
        _announce_session_added(user_id, result.session_id)
        # Managed bundle create: provision a sandbox host for the
        # just-uploaded session-scoped agent (same background launch as
        # the JSON path). The managed runner fetches the uploaded bundle
        # over its tunnel like any session-scoped agent, so no separate
        # bundle delivery is needed. A sub-agent child (inherited runner)
        # is never itself managed — it co-locates on the parent's runner.
        if parsed_metadata.host_type == "managed" and inherited_runner_id is None:
            await _schedule_managed_launch(
                request,
                session_id=result.session_id,
                agent_id=result.agent_id,
                user_id=user_id,
                sandbox_provider=parsed_metadata.sandbox_provider,
                # Bundle metadata carries a single repo; multi-repo is a
                # web-picker (JSON) feature. Empty list = no repo.
                workspaces=[parsed_metadata.workspace]
                if parsed_metadata.workspace is not None
                else [],
            )
        # Caller-supplied external host: bind + launch a runner on it,
        # exactly like the JSON create form (same authorization, atomic
        # bind, and lenient launch-failure semantics — the ownership
        # grant above is what resolve_host_launch's session-owner check
        # sees). A sub-agent child (inherited runner) is never launched
        # here — it co-locates on the parent's runner.
        if parsed_metadata.host_id is not None and inherited_runner_id is None:
            from omnigent.harness_aliases import canonicalize_harness
            from omnigent.models.model_catalog import spec_harness

            raw_harness = spec_harness(spec)
            await _bind_and_launch_on_caller_host(
                request,
                user_id=user_id,
                session_id=result.session_id,
                host_id=parsed_metadata.host_id,
                workspace=parsed_metadata.workspace,
                harness=canonicalize_harness(raw_harness) or raw_harness,
            )
            if parsed_metadata.initial_input is not None:
                request.app.state.startup_inputs.host_changed(request.app, parsed_metadata.host_id)
        # Default-public grant only after the launch steps were accepted (see the
        # JSON path). Sub-agent children follow their parent's grants, whether or
        # not they inherited its runner.
        if user_id is not None and parsed_metadata.parent_session_id is None:
            await _grant_default_public(
                request.app.state,
                permission_store,
                result.session_id,
                managed=parsed_metadata.host_type == "managed",
                workspace=parsed_metadata.workspace,
                host_id=parsed_metadata.host_id,
            )
        return result

    # ── GET /sessions/projects ────────────────────────────────────
    #
    # MUST be registered before ``GET /sessions/{session_id}``: FastAPI
    # matches routes in registration order, so a literal ``/sessions/projects``
    # would otherwise be captured by the ``{session_id}`` path param and 404
    # as a missing conversation.

    @router.get("/sessions/projects")
    async def list_session_projects(
        request: Request,
        include_archived: bool = False,
    ) -> list[SessionProjectSummary]:
        """
        Return the caller's project summaries in their preferred display order.

        Dual-reads both project representations and unions them by name:
        - **First-class projects** (``project_store``) — carry an ``id`` and
          appear even when empty (the whole point of the first-class entity).
        - **Legacy label-projects** (implicit ``omni_project`` label) — exist
          while at least one owned session carries the label; ``id`` is
          ``None`` until such a project is promoted to first-class.

        A name present in both sources collapses to one entry that keeps the
        first-class ``id``. Filing is owner-only, so both halves are scoped to
        the caller (label-projects to their owned sessions, first-class to
        their owned rows) — a project shared to them but owned by another user
        does not surface as one of their own folders.

        :param include_archived: Include archived projects; defaults to false.
        :returns: Project summaries in custom order, or alphabetical order by default.
        """
        user_id = _require_user(request, auth_provider)

        def _list_union() -> list[SessionProjectSummary]:
            # First-class first so its id wins when a name exists in both.
            by_name: dict[str, SessionProjectSummary] = {}
            if project_store is not None:
                for proj in project_store.list(user_id=user_id, include_archived=True):
                    icon = proj.config.get("icon")
                    by_name[proj.name] = SessionProjectSummary(
                        id=proj.id,
                        name=proj.name,
                        icon=icon if isinstance(icon, str) else None,
                        archived=proj.archived,
                    )
            # Legacy path: label-derived projects (id=None unless already first-class).
            for name in sorted(conversation_store.list_projects(owned_by=user_id)):
                by_name.setdefault(name, SessionProjectSummary(id=None, name=name))
            from omnigent.stores.project_store import apply_project_order

            order = project_store.get_order(user_id=user_id) if project_store is not None else None
            # Filter after merging so legacy labels cannot revive archived folders.
            return apply_project_order(
                [proj for proj in by_name.values() if include_archived or not proj.archived],
                order,
                project_id=lambda p: p.id,
                project_name=lambda p: p.name,
            )

        return await asyncio.to_thread(_list_union)

    # ── PUT /sessions/{session_id}/read-state ─────────────────────
    #
    # The per-user read-state *write* path. The *read* path is the
    # per-viewer ``viewer_last_seen`` / ``viewer_unread`` fields embedded in
    # the ``GET /v1/sessions`` list items — no separate read endpoint.

    @router.put(
        "/sessions/{session_id}/read-state",
        status_code=204,
    )
    async def put_read_state(
        request: Request,
        session_id: str,
        body: ReadStatePutRequest,
    ) -> Response:
        """
        Set the calling user's read-state for one session.

        Requires ``LEVEL_READ`` on the session in multi-user mode — you can
        only track read-state for sessions you can see. Stores the values
        verbatim (the client enforces the baseline's monotonicity and the
        unread semantics); the server does not interpret them against
        session status. Returns ``204`` — the client already has the
        optimistic state and re-reads the authoritative value on the next
        ``GET /v1/sessions`` poll.

        :param request: The incoming FastAPI request (for auth).
        :param session_id: Session/conversation identifier.
        :param body: The validated :class:`ReadStatePutRequest`.
        :returns: An empty ``204 No Content`` response.
        :raises OmnigentError: 403 if the caller lacks read access.
        """
        user_id = _require_user(request, auth_provider)
        await _require_access_and_level(
            user_id, session_id, LEVEL_READ, permission_store, conversation_store
        )
        _set_read_state(user_id, session_id, body.last_seen, body.unread)
        session_change_signal.notify(session_id)
        return Response(status_code=204)

    # ── GET /sessions/{session_id} ───────────────────────────────

    @router.get(
        "/sessions/{session_id}",
        # See create_session for the response_model=None rationale. We keep
        # response_model=None (no response re-validation/serialization) but
        # still advertise the body schema for docs/SDK tooling via responses=.
        response_model=None,
        responses={200: {"model": SessionResponse}},
    )
    async def get_session(
        request: Request,
        response: Response,
        session_id: str,
        include_items: bool = Query(default=True),
        include_liveness: bool = Query(default=True),
        include_live_status: bool = Query(default=True),
        refresh_state: bool = Query(default=False),
        include_usage: bool = Query(default=True),
    ) -> SessionResponse:
        """
        Return a session snapshot: identity, status, and committed
        items.

        :param request: The incoming FastAPI request (for auth).
        :param response: The FastAPI response (for cache headers).
        :param session_id: Session/conversation identifier,
            e.g. ``"conv_abc123"``.
        :param include_items: When ``False``, skip the committed-items
            read and return ``items=[]``. The web chat surface passes
            ``False`` because it hydrates the transcript via the
            paginated ``GET /sessions/{id}/items`` endpoint in parallel
            and never reads the snapshot's copy; the items read is the
            single most expensive step of the snapshot build.
        :param include_liveness: When ``False``, skip the runner/host
            liveness lookup and return ``runner_online``/``host_online``
            as ``None``. The web chat surface passes ``False`` because
            it sources liveness from the ``/health`` poll and the WS
            stream, not the snapshot.
        :param include_live_status: When ``False``, skip the live-status
            probe of the session's bound runner on a status-cache miss
            and report ``status`` from the cached or persisted value.
            Runner-owned reads pass ``False`` because the probe targets
            the very runner waiting on this response.
        :param include_usage: When ``False``, skip the subtree usage read and
            return null usage fields with ``usage_included=False``. Display
            clients can independently request this route with
            ``include_usage=true``, ``include_items=false``,
            ``include_liveness=false``, and ``refresh_state=false``.
        :param refresh_state: When ``True``, refresh runner-derived
            snapshot overlays from the live session instead of serving
            stale AP-process caches. Browser reload/bind requests use
            this to recover from fixed bugs without restarting the AP
            server.
        :returns: The matching :class:`SessionResponse`.
        :raises OmnigentError: 404 if no session exists.
        """
        response.headers["Cache-Control"] = "no-store"
        user_id = _get_user_id(request, auth_provider)
        # Single permission pass: authorize + resolve the display level +
        # fetch the conversation once, then reuse the conversation in the
        # snapshot (the snapshot's read is skipped). Replaces the former
        # require_access + get_permission_level + snapshot-get_conversation
        # sequence, which made ~5-6 separate store round-trips.
        access = await _require_access_and_level(
            user_id, session_id, LEVEL_READ, permission_store, conversation_store
        )
        return await _get_session_snapshot(
            conversation_store,
            session_id,
            access.level,
            agent_store,
            agent_cache,
            conversation=access.conversation,
            liveness_lookup=liveness_lookup if include_liveness else None,
            include_items=include_items,
            include_live_status=include_live_status,
            include_usage=include_usage,
            runner_exit_reports=runner_exit_reports,
            refresh_state=refresh_state,
            host_store=getattr(request.app.state, "host_store", None),
            sandbox_config=getattr(request.app.state, "sandbox_config", None),
            viewer_id=user_id,
            request=request,
        )

    @router.get(
        "/sessions/{session_id}/labels",
        response_model=SessionLabelsResponse,
    )
    async def get_session_labels(
        request: Request,
        response: Response,
        session_id: str,
    ) -> SessionLabelsResponse:
        """
        Return only the labels for a session.

        Native runner bridge setup needs labels during harness spawn,
        but the full session snapshot also loads history, skills,
        runner status, and agent metadata. This endpoint keeps that
        spawn-time dependency to one authorized conversation read.

        :param request: The incoming FastAPI request (for auth).
        :param response: The FastAPI response (for cache headers).
        :param session_id: Session/conversation identifier,
            e.g. ``"conv_abc123"``.
        :returns: The session id and labels.
        :raises OmnigentError: 404 if no session exists.
        """
        response.headers["Cache-Control"] = "no-store"
        user_id = _get_user_id(request, auth_provider)
        access = await _require_access_and_level(
            user_id, session_id, LEVEL_READ, permission_store, conversation_store
        )
        conv = access.conversation
        if conv is None:
            conv = await asyncio.to_thread(conversation_store.get_conversation, session_id)
        if conv is None:
            raise _session_not_found()
        return SessionLabelsResponse(
            id=conv.id,
            # Collapse per-user pin keys for this caller (never leak another
            # user's pin key to a native harness bridge).
            labels=labels_with_closed_status(_labels_for_viewer(conv.labels, user_id), conv.title),
        )

    async def owned_account_session(session_id: str, user_id: str | None) -> Conversation:
        if user_id is not None and permission_store is None:
            raise OmnigentError("Session ownership is unavailable", code=ErrorCode.FORBIDDEN)
        access = await _require_access_and_level(
            user_id,
            session_id,
            LEVEL_OWNER,
            permission_store,
            conversation_store,
            use_cache=False,
        )
        if permission_store is not None and user_id is not None:
            grant = await asyncio.to_thread(permission_store.get, user_id, session_id)
            if grant is None or grant.level < LEVEL_OWNER:
                raise OmnigentError(
                    "Only the session owner can access its account", code=ErrorCode.FORBIDDEN
                )
        conv = access.conversation or await asyncio.to_thread(
            conversation_store.get_conversation, session_id
        )
        if conv is None:
            raise _session_not_found()
        return conv

    async def suspend_revoked_for_switch(
        request: Request, session_id: str, user_id: str | None
    ) -> None:
        """Check shelf permissions only. Delivery recovery can start a turn."""
        from omnigent.server.host_transition import require_idle_host
        from omnigent.server.message_queue import QueuedStartupInputs

        startup = getattr(request.app.state, "startup_inputs", None)
        if (
            not isinstance(startup, QueuedStartupInputs)
            or startup.conversations is not conversation_store
        ):
            return  # The store's strict empty check still applies.
        queue = startup.message_queue
        state = await asyncio.to_thread(queue.store.read, session_id)
        while state and state["messages"]:
            if state["inflight"] or state.get("followups") or state.get("control_turn"):
                return
            if await queue.author_access(session_id, state["messages"][0]) != "revoked":
                return
            # Never hold a database lock across ACL or idle checks.
            fresh = await owned_account_session(session_id, user_id)
            await require_idle_host(fresh, conversation_store)
            if fresh.live_status in ("launching", "running", "waiting"):
                raise OmnigentError("Finish pending chat activity first", code=ErrorCode.CONFLICT)
            state = await asyncio.to_thread(queue.store.suspend_author, session_id, state)

    @router.get("/sessions/{session_id}/harness-account")
    async def get_session_harness_account(
        request: Request, response: Response, session_id: str
    ) -> SessionHarnessAccount:
        """Return the owner's selected native harness account."""
        from omnigent.server.session_harness_accounts import selected_harness_account

        response.headers["Cache-Control"] = "no-store"
        conv = await owned_account_session(session_id, _require_user(request, auth_provider))
        return SessionHarnessAccount(harness_account_id=selected_harness_account(conv.labels))

    @router.put(
        "/sessions/{session_id}/harness-account", dependencies=[Depends(require_json_content_type)]
    )
    async def update_session_harness_account(
        request: Request, response: Response, session_id: str, body: SessionHarnessAccount
    ) -> SessionHarnessAccount:
        """Select an account between turns and retire the previous runner."""
        from omnigent.server.routes._sessions.helpers import (
            _invalidate_runner_backed_snapshot_state,
            _query_host_runner_status,
            _relaunch_locks,
            _session_active_response_cache,
        )
        from omnigent.server.routes._sessions.orchestration import (
            _session_is_starting,
            _stop_host_runner_intentionally,
        )
        from omnigent.server.session_harness_accounts import (
            HARNESS_ACCOUNT_LABEL,
            account_switches,
            require_default_harness_ready,
            selected_harness_account,
            validate_session_harness_account,
        )
        from omnigent.server.startup_inputs import STARTUP_LABEL, is_failed_peer_input
        from omnigent.server.workspace_transition import require_workspace_ready

        def require_idle(conv: Conversation) -> None:
            require_workspace_ready(conv.id, conv)
            if (
                conv.archived
                or _session_status_from_cache(conv.id, conv.live_status) == "running"
                or _session_active_response_cache.get(conv.id)
                or _session_is_starting(conv.id)
                or _has_working_background_task(conv.id)
                or _session_terminal_pending_cache.get(conv.id)
                or conv.pending_elicitation_count
                or pending_elicitations.count_for(conv.id)
                or conv.labels.get(STARTUP_LABEL) == "pending"
            ):
                raise OmnigentError("Finish pending chat activity first", code=ErrorCode.CONFLICT)

        async def require_same_binding(original: Conversation) -> None:
            current = await owned_account_session(session_id, user_id)
            require_idle(current)
            await asyncio.to_thread(queue.require_empty_for_switch, session_id)
            if (
                current.host_id,
                current.runner_id,
                current.agent_id,
                current.harness_override,
                current.workspace,
                selected_harness_account(current.labels),
            ) != (
                original.host_id,
                original.runner_id,
                original.agent_id,
                original.harness_override,
                original.workspace,
                selected_harness_account(original.labels),
            ):
                raise OmnigentError("Chat binding changed", code=ErrorCode.CONFLICT)

        user_id = _require_user(request, auth_provider)
        session_id = (await owned_account_session(session_id, user_id)).id
        response.headers["Cache-Control"] = "no-store"
        lock = _relaunch_locks.setdefault(session_id, asyncio.Lock())
        async with lock:
            account_switches[session_id] = True
            try:
                from omnigent.server.message_queue_store import MessageQueueStore

                queue = MessageQueueStore(conversation_store)
                conv = await owned_account_session(session_id, user_id)
                require_idle(conv)
                harness = await asyncio.to_thread(
                    _resolve_harness, conv, agent_store=agent_store, agent_cache=agent_cache
                )
                conn = await validate_session_harness_account(
                    request,
                    user_id=user_id,
                    host_id=conv.host_id,
                    host_type="external",
                    parent_session_id=conv.parent_conversation_id,
                    harness=harness,
                    account_id=body.harness_account_id,
                )
                if selected_harness_account(conv.labels) == body.harness_account_id:
                    await asyncio.to_thread(queue.require_empty_for_switch, session_id)
                    return body
                registry = request.app.state.host_registry
                if body.harness_account_id is None:
                    await require_default_harness_ready(registry, conn, harness)
                saved = await asyncio.to_thread(conversation_store.list_pending_inputs, session_id)
                if any(not is_failed_peer_input(item) for item in saved):
                    raise OmnigentError(
                        "Finish pending chat activity first", code=ErrorCode.CONFLICT
                    )

                async def retire_runner_and_save() -> None:
                    if registry.get(conn.host_id) is not conn:
                        raise OmnigentError("Machine connection changed", code=ErrorCode.CONFLICT)
                    if conv.runner_id is not None:
                        try:
                            stopped = await _stop_host_runner_intentionally(
                                session_id,
                                conn.host_id,
                                conv.runner_id,
                                registry,
                                conversation_store,
                                expected_connection=conn,
                            )
                        except ConnectionError:
                            stopped = False
                        if not stopped:
                            status = await _query_host_runner_status(
                                conn, registry, conv.runner_id
                            )
                            if status != "dead" or (
                                runner_router is not None
                                and runner_router.runner_is_online(conv.runner_id)
                            ):
                                raise OmnigentError(
                                    "Could not confirm the previous runner stopped",
                                    code=ErrorCode.RUNNER_UNAVAILABLE,
                                )
                    await require_same_binding(conv)
                    if registry.get(conn.host_id) is not conn:
                        raise OmnigentError("Machine connection changed", code=ErrorCode.CONFLICT)
                    await asyncio.to_thread(persist_selection)
                    _invalidate_runner_backed_snapshot_state(
                        session_id, cancel_inflight=True, drop_model_options=True
                    )
                    session_stream.publish(
                        session_id,
                        {"type": "session.runtime_notices", "conversation_id": session_id},
                    )

                if conv.runner_id is not None:
                    bound = await asyncio.to_thread(
                        conversation_store.list_runner_session_statuses, conv.runner_id, limit=2
                    )
                    if any(bound_id != session_id for bound_id, _ in bound):
                        raise OmnigentError(
                            "Close chats sharing this runner before changing accounts",
                            code=ErrorCode.CONFLICT,
                        )
                await suspend_revoked_for_switch(request, session_id, user_id)
                await require_same_binding(conv)

                def persist_selection() -> None:
                    # Reset even inherited Fast. The new login may default to priority.
                    if harness == "codex-native" and conv.codex_service_tier != "default":
                        conversation_store.update_conversation(
                            session_id, codex_service_tier="default"
                        )
                    # The next turn must resolve a new runner on the same host.
                    if conv.runner_id is not None:
                        conversation_store.clear_runner_id(session_id)
                    if body.harness_account_id is None:
                        conversation_store.delete_label(session_id, HARNESS_ACCOUNT_LABEL)
                    else:
                        conversation_store.set_labels(
                            session_id, {HARNESS_ACCOUNT_LABEL: body.harness_account_id}
                        )

                persist = asyncio.create_task(retire_runner_and_save())
                try:
                    await asyncio.shield(persist)
                except asyncio.CancelledError:
                    await persist
                    raise
                return body
            finally:
                account_switches.pop(session_id, None)

    # ── GET /sessions ───────────────────────────────────────────

    def _session_agent_metadata(
        conversations: list[Conversation],
    ) -> tuple[dict[str, str], dict[str, str | None]]:
        """Resolve list metadata off the event loop with one batched agent read."""
        agents = agent_store.get_many(
            list({conv.agent_id for conv in conversations if conv.agent_id is not None})
        )
        harnesses_by_id: dict[str, str | None] = {}
        for conv in conversations:
            try:
                harnesses_by_id[conv.id] = _resolve_harness(
                    conv, agent_cache=agent_cache, agents_by_id=agents
                )
            except Exception as error:
                # Optional artifact metadata must not hide an otherwise readable session.
                harnesses_by_id[conv.id] = None
                _logger.warning(
                    "Could not resolve list harness for session %s (%s)",
                    conv.id,
                    type(error).__name__,
                )
        return (
            {agent.id: agent.name for agent in agents.values()},
            harnesses_by_id,
        )

    @router.get("/sessions/search/messages", response_model=MessageSearchPage)
    async def search_session_messages(
        request: Request,
        query: str = Query(max_length=MAX_SEARCH_QUERY),
        session_id: str | None = Query(default=None, pattern="^[0-9a-f]{32}$"),
        limit: int = Query(default=40, ge=1, le=100),
        cursor: str | None = Query(default=None, max_length=1024),
        include_archived: bool = Query(default=False),
        visibility: str = Query(default="all", pattern="^(all|mine|shared|archived)$"),
        message_filter: MessageFilter = "all",
        include_titles: bool = Query(default=False),
    ) -> MessageSearchPage:
        """Return one authorized page of messages and optional chat-title hits.

        Final includes trusted human messages and confirmed final agent replies.
        Text retains the raw one-space block join; all offsets use UTF-16.
        Truncated text reports its full-source offset explicitly.
        """
        user_id = _require_user(request, auth_provider)
        try:
            return await asyncio.to_thread(
                conversation_store.search_messages,
                query,
                conversation_id=session_id,
                limit=limit,
                cursor=cursor,
                message_filter=message_filter,
                include_titles=include_titles,
                **_session_visibility_filters(user_id, visibility, include_archived),
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @router.get(
        "/sessions",
        response_model=None,
        responses={200: {"model": SessionList}, **STALE_CURSOR_RESPONSE},
    )
    async def list_sessions(
        request: Request,
        limit: int = Query(default=20, ge=1, le=1000),
        after: str | None = Query(default=None),
        before: str | None = Query(default=None),
        agent_id: str | None = Query(default=None),
        agent_name: str | None = Query(default=None),
        order: str = Query(default="desc", pattern="^(asc|desc)$"),
        sort_by: str = Query(default="created_at", pattern="^(created_at|updated_at)$"),
        search_query: str | None = Query(default=None),
        search_scope: str = Query(default="all", pattern="^(all|title|content)$"),
        include_archived: bool = Query(default=False),
        kind: str = Query(default="default", pattern="^(default|sub_agent|any)$"),
        include_side_chats: bool = Query(default=False),
        project: str | None = Query(default=None),
        pinned: bool = Query(default=False),
        sidebar: Literal["roots", "matches"] | None = Query(default=None),
        visibility: str = Query(default="all", pattern="^(all|mine|shared|archived)$"),
    ) -> PaginatedList:
        """
        List sessions with cursor-based pagination.

        Sessions are conversations with a non-``None`` ``agent_id``
        — i.e. those created via ``POST /v1/sessions``.
        Conversations without an agent binding are excluded.

        :param limit: Maximum number of sessions to return
            (1-1000, default 20).
        :param after: Cursor — return sessions after this
            session ID in sort order, e.g. ``"conv_abc123"``.
        :param before: Cursor — return sessions before this
            session ID.
        :param agent_id: When set, only return sessions bound
            to this agent, e.g. ``"ag_abc123"``. ``None``
            returns sessions across all agents.
        :param agent_name: When set, only return sessions whose
            bound agent row has this name. This intentionally
            includes session-scoped agents that share a name but
            have distinct bundles. ``None`` disables the filter.
        :param order: Sort direction, ``"desc"`` (newest-first)
            or ``"asc"`` (oldest-first).
        :param sort_by: Column to sort on, ``"created_at"`` or
            ``"updated_at"``. Sidebar roots without search use sidebar
            recency for ``"updated_at"`` ordering.
        :param search_query: Case-insensitive substring filter on
            the session title or conversation content. ``None``
            or empty string disables the filter. A session
            matches if its title contains the query or any of
            its conversation items' text does. Powers the
            sidebar's session search.
        :param search_scope: Which ``search_query`` matches to return.
            ``"all"`` (default) returns title or content matches.
            ``"title"`` returns only title matches. ``"content"``
            returns content matches whose title does not match;
            ``title`` and ``content`` never overlap. Ignored without
            a ``search_query``.
        :param include_archived: When ``False`` (default), archived
            sessions are omitted. When ``True``, archived sessions
            are returned alongside active ones (the sidebar groups
            them into an "Archived" section). Powers the sidebar's
            "Show archived" toggle.
        :param kind: Conversation kind to return. ``"default"``
            (the default) returns only top-level user-initiated
            sessions — the sidebar's view. ``"sub_agent"`` returns
            only sub-agent child sessions. ``"any"`` returns both;
            this lets the new-session agent picker discover agents
            that are only bound to sub-agent sessions (e.g. ones
            uploaded via ``sys_session_create``).
        :param pinned: When ``True``, return only sessions the user
            has pinned (the ``omnigent.pinned`` label). Lets the
            sidebar enumerate pinned sessions that fall outside the
            loaded pagination window. ``False`` (default) disables it.
        :param visibility: Ownership/archive filter for the sidebar tabs.
            ``"mine"`` returns only sessions the caller owns (owner-level
            grant). ``"shared"`` returns only sessions accessible but not
            owned. ``"archived"`` returns only archived sessions.
            ``"all"`` (default) returns all accessible non-archived
            sessions, matching the legacy behaviour.
        :returns: A :class:`PaginatedList` of
            :class:`SessionListItem`.
        """
        # Empty-string normalization — the UI sends
        # ``?search_query=`` when the search box is cleared and
        # that should behave identically to the param being
        # absent. Keeping the store's contract crisp: ``None``
        # means "no filter", anything else means "search".
        #
        # require_user, not get_user_id: ``accessible_by=None`` below
        # means "no ACL filter", so an unauthenticated request slipping
        # through as None would list EVERY user's sessions. Fail closed
        # with 401 instead (user_id stays None only when auth is
        # disabled entirely — no auth_provider).
        user_id = _require_user(request, auth_provider)
        normalized_query = search_query if search_query else None
        store_sort_by = (
            "sidebar_updated_at"
            if sidebar == "roots" and normalized_query is None and sort_by == "updated_at"
            else sort_by
        )
        visibility_filters = _session_visibility_filters(
            user_id, visibility, include_archived, project
        )

        def load_page() -> tuple[PagedList[Conversation], _ListFacts | None]:
            """List the page and read every stored fact its rows need in one worker hop."""
            page = conversation_store.list_conversations(
                include_execution_state=False,
                limit=limit,
                after=after,
                before=before,
                agent_id=agent_id,
                agent_name=agent_name,
                has_agent_id=True,
                # The store treats ``None`` as "no kind filter"; the API
                # spells that ``kind=any`` to keep the param required-ish
                # and pattern-validated.
                kind=None if sidebar or kind == "any" else kind,
                sidebar_roots=sidebar == "roots",
                sidebar_rows=sidebar == "roots"
                or (sidebar == "matches" and normalized_query is None),
                order=order,
                sort_by=store_sort_by,
                search_query=normalized_query,
                search_scope=search_scope,
                project=project,
                pinned=pinned,
                **visibility_filters,
                # Pins are per-user: filter to the caller's own pin key.
                pinned_owner=user_id,
            )
            # Side chats surface only as Workspace-rail tabs, so drop any
            # side-chat-labeled fork from the sidebar list (it is still a normal
            # session, just not listed as a top-level one here).
            if not sidebar and not include_side_chats:
                page.data = [
                    conv for conv in page.data if SIDE_CHAT_LABEL_KEY not in (conv.labels or {})
                ]
            # list_conversations may return rows with agent_id=None for
            # legacy conversations; they get no list row.
            if not any(conv.agent_id is not None for conv in page.data):
                return page, None
            return page, _list_facts(page.data, user_id, sidebar=sidebar is not None)

        page, facts = await asyncio.to_thread(load_page)
        if facts is None:
            return PaginatedList(
                data=[],
                first_id=page.first_id,
                last_id=page.last_id,
                has_more=page.has_more,
            )
        conv_ids = [conv.id for conv in page.data if conv.agent_id is not None]
        perms_by_conv = facts.perms_by_conv
        user_is_admin = facts.user_is_admin
        # In-memory lookup — no I/O, so batching avoids re-acquiring
        # the index's lock per row but otherwise has no DB cost.
        pending_counts = pending_elicitations.counts_for(conv_ids)
        # ── Lazy-on-read backstop for orphaned "running" sessions. ────────
        # A session whose persisted live_status is still running/waiting but
        # whose runner is confirmed gone — a replica that restarted and
        # outlived its runner, a crashed host, a graceful disconnect
        # mid-turn — would otherwise read "running" forever: no executor is
        # left to emit the terminal edge that clears it. Settle that exact
        # subset here so the sidebar (and every other reader) stops showing a
        # turn that isn't happening. The list still does NOT compute liveness
        # for the general case (see the note below the item build): the probe
        # is bounded to a tiny suspect set so the common path pays nothing.
        #
        # Suspect = a row that (a) still says running/waiting, (b) has a bound
        # runner, (c) has NO live entry in this replica's status cache — i.e.
        # its "running" came from the cross-replica DB mirror, not a runner
        # this replica is actively relaying — and (d) has a stale/absent
        # runner_last_seen heartbeat. The freshness check reads the stamp
        # already carried on the list row (no extra query): a runner up on
        # another replica keeps it fresh, so such a session is filtered out
        # here and never reaches the probe. Only stamp-stale candidates fall
        # through to liveness_lookup, which additionally rules out a runner
        # whose tunnel is live on THIS replica before we settle.
        if liveness_lookup is not None:
            orphan_suspects = [
                conv
                for conv in page.data
                if conv.agent_id is not None
                and conv.runner_id is not None
                and conv.live_status in ("running", "waiting")
                and _session_status_cache.get(conv.id) is None
                and not runner_seen_is_fresh(conv.runner_last_seen)
                and (
                    permission_store is None
                    or _permission_level_from_grants(
                        user_id,
                        perms_by_conv.get(conv.id, []),
                        user_is_admin,
                    )
                    == LEVEL_OWNER
                )
            ]
            if orphan_suspects:
                orphan_liveness = await asyncio.to_thread(
                    liveness_lookup, [conv.id for conv in orphan_suspects]
                )
                for conv in orphan_suspects:
                    result = orphan_liveness.get(conv.id)
                    # runner_online is False only once the runner is gone from
                    # every replica (no tunnel anywhere AND runner_last_seen
                    # stale past the TTL), so this fires for a genuinely
                    # orphaned runner, never one mid-reconnect within grace.
                    if (
                        conv.runner_id is not None
                        and result is not None
                        and not result.runner_online
                    ):
                        await asyncio.to_thread(
                            reconcile_orphaned_running_status,
                            conv.id,
                            conversation_store,
                            conv.runner_id,
                            int(time.time()) - RUNNER_LIVENESS_TTL_S,
                        )
        # Build items after reconciliation so each settled row reads its new
        # status straight from the (now-updated) cache.
        activity = facts.activity(page.data, user_id)
        items: list[SessionListItem] = [
            _build_session_list_item(
                conv,
                agent_names_by_id=facts.agent_names_by_id,
                harness=facts.harnesses_by_id.get(conv.id),
                grants=perms_by_conv.get(conv.id, []),
                user_id=user_id,
                user_is_admin=user_is_admin,
                permissions_enabled=permission_store is not None,
                pending_count=pending_counts.get(conv.id, 0),
                child_session_ids=facts.child_ids_by_parent[conv.id],
                activity=activity[conv.id],
                comments_fingerprint=facts.comments_fingerprints.get(conv.id),
            )
            for conv in page.data
            if conv.agent_id is not None
        ]
        if facts.sidebar_children is not None:
            for item in items:
                item.has_sidebar_children = item.id in facts.sidebar_children
                item.latest_error = facts.latest_errors.get(item.id)
                item.sidebar_descendants = facts.sidebar_descendants.get(item.id)
                item.sidebar_tree_working = item.id in facts.sidebar_working
        else:
            for item in items:
                item.sidebar_tree_working = (
                    item.status == "running"
                    or _has_auxiliary_work(item.id)
                    or any(
                        _has_auxiliary_work(member.id) for member in activity[item.id].descendants
                    )
                )
        # Apart from the bounded orphan-suspect probe above, the list does not
        # compute per-item liveness
        # (runner_online / host_online). No list consumer reads it: the
        # sidebar no longer surfaces connection state, and the only live
        # consumer — the open-session view — sources liveness from the
        # single-session snapshot, the WS stream, and the /health poll, not
        # from list rows. Skipping it here removes the session-connectivity
        # and hosts-table queries from every GET /v1/sessions.
        return PaginatedList(
            data=[
                {
                    # Keep the key's byte order without projecting activity twice.
                    **item.model_dump(
                        exclude_none=True, exclude={"activity": set(SessionActivity.model_fields)}
                    ),
                    **(
                        {"activity": item.activity.model_dump()}
                        if item.activity is not None
                        else {}
                    ),
                }
                for item in items
            ],
            first_id=page.first_id,
            last_id=page.last_id,
            has_more=page.has_more,
        )

    # ── WS /sessions/updates ────────────────────────────────────

    def _activity_rows(
        convs: list[Conversation], user_id: str | None, user_is_admin: bool
    ) -> tuple[dict[str, ActivityDescendants], dict[str, list[SessionPermission]]]:
        """Read authorized descendants and their grants; blocking."""

        def authorize(candidates: list[Conversation], authorized: set[str]) -> set[str]:
            if permission_store is None or user_is_admin:
                return {row.id for row in candidates}
            grants = permission_store.list_for_sessions(
                [row.id for row in candidates if row.parent_conversation_id is None]
            )
            return {
                row.id
                for row in candidates
                if (
                    row.parent_conversation_id in authorized
                    if row.parent_conversation_id
                    else _permission_level_from_grants(user_id, grants.get(row.id, []), False)
                    is not None
                )
            }

        descendants = activity_descendants_sync(convs, conversation_store, authorize)
        rows = [row.id for result in descendants.values() for row in result.rows]
        grants_by_id = (
            permission_store.list_for_sessions(list(dict.fromkeys(rows)))
            if permission_store is not None and rows
            else {}
        )
        return descendants, grants_by_id

    def _activity_from_rows(
        convs: list[Conversation],
        descendants: dict[str, ActivityDescendants],
        grants_by_id: dict[str, list[SessionPermission]],
        user_id: str | None,
        user_is_admin: bool,
    ) -> dict[str, SessionActivity]:
        """Project descendant status from the live cache; reads no storage."""
        rows = {row.id: row for result in descendants.values() for row in result.rows}
        pending_counts = pending_elicitations.counts_for(list(rows))
        authorized_ids = set(rows) | {conv.id for conv in convs}
        # Overlapping roots share the same status and viewer snapshot in this batch.
        facts: dict[str, SessionActivityDescendant] = {}
        for row in rows.values():
            viewer_last_seen, viewer_unread = _read_state_entry(user_id, row.id)
            branch = row.branch
            source_id = branch.source_conversation_id if branch else None
            grants = grants_by_id.get(row.id, [])
            facts[row.id] = SessionActivityDescendant(
                id=row.id,
                status=_session_status_from_cache(row.id, row.live_status),
                updated_at=row.updated_at,
                pending_elicitations_count=_session_pending_count(
                    row, pending_counts.get(row.id, 0)
                ),
                viewer_last_seen=viewer_last_seen,
                viewer_unread=viewer_unread,
                branch_source_id=source_id if source_id in authorized_ids else None,
                parent_session_id=(
                    row.parent_conversation_id
                    if row.parent_conversation_id in authorized_ids
                    else None
                ),
                archived=row.archived,
                project_id=row.project_id,
                labels={
                    key: value
                    for key, value in _labels_for_viewer(row.labels, user_id).items()
                    if key in (PINNED_LABEL_KEY, PROJECT_LABEL_KEY)
                },
                permission_level=_permission_level_from_grants(user_id, grants, user_is_admin),
                owner=_owner_from_grants(grants) if permission_store is not None else None,
            )
        result = {}
        for conv in convs:
            nested = descendants[conv.id]
            members = [facts[row.id] for row in nested.rows]
            running = any(row.status == "running" for row in members)
            result[conv.id] = SessionActivity(
                own_status=_session_status_from_cache(conv.id, conv.live_status),
                descendant_running=True if running else False if nested.complete else None,
                descendants=members,
                descendants_complete=nested.complete,
            )
        return result

    def _sidebar_descendant_summaries(
        parent_ids: set[str], user_id: str | None
    ) -> dict[str, list[SidebarDescendant]]:
        """Read an authorized branch snapshot without paging or fetching child row bodies."""
        if not parent_ids:
            return {}
        with shared_read_scope():
            edges = conversation_store.sidebar_descendant_edges(sorted(parent_ids), viewer=user_id)
            if edges is None:
                return {}
            parents = {cid: parent for path in edges.values() for cid, parent in path}
            member_ids = list(parents)
            members = conversation_store.get_activity_conversations(member_ids)
            if len(member_ids) != len(members):
                return {}
            grants = _list_grants(list(members.values()), sidebar=True)
            pending = pending_elicitations.counts_for(member_ids)
            latest_errors = {}
            with contextlib.suppress(NotImplementedError):
                latest_errors = sidebar_latest_errors(list(members.values()), conversation_store)
        facts = {}
        for row in members.values():
            status = _session_status_from_cache(row.id, row.live_status)
            pending_count = _session_pending_count(row, pending.get(row.id, 0))
            last_seen, unread = _read_state_entry(user_id, row.id)
            facts[row.id] = SidebarDescendant(
                id=row.id,
                parent_id=parents[row.id],
                owned=user_id is None
                or any(
                    grant.user_id == user_id and grant.level >= LEVEL_OWNER
                    for grant in grants.get(row.id, ())
                ),
                status=status,
                updated_at=row.updated_at,
                sidebar_updated_at=row.sidebar_updated_at,
                pending_elicitations_count=pending_count,
                viewer_last_seen=last_seen,
                viewer_unread=unread,
                latest_error=(
                    "clear"
                    if status == "running" or pending_count
                    else latest_errors.get(row.id, "unknown")
                ),
            )
        return {root: [facts[cid] for cid, _ in path] for root, path in edges.items()}

    def _has_auxiliary_work(cid: str) -> bool:
        return _session_terminal_pending_cache.get(cid, False) or _has_working_background_task(cid)

    def _sidebar_working(
        ids: list[str], summaries: dict[str, list[SidebarDescendant]]
    ) -> set[str]:
        """Only disclose work through spawn ancestry or an authorized sidebar edge."""
        active = conversation_store.working_session_ids()
        for cid, live_status in _session_status_cache.items():
            if live_status in ("running", "waiting"):
                active.add(cid)
            else:
                active.discard(cid)
        active.update(
            cid for cid in _session_background_tasks_cache if _has_working_background_task(cid)
        )
        active.update(_session_terminal_pending_cache)
        lineage = conversation_store.delegation_lineage_ids(active, exclude_closed_sources=True)
        return {
            cid
            for cid in ids
            if cid in lineage or any(member.id in lineage for member in summaries.get(cid, ()))
        }

    @dataclasses.dataclass
    class _ListFacts:
        """Stored facts for one batch of list rows, read in a single worker hop."""

        perms_by_conv: dict[str, list[SessionPermission]]
        user_is_admin: bool
        agent_names_by_id: dict[str, str]
        harnesses_by_id: dict[str, str | None]
        child_ids_by_parent: dict[str, list[str]]
        comments_fingerprints: dict[str, CommentsFingerprint]
        descendants: dict[str, ActivityDescendants]
        descendant_grants: dict[str, list[SessionPermission]]
        child_counts: dict[str, int] | None
        sidebar_children: set[str] | None
        latest_errors: dict[str, SidebarError]
        sidebar_descendants: dict[str, list[SidebarDescendant]]
        sidebar_working: set[str]

        def activity(
            self, convs: list[Conversation], user_id: str | None
        ) -> dict[str, SessionActivity]:
            return _activity_from_rows(
                convs, self.descendants, self.descendant_grants, user_id, self.user_is_admin
            )

    def _list_facts(
        convs: list[Conversation],
        user_id: str | None,
        *,
        perms_by_conv: dict[str, list[SessionPermission]] | None = None,
        user_is_admin: bool | None = None,
        with_child_counts: bool = False,
        sidebar: bool = False,
        defer_sidebar_hints: bool = False,
    ) -> _ListFacts:
        """Read grants, children, comments and descendants for *convs*; blocking."""
        conv_ids = [conv.id for conv in convs if conv.agent_id is not None]
        with shared_read_scope():
            if permission_store is None:
                perms_by_conv, user_is_admin = {}, False
            else:
                if perms_by_conv is None:
                    perms_by_conv = _list_grants(convs, sidebar=sidebar)
                if user_is_admin is None:
                    user_is_admin = (
                        permission_store.is_admin(user_id) if user_id is not None else False
                    )
            child_ids_by_parent = (
                {cid: [] for cid in conv_ids}
                if sidebar
                else conversation_store.list_child_conversation_ids_by_parent(conv_ids)
            )
            comments = (
                comment_store.get_comments_fingerprints(conv_ids)
                if comment_store is not None and conv_ids
                else {}
            )
            sidebar_children = None
            latest_errors: dict[str, SidebarError] = {}
            sidebar_descendants: dict[str, list[SidebarDescendant]] = {}
            if sidebar:
                with contextlib.suppress(NotImplementedError):
                    latest_errors = sidebar_latest_errors(
                        [conv for conv in convs if conv.agent_id is not None], conversation_store
                    )
                sidebar_children = (
                    set()
                    if defer_sidebar_hints
                    else conversation_store.sidebar_parents_with_children(
                        conv_ids,
                        accessible_by=None if user_is_admin else user_id,
                        pinned_owner=user_id,
                    )
                )
                sidebar_descendants = _sidebar_descendant_summaries(sidebar_children, user_id)
                descendants = {
                    conv.id: ActivityDescendants([], conv.id not in sidebar_children)
                    for conv in convs
                }
                descendant_grants = {}
            else:
                descendants, descendant_grants = _activity_rows(convs, user_id, user_is_admin)
            child_counts = None
            if with_child_counts:
                with contextlib.suppress(NotImplementedError):
                    child_counts = conversation_store.count_child_conversations(conv_ids)
        # Agent metadata may read bundles from artifact storage; keep it outside the read scope.
        agent_names_by_id, harnesses_by_id = _session_agent_metadata(convs)
        return _ListFacts(
            perms_by_conv=perms_by_conv,
            user_is_admin=user_is_admin,
            agent_names_by_id=agent_names_by_id,
            harnesses_by_id=harnesses_by_id,
            child_ids_by_parent=child_ids_by_parent,
            comments_fingerprints=comments,
            descendants=descendants,
            descendant_grants=descendant_grants,
            child_counts=child_counts,
            sidebar_children=sidebar_children,
            latest_errors=latest_errors,
            sidebar_descendants=sidebar_descendants,
            sidebar_working=_sidebar_working(conv_ids, sidebar_descendants)
            if sidebar and not defer_sidebar_hints
            else set(),
        )

    def _list_grants(
        convs: list[Conversation], *, sidebar: bool
    ) -> dict[str, list[SessionPermission]]:
        if permission_store is None:
            return {}
        subjects = {
            conv.id: (conv.root_conversation_id or conv.id) if sidebar else conv.id
            for conv in convs
        }
        grants = permission_store.list_for_sessions(list(dict.fromkeys(subjects.values())))
        return {cid: grants.get(subject, []) for cid, subject in subjects.items()}

    def _sidebar_list_rows(convs: list[Conversation], user_id: str | None) -> list[dict[str, Any]]:
        if not convs:
            return []
        facts = _list_facts(convs, user_id, sidebar=True)
        activity = facts.activity(convs, user_id)
        pending = pending_elicitations.counts_for([row.id for row in convs])
        rows = []
        for row in convs:
            item = _build_session_list_item(
                row,
                agent_names_by_id=facts.agent_names_by_id,
                harness=facts.harnesses_by_id.get(row.id),
                grants=facts.perms_by_conv.get(row.id, []),
                user_id=user_id,
                user_is_admin=facts.user_is_admin,
                permissions_enabled=permission_store is not None,
                pending_count=pending.get(row.id, 0),
                child_session_ids=[],
                activity=activity[row.id],
                comments_fingerprint=facts.comments_fingerprints.get(row.id),
            )
            item.has_sidebar_children = row.id in (facts.sidebar_children or ())
            item.latest_error = facts.latest_errors.get(row.id)
            item.sidebar_descendants = facts.sidebar_descendants.get(row.id)
            item.sidebar_tree_working = row.id in facts.sidebar_working
            rows.append(item.model_dump(exclude_none=True))
        return rows

    @router.get(
        "/sessions/{session_id}/branch-children",
        response_model=None,
        responses={200: {"model": SessionList}, **STALE_CURSOR_RESPONSE},
    )
    async def sidebar_branch_children(
        request: Request,
        session_id: str,
        after: str | None = None,
        limit: int = Query(default=20, ge=1, le=100),
        sort_by: Literal["created_at", "updated_at"] = "updated_at",
        visibility: Literal["all", "mine", "shared", "archived"] = "all",
    ) -> PaginatedList:
        """Page visible direct sidebar children, using sidebar recency for updated ordering."""
        user_id = _require_user(request, auth_provider)
        parent_id = uuid_to_bytes(session_id).hex()
        store_sort_by = "sidebar_updated_at" if sort_by == "updated_at" else sort_by

        def load() -> PaginatedList:
            with shared_read_scope():
                parent = conversation_store.get_conversations(
                    [parent_id], include_execution_state=False
                ).get(parent_id)
                if parent is None or parent.agent_id is None:
                    raise _session_not_found()
                if permission_store is not None and not check_session_access(
                    user_id, parent_id, LEVEL_READ, permission_store, conversation_store, parent
                ):
                    raise _session_not_found()
                # The archive boundary follows the parent, including pinned/project roots
                # that may be visible independently of the selected tab.
                scope = "archived" if parent.archived else visibility
                if scope == "archived" and not parent.archived:
                    scope = "all"
                page = conversation_store.list_conversations(
                    limit=limit,
                    after=after,
                    sort_by=store_sort_by,
                    kind=None,
                    has_agent_id=True,
                    include_execution_state=False,
                    sidebar_parent_id=parent_id,
                    pinned_owner=user_id,
                    **_session_visibility_filters(user_id, scope, False),
                )
            return PaginatedList(
                data=_sidebar_list_rows(page.data, user_id),
                first_id=page.first_id,
                last_id=page.last_id,
                has_more=page.has_more,
            )

        return await asyncio.to_thread(load)

    @router.get("/sessions/{session_id}/branch-lineage", response_model=SessionList)
    async def sidebar_branch_lineage(request: Request, session_id: str) -> PaginatedList:
        """Return up to 64 readable sidebar rows from the active path, ancestors first."""
        user_id = _require_user(request, auth_provider)
        active_id = uuid_to_bytes(session_id).hex()

        def load() -> PaginatedList:
            rows: list[Conversation] = []
            seen: set[str] = set()
            candidate: str | None = active_id
            with shared_read_scope():
                while candidate and candidate not in seen and len(rows) < 64:
                    try:
                        candidate = uuid_to_bytes(candidate).hex()
                    except ValueError:
                        break
                    if candidate in seen:
                        break
                    seen.add(candidate)
                    row = conversation_store.get_conversations(
                        [candidate], include_execution_state=False
                    ).get(candidate)
                    if row is None or row.agent_id is None:
                        break
                    if permission_store is not None and not check_session_access(
                        user_id, row.id, LEVEL_READ, permission_store, conversation_store, row
                    ):
                        break
                    parent = subchat_sidebar_parent(row.id, row.labels, row.parent_conversation_id)
                    if row.parent_conversation_id and row.branch is None:
                        break
                    rows.append(row)
                    candidate = parent
            rows.reverse()
            return PaginatedList(data=_sidebar_list_rows(rows, user_id), has_more=False)

        return await asyncio.to_thread(load)

    async def _fetch_watched_items(
        watched: list[str],
        user_id: str | None,
        *,
        sidebar: bool = False,
    ) -> list[dict[str, Any]]:
        """
        Build current list-item payloads for the watched ids.

        Reads exactly the same sources as ``GET /v1/sessions`` (the
        relay-fed status cache plus the conversation store) and enforces
        per-session read access: ids the user cannot access, that don't
        exist, or that aren't sessions (no ``agent_id``) are silently
        omitted. This is the pull the session-updates stream diffs each
        interval — it is a drop-in for the client's former list poll, not
        a new event source, so it carries no new cross-replica semantics.

        When ``liveness_lookup`` is wired, each payload also carries
        ``runner_online`` and ``host_online`` (the same values
        ``GET /health`` and ``GET /v1/sessions`` return), so the client
        can drop its per-session ``/health`` poll for watched sessions.

        :param watched: Conversation ids the client is currently
            displaying, e.g. ``["conv_abc", "conv_def"]``. Already
            deduplicated and length-capped by the caller.
        :param user_id: The authenticated requesting user, or ``None``
            when permissions are disabled, e.g. ``"alice@example.com"``.
        :returns: One JSON-ready dict per accessible, existing watched
            session, in no particular order.
        """
        if not watched:
            return []

        def load(ids: list[str]) -> tuple[list[Conversation], _ListFacts | None]:
            """Authorize, load and gather facts for the watched rows in one worker hop."""
            perms_by_conv: dict[str, list[SessionPermission]] = {}
            user_is_admin = False
            with shared_read_scope():
                accessible = list(ids)
                if permission_store is not None and not sidebar:
                    perms_by_conv = permission_store.list_for_sessions(ids)
                    user_is_admin = (
                        permission_store.is_admin(user_id) if user_id is not None else False
                    )
                    accessible = [
                        cid
                        for cid in ids
                        if _permission_level_from_grants(
                            user_id, perms_by_conv.get(cid, []), user_is_admin
                        )
                        is not None
                    ]
                # Sessions only (non-null agent_id), in the caller's id order.
                by_id = (
                    conversation_store.get_conversations(accessible, include_execution_state=False)
                    if accessible
                    else {}
                )
                convs = [
                    conv
                    for cid in accessible
                    if (conv := by_id.get(cid)) is not None and conv.agent_id is not None
                ]
            if sidebar and permission_store is not None:
                perms_by_conv = _list_grants(convs, sidebar=True)
                user_is_admin = user_id is not None and permission_store.is_admin(user_id)
                convs = [
                    row
                    for row in convs
                    if _permission_level_from_grants(
                        user_id, perms_by_conv.get(row.id, []), user_is_admin
                    )
                    is not None
                ]
            if not convs:
                return [], None
            facts = _list_facts(
                convs,
                user_id,
                perms_by_conv=perms_by_conv,
                user_is_admin=user_is_admin,
                with_child_counts=True,
                sidebar=sidebar,
                defer_sidebar_hints=sidebar,
            )
            return convs, facts

        convs, facts = await asyncio.to_thread(load, watched)
        if facts is None:
            return []
        conv_ids = [c.id for c in convs]
        pending_counts = pending_elicitations.counts_for(conv_ids)
        activity = facts.activity(convs, user_id)
        items = [
            _build_session_list_item(
                conv,
                agent_names_by_id=facts.agent_names_by_id,
                harness=facts.harnesses_by_id.get(conv.id),
                grants=facts.perms_by_conv.get(conv.id, []),
                user_id=user_id,
                user_is_admin=facts.user_is_admin,
                permissions_enabled=permission_store is not None,
                pending_count=pending_counts.get(conv.id, 0),
                child_session_ids=facts.child_ids_by_parent[conv.id],
                activity=activity[conv.id],
                comments_fingerprint=facts.comments_fingerprints.get(conv.id),
            )
            for conv in convs
        ]
        for item in items:
            if facts.sidebar_children is not None:
                item.has_sidebar_children = item.id in facts.sidebar_children
                item.latest_error = facts.latest_errors.get(item.id)
            item.child_count = (
                facts.child_counts.get(item.id) if facts.child_counts is not None else None
            )
        await _apply_liveness_to_items(items, liveness_lookup)
        # Full-row dumps (every field, nulls included) — NOT exclude_none. The
        # stream is a diff source: the client overlays these onto its cached
        # rows, so a field that cleared to null must arrive as an explicit null
        # (an absent key would leave the stale value in the cache). The client
        # converts null → undefined on apply, so a cleared field lands in the
        # same shape GET /v1/sessions produces (absent), and the
        # ``permission_level === null`` full-access sentinel in the web sidebar
        # is never tripped by a streamed null. The GET list endpoint keeps
        # exclude_none — it replaces whole pages, so it has nothing to clear.
        #
        # search_snippet is excluded: it is search-only (populated just by
        # GET /v1/sessions?search_query=), so this no-query path always has it
        # None. Dumping it as an explicit null would overwrite a snippet the
        # search response put in the client cache, making the palette's match
        # preview flicker away on the next stream tick. Omitting the key leaves
        # the cached snippet untouched.
        return [item.model_dump(exclude={"search_snippet"}) for item in items]

    def _authorize_list_publication(
        items: list[dict[str, Any]], user_id: str | None
    ) -> list[dict[str, Any]]:
        """Recheck all projected paths after awaited metadata and liveness work."""
        ids = {item["id"] for item in items}
        for item in items:
            ids.update(item.get("child_session_ids") or ())
            ids.update(row["id"] for row in (item.get("activity") or {}).get("descendants", []))
        current = conversation_store.get_activity_conversations(list(ids))
        admin = (
            permission_store is not None
            and user_id is not None
            and permission_store.is_admin(user_id)
        )
        sidebar = any(item.get("has_sidebar_children") is not None for item in items)
        grant_ids = ids | (
            {row.root_conversation_id for row in current.values()} if sidebar else set()
        )
        grants = (
            permission_store.list_for_sessions(list(grant_ids))
            if permission_store is not None
            else {}
        )
        allowed_ids: dict[str, bool] = {}

        def allowed(cid: str, visiting: frozenset[str] = frozenset()) -> bool:
            if cid in allowed_ids:
                return allowed_ids[cid]
            if cid in visiting:
                return False
            row = current.get(cid)
            if row is None:
                return False
            if permission_store is None or admin:
                result = True
            elif row.parent_conversation_id in current:
                result = allowed(row.parent_conversation_id, visiting | {cid})
            elif row.parent_conversation_id:
                result = check_session_access(
                    user_id,
                    row.parent_conversation_id,
                    LEVEL_READ,
                    permission_store,
                    conversation_store,
                )
            else:
                result = (
                    _permission_level_from_grants(user_id, grants.get(cid, []), False) is not None
                )
            allowed_ids[cid] = result
            return result

        visible = []
        visible_ids = [item["id"] for item in items if allowed(item["id"])]
        sidebar_children = (
            conversation_store.sidebar_parents_with_children(
                visible_ids, accessible_by=None if admin else user_id, pinned_owner=user_id
            )
            if sidebar
            else set()
        )
        sidebar_descendants = _sidebar_descendant_summaries(sidebar_children, user_id)
        working = _sidebar_working(visible_ids, sidebar_descendants) if sidebar else set()
        for item in items:
            cid = item["id"]
            if not allowed(cid):
                continue
            subject = current[cid].root_conversation_id if sidebar else cid
            item["permission_level"] = (
                _permission_level_from_grants(user_id, grants.get(subject, []), admin)
                if permission_store is not None
                else None
            )
            if permission_store is not None:
                item["owner"] = _owner_from_grants(grants.get(subject, []))
            if sidebar:
                item["has_sidebar_children"] = cid in sidebar_children
                item["sidebar_tree_working"] = cid in working
                summary = sidebar_descendants.get(cid)
                item["sidebar_descendants"] = (
                    [row.model_dump(exclude_none=True) for row in summary]
                    if summary is not None
                    else None
                )
                item["activity"]["descendants_complete"] = cid not in sidebar_children
            item["child_session_ids"] = [
                cid for cid in item.get("child_session_ids", []) if allowed(cid)
            ]
            activity = item.get("activity")
            if activity:
                reachable = {item["id"]}
                remaining = list(activity.get("descendants", []))
                while remaining:
                    accepted = []
                    for row in remaining:
                        source = current.get(row["id"])
                        if source is None or not allowed(source.id):
                            continue
                        parent = source.parent_conversation_id
                        branch_source = source.labels.get(
                            "omnigent.branch.source_conversation_id"
                        ) or (source.branch.source_conversation_id if source.branch else None)
                        if parent in reachable or branch_source in reachable:
                            reachable.add(source.id)
                            accepted.append(row)
                    if not accepted:
                        break
                    accepted_ids = {row["id"] for row in accepted}
                    remaining = [row for row in remaining if row["id"] not in accepted_ids]
                retained = [
                    row for row in activity.get("descendants", []) if row["id"] in reachable
                ]
                activity["descendants"] = retained
                activity["descendant_running"] = (
                    True
                    if any(row["status"] == "running" for row in retained)
                    else False
                    if activity["descendants_complete"]
                    else None
                )
                for row in retained:
                    row["permission_level"] = (
                        _permission_level_from_grants(user_id, grants.get(row["id"], []), admin)
                        if permission_store is not None
                        else None
                    )
                    row["owner"] = (
                        _owner_from_grants(grants.get(row["id"], []))
                        if permission_store is not None
                        else None
                    )
                if activity["descendant_running"] is not True:
                    item["status"] = activity["own_status"]
                if not sidebar:
                    item["sidebar_tree_working"] = (
                        item["status"] == "running"
                        or _has_auxiliary_work(cid)
                        or any(_has_auxiliary_work(row["id"]) for row in retained)
                    )
            visible.append(item)
        published_ids = {item["id"] for item in visible}
        for item in visible:
            published_ids.update(
                row["id"] for row in (item.get("activity") or {}).get("descendants", [])
            )
        for item in visible:
            for row in (item.get("activity") or {}).get("descendants", []):
                for key in ("branch_source_id", "parent_session_id"):
                    if row.get(key) not in published_ids:
                        row[key] = None
        return visible

    @router.websocket("/sessions/updates")
    async def session_updates(websocket: WebSocket) -> None:
        """
        Push session-list changes for a client-supplied watch-set.

        Replaces the web app's 4 s HTTP poll of ``GET /v1/sessions``
        with one persistent connection. Protocol (JSON text frames):

        - **client → server**:
          ``{"type": "watch", "session_ids": [...]}`` — the ids the
          client is currently displaying. Sent on connect and re-sent
          whenever the visible set changes (scroll / filter /
          pagination); it fully replaces the prior watch-set. Unknown
          message shapes are ignored for forward compatibility.
        - **server → client**:
          ``{"type": "snapshot", "items": [SessionListItem, ...]}`` once
          per ``watch`` (full state for the new set), then
          ``{"type": "changed", "items": [...]}`` /
          ``{"type": "removed", "ids": [...]}`` deltas as watched
          sessions change, and ``{"type": "heartbeat"}`` when idle.

        Watched-row freshness is pull-based — each interval the server
        re-reads the watched ids (the same read ``GET /v1/sessions`` does)
        and emits only what changed. *Discovery* of sessions the client
        isn't watching yet (created / forked / shared elsewhere) is instead
        push-based: a ``session_added`` event on this user's
        :mod:`user_session_stream` channel makes the server push the new
        session as a ``changed`` frame, which the client reconciles into the
        sidebar. Together these mean an idle list makes zero HTTP polls yet a
        new session still appears within a tick of being created.

        :param websocket: The incoming FastAPI :class:`WebSocket`.
        """
        user_id = auth_provider.get_user_id(websocket) if auth_provider is not None else None
        # When permissions are enabled, an unauthenticated socket can see
        # nothing useful and must not be allowed to probe ids; reject the
        # handshake (mirrors the terminal-attach authorization gate).
        if permission_store is not None and user_id is None:
            raise WebSocketException(
                code=status.WS_1008_POLICY_VIOLATION,
                reason="authentication required",
            )
        from omnigent.server.completion_notifications import account_key, completion_service
        from omnigent.server.session_multiplex import MAX_MEMBERSHIPS, SessionMultiplex
        from omnigent.server.stream_observation import stream_observation_capability

        await websocket.accept()
        feed_mode = await asyncio.to_thread(transcript_feed_mode)
        feed_available = feed_mode in {"canary", "2"} and isinstance(
            getattr(conversation_store, "transcript_journal", None), TranscriptJournal
        )
        capabilities = {"type": "capabilities", "transcript_stream": 1, "transcript_window": 1}
        completion_key = None
        if completion_service(conversation_store) is not None and (
            auth_provider is None or user_id is not None
        ):
            completion_key = account_key(user_id)
            capabilities["completion_notifications"] = 1
        capabilities.update(stream_observation_capability())
        if feed_available:
            # The entry-chat hint chooses an explicitly enrolled tab; every membership still authorizes.
            enrolled = os.environ.get("TRIUNE_TRANSCRIPT_CANARY_CHAT")
            canary = bool(enrolled and websocket.query_params.get("entry_chat") == enrolled)
            capabilities.update(
                transcript_feed=2,
                transcript_feed_default=2 if feed_mode == "2" or canary else 1,
                transcript_memberships=MAX_MEMBERSHIPS,
            )
        await websocket.send_text(json.dumps(capabilities))
        _logger.info(
            "session-updates stream connected",
            extra=debug_event("session_updates", phase="connected"),
        )

        watched: list[str] = []
        sidebar_watch = False
        generation = 0
        last_sent: dict[str, dict[str, Any]] = {}
        last_pending_ids: dict[str, tuple[str, ...]] = {}
        last_send_monotonic = time.monotonic()
        watch_changed = asyncio.Event()
        list_revision = 0

        async def _send(frame: dict[str, Any]) -> None:
            """Only telemetry and physical writing belong at the emission boundary."""
            nonlocal last_send_monotonic, list_revision
            from omnigent.runtime import telemetry

            if frame.get("type") in {"snapshot", "changed", "removed"}:
                # Numbered at the single physical writer, so the wire order is strictly increasing.
                list_revision += 1
                frame["revision"] = list_revision
            telemetry.record_message_payload(frame)
            telemetry.inject_trace_context(frame)
            await websocket.send_text(json.dumps(frame))
            last_send_monotonic = time.monotonic()

        transcript_streams = SessionMultiplex(router, websocket, _send, feed_v2=feed_available)

        async def _emit_list(
            kind: str, ids: list[str], expected: int, *, signalled: set[str] | None = None
        ) -> None:
            frame: dict[str, Any] = {"type": kind, "items": []}
            removed: list[str] = []
            pending_ids: dict[str, tuple[str, ...]] = {}

            async def prepare() -> None:
                nonlocal removed
                items = await _fetch_watched_items(ids, user_id, sidebar=sidebar_watch)
                items = await asyncio.to_thread(_authorize_list_publication, items, user_id)
                current = {item["id"]: item for item in items}
                # A coalesced answer and new question can leave the row count unchanged.
                for cid, item in current.items():
                    if not item.get("pending_elicitations_count"):
                        continue
                    # Quiet list rescans need no new copy of the pending question bodies.
                    if signalled is not None and cid not in signalled and cid in last_pending_ids:
                        pending_ids[cid] = last_pending_ids[cid]
                    else:
                        pending_ids[cid] = tuple(
                            event["elicitation_id"]
                            for event in pending_elicitations.snapshot_for(cid)
                        )
                frame["items"] = (
                    items
                    if kind == "snapshot"
                    else [
                        item
                        for cid, item in current.items()
                        if last_sent.get(cid) != item
                        or last_pending_ids.get(cid) != pending_ids.get(cid)
                    ]
                )
                removed = [cid for cid in ids if cid in last_sent and cid not in current]

            await transcript_streams.send(
                frame,
                prepare,
                lambda: generation == expected and (kind == "snapshot" or bool(frame["items"])),
            )
            if generation != expected:
                return
            if kind == "snapshot":
                last_sent.clear()
                last_pending_ids.clear()
            for item in frame["items"]:
                cid = item["id"]
                if cid in pending_ids:
                    last_pending_ids[cid] = pending_ids[cid]
                else:
                    last_pending_ids.pop(cid, None)
            last_sent.update({item["id"]: item for item in frame["items"]})
            if kind == "changed" and removed:
                removal: dict[str, Any] = {"type": "removed", "ids": []}

                async def confirm_removal() -> None:
                    visible = {
                        item["id"]
                        for item in await _fetch_watched_items(
                            removed, user_id, sidebar=sidebar_watch
                        )
                    }
                    removal["ids"] = [cid for cid in removed if cid not in visible]

                await transcript_streams.send(
                    removal,
                    confirm_removal,
                    lambda: generation == expected and bool(removal["ids"]),
                )
                if generation == expected:
                    for cid in removal["ids"]:
                        last_sent.pop(cid, None)
                        last_pending_ids.pop(cid, None)

        async def _reader() -> None:
            """Accept membership commands even while a list projection is blocked."""
            nonlocal watched, generation, sidebar_watch
            while True:
                raw = await websocket.receive_text()
                try:
                    msg = json.loads(raw)
                except json.JSONDecodeError:
                    continue
                if isinstance(msg, dict) and await transcript_streams.handle(msg):
                    continue
                if not isinstance(msg, dict) or msg.get("type") != "watch":
                    continue
                ids = msg.get("session_ids")
                if not isinstance(ids, list):
                    continue
                from omnigent.server.routes import sessions as _sf

                deduped = list(dict.fromkeys(cid for cid in ids if isinstance(cid, str)))
                if len(deduped) > _sf._SESSION_UPDATES_MAX_WATCHED:
                    _logger.warning(
                        "session-updates watch-set truncated to %d of %d distinct ids",
                        _sf._SESSION_UPDATES_MAX_WATCHED,
                        len(deduped),
                    )
                watched = deduped[: _sf._SESSION_UPDATES_MAX_WATCHED]
                sidebar_watch = msg.get("sidebar") is True
                generation += 1
                watch_changed.set()

        def _rows_affected_by(changed_ids: set[str], ids: list[str]) -> list[str]:
            """Watched rows that are, or project, a changed session (child or descendant)."""
            affected = []
            for cid in ids:
                row = last_sent.get(cid)
                related = {cid}
                if row is not None:
                    related.update(row.get("child_session_ids") or ())
                    related.update(member["id"] for member in row.get("sidebar_descendants") or ())
                    related.update(
                        descendant["id"]
                        for descendant in (row.get("activity") or {}).get("descendants", [])
                    )
                if related & changed_ids:
                    affected.append(cid)
            return affected

        async def _ticker() -> None:
            """One list-state owner; slow reads never own the socket writer.

            Signalled changes recompute only the watched rows they touch, at most
            once per minimum interval; a slow full rescan catches unsignalled changes.
            """
            completed_generation = 0
            last_full_rescan = time.monotonic()
            last_recompute = 0.0
            with session_change_signal.subscribe(watch_changed) as changes:
                while True:
                    from omnigent.server.routes import sessions as _sf

                    rescan_at = last_full_rescan + _sf._SESSION_UPDATES_RESCAN_INTERVAL_S
                    with contextlib.suppress(TimeoutError):
                        await asyncio.wait_for(
                            watch_changed.wait(), timeout=max(0.0, rescan_at - time.monotonic())
                        )
                    coalesce = (
                        last_recompute
                        + _sf._SESSION_UPDATES_MIN_RECOMPUTE_INTERVAL_S
                        - time.monotonic()
                    )
                    if coalesce > 0:
                        await asyncio.sleep(coalesce)
                    watch_changed.clear()
                    changed_ids = changes.take()
                    expected, ids = generation, list(watched)
                    if sidebar_watch and changed_ids and ids:
                        changed_ids = (
                            await asyncio.to_thread(
                                conversation_store.delegation_lineage_ids, changed_ids
                            )
                            | changed_ids
                        )
                    try:
                        if expected != completed_generation:
                            last_full_rescan = time.monotonic()
                            await _emit_list("snapshot", ids, expected)
                            if generation == expected:
                                completed_generation = expected
                        elif time.monotonic() >= rescan_at:
                            last_full_rescan = time.monotonic()
                            if ids:
                                await _emit_list("changed", ids, expected, signalled=changed_ids)
                        elif affected := _rows_affected_by(changed_ids, ids):
                            await _emit_list("changed", affected, expected)
                        else:
                            continue
                        last_recompute = time.monotonic()
                    except (WebSocketDisconnect, ConnectionError):
                        raise
                    except Exception as exc:
                        _logger.warning(
                            "session-updates list read failed (%s)", type(exc).__name__
                        )

        async def _heartbeat() -> None:
            while True:
                from omnigent.server.routes import sessions as _sf

                await asyncio.sleep(_sf._SESSION_UPDATES_HEARTBEAT_INTERVAL_S)
                if (
                    time.monotonic() - last_send_monotonic
                    >= _sf._SESSION_UPDATES_HEARTBEAT_INTERVAL_S
                ):
                    await transcript_streams.send({"type": "heartbeat"})

        async def _discovery() -> None:
            async for evt in user_session_stream.subscribe(_discovery_key(user_id)):
                if not isinstance(evt, dict):
                    continue
                kind = evt.get("type")
                if kind in {"hosts_changed", "projects_changed"}:
                    await transcript_streams.send({"type": kind})
                elif (
                    kind == "completion.notification"
                    and completion_key is not None
                    and completion_key == evt.get("account_key")
                ):
                    await transcript_streams.send(
                        {key: value for key, value in evt.items() if key != "account_key"}
                    )
                elif kind == "session_added":
                    sid = evt.get("session_id")
                    if not isinstance(sid, str) or sid in watched:
                        continue
                    frame: dict[str, Any] = {"type": "changed", "items": []}

                    async def prepare_discovery(frame=frame, sid=sid) -> None:
                        items = await _fetch_watched_items([sid], user_id, sidebar=sidebar_watch)
                        frame["items"] = await asyncio.to_thread(
                            _authorize_list_publication, items, user_id
                        )

                    try:
                        await transcript_streams.send(
                            frame,
                            prepare_discovery,
                            lambda sid=sid, frame=frame: (
                                sid not in watched and bool(frame["items"])
                            ),
                        )
                    except (WebSocketDisconnect, ConnectionError):
                        raise
                    except Exception as exc:
                        _logger.warning(
                            "session-updates discovery read failed (%s)", type(exc).__name__
                        )

        reader_task = asyncio.create_task(_reader(), name="session-updates-reader")
        ticker_task = asyncio.create_task(_ticker(), name="session-updates-ticker")
        discovery_task = asyncio.create_task(_discovery(), name="session-updates-discovery")
        heartbeat_task = asyncio.create_task(_heartbeat(), name="session-updates-heartbeat")
        tasks = {reader_task, ticker_task, discovery_task, heartbeat_task}
        try:
            done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            for task in done:
                if task.cancelled():
                    continue
                exc = task.exception()
                if exc is not None and not isinstance(exc, WebSocketDisconnect):
                    _logger.warning(
                        "session-updates stream task crashed: %r",
                        exc,
                        extra=debug_event("session_updates", phase="error"),
                    )
        except asyncio.CancelledError:
            # ASGI disconnect can cancel this scope before the reader observes it.
            pass
        finally:
            # Match the existing dictation route: finish resource cleanup even
            # when the ASGI cancellation scope is already cancelled.
            with anyio.CancelScope(shield=True):
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
                await transcript_streams.close()
                _logger.info(
                    "session-updates stream disconnected",
                    extra=debug_event("session_updates", phase="disconnected"),
                )
                with contextlib.suppress(RuntimeError, WebSocketDisconnect):
                    await websocket.close()

    # ── Codex-native goal controls ───────────────────────────────

    from omnigent.server.routes.codex.sessions import register_codex_session_routes

    register_codex_session_routes(
        router,
        conversation_store=conversation_store,
        runner_router=runner_router,
        auth_provider=auth_provider,
        permission_store=permission_store,
        runner_exit_reports=runner_exit_reports,
    )

    # ── PATCH /sessions/{session_id} ────────────────────────────

    @router.post(
        "/sessions/{session_id}/agent-title",
        response_model=AutomaticSessionRenameResponse,
    )
    async def rename_session_from_agent(
        request: Request,
        session_id: str,
        body: AutomaticSessionRenameRequest,
    ) -> AutomaticSessionRenameResponse:
        """Apply title requirements to an agent proposal before a guarded rename."""
        user_id = _get_user_id(request, auth_provider)
        await _require_access(
            user_id, session_id, LEVEL_EDIT, permission_store, conversation_store
        )
        conv = await asyncio.to_thread(conversation_store.get_conversation, session_id)
        if conv is None:
            raise _session_not_found()
        if conv.parent_conversation_id is not None:
            return AutomaticSessionRenameResponse(renamed=False, reason="not_top_level")

        title = " ".join(body.title.split())
        if "\n" in body.title or "\r" in body.title or len(title) < 2:
            raise OmnigentError(
                "title must be a single non-empty line",
                code=ErrorCode.INVALID_INPUT,
            )
        if background_title_coordinator is not None:
            title = await background_title_coordinator.format_agent_title(
                BackgroundTitleRequest(
                    session_id=session_id,
                    prompt=title,
                    agent_id=conv.agent_id,
                    harness_override=conv.harness_override,
                    model_override=conv.model_override,
                    sub_agent_name=conv.sub_agent_name,
                )
            )
            if title is None:
                return AutomaticSessionRenameResponse(renamed=False, reason="generation_failed")
        updated = await asyncio.to_thread(
            conversation_store.rename_conversation_if_title_matches,
            session_id,
            conv.title or "",
            title,
        )
        if updated is None:
            return AutomaticSessionRenameResponse(renamed=False, reason="title_changed")
        return AutomaticSessionRenameResponse(renamed=True, title=updated.title)

    @router.post(
        "/sessions/{session_id}/auto-title",
        response_model=AutomaticSessionRenameResponse,
    )
    async def automatically_rename_session(
        request: Request,
        session_id: str,
        body: AutomaticSessionRenameRequest,
    ) -> AutomaticSessionRenameResponse:
        """Replace the deterministic first-message title when still current."""
        user_id = _get_user_id(request, auth_provider)
        await _require_access(
            user_id,
            session_id,
            LEVEL_EDIT,
            permission_store,
            conversation_store,
        )
        conv = await asyncio.to_thread(conversation_store.get_conversation, session_id)
        if conv is None:
            raise OmnigentError("Session not found", code=ErrorCode.NOT_FOUND)
        if conv.parent_conversation_id is not None:
            return AutomaticSessionRenameResponse(renamed=False, reason="not_top_level")

        title = " ".join(body.title.split())
        if "\n" in body.title or "\r" in body.title or len(title) < 2:
            raise OmnigentError(
                "title must be a single non-empty line",
                code=ErrorCode.INVALID_INPUT,
            )

        page = await asyncio.to_thread(
            conversation_store.list_items,
            session_id,
            100,
            conv.labels.get(SUBCHAT_HISTORY_LABEL)
            if is_durable_subchat(conv.id, conv.labels)
            else None,
            None,
            "asc",
            None,
        )
        seed_title: str | None = None
        for item in page.data:
            content = _title_content_from_item(item)
            if is_durable_subchat(conv.id, conv.labels):
                if not getattr(item.data, "user_authored", False):
                    continue
                content = subchat_question_content(content)
            seed_title = synthesize_conversation_title(content)
            if seed_title is not None:
                break
        if seed_title is None:
            return AutomaticSessionRenameResponse(renamed=False, reason="no_seed")
        if conv.title != seed_title:
            return AutomaticSessionRenameResponse(renamed=False, reason="title_changed")
        updated = await asyncio.to_thread(
            conversation_store.rename_conversation_if_title_matches,
            session_id,
            seed_title,
            title,
        )
        if updated is None:
            return AutomaticSessionRenameResponse(renamed=False, reason="title_changed")
        return AutomaticSessionRenameResponse(renamed=True, title=updated.title)

    @router.post(
        "/sessions/{session_id}/model-override/reset",
        response_model=ResetSessionModelOverrideResponse,
    )
    async def reset_session_model_override(
        request: Request,
        session_id: str,
        body: ResetSessionModelOverrideRequest,
    ) -> ResetSessionModelOverrideResponse:
        """Retire a rejected pick after fallback without replacing a newer selection."""
        user_id = _get_user_id(request, auth_provider)
        await _require_access(
            user_id, session_id, LEVEL_EDIT, permission_store, conversation_store
        )
        conv = await asyncio.to_thread(conversation_store.get_conversation, session_id)
        if conv is None or conv.agent_id is None:
            raise _session_not_found()
        try:
            validate_model_override(body.expected_model_override)
        except ValueError as exc:
            raise OmnigentError(
                f"invalid expected_model_override: {exc}", code=ErrorCode.INVALID_INPUT
            ) from exc
        # The terminal already launched its fallback. This only retires metadata;
        # forwarding another model change could undo a concurrent live selection.
        reset = await asyncio.to_thread(
            conversation_store.clear_model_override_if_matches,
            session_id,
            body.expected_model_override,
        )
        return ResetSessionModelOverrideResponse(reset=reset)

    @router.post("/sessions/{session_id}" + CODEX_NEXT_TURN_PATH)
    async def set_codex_next_turn_permissions(
        request: Request, session_id: str, body: dict[str, Any]
    ) -> dict[str, str]:
        user_id = _get_user_id(request, auth_provider)
        await _require_access(
            user_id, session_id, LEVEL_OWNER, permission_store, conversation_store
        )
        try:
            mode = codex_next_turn_permission_mode(body)
        except ValueError as exc:
            raise OmnigentError(str(exc), code=ErrorCode.INVALID_INPUT) from exc
        conv = await asyncio.to_thread(conversation_store.get_conversation, session_id)
        if conv is None:
            raise _session_not_found()
        if conv.labels.get(_CLAUDE_NATIVE_WRAPPER_LABEL_KEY) != _CODEX_NATIVE_WRAPPER_LABEL_VALUE:
            raise OmnigentError(
                "Next-turn permissions require a Codex session", code=ErrorCode.INVALID_INPUT
            )
        result = await _forward_session_change_to_runner(
            session_id,
            runner_router,
            body,
            timeout_s=_TUI_INJECT_FORWARD_TIMEOUT_S,
            endpoint_path=f"/v1/sessions/{session_id}{CODEX_NEXT_TURN_PATH}",
        )
        return _require_codex_approval_mode_forward(session_id, mode, result)

    @router.patch(
        "/sessions/{session_id}",
        response_model=None,
        responses={200: {"model": SessionResponse}},
    )
    async def update_session(
        request: Request,
        session_id: str,
        body: UpdateSessionRequest,
        include_usage: bool = Query(default=True),
    ) -> SessionResponse:
        """
        Update a session's mutable fields. When ``runner_id`` is
        provided, this is the mutable affinity primitive for the Alpha
        runner-state pivot: create-bind, resume-bind, and recover-bind
        all send the currently registered runner id, and the server
        atomically replaces ``conversations.runner_id`` with that
        value using last-write-wins semantics. Title, labels, and
        reasoning-effort updates remain supported for existing
        sessions clients.

        :param request: The incoming FastAPI request (for auth).
        :param session_id: Session/conversation identifier,
            e.g. ``"conv_abc123"``.
        :param body: The validated :class:`UpdateSessionRequest`.
        :param include_usage: When ``False``, skip usage aggregation in the
            response. Metadata writes during native launch do not need it.
        :returns: The updated :class:`SessionResponse` snapshot, with
            ``items`` always empty — PATCH callers use only scalar
            fields, and transcripts are served by
            ``GET /sessions/{id}/items``.
        :raises OmnigentError: 400 if the runner is not
            registered; 404 if no session exists.
        """
        try:
            # A live effort/model change must read the settings its predecessor confirmed
            # or restored; otherwise a refusal can restore a value Codex never applied.
            with contextlib.ExitStack() as in_flight:
                if "codex_service_tier" in body.model_fields_set:
                    from omnigent.server.routes._sessions.helpers import _relaunch_locks

                    # Serialize with account retirement. Never queue a paid selection
                    # behind a switch to a different login.
                    lock = _relaunch_locks.setdefault(session_id, asyncio.Lock())
                    if lock.locked():
                        raise OmnigentError("Chat binding is changing", code=ErrorCode.CONFLICT)
                    if body.model_fields_set != {"codex_service_tier"}:
                        raise OmnigentError(
                            "Update speed separately", code=ErrorCode.INVALID_INPUT
                        )
                    async with lock:
                        return await _update_session(
                            request, session_id, body, include_usage, in_flight
                        )
                if (
                    not body.silent
                    and {"reasoning_effort", "model_override"} & body.model_fields_set
                ):
                    live_change = _live_settings_change(session_id)
                    async with live_change.lock:
                        return await _update_session(
                            request, session_id, body, include_usage, in_flight, live_change
                        )
                return await _update_session(request, session_id, body, include_usage, in_flight)
        finally:
            # Even a partly applied PATCH may have moved the row or its stream scope.
            if {"runner_id", "share_workspace_files"} & body.model_fields_set:
                session_change_signal.notify_access_changed(session_id)
            elif body.model_fields_set - {"archived", "delete_worktree", "silent"}:
                session_change_signal.notify(session_id)

    def _archive_owner_check(user_id: str | None) -> Callable[[str], bool]:
        @cache
        def owns_root(root_id: str) -> bool:
            return permission_store is None or (
                user_id is not None
                and (
                    permission_store.is_admin(user_id)
                    or permission_store.check_access(user_id, root_id, LEVEL_OWNER)
                )
            )

        return owns_root

    @router.patch("/sessions/{session_id}/placement", status_code=204)
    async def move_subchat(
        request: Request, session_id: str, body: MoveSubchatRequest
    ) -> Response:
        user_id = _get_user_id(request, auth_provider)
        await _require_access(
            user_id, session_id, LEVEL_OWNER, permission_store, conversation_store
        )
        try:
            parent_id = uuid_to_bytes(body.parent_id).hex() if body.parent_id is not None else None
        except ValueError as exc:
            raise _session_not_found() from exc
        if parent_id is not None:
            await _require_access(
                user_id, parent_id, LEVEL_OWNER, permission_store, conversation_store
            )
        try:
            await asyncio.to_thread(
                conversation_store.move_subchat, uuid_to_bytes(session_id).hex(), parent_id
            )
        except ConversationNotFoundError as exc:
            raise _session_not_found() from exc
        except ValueError as exc:
            raise OmnigentError(str(exc), code=ErrorCode.INVALID_INPUT) from exc
        return Response(status_code=204)

    @router.post("/sessions/{session_id}/archive/undo")
    async def undo_archive(
        request: Request, session_id: str, body: ArchiveUndoRequest
    ) -> ArchiveUndoResponse:
        user_id = _get_user_id(request, auth_provider)
        await _require_access(
            user_id, session_id, LEVEL_OWNER, permission_store, conversation_store
        )
        restored = await asyncio.to_thread(
            conversation_store.undo_archive,
            f"{uuid_to_bytes(session_id).hex()}/{body.archive_operation_id}",
            _archive_owner_check(user_id),
        )
        for restored_id in restored:
            _cancel_pending_archive_stop(restored_id)
        if restored:
            try:
                connectivity = await asyncio.to_thread(
                    conversation_store.get_session_connectivity, list(restored)
                )
            except Exception:
                _logger.debug("Restore committed before startup wake lookup failed", exc_info=True)
            else:
                for host_id in {row.host_id for row in connectivity.values() if row.host_id}:
                    wake_startup_worker(host_id)
        return ArchiveUndoResponse(restored_ids=list(restored))

    async def _update_session(
        request: Request,
        session_id: str,
        body: UpdateSessionRequest,
        include_usage: bool,
        in_flight: contextlib.ExitStack,
        live_change: _LiveSettingsChange | None = None,
    ) -> SessionResponse:
        """Apply the PATCH that :func:`update_session` documents."""
        began = live_change.position() if live_change is not None else 0
        user_id = _get_user_id(request, auth_provider)
        if body.delete_worktree and body.archived is not True:
            raise OmnigentError(
                "delete_worktree is only valid with archived=true",
                code=ErrorCode.INVALID_INPUT,
            )
        # This PATCH gates at the least level the request actually needs, in
        # three tiers matching the if/elif/else below:
        #
        # * READ — a pin-only PATCH. Pinning is a personal, per-viewer
        #   preference (stored as the caller's own ``omnigent.pinned.<user>``
        #   label), not an edit to the session, so anyone who can SEE the
        #   session may pin it — including a read-only collaborator on a session
        #   shared with them. Only when the pinned label is the request's ONLY
        #   mutation.
        # * OWNER — launch arguments and permission mode control host execution.
        #   Archiving/unarchiving and filing into a project are also
        #   owner-only: projects are owner-private (an editor must not move a
        #   session between them), and archive pairs with a client-driven,
        #   owner-gated stop (an editor must not hide/stop a session they can't
        #   issue that stop for). Presence is the signal for project (``""``
        #   unfiles), so gate on model_fields_set, not a non-None value.
        # * MANAGE — exposing the workspace to view-level collaborators
        #   (``share_workspace_files``). It is a sharing decision, so it sits
        #   with the same tier that already controls who is granted access
        #   (grant/revoke, public toggle) — the share dialog is manage-gated.
        #   Presence is the signal (the flag's own True/False is the value).
        # * EDIT — every other field.
        #
        # A higher tier implies the lower ones, so a single check at the
        # resolved (strictest requested) level gates them all with no redundant
        # second permission-store read.
        set_project = "project_id" in body.model_fields_set
        set_launch_args = (
            body.terminal_launch_args is not None
            or body.permission_mode is not None
            or body.approval_mode is not None
            or _CODEX_NATIVE_BYPASS_SANDBOX_LABEL_KEY in (body.labels or {})
        )
        set_share_workspace = "share_workspace_files" in body.model_fields_set
        pin_only = body.model_fields_set == {"labels"} and set(body.labels or {}) == {
            PINNED_LABEL_KEY
        }
        if pin_only:
            required_level = LEVEL_READ
        elif (
            body.archived is not None
            or set_project
            or set_launch_args
            or "codex_service_tier" in body.model_fields_set
        ):
            required_level = LEVEL_OWNER
        elif set_share_workspace:
            required_level = LEVEL_MANAGE
        else:
            required_level = LEVEL_EDIT
        await _require_access(
            user_id, session_id, required_level, permission_store, conversation_store
        )
        if body.runner_id is not None and permission_store is not None:
            if not check_session_access(
                user_id, session_id, LEVEL_OWNER, permission_store, conversation_store
            ):
                raise OmnigentError(
                    f"Only the session owner can attach a runner to session {session_id!r}. "
                    f"To fork this session instead, run: omnigent run --fork {session_id}",
                    code=ErrorCode.FORBIDDEN,
                )
        if body.runner_id is not None or body.archived is not None:
            from omnigent.server.host_transition import require_host_ready
            from omnigent.server.routes._sessions.orchestration import _mark_dispatch_in_flight

            require_host_ready(session_id)
            in_flight.enter_context(_mark_dispatch_in_flight(session_id))
        if body.labels:
            if CREATE_TOKEN in body.labels:
                original = await asyncio.to_thread(conversation_store.get_conversation, session_id)
                if web_create_token(body.labels) or (
                    original and web_create_token(original.labels)
                ):
                    raise OmnigentError(
                        "The client create token cannot be changed.", code=ErrorCode.INVALID_INPUT
                    )
            _reject_server_reserved_label_seed(body.labels)
            # Advisor-owned cost_control.* labels are written only by the
            # session's bound runner; gate them on runner proof BEFORE any
            # store mutation so a rejected request leaves the session untouched.
            _reserved_labels = reserved_cost_control_keys(body.labels)
            if _reserved_labels:
                _conv_for_reserved = await asyncio.to_thread(
                    conversation_store.get_conversation, session_id
                )
                _require_cost_control_label_authority(
                    reserved_keys=_reserved_labels,
                    tunnel_token=request.headers.get(RUNNER_TUNNEL_TOKEN_HEADER),
                    bound_runner_id=(
                        _conv_for_reserved.runner_id if _conv_for_reserved is not None else None
                    ),
                    allowed_tunnel_tokens=runner_tunnel_tokens,
                    multi_user=permission_store is not None,
                )
        collaboration_mode_requested = "collaboration_mode" in body.model_fields_set
        requested_codex_collaboration_mode: str | None = None
        conv_for_collaboration_mode: Conversation | None = None
        if collaboration_mode_requested:
            if body.collaboration_mode is None:
                raise OmnigentError(
                    "collaboration_mode must be a non-empty string",
                    code=ErrorCode.INVALID_INPUT,
                )
            if body.collaboration_mode not in _CODEX_NATIVE_COLLABORATION_MODES:
                raise OmnigentError(
                    "collaboration_mode must be one of "
                    f"{sorted(_CODEX_NATIVE_COLLABORATION_MODES)}",
                    code=ErrorCode.INVALID_INPUT,
                )
            conv_for_collaboration_mode = await asyncio.to_thread(
                conversation_store.get_conversation,
                session_id,
            )
            if conv_for_collaboration_mode is None:
                raise _session_not_found()
            if (
                conv_for_collaboration_mode.labels.get(_CLAUDE_NATIVE_WRAPPER_LABEL_KEY)
                != _CODEX_NATIVE_WRAPPER_LABEL_VALUE
            ):
                raise OmnigentError(
                    "collaboration_mode is only supported for codex-native sessions",
                    code=ErrorCode.INVALID_INPUT,
                )
            requested_codex_collaboration_mode = body.collaboration_mode
        permission_mode_requested = "permission_mode" in body.model_fields_set
        requested_permission_mode: str | None = None
        if permission_mode_requested:
            if body.permission_mode is None:
                raise OmnigentError(
                    "permission_mode must be a non-empty string",
                    code=ErrorCode.INVALID_INPUT,
                )
            conv_for_permission_mode = await asyncio.to_thread(
                conversation_store.get_conversation,
                session_id,
            )
            if conv_for_permission_mode is None:
                raise _session_not_found()
            # The mode lives in the harness's own TUI, so both the eligible wrapper
            # and the vocabulary are per harness — Devin's rungs are not Claude's,
            # and validating one against the other would reject a valid switch.
            wrapper_for_permission_mode = conv_for_permission_mode.labels.get(
                _CLAUDE_NATIVE_WRAPPER_LABEL_KEY
            )
            if wrapper_for_permission_mode == _CLAUDE_NATIVE_WRAPPER_LABEL_VALUE:
                allowed_permission_modes: tuple[str, ...] = tuple(_CLAUDE_NATIVE_PERMISSION_MODES)
            elif wrapper_for_permission_mode == _DEVIN_NATIVE_WRAPPER_LABEL_VALUE:
                from omnigent.harnesses.devin_native.bridge import DEVIN_PERMISSION_MODES

                allowed_permission_modes = DEVIN_PERMISSION_MODES
            else:
                raise OmnigentError(
                    "permission_mode is only supported for claude-native and "
                    "devin-native sessions",
                    code=ErrorCode.INVALID_INPUT,
                )
            if body.permission_mode not in allowed_permission_modes:
                raise OmnigentError(
                    f"permission_mode must be one of {sorted(allowed_permission_modes)}",
                    code=ErrorCode.INVALID_INPUT,
                )
            requested_permission_mode = body.permission_mode
        if "approval_mode" in body.model_fields_set:
            raise OmnigentError(
                "Legacy permission controls are disabled. Update this client to use "
                "Next-turn permissions. No permission update was sent by this request.",
                code=ErrorCode.INVALID_INPUT,
            )
        labels_to_set = dict(body.labels or {})
        # Pins are per-user. The client writes the canonical ``omnigent.pinned``
        # key; rewrite it to the caller's per-user key so one user's pin doesn't
        # pin the session for everyone with access. Empty value (unpin) carries
        # through to the delete-clear loop below under the per-user key.
        if PINNED_LABEL_KEY in labels_to_set:
            labels_to_set[pinned_label_key(user_id)] = labels_to_set.pop(PINNED_LABEL_KEY)
        if requested_codex_collaboration_mode is not None:
            labels_to_set[_CODEX_NATIVE_COLLABORATION_MODE_LABEL_KEY] = (
                requested_codex_collaboration_mode
            )
        model_override, effort = _validated_selection(body)
        clear_effort = body.reasoning_effort is not None and effort is None
        clear_model = body.model_override is not None and model_override is None
        if body.model_override is not None:
            conv_for_model = await asyncio.to_thread(
                conversation_store.get_conversation, session_id
            )
            if conv_for_model is None:
                raise _session_not_found()
            from omnigent.server.routes.sandbox_inference import (
                configured_snapshot,
                validate_saved_selection,
            )

            if configured_snapshot(conv_for_model.inference_snapshot):
                model_override = await validate_saved_selection(
                    request, conv_for_model, model_override
                )
                clear_model = False
            else:
                await asyncio.to_thread(
                    _validate_session_model_selection,
                    conv_for_model,
                    model_override,
                    agent_store,
                )

        # Cost-control switch: ``"off"`` is a real stored value here,
        # so the clear signal is an explicit JSON null (field present,
        # value None) rather than a clear alias; an omitted field
        # leaves the stored value unchanged.
        clear_cost_control = (
            "cost_control_mode_override" in body.model_fields_set
            and body.cost_control_mode_override is None
        )
        cost_control_mode_override = _validated_cost_control_mode_override(
            body.cost_control_mode_override
        )

        # Same presence-is-the-clear-signal rule for the subagent-routing
        # switch: an explicit null returns the session to inheriting its
        # main routing state.
        clear_subagent_routing = (
            "subagent_routing_override" in body.model_fields_set
            and body.subagent_routing_override is None
        )
        subagent_routing_override = _validated_subagent_routing_override(
            body.subagent_routing_override
        )

        # Native-terminal pass-through args: ``None`` leaves them
        # unchanged; a provided list (including ``[]``) replaces the
        # stored value wholesale (resume is last-write-wins, never an
        # append). Bounds are validated here so a malformed list fails
        # loud at the route rather than at the DB.
        try:
            terminal_launch_args = _validate_terminal_launch_args(body.terminal_launch_args)
        except ValueError as exc:
            raise OmnigentError(
                f"invalid terminal_launch_args: {exc}",
                code=ErrorCode.INVALID_INPUT,
            ) from exc

        conv = await asyncio.to_thread(conversation_store.get_conversation, session_id)
        if conv is None:
            raise _session_not_found()
        if is_native_switch(conv):
            await require_switched_runner(
                conversation_store, conv, request.headers, body.external_session_id
            )
        if body.model_fields_set & {
            "runner_id",
            "model_override",
            "reasoning_effort",
            "codex_service_tier",
            "terminal_launch_args",
        }:
            from omnigent.server.session_harness_accounts import (
                require_harness_account_idle_transition,
                selected_harness_account,
            )
            from omnigent.server.workspace_transition import require_workspace_ready

            require_workspace_ready(session_id, conv)
            require_harness_account_idle_transition(session_id)
            if body.runner_id == "" and NATIVE_ROTATION_SOURCE_HEADER in request.headers:
                from omnigent.server.execution_defaults import require_rotation_runner

                require_rotation_runner(request, conv)
            elif (
                body.runner_id is not None
                and body.runner_id.strip() != conv.runner_id
                and selected_harness_account(conv.labels) is not None
            ):
                raise OmnigentError(
                    "Resume the chat on its configured account or select the host default first",
                    code=ErrorCode.CONFLICT,
                )
        if "codex_service_tier" in body.model_fields_set:
            harness = await asyncio.to_thread(
                _resolve_harness, conv, agent_store=agent_store, agent_cache=agent_cache
            )
            if harness != "codex-native":
                raise OmnigentError("Speed requires Codex native", code=ErrorCode.INVALID_INPUT)
        previous_runner_id = conv.runner_id
        if body.runner_id is not None:
            # Empty string is the clear sentinel (None = leave unchanged);
            # used by /clear and /switch to move the runner between sessions.
            if body.runner_id == "":
                try:
                    if NATIVE_ROTATION_SOURCE_HEADER in request.headers:
                        detached = await asyncio.to_thread(
                            conversation_store.replace_runner_id,
                            session_id,
                            None,
                            expected_runner_id=conv.runner_id,
                        )
                        if detached.runner_id is not None:
                            raise OmnigentError("Session runner changed.", code=ErrorCode.CONFLICT)
                    else:
                        await asyncio.to_thread(conversation_store.clear_runner_id, session_id)
                except ConversationNotFoundError as exc:
                    raise _session_not_found() from exc
                _logger.info(
                    "Session unbound from runner",
                    extra=debug_event("session_runner_unbound", session_id=session_id),
                )
            else:
                from omnigent.server.routes import sessions as _sf

                if (
                    runner_router is not None
                    and conv.host_id is None
                    and conv.kind == "default"
                    and conv.labels.get(SIDE_CHAT_LABEL_KEY) == "1"
                    and not runner_router.runner_is_online(body.runner_id.strip())
                ):
                    host_id = await asyncio.to_thread(
                        routing_host_id,
                        dataclasses.replace(conv, runner_id=body.runner_id.strip()),
                        conversation_store,
                    )
                    if host_id is not None and await asyncio.to_thread(
                        runner_router.host_is_on_another_replica, host_id
                    ):
                        raise OmnigentError(
                            "side chat runner is connected to another server replica",
                            code=ErrorCode.WRONG_REPLICA,
                        )
                runner_id = _sf._registered_runner_id(
                    runner_router, body.runner_id, user_id=user_id
                )
                if runner_router is not None:
                    await asyncio.to_thread(
                        runner_router.require_mcp_registry_support,
                        dataclasses.replace(conv, runner_id=runner_id),
                    )
                try:
                    await asyncio.to_thread(
                        conversation_store.replace_runner_id, session_id, runner_id
                    )
                except ConversationNotFoundError as exc:
                    raise _session_not_found() from exc
                set_current_runner_id(runner_id)
                _logger.info(
                    "Session bound to runner",
                    extra=debug_event(
                        "session_runner_bound",
                        session_id=session_id,
                        runner_id=runner_id,
                        operation="bind",
                        stage="runner_launch",
                    ),
                )
                _runner_client = await _get_runner_client(
                    session_id,
                    runner_router,
                )
                # Notify the runner about the session so it can
                # resolve the spec and cache it before the first turn.
                # This is the design doc's "Server POST /v1/sessions
                # (to runner)" step from §7 Flow: session creation.
                conv = conversation_store.get_conversation(
                    session_id,
                )
                parent_initialized = False
                if _runner_client is not None and conv is not None and conv.agent_id is not None:
                    # The versioned snapshot keeps harness_override on rebind.
                    # Recovery runs the pending kickoff, except a side chat's copied turn.
                    try:
                        runner_init_resp = await _runner_client.post(
                            "/v1/sessions",
                            json=build_runner_session_init_payload(
                                conv,
                                server_version=VERSION,
                                suppress_recovery_turn=conv.labels.get(SIDE_CHAT_LABEL_KEY) == "1",
                            ),
                            timeout=10.0,
                        )
                    except (httpx.HTTPError, ConnectionError):
                        # ConnectionError covers a tunnel close mid-POST
                        # (same source as the relay's except clause).
                        _logger.warning(
                            "Failed to notify runner about session %s",
                            session_id,
                            exc_info=True,
                        )
                    else:
                        from omnigent.server.runner_session_init import runner_inference_verified

                        parent_initialized = (
                            runner_init_resp.status_code < 400
                            and runner_inference_verified(conv, runner_init_resp)
                        )
                if (
                    conv is not None
                    and conv.inference_snapshot is not None
                    and not parent_initialized
                ):
                    if previous_runner_id is None:
                        await asyncio.to_thread(conversation_store.clear_runner_id, session_id)
                    else:
                        await asyncio.to_thread(
                            conversation_store.replace_runner_id, session_id, previous_runner_id
                        )
                    raise OmnigentError(
                        "The runner did not accept this session's saved inference configuration",
                        code=ErrorCode.RUNNER_UNAVAILABLE,
                    )
                if _runner_client is None:
                    # Runner deregistered between validation and
                    # lookup; PATCH still returns 200 but no
                    # relay starts, so log the silent-skip case.
                    _logger.warning(
                        "PATCH rebind to %s on session %s: no runner "
                        "client resolved; relay not restarted.",
                        runner_id,
                        session_id,
                    )
                # Restart the relay for the new runner; replaces
                # any relay still pointing at the prior runner.
                await _ensure_runner_relay_ready(
                    session_id,
                    runner_id,
                    _runner_client,
                    conversation_store,
                    conversation=conv,
                )
                if parent_initialized:
                    assert conv is not None and _runner_client is not None
                    await _publish_runner_recovered_status(session_id, conversation_store)
                    from omnigent.server.child_session_recovery import restore_active_children

                    await restore_active_children(
                        conv,
                        _runner_client,
                        conversation_store,
                        request.app.state.runner_session_initializer,
                    )
        else:
            conv = conv_for_collaboration_mode
            if conv is None:
                conv = await asyncio.to_thread(conversation_store.get_conversation, session_id)
            if conv is None:
                raise _session_not_found()
            if conv.agent_id is None:
                raise OmnigentError(
                    "Not a session (no agent binding)",
                    code=ErrorCode.NOT_FOUND,
                )

        from omnigent.server.routes.sandbox_inference import configured_snapshot

        if (
            conv is not None
            and configured_snapshot(conv.inference_snapshot)
            and (cost_control_mode_override == "on" or subagent_routing_override == "on")
        ):
            raise OmnigentError(
                "Automatic provider routing is unavailable for a bound inference profile",
                code=ErrorCode.INVALID_INPUT,
            )

        live_model_change = not body.silent and (model_override is not None or clear_model)
        wake_for_model_change = (
            live_model_change
            and conv is not None
            and conv.host_id is not None
            and _is_native_terminal_session(conv)
        )
        if wake_for_model_change:
            assert conv is not None
            conv = await _wake_runner_for_model_change(
                request, conv, conversation_store, runner_router
            )

        archive_operation_id = secrets.token_hex(16) if body.archived is True else None
        archive_operation = (
            f"{uuid_to_bytes(session_id).hex()}/{archive_operation_id}"
            if archive_operation_id is not None
            else None
        )
        update_result = await asyncio.to_thread(
            conversation_store.update_conversation_with_changes,
            session_id,
            title=body.title,
            reasoning_effort=effort,
            _unset_reasoning_effort=clear_effort,
            codex_service_tier=body.codex_service_tier,
            _unset_codex_service_tier="codex_service_tier" in body.model_fields_set
            and body.codex_service_tier is None,
            model_override=model_override,
            _unset_model_override=clear_model,
            cost_control_mode_override=None if clear_cost_control else cost_control_mode_override,
            _unset_cost_control_mode_override=clear_cost_control,
            subagent_routing_override=(
                None if clear_subagent_routing else subagent_routing_override
            ),
            _unset_subagent_routing_override=clear_subagent_routing,
            # Owner opt-in for workspace-file browsing. Presence is the signal:
            # an omitted field leaves it unchanged; True/False set or clear it.
            share_workspace_files=(body.share_workspace_files if set_share_workspace else None),
            terminal_launch_args=terminal_launch_args,
            archived=body.archived,
            archive_operation=archive_operation,
            can_archive_root=_archive_owner_check(user_id) if archive_operation else None,
        )
        if update_result is None:
            raise _session_not_found()
        updated = update_result.conversation
        effort_changed = update_result.reasoning_effort_changed
        saved = live_change.position() if live_change is not None else 0
        if body.silent:
            # An active live change orders this write against its own when refused.
            _note_settings_write(
                session_id,
                {
                    key: getattr(updated, key)
                    for key in ("reasoning_effort", "model_override")
                    if key in body.model_fields_set
                },
            )
        # Archiving hides the session from the default view (and its unread
        # dot), so drop its per-user read-state to bound in-memory growth.
        # Only on archive→true; unarchiving leaves it pruned (reads as seen).
        if archive_operation is not None:
            for archived_id in update_result.archive_changed_ids:
                _prune_session_read_state(archived_id)
                _spawn_archive_stop(
                    archived_id,
                    conversation_store,
                    runner_router,
                    getattr(request.app.state, "host_registry", None),
                    archive_operation=archive_operation,
                    delete_worktree=body.delete_worktree and archived_id == session_id,
                )
        elif body.archived is False:
            # Unarchive (including Undo, which re-PATCHes archived=false within
            # the pill's window): cancel a still-pending archive stop so the
            # runner is kept alive instead of torn down for a session the user
            # decided to keep. Same-replica fast path; the deferred stop's
            # archived-flag re-check covers a cross-replica Undo.
            _cancel_pending_archive_stop(session_id)
            if updated.host_id:
                wake_startup_worker(updated.host_id)
        # The runner applies native settings live. Silent startup metadata
        # writes skip both recovery and forwarding to avoid recursive launches.
        live_forward = not body.silent
        codex_native = (
            updated.labels.get(_CLAUDE_NATIVE_WRAPPER_LABEL_KEY)
            == _CODEX_NATIVE_WRAPPER_LABEL_VALUE
        )
        # This server rolls back Codex refusals and keeps unconfirmed changes, so the
        # runner neither saves a refusal nor waits out this server's forward timeout.
        negotiation: dict[str, object] = {"rollback_on_refusal": True} if codex_native else {}
        settings_forward_timeout = (
            _CODEX_SETTINGS_FORWARD_TIMEOUT_S if codex_native else _TUI_INJECT_FORWARD_TIMEOUT_S
        )
        combined_model_forward = False
        _model_forward = None
        if (
            live_forward
            and (effort is not None or clear_effort)
            and (effort_changed or (live_model_change and codex_native))
        ):
            effort_event: dict[str, object] = {
                "type": "effort_change",
                "effort": updated.reasoning_effort,
                **negotiation,
            }
            combined_model_forward = bool(
                live_model_change and updated.model_override and codex_native
            )
            event = (
                {
                    "type": "model_change",
                    "model": updated.model_override,
                    "effort": updated.reasoning_effort,
                    **negotiation,
                }
                if combined_model_forward
                else effort_event
            )
            effort_forward = await _forward_session_change_to_runner(
                session_id,
                runner_router,
                event,
                timeout_s=settings_forward_timeout,
            )
            model_applied = bool(
                combined_model_forward
                and effort_forward is not None
                and 200 <= effort_forward.status_code < 300
            )
            if combined_model_forward:
                _model_forward = effort_forward
            if model_applied and effort_forward is not None:
                if _runner_reply_field(effort_forward.body, "codex_settings_applied") is not True:
                    # Older runners apply only the model; reset against that
                    # model after its update has completed.
                    effort_forward = await _forward_session_change_to_runner(
                        session_id,
                        runner_router,
                        effort_event,
                        timeout_s=settings_forward_timeout,
                    )
            unsupported = _unsupported_selection_detail(
                effort_forward, resetting_effort=clear_effort and codex_native
            )
            codex_refused = codex_native and (
                (effort_forward is None and model_applied)
                or (
                    effort_forward is not None
                    and not 200 <= effort_forward.status_code < 300
                    and not _codex_update_unconfirmed(effort_forward)
                    and (
                        (combined_model_forward and not model_applied)
                        or _runner_reply_field(effort_forward.body, "rollback_on_refusal") is True
                    )
                )
            )
            if unsupported is not None or codex_refused:
                # A live refusal must not leave the picker claiming unapplied settings.
                # Older runners keep a refused effort themselves, so roll back only
                # when the runner confirms it did not, or after a lost fallback reply.
                restore_model = live_model_change and not model_applied
                if conv is None:
                    raise OmnigentError(
                        "The terminal did not apply the settings change.",
                        code=ErrorCode.RUNNER_UNAVAILABLE,
                    )
                await _restore_refused_settings(
                    conversation_store,
                    session_id,
                    previous=conv,
                    attempted=updated,
                    restore_model=restore_model,
                    live_change=live_change,
                    began=began,
                    saved=saved,
                )
                if unsupported is not None:
                    raise OmnigentError(unsupported, code=ErrorCode.INVALID_INPUT)
                raise OmnigentError(
                    _CODEX_SETTINGS_RESTORED_MESSAGE
                    if restore_model
                    else "The terminal did not apply the reasoning effort change. Please try again.",
                    code=ErrorCode.RUNNER_UNAVAILABLE,
                )
        if live_model_change:
            if not combined_model_forward:
                _model_forward = await _forward_session_change_to_runner(
                    session_id,
                    runner_router,
                    {"type": "model_change", "model": updated.model_override, **negotiation},
                    timeout_s=settings_forward_timeout,
                )
            # Append a durable [System: model changed to X] note for sessions
            # whose history Omnigent writes. Gate on the wrapper label (NOT
            # omnigent.ui, which chat-first SDK terminal-view sessions like
            # polly/debby also carry) — see _persist_model_change_note for the
            # full rationale. live_forward (== not silent) already excludes
            # bind-time auto-applies, so only an explicit /model lands a note.
            unsupported = _unsupported_selection_detail(_model_forward)
            if _is_native_terminal_session(updated) or unsupported is not None:
                # Neither a lost request nor a refusal confirms a model switch, but an
                # unconfirmed Codex update may still apply; the next turn re-applies it.
                unconfirmed = _model_forward is not None and _codex_update_unconfirmed(
                    _model_forward
                )
                forward_failed = (
                    unsupported is None
                    and not unconfirmed
                    and await _surface_model_change_forward_failure(
                        session_id,
                        updated.model_override,
                        _model_forward,
                        conversation_store,
                    )
                )
                if conv is not None and (
                    unsupported is not None
                    or (wake_for_model_change and (_model_forward is None or forward_failed))
                    or (forward_failed and configured_snapshot(conv.inference_snapshot))
                ):
                    if combined_model_forward:
                        # The lost request also carried the effort, so restore both.
                        await _restore_refused_settings(
                            conversation_store,
                            session_id,
                            previous=conv,
                            attempted=updated,
                            restore_model=True,
                            live_change=live_change,
                            began=began,
                            saved=saved,
                        )
                        raise OmnigentError(
                            _CODEX_SETTINGS_RESTORED_MESSAGE, code=ErrorCode.RUNNER_UNAVAILABLE
                        )
                    await _restore_refused_settings(
                        conversation_store,
                        session_id,
                        previous=conv,
                        attempted=updated,
                        restore_model=True,
                        restore_effort=False,
                        live_change=live_change,
                        began=began,
                        saved=saved,
                    )
                    if unsupported is not None:
                        raise OmnigentError(unsupported, code=ErrorCode.INVALID_INPUT)
                    raise OmnigentError(
                        "The terminal did not apply the model change. "
                        "Please check the current selection and try again.",
                        code=ErrorCode.RUNNER_UNAVAILABLE,
                    )
            else:
                await _persist_model_change_note(
                    session_id,
                    updated.model_override,
                    conversation_store,
                )
        if requested_codex_collaboration_mode is not None and live_forward:
            _codex_plan_enabled = _codex_plan_mode_enabled(requested_codex_collaboration_mode)
            _runner_result = await _forward_session_change_to_runner(
                session_id,
                runner_router,
                {
                    "type": "plan_mode_change",
                    "enabled": _codex_plan_enabled,
                },
            )
            _require_collaboration_mode_forward(
                session_id,
                _codex_plan_enabled,
                _runner_result,
            )
        if requested_permission_mode is not None and live_forward:
            _mode_result = await _forward_session_change_to_runner(
                session_id,
                runner_router,
                {
                    "type": "permission_mode_change",
                    "permission_mode": requested_permission_mode,
                },
            )
            # Raises unless the runner confirms the switch, so the label can
            # never claim a mode Claude isn't in. Stores the mode it reached.
            _confirmed_permission_mode = _require_permission_mode_forward(
                requested_permission_mode,
                _mode_result,
            )
            labels_to_set[_CLAUDE_NATIVE_PERMISSION_MODE_LABEL_KEY] = _confirmed_permission_mode
            # The launcher restores the mode from terminal_launch_args, not the
            # label above, so pin the confirmed mode there too — otherwise a
            # relaunch reopens in the launch mode, which is Claude's default
            # (manual) for a session created without --permission-mode. Merge
            # against ``updated`` (the post-write row), not the pre-update
            # snapshot, so a combined PATCH that also set terminal_launch_args
            # keeps those.
            _merged_permission_args = _pin_claude_permission_launch_args(
                updated.terminal_launch_args,
                _confirmed_permission_mode,
            )
            if updated.terminal_launch_args != _merged_permission_args:
                await asyncio.to_thread(
                    conversation_store.update_conversation,
                    session_id,
                    terminal_launch_args=_merged_permission_args,
                )
        # Some labels are cleared by DELETE, not by upserting an empty value:
        # the project membership (empty = "remove from project") and the pinned
        # flag (empty = "unpin"). Split any empty-valued clear keys out before
        # the bulk upsert so other labels are unaffected. Labels are upsert-only,
        # so without this an empty string would linger as a stored value.
        # The pinned key was rewritten to the caller's per-user key above, so
        # clear that one (not the canonical bare key) on an empty value.
        for _clear_key in (PROJECT_LABEL_KEY, pinned_label_key(user_id)):
            if labels_to_set.get(_clear_key) == "":
                labels_to_set = {k: v for k, v in labels_to_set.items() if k != _clear_key}
                await asyncio.to_thread(conversation_store.delete_label, session_id, _clear_key)
        if labels_to_set:
            await asyncio.to_thread(conversation_store.set_labels, session_id, labels_to_set)
        # Only when the switch was forwarded: a silent PATCH writes no label,
        # and an unconfirmed mode must not reach the picker.
        if _CLAUDE_NATIVE_PERMISSION_MODE_LABEL_KEY in labels_to_set:
            _publish_permission_mode(
                session_id,
                labels_to_set[_CLAUDE_NATIVE_PERMISSION_MODE_LABEL_KEY],
            )
        if _CODEX_NATIVE_APPROVAL_MODE_LABEL_KEY in labels_to_set:
            _publish_codex_approval_mode(
                session_id,
                labels_to_set[_CODEX_NATIVE_APPROVAL_MODE_LABEL_KEY],
            )
        # Archiving means "get this out of my way", which contradicts a pin
        # ("keep it at the top"), so drop the archiver's own pin — otherwise the
        # session lingers as a pinned row if later unarchived. Runs after the
        # label upsert so a same-request {archived, pin} can't re-add the pin,
        # and after _spawn_archive_stop so a raise here can't leave the session
        # archived-but-not-stopped. Per-user key only; delete_label no-ops when
        # the session wasn't pinned.
        if body.archived is True:
            await asyncio.to_thread(
                conversation_store.delete_label, session_id, pinned_label_key(user_id)
            )
        if requested_codex_collaboration_mode is not None:
            _publish_collaboration_mode(
                session_id,
                requested_codex_collaboration_mode,
            )
        if body.external_session_id is not None:
            try:
                await asyncio.to_thread(
                    conversation_store.set_external_session_id,
                    session_id,
                    body.external_session_id,
                )
            except ConversationNotFoundError as exc:
                # Race: row vanished between the update above and this
                # write. Reuse the NOT_FOUND code for consistency.
                raise _session_not_found() from exc
            except ValueError as exc:
                # Store raises ValueError on attempted overwrite of an
                # already-set external_session_id — surface as
                # invalid_input so the caller (a wrapper bridge) sees a
                # 400 with the conflict explained.
                raise OmnigentError(
                    str(exc),
                    code=ErrorCode.INVALID_INPUT,
                ) from exc
        # File into a first-class project (owner-only, gated above). ``""``
        # unfiles; a non-empty id must name a project the caller owns. Filing
        # into another owner's (or a missing) project is rejected as NOT_FOUND
        # — the same 404 the projects API returns, so we don't leak existence.
        if set_project:
            # ``""`` unfiles; a non-empty id files. Explicit JSON ``null`` is
            # not a valid value here (omitting the field is how you leave
            # membership unchanged), so reject it rather than treating it as a
            # destructive unfile.
            if body.project_id is None:
                raise OmnigentError(
                    'project_id must be a project id or "" to unfile; '
                    "omit the field to leave membership unchanged",
                    code=ErrorCode.INVALID_INPUT,
                )
            target_project_id = body.project_id
            if target_project_id == "":
                unfiled = await asyncio.to_thread(
                    conversation_store.set_conversation_project, session_id, None
                )
                if not unfiled:
                    raise _session_not_found()
            else:
                if project_store is None:
                    raise OmnigentError(
                        "Filing a session into a project is not supported by this server",
                        code=ErrorCode.INVALID_INPUT,
                    )
                owned = await asyncio.to_thread(
                    project_store.get, target_project_id, user_id=user_id
                )
                if owned is None:
                    raise OmnigentError("Project not found", code=ErrorCode.NOT_FOUND)
                filed = await asyncio.to_thread(
                    conversation_store.set_conversation_project,
                    session_id,
                    target_project_id,
                )
                if not filed:
                    raise _session_not_found()
        level = await _get_permission_level(user_id, session_id, permission_store)
        # PATCH callers consume only the snapshot's scalar fields (clients
        # hydrate transcripts via GET /sessions/{id}/items), so skip the
        # items read — it dominated this response's size and build time.
        snapshot = await _get_session_snapshot(
            conversation_store,
            session_id,
            level,
            agent_store,
            agent_cache,
            liveness_lookup=liveness_lookup,
            include_items=False,
            include_usage=include_usage,
            runner_exit_reports=runner_exit_reports,
            viewer_id=user_id,
            request=request,
        )
        if archive_operation_id is not None:
            snapshot.archive_operation_id = archive_operation_id
            snapshot.archive_changed_ids = list(update_result.archive_changed_ids)
        return snapshot

    # ── POST /sessions/{source_id}/fork ─────────────────────────

    @router.post(
        "/sessions/{source_id}/fork",
        status_code=201,
        # response_model=None keeps FastAPI from re-validating/serializing
        # the handler's SessionResponse; responses= still advertises the
        # body schema to docs/SDK tooling.
        response_model=None,
        responses={201: {"model": SessionResponse}},
    )
    async def fork_session(
        request: Request,
        source_id: str,
        body: SessionForkRequest,
    ) -> SessionResponse:
        """
        Fork an existing session into a new session.

        Deep-copies the source session's conversation items and
        clones the agent into a new session. When ``body.agent_id``
        is set, the fork binds that agent instead of the
        source's — switching harness (e.g. Claude-SDK → Claude Code,
        or Claude → Codex). The source's model settings carry over
        only within the same provider family; a same-family native
        target also carries conversation history (the runner rebuilds
        its transcript). The REPL/CLI binds the fork to its runner via
        ``PATCH /v1/sessions/{id}`` after creation.

        When ``body.up_to_response_id`` is set, only history up to and
        including that response is copied into the fork (a "fork from
        this response"); a native target then rebuilds its transcript
        from the truncated items instead of resuming the source's full
        native transcript.

        The dialog's run-config picks (``body.model_override``,
        ``body.reasoning_effort``, ``body.terminal_launch_args`` — the
        permission-/approval-mode selector) override what the fork would
        otherwise inherit. Each is opt-in: a field omitted from the request
        keeps the inherited value (model/effort within the same provider
        family; launch args on a same-agent fork), while a field present
        wins — a clear alias (``"default"``) resets to the bound agent's
        default, and an explicit launch-args list also drops the source's
        copied permission-mode / codex-bypass labels so they can't shadow
        the freshly chosen mode.

        A sub-agent source is allowed, which is how a sub-agent is
        promoted to a session of its own: the fork is always a fresh
        top-level conversation (no parent, its own spawn-tree root, its
        own owner grant), so it appears in the sidebar and outlives the
        parent. The source keeps running under its parent untouched,
        and the fork does not adopt the source's own children.

        ``body.host_type: "managed"`` gives the fork its own
        server-provisioned sandbox instead of leaving it unbound for the
        caller to bind a host to. It schedules the same background launch
        a managed create does — this POST returns before the sandbox
        exists — and the sandbox is registered to the FORKING caller, not
        to the source session's owner. The fork's workspace is the
        repository named by ``body.workspace``, or the one the source
        recorded when that field is omitted. ``body.host_id`` names the
        fork's new sandbox host, as on a managed create.

        :param request: The incoming FastAPI request (for auth).
        :param source_id: Session/conversation identifier of the
            source session to fork, e.g. ``"conv_abc123"``.
        :param body: The validated :class:`SessionForkRequest`.
            ``up_to_item_id`` captures an exact inclusive boundary for deferred creation.
            New forks receive durable branch provenance and inherited reference context;
            their delegation parent/root fields remain independent.
        :returns: A :class:`SessionResponse` describing the newly
            created fork (status ``"idle"``).
        :raises OmnigentError: 404 if *source_id* does not exist or
            ``body.agent_id`` names no agent; 403/404 if the caller
            lacks read access on the source, or on the session that
            owns a session-scoped ``body.agent_id``; 400 if the source
            has no agent binding, ``body.up_to_response_id`` names
            no response in the source session, or a managed fork asks
            for a sandbox this server has not configured; 409 if
            ``body.host_id`` is already in use; 410 if the
            source's agent was removed or a required bundle copy finds
            its source missing.
        """
        user_id = _get_user_id(request, auth_provider)
        access = await _require_access_and_level(
            user_id, source_id, LEVEL_READ, permission_store, conversation_store
        )
        source = access.conversation
        if source is None:
            source = await asyncio.to_thread(conversation_store.get_conversation, source_id)
            if source is None:
                raise OmnigentError(
                    f"Session not found: {source_id!r}",
                    code=ErrorCode.NOT_FOUND,
                )
        if source.agent_id is None:
            raise OmnigentError(
                "Source session has no agent binding — cannot fork.",
                code=ErrorCode.INVALID_INPUT,
            )
        boundary_item_id = body.up_to_item_id
        if boundary_item_id is None and not body.empty_history:
            boundary_item_id = await asyncio.to_thread(
                _fork_boundary_item, conversation_store, source_id, body.up_to_response_id
            )

        from omnigent.server.routes.sandbox_inference import (
            actual_harness,
            configured_snapshot,
            validate_saved_selection,
        )

        source_configured = configured_snapshot(source.inference_snapshot)
        if source.inference_snapshot is not None:
            from omnigent.server.auth import RESERVED_USER_LOCAL

            assert source.inference_snapshot is not None
            if source.inference_snapshot["owner_id"] != (user_id or RESERVED_USER_LOCAL):
                raise OmnigentError(
                    "This session's inference configuration belongs to another user. "
                    "Start a new session to use your own provider connection.",
                    code=ErrorCode.INVALID_INPUT,
                )

        source_agent = await asyncio.to_thread(agent_store.get, source.agent_id)
        target_agent_id = body.agent_id
        switching_agent = target_agent_id is not None and target_agent_id != source.agent_id
        if source_agent is None and not switching_agent:
            # The agent was removed: forking into another agent still works.
            raise agent_removed()

        # By default the fork uses the source's agent (same harness). When
        # ``body.agent_id`` names a different agent, the fork SWITCHES to it
        # (e.g. fork a Claude-SDK session into Claude Code). A target another
        # session uses is bindable if the caller can read that session.
        base_agent = source_agent
        if target_agent_id is not None and switching_agent:
            from omnigent.server.routes._session_create_validation import (
                validate_session_agent,
            )

            base_agent = await validate_session_agent(
                user_id=user_id,
                agent_id=target_agent_id,
                agent_store=agent_store,
                permission_store=permission_store,
                conversation_store=conversation_store,
            )
        assert base_agent is not None

        compaction_baseline = None
        if body.compaction_request_id is not None:
            from omnigent._wrapper_labels import WRAPPER_LABEL_KEY
            from omnigent.harness_capabilities import ForkHistory
            from omnigent.harness_plugins import harness_capabilities
            from omnigent.native.native_coding_agents import native_coding_agent_for_wrapper_label

            source_native = native_coding_agent_for_wrapper_label(
                source.labels.get(WRAPPER_LABEL_KEY)
            )
            target_native = await asyncio.to_thread(_native_coding_agent_for_agent, base_agent)
            capabilities = (
                harness_capabilities().get(source_native.harness)
                if source_native is not None and target_native == source_native
                else None
            )
            if (
                capabilities is None
                or capabilities.compaction is not True
                or capabilities.fork_history is not ForkHistory.REBUILD
                or not capabilities.fork_compaction_format
            ):
                raise OmnigentError(
                    "Compact first is unavailable for this source and fork target.",
                    code=ErrorCode.INVALID_INPUT,
                )
            compaction_baseline = ForkCompactionBaseline(
                body.compaction_request_id, capabilities.fork_compaction_format
            )

        if source.inference_snapshot is not None and switching_agent:
            from omnigent.harness_aliases import canonicalize_harness
            from omnigent.inference_config import resolve_bound_provider
            from omnigent.runtime import get_agent_cache

            assert source.inference_snapshot is not None
            cache = agent_cache or get_agent_cache()
            try:
                target_spec = (
                    await asyncio.to_thread(cache.load, base_agent.id, base_agent.bundle_location)
                ).spec
            except (KeyError, AttributeError, ValueError, ImportError, OSError) as exc:
                raise OmnigentError(
                    "Cannot load the target agent to validate its saved inference configuration",
                    code=ErrorCode.INVALID_INPUT,
                ) from exc
            source_harness = source.inference_snapshot["harness"]
            target_harness = actual_harness(target_spec)
            same_harness = (
                source_harness == target_harness
                if source_harness.startswith("acp:") or target_harness.startswith("acp:")
                else canonicalize_harness(source_harness) == canonicalize_harness(target_harness)
            )
            if not same_harness:
                raise OmnigentError(
                    "A configured session can only fork into the same harness. "
                    "Start a new session to choose another harness and provider.",
                    code=ErrorCode.INVALID_INPUT,
                )
            bound_provider = resolve_bound_provider(
                source.inference_snapshot["runtime_config"],
                source_harness,
                target_spec.executor.auth,
            )
            if bound_provider is not None and target_spec.executor.profile:
                raise OmnigentError(
                    "The target agent's Databricks profile conflicts with the saved provider. "
                    "Start a new session to use that agent.",
                    code=ErrorCode.INVALID_INPUT,
                )

        # Cross-user forks copy the agent (bundle under the copy's id) so its owner
        # can never change code in the caller's sessions; same-user forks share it.
        needs_own_copy = agent_needs_own_copy(base_agent, user_id)
        if needs_own_copy and artifact_store is None:
            raise OmnigentError("artifact store is not configured", code=ErrorCode.INTERNAL_ERROR)

        # A model id is provider-bound, so the source's model_override /
        # reasoning_effort only carry over when the switch stays in the same
        # provider family. A cross-family switch (or an undeterminable
        # family) resets them; same-agent forks always copy.
        copy_model_settings = True
        if switching_agent:
            copy_model_settings = source_agent is not None and await asyncio.to_thread(
                _same_provider_family, source_agent, base_agent
            )

        # Explicit run-config overrides from the fork dialog. Each field is
        # opt-in: a field the client OMITS (not in model_fields_set) inherits
        # the source per the copy rules above; a field the client SENDS wins,
        # overriding the inheritance (a clear alias like "default" resets to
        # the bound agent's default). Validated before any row exists — the
        # persisted values reach a native CLI as --model / --effort argv at
        # terminal launch, so a bad value must never create an orphan fork.
        fields_set = body.model_fields_set
        model_override_set = "model_override" in fields_set
        effort_set = "reasoning_effort" in fields_set
        launch_args_set = "terminal_launch_args" in fields_set
        workspace_set = "workspace" in fields_set

        override_model, override_effort = _validated_selection(body)
        if source_configured:
            selected_model = override_model if model_override_set else source.model_override
            override_model = await validate_saved_selection(request, source, selected_model)
            model_override_set = True

        override_launch_args: list[str] | None = None
        if launch_args_set:
            try:
                override_launch_args = _validate_terminal_launch_args(body.terminal_launch_args)
            except ValueError as exc:
                raise OmnigentError(
                    f"invalid terminal_launch_args: {exc}",
                    code=ErrorCode.INVALID_INPUT,
                ) from exc

        # Permission mode lives BOTH in launch args (``--permission-mode``) and
        # as a copied label — and the label wins when both are present. So when
        # the dialog picks explicit launch args, drop the source's mode-derived
        # labels from the fork; otherwise the copied label would shadow the
        # freshly chosen mode. Only on an explicit pick: an untouched picker
        # sends no launch args and the label carries over as before.
        from omnigent.harnesses.codex_native.side_chat import TERMINAL_ONLY_SIDE_CHAT_LABEL
        from omnigent.server.session_harness_accounts import (
            FORK_ACCOUNT_HOST_LABEL,
            HARNESS_ACCOUNT_LABEL,
        )

        dropped_label_keys_set: set[str] = {
            *SUBCHAT_LABEL_KEYS,
            HARNESS_ACCOUNT_LABEL,
            FORK_ACCOUNT_HOST_LABEL,
        }
        if web_create_token(source.labels):
            dropped_label_keys_set.add(CREATE_TOKEN)
        if TERMINAL_ONLY_SIDE_CHAT_LABEL in source.labels:
            dropped_label_keys_set.add(TERMINAL_ONLY_SIDE_CHAT_LABEL)
        target_native = await asyncio.to_thread(_native_coding_agent_for_agent, base_agent)
        harnesses = {
            source.labels.get(_CLAUDE_NATIVE_WRAPPER_LABEL_KEY, "").removesuffix("-subagent"),
            target_native.wrapper_label if target_native else None,
        }
        if harnesses == {_CLAUDE_NATIVE_WRAPPER_LABEL_VALUE, _CODEX_NATIVE_WRAPPER_LABEL_VALUE}:
            assert target_native is not None
            # Codex's modes mean nothing in Claude. Without a pick, the fork continues with
            # the closest approval mode, exactly as an in-place switch does.
            dropped_label_keys_set.update(
                key for key in source.labels if key.startswith("omnigent.codex_native.")
            )
            if not launch_args_set and not body.codex_bypass_sandbox:
                launch_args_set = True
                override_launch_args = continued_approval(
                    source, target_native.harness, confirmed=body.confirm_broader_permissions
                )
        if launch_args_set:
            dropped_label_keys_set |= {
                _CLAUDE_NATIVE_PERMISSION_MODE_LABEL_KEY,
                _CODEX_NATIVE_BYPASS_SANDBOX_LABEL_KEY,
            }
        # The claude-native permission-mode label is Claude-specific; on an
        # agent switch (which already drops the source's launch args) it would
        # otherwise ride along as stale metadata that could hydrate a wrong mode
        # in generic native-wrapper UI state. Drop it whenever the agent changes.
        if switching_agent:
            from omnigent.mcp_selection import MCP_SELECTION_PREFIX

            dropped_label_keys_set.add(_CLAUDE_NATIVE_PERMISSION_MODE_LABEL_KEY)
            dropped_label_keys_set.update(
                key for key in source.labels if key.startswith(MCP_SELECTION_PREFIX)
            )
        dropped_label_keys: frozenset[str] = frozenset(dropped_label_keys_set)

        # DANGEROUS codex full-bypass. The source's bypass label is always
        # dropped above (instance-scoped), so a bypass-armed source never
        # silently re-arms its clone. The ONLY way a fork enables bypass is an
        # explicit, banner-gated opt-in from the dialog — and only when the
        # bound target is actually codex-native (the label is inert elsewhere,
        # so refuse to stamp it on a non-Codex fork). Stamped via extra_labels,
        # which the store applies AFTER the drop so the opt-in wins.
        extra_labels: dict[str, str] = {}
        profile = body.harness_account
        if profile is not None:
            from omnigent.server.session_harness_accounts import (
                require_native_machine_login,
                validate_session_harness_account,
            )

            if (
                profile.host_id != source.host_id
                or body.host_type != "external"
                or body.side_chat
                or body.durable_subchat
                or source.inference_snapshot is not None
                or not base_agent.operator_authored
                or target_native is None
                or target_native.harness != profile.harness
            ):
                raise HTTPException(409, "Choose the account again for this machine and agent.")
            extra_labels[FORK_ACCOUNT_HOST_LABEL] = profile.host_id
            registry = request.app.state.host_registry
            conn = await validate_session_harness_account(
                request,
                user_id=user_id,
                host_id=profile.host_id,
                host_type="external",
                parent_session_id=None,
                harness=profile.harness,
                account_id=profile.account_id,
            )
            if profile.account_id is None:
                await require_native_machine_login(registry, conn, profile.harness)
            else:
                extra_labels[HARNESS_ACCOUNT_LABEL] = profile.account_id
        if body.durable_subchat:
            extra_labels[SUBCHAT_POLICY_LABEL] = "1"
        if body.codex_bypass_sandbox:
            if target_native is None or target_native.harness != "codex-native":
                raise OmnigentError(
                    "codex_bypass_sandbox is only valid for a codex-native fork target",
                    code=ErrorCode.INVALID_INPUT,
                )
            extra_labels[_CODEX_NATIVE_BYPASS_SANDBOX_LABEL_KEY] = "1"

        # Side chats use the source for shared-runner routing and stay hidden
        # from the sidebar while appearing in the Workspace rail.
        if body.side_chat:
            extra_labels[SIDE_CHAT_LABEL_KEY] = "1"
            extra_labels[SIDE_CHAT_SOURCE_LABEL_KEY] = source_id

        # A managed fork's chosen sandbox host id is born with the row, as on a
        # create: the caller routes the fork by it until its host binds, so no
        # read of the row may miss it. The source's own id was dropped above.
        if body.host_type == "managed" and body.host_id is not None:
            from omnigent.server.managed_hosts import REQUESTED_HOST_ID_LABEL_KEY

            extra_labels[REQUESTED_HOST_ID_LABEL_KEY] = body.host_id

        # Native targets must replay the captured Omnigent snapshot, including
        # its reference boundary; the source's live transcript can advance.
        # Rebuild-capable harnesses seed their local history, while preamble
        # harnesses inject that snapshot before the child's first request.
        target_is_cursor = await asyncio.to_thread(_agent_carries_cursor_fork_history, base_agent)
        carry_history_into_native = target_is_cursor or await asyncio.to_thread(
            _agent_carries_native_fork_history, base_agent
        )
        if compaction_baseline is not None and not carry_history_into_native:
            raise OmnigentError(
                "The fork target cannot rebuild the compacted prefix.",
                code=ErrorCode.INVALID_INPUT,
            )
        if target_native is not None and (
            not carry_history_into_native or target_native.harness == "hermes-native"
        ):
            # Hermes currently clones a live local database, not the captured item snapshot.
            raise OmnigentError(
                f"{target_native.harness} cannot recover a reference-only branch from "
                "its captured history. Choose a harness with history replay; "
                "the source conversation remains unchanged.",
                code=ErrorCode.INVALID_INPUT,
            )
        # The source's native session id is only resumable by a target in the
        # SAME provider family — a Claude target can't clone a Codex rollout.
        # Cross-family, the store must skip the fork-source directive so the
        # runner takes the rebuild path instead of a doomed clone attempt
        # (a failed clone launches fresh, losing history). cursor never clones a
        # native session (server-backed; it carries history via the preamble),
        # so it always skips the source directive too. A managed fork gets its
        # OWN fresh sandbox, whose filesystem has no copy of the source's local
        # native rollout, so the clone is likewise doomed — skip the directive
        # so the runner rebuilds from the copied Omnigent items instead.
        resume_source_native_session = (
            (not switching_agent or copy_model_settings)
            and profile is None
            and not target_is_cursor
            and body.host_type != "managed"
        )

        # On an agent switch, recompute the Web UI presentation labels for
        # the TARGET harness so the clone isn't left in the source's UI mode
        # (e.g. a claude-native source's terminal-first labels would put an
        # SDK clone in terminal mode with a stale interactive terminal).
        # A sub-agent source needs the same recompute even without a switch:
        # its wrapper label marks it as a child with no terminal of its own
        # (the parent owns the tmux pane), which would strand the top-level
        # fork in a child's UI mode. A same-agent fork of a top-level source
        # leaves the copied labels untouched (None).
        presentation_labels = (
            await asyncio.to_thread(_presentation_labels_for_agent, base_agent)
            if switching_agent or source.kind == "sub_agent"
            else None
        )

        # Keep the fork filed in the source's first-class project, but route
        # that inherited (not caller-requested) decision through the same
        # ownership/default chokepoint as a direct create. Forks do not inherit
        # workspace or worktree settings, so explicit nulls preserve those fork
        # semantics. A shared source's foreign project retains the historical
        # terminal behavior: silently leave the fork unfiled.
        fork_project_id = None
        from omnigent.server.routes._session_create_validation import (
            resolve_project_session_create,
        )

        fork_create_body = (
            ProjectSessionCreateRequest(
                project_id=source.project_id,
                agent_id=base_agent.id,
                workspace=None,
                git=None,
            )
            if source.project_id is not None
            else SessionCreateRequest(
                agent_id=base_agent.id,
                workspace=None,
                git=None,
            )
        )

        try:
            fork_resolution = await resolve_project_session_create(
                body=fork_create_body,
                user_id=user_id,
                project_store=project_store,
            )
        except OmnigentError as exc:
            if source.project_id is None or exc.code != ErrorCode.NOT_FOUND:
                raise
        else:
            fork_project_id = fork_resolution.project_id

        # Reserve fork-owned IDs only for files referenced in the retained transcript.
        fork_source_files: list[StoredFile] = []
        if file_store is not None and boundary_item_id is not None:
            fork_source_files = await asyncio.to_thread(
                _fork_source_files,
                source_id,
                base_agent,
                conversation_store,
                file_store,
                up_to_item_id=boundary_item_id,
            )
        fork_file_id_map: dict[str, str] = {}
        if artifact_store is not None and file_store is not None and boundary_item_id is not None:
            fork_file_id_map = ForkFileIdMap(
                {stored.id: generate_file_id() for stored in fork_source_files},
                lambda: _published_fork_source_files(source_id, file_store),
            )

        if body.host_id is not None:
            await _check_requested_host_id(request, body.host_id, user_id)

        # Copied last, after every validation above; the copy row itself is
        # inserted inside fork_conversation's transaction.
        fork_agent_id = base_agent.id
        clone_location: str | None = None
        if needs_own_copy:
            assert artifact_store is not None
            fork_agent_id = generate_agent_id()
            clone_location = await asyncio.to_thread(
                copy_agent_bundle, artifact_store, base_agent.bundle_location, fork_agent_id
            )

        async def drop_unused_copy() -> None:
            if clone_location is not None and artifact_store is not None:
                await asyncio.to_thread(
                    _delete_stored_session_bundle_after_failure, artifact_store, clone_location
                )

        try:
            new_conv = await asyncio.to_thread(
                conversation_store.fork_conversation,
                source_id,
                title="" if body.durable_subchat else body.title,
                agent_id=fork_agent_id,
                cloned_agent_name=base_agent.name if clone_location else None,
                cloned_agent_bundle_location=clone_location,
                cloned_agent_description=base_agent.description if clone_location else None,
                copy_model_settings=copy_model_settings,
                # Explicit run-config picks from the fork dialog. Each rides a
                # (value, set-flag) pair so the store can tell "override to
                # None / clear" from "not chosen — inherit". When unset, the
                # store falls back to copy_model_settings / copy_terminal_launch_args.
                override_model_override=override_model,
                override_model_override_set=model_override_set,
                override_reasoning_effort=override_effort,
                override_reasoning_effort_set=effort_set,
                override_terminal_launch_args=override_launch_args,
                override_terminal_launch_args_set=launch_args_set,
                dropped_label_keys=dropped_label_keys,
                extra_labels=extra_labels,
                # Launch flags are CLI-specific. On an agent switch the fork may
                # bind a different CLI (e.g. claude-code → pi), whose flag set
                # differs — Claude Code's ``--permission-mode`` makes pi exit at
                # launch (unknown option → ``required_terminal_exited``). Only
                # carry the source's launch args on a same-agent fork. An
                # explicit override above supersedes this.
                copy_terminal_launch_args=not switching_agent,
                carry_history_into_native=carry_history_into_native,
                resume_source_native_session=resume_source_native_session,
                presentation_labels=presentation_labels,
                up_to_item_id=boundary_item_id,
                empty_history=boundary_item_id is None,
                reference_history=True,
                compaction_baseline=compaction_baseline,
                project_id=fork_project_id,
                file_id_map=fork_file_id_map,
                created_by=user_id,
            )
        except LookupError as exc:
            await drop_unused_copy()
            raise OmnigentError(
                f"Session not found: {source_id!r}",
                code=ErrorCode.NOT_FOUND,
            ) from exc
        except ValueError as exc:
            await drop_unused_copy()
            raise OmnigentError(
                str(exc),
                code=ErrorCode.INVALID_INPUT,
            ) from exc
        except Exception:
            await drop_unused_copy()
            raise

        # Create the fork-owned rows the rewritten items now reference —
        # before the fork is announced or returned, so no reader sees the ids
        # dangling. Each row points at the SOURCE's blob (blob_key), so no
        # bytes move: the fork shares the source's artifact and both sessions
        # resolve the same content independently, and the source's
        # source_metadata (e.g. an image's pre-downscale dimensions) is
        # carried so the fork's copy is not left less descriptive than the
        # original. Row creation is best-effort and touches no artifact store:
        # a failed create is logged and skipped — nothing to roll back since
        # no blob was written — so forking never fails on a deleted file, and
        # a source file whose blob is already gone just yields a row that
        # 404s on read, exactly as the source already does.
        #
        # Accepted residual race (not closed here): a source-file/session
        # delete that runs fully concurrently with this fork can pass its
        # own orphan check before the row below is inserted, then delete the
        # shared blob after the fork completes, 404-ing the fork's attachment.
        # Forking a session while deleting its attachments is unlikely enough
        # that we accept it rather than add cross-operation locking or
        # deferred blob GC; the copy-bytes alternative is the fallback if it
        # ever proves to matter.
        if file_store is not None and artifact_store is not None:
            for stored_file in fork_source_files:
                copied_file_id = fork_file_id_map[stored_file.id]
                try:
                    await asyncio.to_thread(
                        file_store.create,
                        filename=stored_file.filename,
                        bytes=stored_file.bytes,
                        content_type=stored_file.content_type,
                        session_id=new_conv.id,
                        file_id=copied_file_id,
                        blob_key=stored_file.blob_key or stored_file.id,
                        source_metadata=stored_file.source_metadata,
                    )
                except Exception:
                    _logger.warning(
                        "failed to create fork file row %s in fork %s of session %s",
                        copied_file_id,
                        new_conv.id,
                        source_id,
                        exc_info=True,
                    )

        # Grant ownership BEFORE scheduling the managed launch, mirroring
        # both create paths: a managed-guard failure (misconfigured server,
        # unconfigured provider) must not leave the just-forked session
        # unowned and thus invisible to the caller.
        if permission_store is not None and user_id is not None:
            await asyncio.to_thread(permission_store.ensure_user, user_id)
            await asyncio.to_thread(permission_store.grant, user_id, new_conv.id, LEVEL_OWNER)
        from omnigent.server.managed_hosts import read_managed_repo_workspaces

        # Managed host: schedule the fork's own BACKGROUND sandbox provision
        # and return immediately, exactly like a managed create. The host is
        # registered to the forking caller, so the sandbox resolves THEIR
        # credentials, never the source owner's. An omitted workspace inherits
        # ALL of the repositories the source recorded (read off the SOURCE,
        # since a fork never inherits the labels itself), so cloning a
        # multi-repo sandbox session lands the fork with every repo.
        try:
            if body.host_type == "managed":
                fork_workspaces = (
                    ([body.workspace] if body.workspace is not None else [])
                    if workspace_set
                    else read_managed_repo_workspaces(source.labels)
                )
                await _schedule_managed_launch(
                    request,
                    session_id=new_conv.id,
                    agent_id=new_conv.agent_id,
                    user_id=user_id,
                    sandbox_provider=body.sandbox_provider,
                    workspaces=fork_workspaces,
                    requested_host_id=body.host_id,
                )
        finally:
            # Push the forked session to this user's other open tabs — but NOT a
            # side chat: it surfaces only as a Workspace-rail tab, never a sidebar
            # row, so announcing it would leak it into every open sidebar (the
            # real-time path bypasses the list-endpoint's side-chat filter).
            # Pushed once its managed labels are written, as on a create.
            if not body.side_chat:
                _announce_session_added(user_id, new_conv.id)
        if sidebar_parent := subchat_sidebar_parent(
            new_conv.id, new_conv.labels, new_conv.parent_conversation_id
        ):
            session_change_signal.notify(sidebar_parent)
        # Default-public grant only after the managed launch was accepted (see
        # the create paths). A side chat is a private scratch fork of the
        # caller's own view.
        if user_id is not None and not body.side_chat:
            await _grant_default_public(
                request.app.state,
                permission_store,
                new_conv.id,
                managed=body.host_type == "managed",
                workspace=new_conv.workspace,
                host_id=new_conv.host_id,
            )

        # Bound the response like the GET-session snapshot: newest item page,
        # chronological. Clients navigate by the fork's id and hydrate the
        # transcript via the paged items endpoint, so returning the whole
        # copied history only made the user-blocked response scale with
        # source size.
        fork_items = await asyncio.to_thread(
            conversation_store.list_items,
            new_conv.id,
            limit=100,
            order="desc",
        )
        level = await _get_permission_level(user_id, new_conv.id, permission_store)
        return _build_session_response(
            new_conv,
            list(reversed(fork_items.data)),
            "idle",
            permission_level=level,
            last_task_error=None,
            agent_name=base_agent.name,
        )

    @router.post(
        "/sessions/{session_id}/switch-agent", dependencies=[Depends(require_json_content_type)]
    )
    async def switch_session_agent(
        request: Request, response: Response, session_id: str, body: NativeAgentSwitch
    ) -> dict[str, str]:
        """Switch an idle personal native chat without dispatching a turn.

        A chat blocked by an interrupted switch is first returned to its original harness.
        The chat keeps its approval level. Where the target only offers a broader one, the
        request must confirm it.
        """
        from omnigent.native.native_coding_agents import native_coding_agent_for_agent_name
        from omnigent.runner.identity import token_bound_runner_id
        from omnigent.server.host_transition import (
            require_destination_ready,
            require_host_ready,
            require_idle_host,
        )
        from omnigent.server.native_switch import (
            publish_switch_change,
            publish_switch_settled,
            recover_native_switch,
            stop_switch_runner,
        )
        from omnigent.server.routes._session_create_validation import validate_session_agent
        from omnigent.server.routes._sessions.helpers import (
            _launch_runner_on_host_locked,
            _relaunch_locks,
        )
        from omnigent.server.session_harness_accounts import (
            account_switches,
            require_native_machine_login,
            validate_session_harness_account,
        )
        from omnigent.stores.conversation_store.sqlalchemy_store import (
            SqlAlchemyConversationStore,
            native_switch_labels_match,
        )

        user_id = _require_user(request, auth_provider)
        session_id = (await owned_account_session(session_id, user_id)).id
        response.headers["Cache-Control"] = "no-store"
        store = conversation_store
        if (
            not isinstance(store, SqlAlchemyConversationStore)
            or not store.supports_atomic_host_switch()
        ):
            raise HTTPException(409, "This installation cannot switch harnesses atomically.")
        registry = getattr(request.app.state, "host_registry", None)
        router = getattr(request.app.state, "runner_router", None)
        if registry is None or router is None:
            raise HTTPException(409, "Native runner management is unavailable.")

        lock = _relaunch_locks.setdefault(session_id, asyncio.Lock())
        if lock.locked() or _live_settings_change(session_id).lock.locked():
            raise HTTPException(409, "Wait for the current chat change to finish.")

        async def change() -> dict[str, str]:
            from omnigent.server.message_queue_store import MessageQueueStore

            require_host_ready(session_id)
            await recover_native_switch(session_id, store=store, registry=registry, router=router)
            source = await owned_account_session(session_id, user_id)
            queue = MessageQueueStore(store)
            await require_idle_host(source, store)
            if (
                not source.host_id
                or not source.workspace
                or source.parent_conversation_id
                or source.inference_snapshot is not None
                or not source.agent_id
                or source.cost_control_mode_override == "on"
                or source.live_status in ("launching", "waiting")
            ):
                raise HTTPException(409, "Switching requires an idle personal native chat.")
            target = await validate_session_agent(
                user_id=user_id,
                agent_id=body.agent_id,
                agent_store=agent_store,
                permission_store=permission_store,
                conversation_store=store,
            )
            original = await asyncio.to_thread(agent_store.get, source.agent_id)
            if original is None:
                raise HTTPException(409, "The original agent is unavailable.")

            def builtin(agent: Agent):
                native = native_coding_agent_for_agent_name(agent.name)
                if (
                    not agent.operator_authored
                    or native is None
                    or native.harness not in {"claude-native", "codex-native"}
                    or _native_coding_agent_for_agent(agent) != native
                ):
                    raise HTTPException(
                        409, "Only built-in native Claude and Codex chats can switch."
                    )
                return native

            previous_native = await asyncio.to_thread(builtin, original)
            native = await asyncio.to_thread(builtin, target)
            harness = native.harness
            current = await asyncio.to_thread(
                _resolve_harness, source, agent_store=agent_store, agent_cache=agent_cache
            )
            if (
                current == harness
                or current != previous_native.harness
                or source.labels.get("omnigent.wrapper") != previous_native.wrapper_label
            ):
                raise HTTPException(409, "Choose the other native harness.")
            host_id, workspace = source.host_id, source.workspace
            conn = await validate_session_harness_account(
                request,
                user_id=user_id,
                host_id=host_id,
                host_type="external",
                parent_session_id=source.parent_conversation_id,
                harness=harness,
                account_id=body.harness_account_id,
            )
            if body.harness_account_id is None:
                await require_native_machine_login(registry, conn, harness)
            await registry.admit_launch(conn, session_id)
            launch_args = continued_approval(
                source, harness, confirmed=body.confirm_broader_permissions
            )

            async def stop(runner: str) -> None:
                await stop_switch_runner(
                    session_id,
                    host_id,
                    runner,
                    store=store,
                    registry=registry,
                    router=router,
                    conn=conn,
                )

            async def recheck() -> None:
                nonlocal source
                fresh = await owned_account_session(session_id, user_id)
                await asyncio.to_thread(queue.require_empty_for_switch, session_id)
                await require_idle_host(fresh, store)
                if (
                    registry.get(host_id) is not conn
                    or fresh.runner_id != source.runner_id
                    or fresh.host_id != host_id
                    or fresh.agent_id != source.agent_id
                    or fresh.workspace != workspace
                    or fresh.harness_override != source.harness_override
                    or fresh.external_session_id != source.external_session_id
                    or not native_switch_labels_match(source, fresh)
                    or fresh.terminal_launch_args != source.terminal_launch_args
                ):
                    raise HTTPException(409, "Chat or machine changed. Refresh and retry.")
                # Once observed, the confirmation must survive every subsequent check.
                source = dataclasses.replace(source, labels=fresh.labels)

            await suspend_revoked_for_switch(request, session_id, user_id)
            await recheck()
            token = secrets.token_urlsafe(32)
            runner_id = token_bound_runner_id(token)
            operation_id = secrets.token_hex(16)

            async def persist(phase: Literal["reserve", "confirm"]) -> None:
                await asyncio.to_thread(
                    store.switch_native_agent,
                    source,
                    phase=phase,
                    runner_id=runner_id,
                    agent_id=target.id,
                    harness=harness,
                    account_id=body.harness_account_id,
                    launch_args=launch_args or None,
                    presentation=native.presentation_labels,
                    operation_id=operation_id,
                )

            async def require_claude_mode() -> None:
                # The forwarder reports startup usage before the first pane observation.
                # Subscribe before reading the row so a report between the two cannot be lost.
                from omnigent.server.routes._sessions.common import (
                    _HOST_RELAUNCH_RUNNER_CONNECT_TIMEOUT_S,
                )

                events = session_stream.subscribe(
                    session_id, internal=True, ready_event={"type": "snapshot"}
                )
                try:
                    async with (
                        asyncio.timeout(_HOST_RELAUNCH_RUNNER_CONNECT_TIMEOUT_S),
                        contextlib.aclosing(cast(AsyncGenerator[dict[str, Any], None], events)),
                    ):
                        async for event in events:
                            if event["type"] not in {"snapshot", "session.permission_mode"}:
                                continue
                            current = await owned_account_session(session_id, user_id)
                            if (
                                current.runner_id != runner_id
                                or current.terminal_launch_args != launch_args
                            ):
                                raise HTTPException(409, "Claude launch settings changed.")
                            mode = current.labels.get(_CLAUDE_NATIVE_PERMISSION_MODE_LABEL_KEY)
                            if mode is not None:
                                if launch_args != ["--permission-mode", mode]:
                                    raise HTTPException(
                                        409, "Claude started with different permissions."
                                    )
                                return
                except TimeoutError as exc:
                    raise HTTPException(
                        504, "Claude did not confirm its permission mode."
                    ) from exc
                raise HTTPException(503, "Claude disconnected before confirming permissions.")

            stopped = source.runner_id
            if stopped:
                await stop(stopped)
            try:
                if stopped:
                    await recheck()
                await persist("reserve")
            except BaseException:
                if stopped:
                    # Preserve the source account and recording for relaunch. Never
                    # detach a replacement runner that won a concurrent change.
                    await asyncio.to_thread(
                        store.replace_runner_id, session_id, None, expected_runner_id=stopped
                    )
                    publish_switch_change(session_id)
                raise
            launched = False
            try:
                publish_switch_change(session_id)
                staged = await owned_account_session(session_id, user_id)
                launched = True
                attempt = await _launch_runner_on_host_locked(
                    staged, store, registry, conn, reserved_switch_token=token
                )
                if attempt.error or attempt.error_code:
                    raise HTTPException(503, "The machine refused the target harness.")
                connection = await require_destination_ready(
                    request, store, session_id, runner_id, host_id, workspace
                )
                if harness == "claude-native" and launch_args:
                    await require_claude_mode()
                fresh = await owned_account_session(session_id, user_id)
                routed = router.client_for_session_resources(session_id, conversation=fresh)
                root = await routed.client.get(
                    f"/v1/sessions/{session_id}/resources/environments/default", timeout=5
                )
                if (
                    root.status_code != 200
                    or root.json().get("metadata", {}).get("root") != workspace
                ):
                    raise HTTPException(409, "The new harness opened a different workspace.")
                relay = await _ensure_runner_relay_ready(
                    session_id, runner_id, routed.client, store, conversation=fresh
                )
                if (
                    relay is None
                    or relay.task.done()
                    or registry.get(host_id) is not conn
                    or router.runner_connection(runner_id) is not connection
                ):
                    raise HTTPException(503, "The new harness disconnected during startup.")
                await persist("confirm")
            except BaseException as failure:
                # A late launch must not regain access after we restore the old binding.
                # If termination cannot be verified, keep the durable send gate closed.
                try:
                    if launched:
                        await stop(runner_id)
                    await asyncio.to_thread(
                        store.restore_native_switch,
                        session_id,
                        operation_id=operation_id,
                        runner_id=runner_id,
                    )
                except Exception as exc:
                    _logger.exception(
                        "Could not safely roll back harness switch for %s", session_id
                    )
                    raise HTTPException(
                        503,
                        "The switch failed and this chat is paused. It resumes on its original "
                        "harness when the machine reconnects, or retry the switch.",
                    ) from exc
                publish_switch_settled(session_id, operation_id, restored=True)
                if isinstance(failure, (httpx.HTTPError, ConnectionError)):
                    raise HTTPException(503, "The new harness did not start.") from failure
                raise
            finally:
                publish_switch_change(session_id)
            publish_switch_settled(session_id, operation_id, restored=False)
            return {
                "status": "ready",
                "session_id": session_id,
                "agent_id": target.id,
                "harness": harness,
            }

        async with lock:
            account_switches[session_id] = True
            try:
                task = asyncio.create_task(change())
                try:
                    return await asyncio.shield(task)
                except asyncio.CancelledError:
                    with anyio.CancelScope(shield=True):
                        await task
                    raise
            finally:
                account_switches.pop(session_id, None)
