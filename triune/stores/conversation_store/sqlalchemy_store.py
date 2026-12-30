# Modified for Triune.

"""SQLAlchemy-backed conversation store."""

from __future__ import annotations

import hashlib
import json
import logging
import re
import sqlite3
import time
from collections.abc import Callable, Collection, Iterator, Mapping, Sequence
from contextlib import ExitStack, contextmanager, nullcontext, suppress
from pathlib import PureWindowsPath
from typing import Any, Literal, Protocol, TypeGuard, cast

from sqlalchemy import (
    ColumnElement,
    LargeBinary,
    Row,
    Select,
    String,
    and_,
    asc,
    case,
    delete,
    desc,
    func,
    insert,
    literal,
    literal_column,
    or_,
    select,
    text,
    tuple_,
    type_coerce,
    union_all,
    update,
)
from sqlalchemy.orm import QueryableAttribute, Session, aliased, defer, load_only
from sqlalchemy.sql.selectable import CTE, Subquery

from triune._wrapper_labels import UI_MODE_LABEL_KEY, WRAPPER_LABEL_KEY
from triune.db.account_authority import (
    AccountAuthority,
    account_generation,
    require_active_account,
)
from triune.db.compression import encode as compress_text
from triune.db.converters import sql_agent_to_entity
from triune.db.db_models import (
    LABEL_VALUE_MAX_LEN,
    SqlAgent,
    SqlComment,
    SqlConversation,
    SqlConversationItem,
    SqlConversationLabel,
    SqlConversationMetadata,
    SqlFile,
    SqlForkCompaction,
    SqlPolicy,
    SqlProject,
    SqlSessionPermission,
    SqlUser,
    SqlUserDailyCost,
    current_workspace_id,
    uuid_to_bytes,
)
from triune.db.enum_codecs import (
    decode_item_status,
    decode_item_type,
    decode_session_live_status,
    encode_agent_kind,
    encode_conversation_kind,
    encode_item_status,
    encode_item_type,
    encode_session_live_status,
)
from triune.db.query_context import query_name_scope
from triune.db.utils import (
    _supports_fts5,
    build_search_snippet,
    delete_fts_by_conversation_ids,
    ensure_fts_table,
    extract_search_text,
    generate_conversation_id,
    generate_item_id,
    get_or_create_conversation_engine,
    get_or_create_engine,
    insert_fts,
    insert_fts_bulk,
    is_postgresql_family,
    make_named_managed_session_maker,
    now_epoch,
    run_write_transaction,
    shared_read_scope,
    strip_nul_bytes,
)
from triune.entities import (
    Conversation,
    ConversationItem,
    MessageData,
    NewConversationItem,
    PagedList,
    ResourceEventData,
    StoredFile,
    parse_item_data,
)
from triune.entities.branch import (
    BRANCH_LABEL_PREFIX,
    ConversationBranch,
    branch_labels,
    conversation_branch,
)
from triune.entities.conversation import (
    CompactionData,
    SlashCommandData,
    StartupInputOptions,
    StartupInputReceipt,
)
from triune.entities.subchat import (
    QUOTE_SUBCHAT_HISTORY_LABEL,
    SIDEBAR_PARENT_LABEL,
    SUBCHAT_HISTORY_LABEL,
    SUBCHAT_LABEL_KEYS,
    SUBCHAT_PARENT_LABEL,
    SUBCHAT_POLICY_LABEL,
    is_sidebar_placement_chat,
    subchat_sidebar_parent,
)
from triune.entities.triune_coverage import bind_snapshot, fork_snapshot
from triune.errors import ErrorCode, StaleCursorError, TriuneError
from triune.native.native_coding_agents import native_coding_agent_for_wrapper_label
from triune.native.session_todos import validate_session_todos
from triune.runtime import session_change_signal
from triune.runtime.prompt import branch_reference_instructions
from triune.session_import.models import IMPORT_SOURCE_LABEL_KEY
from triune.stores.conversation_store import (
    _FORK_ONLY_DROPPED_LABEL_KEYS,
    _INSTANCE_SCOPED_LABEL_KEYS,
    _SANDBOX_REPO_LABEL_KEY,
    ARCHIVE_OPERATION_LABEL_KEY,
    ARCHIVED_AT_LABEL_KEY,
    FORK_CARRY_HISTORY_LABEL_KEY,
    FORK_SOURCE_EXTERNAL_SESSION_LABEL_KEY,
    FORK_SOURCE_LABEL_KEY,
    MAX_ACTIVE_PEER_INPUTS,
    MAX_PENDING_INPUTS,
    NON_TRANSCRIPT_RESPONSE_IDS,
    PEER_FAILURE_STOP_POSITION_LABEL,
    PEER_FAILURES_RETAINED_LABEL,
    PENDING_INPUT_RESPONSE_ID,
    PINNED_LABEL_KEY,
    PROJECT_LABEL_KEY,
    RETAINED_INPUT_RESPONSE_IDS,
    RETAINED_PEER_FAILURE_RESPONSE_ID,
    RETAINED_STARTUP_RESPONSE_ID,
    SIDE_CHAT_LABEL_KEY,
    SIDE_CHAT_SOURCE_LABEL_KEY,
    STARTUP_INPUTS_RETAINED_LABEL,
    STARTUP_LABEL,
    ConversationAlreadyExistsError,
    ConversationNotFoundError,
    ConversationStore,
    ConversationUpdateResult,
    CreatedSession,
    DailyCostState,
    ForkCompactionBaseline,
    ForkCompactionRequest,
    SessionConnectivity,
    pinned_label_key,
)
from triune.stores.conversation_store.message_search import (
    MAX_SEARCH_QUERY,
    MessageFilter,
    MessageSearchHit,
    MessageSearchPage,
    build_chat_hit,
    build_message_hit,
    decode_search_cursor,
    encode_search_cursor,
    literal_matcher,
    matches_message_filter,
    message_search_metadata,
    message_search_source,
    search_fingerprint,
    sqlite_message_search,
)
from triune.stores.conversation_store.overrides import (
    decode_session_overrides as _decode_session_overrides,
)
from triune.stores.conversation_store.overrides import (
    encode_session_overrides as _encode_session_overrides,
)
from triune.stores.conversation_store.schema import (
    ensure_activity_label_index,
    ensure_pending_input_index,
)
from triune.stores.conversation_store.transcript_journal import TranscriptJournal
from triune.util.session_lifecycle import (
    CLOSED_LABEL_KEY,
    CLOSED_LABEL_VALUE,
    CLOSED_TITLE_INFIX,
)

_logger = logging.getLogger(__name__)


def _fork_prefix_digest(items: Sequence[SqlConversationItem]) -> str:
    digest = hashlib.sha256()
    for item in items:
        digest.update(
            json.dumps(
                [
                    item.position,
                    item.id,
                    item.response_id,
                    item.created_at,
                    item.type,
                    item.status,
                    item.data,
                    item.created_by,
                ],
                separators=(",", ":"),
            ).encode()
        )
    return digest.hexdigest()


def _fork_source_items(conversation_id: str) -> Select[tuple[SqlConversationItem]]:
    return (
        select(SqlConversationItem)
        .where(
            SqlConversationItem.workspace_id == current_workspace_id(),
            SqlConversationItem.conversation_id == conversation_id,
            SqlConversationItem.response_id.not_in(NON_TRANSCRIPT_RESPONSE_IDS),
        )
        .order_by(SqlConversationItem.position.asc())
    )


_SIDEBAR_PARENT_KEYS = (
    SIDEBAR_PARENT_LABEL,
    SUBCHAT_PARENT_LABEL,
    f"{BRANCH_LABEL_PREFIX}source_conversation_id",
    SIDE_CHAT_SOURCE_LABEL_KEY,
    FORK_SOURCE_LABEL_KEY,
)


_SESSION_TODOS_STATE_KEY = "_triune_native_plan_snapshot_v1"
_RUNTIME_NOTICES_STATE_KEY = "_triune_runtime_notices_v1"
_EXECUTION_METADATA_COLUMNS = (
    SqlConversationMetadata.session_state,
    SqlConversationMetadata.session_usage,
    SqlConversationMetadata.inference_snapshot,
    SqlConversationMetadata.terminal_launch_args,
)
_LIGHT_METADATA_OPTIONS = tuple(
    defer(column, raiseload=True) for column in _EXECUTION_METADATA_COLUMNS
)


def _runtime_notices_state(value: str | None) -> dict[str, Any]:
    payload = json.loads(value) if value else {}
    snapshot = payload.get(_RUNTIME_NOTICES_STATE_KEY, {}) if isinstance(payload, dict) else {}
    return snapshot if isinstance(snapshot, dict) else {}


def _decode_session_state(
    value: str | None,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Split policy state from the reserved native Plan snapshot."""
    state = json.loads(value) if value else {}
    if not isinstance(state, dict):
        raise TypeError("session_state must decode to an object")
    state.pop(_RUNTIME_NOTICES_STATE_KEY, None)
    raw_todos = state.pop(_SESSION_TODOS_STATE_KEY, None)
    todos: list[dict[str, Any]] = []
    if raw_todos is not None:
        with suppress(TypeError, ValueError):
            todos = validate_session_todos(raw_todos)
    return state, todos


def _encode_session_state(
    state: dict[str, Any],
    todos: list[dict[str, Any]] | None,
    runtime_notices: dict[str, Any] | None = None,
) -> str:
    """Serialize policy state while preserving an optional Plan snapshot."""
    payload = dict(state)
    payload.pop(_SESSION_TODOS_STATE_KEY, None)
    payload.pop(_RUNTIME_NOTICES_STATE_KEY, None)
    if runtime_notices:
        payload[_RUNTIME_NOTICES_STATE_KEY] = runtime_notices
    if todos:
        payload[_SESSION_TODOS_STATE_KEY] = todos
    return json.dumps(payload, separators=(",", ":"))


# Server-side deadline (ms) for the content-search query in
# ``list_conversations``. Session search matches ``LOWER(search_text) LIKE
# '%q%'`` across ``conversation_items``; that is index-backed by the pg_trgm
# GIN index (migration ``d5e9f1a2b3c4``), but if the index is ever missing the
# scan can run unbounded and — since the query runs in a worker thread — a
# client disconnect does not stop it. ``SET LOCAL statement_timeout`` caps it so
# a degraded deployment fails the search fast instead of pinning a DB
# connection. Postgres-only; ``SET LOCAL`` reverts on commit so it never leaks
# to the connection's next pooled use. Longer than the client's own
# ``SEARCH_FETCH_TIMEOUT_MS`` so the browser gives up first on the happy path.
_SEARCH_STATEMENT_TIMEOUT_MS = 15_000

# ``list_conversations(search_scope=...)`` values; see its docstring.
_SEARCH_SCOPES = frozenset({"all", "title", "content"})

# Escapes LIKE wildcards in a search query. ``/``, as SQLAlchemy's own
# ``autoescape`` uses, sidesteps MySQL's backslash handling in string literals.
_LIKE_ESCAPE = "/"


def _like_contains_pattern(query: str) -> str:
    """
    Return a lowercase ``LIKE`` pattern matching ``query`` as a literal substring.

    :param query: The user's search string, e.g. ``"50%_off"``.
    :returns: The pattern with ``%``, ``_`` and the escape character escaped,
        e.g. ``"%50/%/_off%"``; pass ``escape=_LIKE_ESCAPE`` alongside it.
    """
    escaped = (
        query.lower()
        .replace(_LIKE_ESCAPE, _LIKE_ESCAPE * 2)
        .replace("%", f"{_LIKE_ESCAPE}%")
        .replace("_", f"{_LIKE_ESCAPE}_")
    )
    return f"%{escaped}%"


# Upper bound on rows fetched per SQL statement when listing conversation
# items. A deployed managed-Postgres backend failed one oversized read of a
# large conversation (multi-megabyte pages 500'd at limit>=500 while limit<=400
# served fine), so ``list_items`` assembles bigger pages from bounded reads
# stitched on ``position``. 200 keeps 2x headroom under the last known-good
# read size (row payloads vary) while the default 100-row page stays the
# single statement it always was.
_LIST_ITEMS_MAX_ROWS_PER_STATEMENT = 200

# How many co-located sessions ``has_other_live_session_in_workspace`` will
# name before it stops looking. Real directories hold one or two sessions; the
# bound keeps the archived-filter query's ``IN`` list small and caps the work a
# pathological directory can impose on a delete. Hitting it answers "in use".
_WORKSPACE_SHARER_SCAN_LIMIT = 32


class _RowCountResult(Protocol):
    rowcount: int


def _public_transition(raw: str | None) -> dict[str, Any] | None:
    if not raw:
        return None
    state = json.loads(raw)
    # Recovery data includes the prior private account and launch settings.
    state.pop("_native_backup", None)
    return state


# Matches the runner's test for history a native recording has to contain.
_NON_CONTEXT_ITEM_TYPES = tuple(
    encode_item_type(name)
    for name in (
        "resource_event",
        "error",
        "routing_decision",
        "slash_command",
        "terminal_command",
    )
)


def _switch_conflict() -> TriuneError:
    return TriuneError("Chat changed during harness switch", code=ErrorCode.CONFLICT)


_CLAUDE_PERMISSION_LABEL = "triune.claude_native.permission_mode"


def native_switch_labels_match(previous: Conversation, current: Conversation) -> bool:
    """Allow only Claude's first confirmation of the exact mode selected by a switch."""
    if current.labels == previous.labels:
        return True
    key = _CLAUDE_PERMISSION_LABEL
    mode = current.labels.get(key)
    return (
        previous.harness_override == current.harness_override == "claude-native"
        and key not in previous.labels
        and mode in ("plan", "default")
        and previous.terminal_launch_args == current.terminal_launch_args
        and current.terminal_launch_args == ["--permission-mode", mode]
        and current.labels == {**previous.labels, key: mode}
    )


def _binding_labels(labels: dict[str, str]) -> dict[str, str]:
    """Labels that belong to the current harness and must not outlive it."""
    from triune.mcp_selection import MCP_SELECTION_PREFIX

    return {
        key: value
        for key, value in labels.items()
        if key in _INSTANCE_SCOPED_LABEL_KEYS
        or key
        in {
            UI_MODE_LABEL_KEY,
            WRAPPER_LABEL_KEY,
            "triune.harness_account_id",
            "triune.fork.account_host_id",
            FORK_SOURCE_EXTERNAL_SESSION_LABEL_KEY,
            FORK_CARRY_HISTORY_LABEL_KEY,
        }
        or key.startswith(("triune.codex_native.", "triune.claude_native.", MCP_SELECTION_PREFIX))
    }


def _to_conversation(
    row: SqlConversation,
    meta: SqlConversationMetadata | None = None,
    labels: dict[str, str] | None = None,
    *,
    include_execution_state: bool = True,
) -> Conversation:
    """
    Convert a :class:`SqlConversation` ORM row (plus optional metadata) to a
    :class:`Conversation` entity.

    The agent binding (``agent_id``) and per-session overrides live on the
    conversation row itself — the latter packed in the ``session_overrides``
    JSON blob, unpacked here via :func:`_decode_session_overrides`.

    :param row: The SQLAlchemy ORM row to convert.
    :param meta: Optional metadata row from
        ``triune_conversation_metadata``. When ``None``, all
        Triune-operational fields default (``kind="default"``,
        everything else ``None`` / ``False``).
    :param labels: Pre-fetched guardrails labels for this
        conversation. ``None`` means "no label fetch was
        performed" (callers that don't need labels pass
        ``None`` rather than forcing a second query); this
        maps to an empty dict on the entity. Populated
        callers pass the JOINed ``{key: value}`` map.
    :returns: A :class:`Conversation` dataclass instance.
    """
    session_state, session_todos = (
        _decode_session_state(meta.session_state if meta else None)
        if include_execution_state
        else ({}, [])
    )
    session_usage: dict[str, Any] = {}
    if include_execution_state and meta and meta.session_usage:
        session_usage = json.loads(meta.session_usage)
    overrides = _decode_session_overrides(row.session_overrides)
    tier = overrides["codex_service_tier"]
    return Conversation(
        id=row.id,
        created_at=row.created_at,
        updated_at=row.updated_at,
        sidebar_updated_at=row.sidebar_updated_at,
        title=row.title or None,  # empty string → None at entity layer
        # kind is derived from parent-nullness, not the stored metadata column:
        # a conversation is a sub-agent iff it has a parent. This is the single
        # source of truth (every writer couples them) and stays correct even for
        # an orphaned row whose metadata write crashed (``meta is None``).
        kind="sub_agent" if row.parent_conversation_id is not None else "default",
        parent_conversation_id=row.parent_conversation_id,
        root_conversation_id=row.root_conversation_id,
        agent_id=row.agent_id,
        runner_id=meta.runner_id if meta else None,
        host_id=meta.host_id if meta else None,
        labels=labels if labels is not None else {},
        session_state=session_state,
        session_usage=session_usage,
        session_todos=session_todos,
        runtime_notice_state=(
            _runtime_notices_state(meta.session_state if meta else None)
            if include_execution_state
            else {}
        ),
        reasoning_effort=overrides["reasoning_effort"],
        codex_service_tier=tier if tier == "default" or tier == "priority" else None,
        model_override=overrides["model_override"],
        inference_snapshot=(
            json.loads(meta.inference_snapshot)
            if include_execution_state and meta and meta.inference_snapshot is not None
            else None
        ),
        reported_model=overrides["reported_model"],
        cost_control_mode_override=overrides["cost_control_mode_override"],
        subagent_routing_override=overrides["subagent_routing_override"],
        harness_override=overrides["harness_override"],
        # Stored as ``"on"`` / absent; surfaced as a plain bool on the entity.
        share_workspace_files=overrides["share_workspace_files"] == "on",
        sub_agent_name=meta.sub_agent_name if meta else None,
        task_summary=meta.task_summary if meta else None,
        external_session_id=meta.external_session_id if meta else None,
        # NULL → None; a stored JSON array (e.g. ``"[]"`` or
        # ``'["--foo"]'``) decodes back to a list. ``"[]"`` is a
        # non-empty, truthy string, so an explicitly-empty arg list
        # round-trips as ``[]`` and stays distinct from NULL/None.
        terminal_launch_args=(
            json.loads(meta.terminal_launch_args)
            if include_execution_state and meta and meta.terminal_launch_args is not None
            else None
        ),
        workspace=meta.workspace if meta else None,
        workspace_transition=(_public_transition(meta.workspace_transition) if meta else None),
        git_branch=meta.git_branch if meta else None,
        archived=row.archived,
        live_status=(
            decode_session_live_status(meta.live_status)
            if meta and meta.live_status is not None
            else None
        ),
        pending_elicitation_count=meta.pending_elicitation_count if meta else None,
        runner_last_seen=meta.runner_last_seen if meta else None,
        project_id=meta.project_id if meta else None,
    )


def _new_session_conversation_row(
    conversation_id: str,
    now: int,
    title: str | None,
    parent_conversation_id: str | None = None,
    root_conversation_id: str | None = None,
    agent_id: str | None = None,
    session_overrides: str | None = None,
) -> SqlConversation:
    """
    Build the AP conversation row for atomic session creation.

    The agent binding (``agent_id``) and the per-session override blob
    (``session_overrides``) live on this row; Triune operational fields
    (runner_id, host_id, workspace, terminal_launch_args, kind, etc.)
    live on the paired metadata row.

    :param conversation_id: New conversation id, e.g.
        ``"conv_abc123"``.
    :param now: Unix epoch seconds used for created/updated fields.
    :param title: Optional session title.
    :param parent_conversation_id: Optional parent conversation id,
        e.g. ``"conv_parent1"``. ``None`` creates a top-level row.
    :param root_conversation_id: Root of the spawn tree. Required
        when ``parent_conversation_id`` is set; ``None`` for
        top-level rows where the root mirrors the primary key.
    :param agent_id: Optional agent binding. ``None`` leaves it NULL.
    :param session_overrides: Optional pre-encoded per-session override
        JSON blob (see :func:`_encode_session_overrides`). ``None`` leaves
        it NULL.
    :returns: Unsaved :class:`SqlConversation` row.
    """
    # Sub-agent children must have a unique title per parent.
    # Fall back to the conversation id to guarantee uniqueness.
    if parent_conversation_id and not title:
        title = f"untitled:{conversation_id}"
    return SqlConversation(
        id=conversation_id,
        created_at=now,
        updated_at=now,
        title=title or "",  # None → '' for top-level conversations
        parent_conversation_id=parent_conversation_id,
        # Top-level row: ``root_conversation_id`` mirrors the
        # primary key so tree-scoped lookups treat it as its own
        # root. Child rows inherit their parent's root.
        root_conversation_id=root_conversation_id or conversation_id,
        agent_id=agent_id,
        session_overrides=session_overrides,
    )


def _validate_inference_snapshot(value: str | None) -> None:
    """Reject snapshots that cannot fit a MySQL BLOB before writing either database."""
    stored = compress_text(value)
    if stored is not None and len(stored) > 65_535:
        raise TriuneError(
            "Inference snapshot exceeds the 65,535-byte compressed storage limit. "
            "Reduce the configured model catalog or allowlist.",
            code=ErrorCode.INVALID_INPUT,
        )


def _new_session_metadata_row(
    conversation_id: str,
    parent_conversation_id: str | None = None,
    runner_id: str | None = None,
    workspace: str | None = None,
    terminal_launch_args: list[str] | None = None,
    project_id: str | None = None,
    host_id: str | None = None,
    inference_snapshot: str | None = None,
) -> SqlConversationMetadata:
    """
    Build the Triune metadata row paired with a new session conversation.

    :param conversation_id: New conversation id, e.g. ``"conv_abc123"``.
    :param parent_conversation_id: When set, the row is created as a
        sub-agent child (``kind="sub_agent"``); ``None`` → ``"default"``.
    :param runner_id: Optional runner binding inherited from the
        parent session. ``None`` leaves the column NULL.
    :param workspace: Optional starting cwd. ``None`` leaves it NULL.
    :param terminal_launch_args: Optional pass-through CLI args for a
        native terminal wrapper. ``None`` leaves it NULL; a list
        (including ``[]``) is JSON-encoded.
    :param host_id: Optional external host the session binds to. Callers
        must supply ``workspace`` alongside it (the
        ``workspace_required_for_host`` check constraint enforces the
        pairing). ``None`` leaves the column NULL.
    :param inference_snapshot: Pre-encoded JSON configuration saved for this session.
    :returns: Unsaved :class:`SqlConversationMetadata` row.
    """
    return SqlConversationMetadata(
        id=conversation_id,
        kind=encode_conversation_kind("sub_agent" if parent_conversation_id else "default"),
        runner_id=runner_id,
        project_id=project_id,
        host_id=host_id,
        inference_snapshot=inference_snapshot,
        workspace=workspace,
        terminal_launch_args=(
            json.dumps(terminal_launch_args) if terminal_launch_args is not None else None
        ),
    )


def _new_session_agent_row(
    *,
    agent_id: str,
    agent_name: str,
    agent_bundle_location: str,
    agent_description: str | None,
    now: int,
    created_by: str | None = None,
) -> SqlAgent:
    """
    Build the session-scoped agent row for atomic creation.

    :param agent_id: New agent id, e.g. ``"ag_abc123"``.
    :param agent_name: Agent name loaded from the uploaded spec.
    :param agent_bundle_location: Artifact-store key for the bundle.
    :param agent_description: Optional description from the spec.
    :param now: Unix epoch seconds used for the created field.
    :param created_by: Identity of the creating user, recorded so
        agent-code mutation can be restricted to the owner. ``None`` in
        single-user mode.
    :returns: Unsaved :class:`SqlAgent` row.
    """
    return SqlAgent(
        id=agent_id,
        created_at=now,
        name=agent_name,
        bundle_location=agent_bundle_location,
        version=1,
        kind=encode_agent_kind("user"),
        description=agent_description,
        created_by=created_by,
    )


def _created_session_from_rows(
    conversation_row: SqlConversation,
    meta_row: SqlConversationMetadata | None,
    agent_row: SqlAgent,
    labels: dict[str, str] | None,
) -> CreatedSession:
    """
    Convert committed session creation rows to store entities.

    :param conversation_row: Inserted conversation row (carries the agent
        binding + per-session override blob).
    :param meta_row: Inserted metadata row, or ``None`` when not yet
        persisted (entity defaults apply).
    :param agent_row: Inserted session-scoped agent row.
    :param labels: Labels written during creation, or ``None``.
    :returns: :class:`CreatedSession` with entity objects.
    """
    return CreatedSession(
        conversation=_to_conversation(
            conversation_row,
            meta_row,
            labels if labels is not None else {},
        ),
        agent=sql_agent_to_entity(agent_row, session_id=conversation_row.id),
    )


def _prepare_label_updates(updates: dict[str, str]) -> dict[str, str]:
    """Return the exact label values accepted by the persistence schema."""
    # Clamp by characters, matching PostgreSQL ``VARCHAR(n)`` semantics.
    return {key: value[:LABEL_VALUE_MAX_LEN] for key, value in updates.items()}


def _upsert_labels(
    session: Session,
    conversation_id: str,
    updates: dict[str, str],
    updated_at: int,
) -> None:
    """
    Atomically UPSERT multiple labels on one conversation.

    Dialect-aware: SQLite and PostgreSQL-family databases support
    ``INSERT ... ON CONFLICT ... DO UPDATE``, so we use
    their dedicated INSERT builders. Other dialects fall
    back to a SELECT-then-INSERT/UPDATE path, which is
    race-safe inside one transaction under SERIALIZABLE or
    (for SQLite) its default single-writer semantics.

    :param session: Active SQLAlchemy session (the atomic
        unit of work).
    :param conversation_id: Owning conversation ID.
    :param updates: Non-empty dict of label key → value.
    :param updated_at: Timestamp to write on every row
        touched by this call.
    """
    # Defense-in-depth: clamp every value to the column width so no label
    # writer can overflow ``String(256)`` and raise ``DataError`` on
    # PostgreSQL. Creation paths prepare once before both persistence and
    # response construction; all other writers normalize at this boundary.
    _upsert_prepared_labels(
        session,
        conversation_id,
        _prepare_label_updates(updates),
        updated_at,
    )


def _upsert_prepared_labels(
    session: Session,
    conversation_id: str,
    updates: dict[str, str],
    updated_at: int,
) -> None:
    """UPSERT label values already normalized for the persistence schema."""
    dialect = session.bind.dialect.name if session.bind is not None else ""
    rows = [
        {
            "conversation_id": conversation_id,
            "key": key,
            "value": value,
            "updated_at": updated_at,
        }
        for key, value in updates.items()
    ]
    if dialect == "sqlite" or is_postgresql_family(dialect):
        _dialect_upsert_labels(session, dialect, rows)
        return
    # Generic dialect fallback — SELECT-then-INSERT/UPDATE in
    # one transaction. Safe for the v1 "one active workflow
    # per conversation" invariant (POLICIES.md §10); the
    # SQLite / Postgres dialect-specific paths above give
    # true atomic UPSERT for the supported production dbs.
    for row in rows:
        existing = session.get(
            SqlConversationLabel,
            (current_workspace_id(), row["conversation_id"], row["key"]),
        )
        if existing is None:
            session.add(SqlConversationLabel(**row))
        else:
            # mypy sees existing.{value,updated_at} as the
            # Mapped[...] descriptor types; at runtime these
            # are plain attributes that accept the target
            # Python type directly. SQLAlchemy's ORM handles
            # the coercion.
            existing.value = row["value"]  # type: ignore[assignment]
            existing.updated_at = row["updated_at"]  # type: ignore[assignment]


def _dialect_upsert_labels(
    session: Session,
    dialect: str,
    rows: list[dict[str, Any]],
) -> None:
    """
    Dialect-specific UPSERT path for SQLite / PostgreSQL-family databases.

    Extracted from ``_upsert_labels`` so the two branches
    (which use different ``insert`` builders producing
    incompatible type variances at the mypy level) each live
    in their own narrow scope. The outer function selects the
    branch; this one executes it.

    :param session: Active SQLAlchemy session.
    :param dialect: ``"sqlite"``, ``"postgresql"``, or ``"cockroachdb"`` (the
        outer function gates all other dialects onto the
        generic fallback path).
    :param rows: Pre-built row dicts to upsert.
    """
    # Typed as Any to sidestep the mypy variance issue between
    # the two dialect-specific ``Insert`` classes; the runtime
    # shape of both classes is identical for our use.
    stmt: Any
    if dialect == "sqlite":
        from sqlalchemy.dialects.sqlite import insert as sqlite_insert

        stmt = sqlite_insert(SqlConversationLabel).values(rows)
    else:
        from sqlalchemy.dialects.postgresql import insert as pg_insert

        stmt = pg_insert(SqlConversationLabel).values(rows)
    stmt = stmt.on_conflict_do_update(
        index_elements=["workspace_id", "conversation_id", "key"],
        set_={
            "value": stmt.excluded.value,
            "updated_at": stmt.excluded.updated_at,
        },
    )
    session.execute(stmt)


def _fetch_labels(
    session: Session,
    conversation_id: str,
) -> dict[str, str]:
    """
    Load all guardrails labels for a conversation.

    Returns an empty dict when no labels have been written
    yet — a conversation that was created before its spec
    declared guardrails, or before any policy wrote a label.

    :param session: The active SQLAlchemy session.
    :param conversation_id: Unique conversation identifier,
        e.g. ``"conv_abc123"``.
    :returns: Mapping from label key to value (string-typed).
        Empty dict when no rows match.
    """
    with query_name_scope("triune.conversation_store.select_conversation_labels"):
        rows = (
            session.execute(
                select(SqlConversationLabel.key, SqlConversationLabel.value).where(
                    SqlConversationLabel.workspace_id == current_workspace_id(),
                    SqlConversationLabel.conversation_id == conversation_id,
                )
            )
            .tuples()
            .all()
        )
    return dict(rows)


def _fetch_labels_bulk(
    session: Session,
    conversation_ids: list[str],
) -> dict[str, dict[str, str]]:
    """
    Load labels for many conversations in a single query.

    Used by ``list_conversations`` to avoid an N+1 fan-out.
    Empty input returns an empty map without touching the
    database.

    :param session: The active SQLAlchemy session.
    :param conversation_ids: Conversation IDs to fetch labels
        for, e.g. ``["conv_a", "conv_b"]``. Duplicates are
        tolerated but yield the same map entries.
    :returns: Mapping ``{conversation_id: {key: value}}``.
        Conversations with no label rows are absent from the
        outer map (callers should default to ``{}``).
    """
    if not conversation_ids:
        return {}
    rows = session.execute(
        select(
            SqlConversationLabel.conversation_id,
            SqlConversationLabel.key,
            SqlConversationLabel.value,
        ).where(
            SqlConversationLabel.workspace_id == current_workspace_id(),
            SqlConversationLabel.conversation_id.in_(conversation_ids),
        )
    ).all()
    out: dict[str, dict[str, str]] = {}
    for conv_id, key, value in rows:
        out.setdefault(conv_id, {})[key] = value
    return out


def _fetch_search_snippets(
    session: Session,
    conversation_ids: list[str],
    query: str,
) -> dict[str, str]:
    """
    Build a per-conversation preview excerpt of matching chat content.

    For each conversation whose body matched ``query`` (case-insensitive
    substring on ``search_text``), returns a short snippet centered on the
    match so the search UI can show *where* the session matched. The
    earliest matching item per conversation wins.

    Bulk (no N+1) *and* bounded to one row per conversation: a grouped
    subquery finds the min matching ``position`` per conversation, then the
    outer query materializes only those rows. Without the ``MIN(position)``
    join, the plain ``LIKE`` would stream every matching item's full
    ``search_text`` body — potentially thousands per long conversation —
    just to keep the first.

    :param session: The active SQLAlchemy session.
    :param conversation_ids: Conversation IDs to build snippets for,
        e.g. ``["conv_a", "conv_b"]``.
    :param query: The user's search string.
    :returns: Mapping ``{conversation_id: snippet}``. Conversations whose
        only match was the title (no item body match) are absent — the
        caller leaves their ``search_snippet`` as ``None``.
    """
    if not conversation_ids or not query:
        return {}
    pattern = _like_contains_pattern(query)
    workspace_id = current_workspace_id()
    # workspace_id leads the (workspace_id, conversation_id, position) index.
    # Both the aggregate and the join-back below must include it or Postgres
    # can't use that index and falls back to a full table scan of every item.
    # ILIKE on the raw column rather than ``lower(search_text) LIKE`` for the
    # same reason as the content match in ``list_conversations``: the lower()
    # form matches the pg_trgm index expression, and the planner then scans the
    # whole workspace even though this is already scoped to one page of ids.
    match_pred = and_(
        SqlConversationItem.workspace_id == workspace_id,
        SqlConversationItem.conversation_id.in_(conversation_ids),
        SqlConversationItem.search_text.ilike(pattern, escape=_LIKE_ESCAPE),
    )
    # Earliest matching position per conversation — a small (conv_id, position)
    # aggregate, no bodies materialized.
    earliest = (
        select(
            SqlConversationItem.conversation_id.label("cid"),
            func.min(SqlConversationItem.position).label("pos"),
        )
        .where(match_pred)
        .group_by(SqlConversationItem.conversation_id)
        .subquery()
    )
    # Join back to pull exactly one search_text body per conversation. The
    # workspace_id predicate keeps this on the composite index.
    rows = session.execute(
        select(
            SqlConversationItem.conversation_id,
            SqlConversationItem.search_text,
        ).join(
            earliest,
            and_(
                SqlConversationItem.workspace_id == workspace_id,
                SqlConversationItem.conversation_id == earliest.c.cid,
                SqlConversationItem.position == earliest.c.pos,
            ),
        )
    ).all()
    out: dict[str, str] = {}
    for conv_id, search_text in rows:
        if not search_text:
            continue
        snippet = build_search_snippet(search_text, query)
        if snippet is not None:
            out[conv_id] = snippet
    return out


def _is_peer_message(data: object) -> TypeGuard[MessageData]:
    return (
        isinstance(data, MessageData)
        and data.communication is not None
        and data.communication.kind == "peer"
    )


def _is_sidebar_final_answer(item: NewConversationItem) -> bool:
    message = item.data
    return (
        item.status == "completed"
        and item.response_id not in NON_TRANSCRIPT_RESPONSE_IDS
        and isinstance(message, MessageData)
        and message.role == "assistant"
        and message.phase == "final_answer"
        and not message.is_meta
        and not message.interrupted
        and not message.process_receipt
        and not message.native_aside_partial
        and not message.subagent_return_id
        and (
            message.communication is None
            or message.communication.kind not in ("system", "external")
        )
        and any(
            block.get("type") == "output_text"
            and isinstance(value := block.get("text"), str)
            and bool(value.strip())
            for block in message.content
        )
    )


# Read-only item queries need the payload and entity fields, without the wide
# search_text or the cost of constructing ORM instances for an entire page.
_ITEM_COLUMNS = (
    SqlConversationItem.id,
    SqlConversationItem.response_id,
    SqlConversationItem.created_at,
    SqlConversationItem.status,
    SqlConversationItem.position,
    SqlConversationItem.type,
    SqlConversationItem.data,
    SqlConversationItem.created_by,
)


def _to_item(row: SqlConversationItem | Row[Any], data_json: str) -> ConversationItem:
    """
    Convert a stored item to a :class:`ConversationItem` entity.

    Parses *data_json* into the appropriate typed data model.

    :param row: An ORM instance or a row projected with ``_ITEM_COLUMNS``.
    :param data_json: The row's already-decoded ``data`` JSON. Callers decode a
        page of rows up front via
        :meth:`SqlAlchemyConversationStore._decode_item_data_batch` (identity by
        default), so this builds the entity from plaintext and never reads
        ``row.data`` directly — letting a subclass decode a whole page in one
        pass (e.g. a single batched decrypt) rather than once per row.
    :returns: A :class:`ConversationItem` Pydantic model.
    """
    item_type = decode_item_type(row.type)
    return ConversationItem(
        id=row.id,
        type=item_type,
        status=decode_item_status(row.status),
        response_id=row.response_id,
        created_at=row.created_at,
        data=parse_item_data(item_type, json.loads(data_json)),
        created_by=row.created_by,
        position=row.position,
    )


FORK_FILE_REFERENCE_ITEM_TYPES = frozenset(
    {"message", "native_tool", "function_call_output", "resource_event"}
)


class ForkFileIdMap(dict[str, str]):
    """Proposed copies of the published files referenced by a fork snapshot."""

    def __init__(
        self,
        file_ids: dict[str, str],
        list_published_files: Callable[[], Mapping[str, StoredFile]],
    ) -> None:
        super().__init__(file_ids)
        self._list_published_files = list_published_files

    def has_published_files(self) -> bool:
        return bool(self._list_published_files())

    def validate_snapshot(self, referenced_file_ids: set[str]) -> None:
        missing_copies = referenced_file_ids.difference(self)
        if self.keys() - referenced_file_ids or (
            missing_copies and not missing_copies.isdisjoint(self._list_published_files())
        ):
            raise ValueError("Source attachments changed while preparing the fork. Retry.")


def _fork_file_reference_records(
    item_data: dict[str, Any],
) -> Iterator[tuple[str, dict[str, Any], str]]:
    """Yield the file ID, its record, and the field containing the reference."""
    native = item_data.get("item")
    content = (
        native.get("triune_attachments") if isinstance(native, dict) else item_data.get("content")
    )
    if isinstance(content, list):
        for block in content:
            if isinstance(block, dict) and isinstance(block.get("file_id"), str):
                yield block["file_id"], block, "file_id"
    output = item_data.get("output")
    if isinstance(output, str):
        try:
            record = json.loads(output)
        except ValueError:
            record = None
        if isinstance(record, dict) and isinstance(record.get("file_id"), str):
            yield record["file_id"], record, "output"
    if item_data.get("resource_type") == "file":
        resource_id = item_data.get("resource_id")
        if isinstance(resource_id, str):
            yield resource_id, item_data, "resource_id"


def fork_item_file_ids(item: ConversationItem) -> set[str]:
    """Return file IDs in the payload shapes supported by fork remapping."""
    if item.type not in FORK_FILE_REFERENCE_ITEM_TYPES:
        return set()
    return {file_id for file_id, _, _ in _fork_file_reference_records(item.data.model_dump())}


def _remap_item_file_references(
    item_data: dict[str, Any],
    file_id_map: Mapping[str, str],
    fork_conversation_id: str,
    *,
    referenced_file_ids: set[str] | None = None,
) -> set[str]:
    """Rewrite the item's file references and return the source IDs that were remapped."""
    remapped_ids: set[str] = set()
    for file_id, record, field in _fork_file_reference_records(item_data):
        if referenced_file_ids is not None:
            referenced_file_ids.add(file_id)
        mapped_id = file_id_map.get(file_id)
        if mapped_id is None:
            continue
        if field == "output":
            record["file_id"] = mapped_id
            if "url" in record:
                record["url"] = (
                    f"/v1/sessions/{fork_conversation_id}/resources/files/{mapped_id}/content"
                )
            item_data["output"] = json.dumps(record)
        else:
            record[field] = mapped_id
        if field == "resource_id":
            resource = item_data.get("resource")
            if isinstance(resource, dict):
                resource["id"] = mapped_id
                resource["session_id"] = fork_conversation_id
        remapped_ids.add(file_id)
    return remapped_ids


def _ranked_latest_message_items(conversation_ids: list[str] | Select) -> Subquery:
    """
    Build a ranked latest-message subquery for multiple conversations.

    Selects only the columns :func:`_to_item` needs (plus ``conversation_id``
    and ``position`` for grouping/ordering) and a per-conversation ``row_num``
    so the caller can filter to the top-N rows without a join back to the base
    table. Avoiding the join is critical: the primary key is
    ``(workspace_id, conversation_id, id)``, so a join on ``id`` alone forces a
    full table scan. The heavy ``search_text`` column is deliberately omitted —
    the message-preview caller never reads it, and it roughly doubles the bytes
    pulled per row on a chatty conversation.

    :param conversation_ids: Conversation ids to fetch messages for,
        e.g. ``["conv_child1", "conv_child2"]``.
    :returns: SQLAlchemy subquery with the projected item columns plus
        per-conversation ``row_num``, newest message first.
    """
    return (
        select(
            SqlConversationItem.conversation_id,
            *_ITEM_COLUMNS,
            func.row_number()
            .over(
                partition_by=SqlConversationItem.conversation_id,
                order_by=desc(SqlConversationItem.position),
            )
            .label("row_num"),
        )
        .where(
            SqlConversationItem.workspace_id == current_workspace_id(),
            SqlConversationItem.conversation_id.in_(conversation_ids),
            SqlConversationItem.type == encode_item_type("message"),
            SqlConversationItem.response_id.not_in(RETAINED_INPUT_RESPONSE_IDS),
        )
        .subquery()
    )


class SqlAlchemyConversationStore(ConversationStore):
    """
    SQLAlchemy-backed implementation of :class:`ConversationStore`.

    Persists conversations and their items in a relational database
    via SQLAlchemy ORM. Also manages a full-text search (FTS) table
    for item content.
    """

    def __init__(
        self, storage_location: str, conversation_storage_location: str | None = None
    ) -> None:
        """
        Initialize the SQLAlchemy conversation store.

        Creates or reuses a SQLAlchemy engine and session factory,
        and ensures the FTS virtual table exists.

        :param storage_location: SQLAlchemy database URI for the Triune DB,
            e.g. ``"sqlite:///triune.db"`` or
            ``"postgresql://<user>:<password>@host/db"``.
        :param conversation_storage_location: SQLAlchemy database URI for the Agent
            Platform DB (conversations, items, labels). Defaults to
            ``storage_location`` when ``None`` (single-DB mode).
        """
        super().__init__(storage_location, conversation_storage_location)
        # Triune DB: agents, hosts, policies, files, user_daily_costs,
        # session_permissions, comments, triune_conversation_metadata.
        self._engine = get_or_create_engine(storage_location)
        self._session = make_named_managed_session_maker(
            self._engine,
            query_name_prefix="triune.conversation_store",
        )
        # Immediate session: used for read-modify-write operations that must be
        # atomic. On SQLite, ``BEGIN IMMEDIATE`` acquires the write lock before
        # the first read, preventing ``SQLITE_BUSY_SNAPSHOT`` under concurrent
        # writers. On other dialects ``immediate=True`` is a no-op — those paths
        # use ``SELECT … FOR UPDATE`` via ``_supports_for_update`` instead.
        self._session_immediate = make_named_managed_session_maker(
            self._engine,
            query_name_prefix="triune.conversation_store",
            immediate=True,
        )

        # Agent Platform DB: conversations, conversation_items, conversation_labels.
        # Defaults to the Triune DB when not separately configured. Always creates
        # a separate session factory so AP and Triune writes run in independent
        # transactions, even when both point at the same underlying engine.
        conv_uri = conversation_storage_location or storage_location
        self._conv_engine = (
            self._engine
            if conv_uri == storage_location
            else get_or_create_conversation_engine(conv_uri)
        )
        if self._conv_engine is not self._engine:
            ensure_activity_label_index(self._conv_engine)
            ensure_pending_input_index(self._conv_engine)
        self._conv_session = make_named_managed_session_maker(
            self._conv_engine,
            query_name_prefix="triune.conversation_store",
        )
        self._conv_session_immediate = make_named_managed_session_maker(
            self._conv_engine,
            query_name_prefix="triune.conversation_store",
            immediate=True,
        )

        # Dialect-appropriate row-locking flags. Each flag is derived from its
        # own engine so a mixed-dialect split-DB (e.g. Postgres AP + SQLite
        # Triune) gets the correct lock strategy for each table group.
        self._supports_for_update = self._conv_engine.dialect.name != "sqlite"
        self._meta_supports_for_update = self._engine.dialect.name != "sqlite"
        # SQLite rowid is monotonically increasing absent deletions; it serves
        # as an insertion-ordered tiebreaker for timestamp ties. Note: without
        # the AUTOINCREMENT keyword, SQLite may reuse a rowid if the max-rowid
        # row is deleted — acceptable here since deletions won't cause
        # same-timestamp collisions in practice. Other dialects fall back to
        # the string id column (non-deterministic for ties; proper fix: add a
        # BIGSERIAL seq col).
        self._tiebreaker_col: ColumnElement[Any] = (
            literal_column("conversations.rowid")
            if self._conv_engine.dialect.name == "sqlite"
            else cast(ColumnElement[Any], SqlConversation.id)
        )
        ensure_fts_table(self._conv_engine)
        self.transcript_journal = (
            TranscriptJournal(self._conv_engine)
            if self._conv_engine.dialect.name == "sqlite"
            else None
        )

    def _get_meta(
        self, conversation_id: str, *, include_execution_state: bool = True
    ) -> SqlConversationMetadata | None:
        """
        Fetch the metadata row for a conversation from the Triune DB.

        Always goes through the Triune-DB session maker: in split-DB mode
        ``triune_conversation_metadata`` lives on a different engine than the
        caller's AP session, so the caller's session cannot serve it. A caller
        inside :func:`shared_read_scope` pays no second pool checkout for it
        when both logical databases share one engine.
        """
        with self._session("select_conversation_metadata_by_id") as meta_sess:
            return meta_sess.get(
                SqlConversationMetadata,
                (current_workspace_id(), conversation_id),
                options=None if include_execution_state else _LIGHT_METADATA_OPTIONS,
            )

    def _lock_conversation(self, session: Session, conversation_id: str) -> None:
        """
        Acquire a row-level lock on the conversation to serialize
        position writes.

        On PostgreSQL, issues ``SELECT ... FOR UPDATE`` on the
        conversation row.

        On SQLite, issues a no-op ``UPDATE`` on the conversation
        row to escalate the transaction to ``RESERVED``. SQLite
        starts transactions as ``DEFERRED`` (read-only) by
        default — concurrent ``append()`` calls would otherwise
        both read the same ``next_position`` counter (or, for a
        pre-counter conversation, the same ``max(position)``) without
        holding any write lock, both allocate the same position, and
        both try to INSERT it → UNIQUE
        constraint failure on
        ``ix_conversation_items_conversation_id_position``.
        Reproduced 2026-04-30 in the user's 20-shell scenario:
        the agent loop's incremental tool-call persist raced the
        steering inbox's auto-injection of idle-notification user
        messages, both grabbed positions 34 + 35, the loser
        crashed with ``IntegrityError``. Issuing an UPDATE here
        escalates this transaction to ``RESERVED`` immediately,
        so a second concurrent transaction blocks on
        ``busy_timeout`` (20s, set in :func:`make_managed_session_maker`)
        rather than racing the read, and re-reads the up-to-date
        ``next_position`` counter (or, for a pre-counter conversation,
        ``max(position)``) once the holder commits.

        :param session: The active SQLAlchemy session.
        :param conversation_id: The conversation to lock,
            e.g. ``"conv_abc123"``.
        """
        if self._supports_for_update:
            stmt = (
                select(SqlConversation.id)
                .where(
                    SqlConversation.workspace_id == current_workspace_id(),
                    SqlConversation.id == conversation_id,
                )
                .with_for_update()
            )
            session.execute(stmt)
        else:
            # SQLite: any UPDATE escalates the transaction to
            # RESERVED. Setting ``updated_at`` to itself is the
            # cheapest no-op write that achieves this — SQLite
            # actually executes it (no statement-level
            # short-circuit on equal values), which is what we
            # want here.
            session.execute(
                text("UPDATE conversations SET updated_at = updated_at WHERE id = :id"),
                # Raw SQL bypasses the Uuid16 decorator; bind the 16-byte form
                # so the WHERE matches the binary id column.
                {"id": uuid_to_bytes(conversation_id)},
            )

    def create_conversation(
        self,
        kind: str = "default",
        title: str | None = None,
        parent_conversation_id: str | None = None,
        agent_id: str | None = None,
        runner_id: str | None = None,
        sub_agent_name: str | None = None,
        host_id: str | None = None,
        workspace: str | None = None,
        git_branch: str | None = None,
        terminal_launch_args: list[str] | None = None,
        conversation_id: str | None = None,
        project_id: str | None = None,
        inference_snapshot: dict[str, Any] | None = None,
        labels: dict[str, str] | None = None,
        reasoning_effort: str | None = None,
        model_override: str | None = None,
        cost_control_mode_override: str | None = None,
        subagent_routing_override: str | None = None,
        harness_override: str | None = None,
        *,
        codex_service_tier: str | None = None,
    ) -> Conversation:
        """
        Create a new conversation in the database.

        :param kind: Conversation type. ``"default"`` for
            user-initiated, ``"sub_agent"`` for sub-agent
            execution conversations.
        :param title: Optional title. Phase 4 named sub-agents
            store ``"<type>:<name>"`` so the partial unique
            index enforces ``(parent_conversation_id, title)``
            uniqueness within a parent.
        :param parent_conversation_id: Phase 4 — id of the
            owning parent conversation. ``None`` for top-level.
        :param agent_id: Agent to bind at creation time, e.g.
            ``"ag_abc123"``. ``None`` only for legacy rows or
            callers that cannot bind a conversation.
        :param runner_id: Optional runner binding to persist at
            creation time, e.g. ``"runner_abc123"``. Child
            sub-agent conversations inherit the parent's binding
            through this field so runner dispatch remains explicit
            in store state.
        :param sub_agent_name: For sub-agent sessions, the
            sub-agent type name within the parent's spec tree,
            e.g. ``"summarizer"``. ``None`` for top-level.
        :param host_id: Host that should launch the runner for
            this session, e.g. ``"host_a1b2c3d4..."``. ``None``
            for CLI-initiated sessions.
        :param workspace: Absolute path on disk where the runner
            should start, e.g. ``"/Users/corey/universe/src/foo"``.
            Required when ``host_id`` is set (DB check constraint
            ``ck_conversations_workspace_required_for_host``);
            optional for CLI-launched sessions that record their
            starting cwd for display. The caller passes the
            already-canonicalized realpath from
            ``host.stat`` — this method does no expansion. When a git
            worktree was created, this is the worktree directory path.
        :param git_branch: Git branch checked out in the session's
            worktree, e.g. ``"feature/login"``. Set only when the
            session was created with a server-created worktree;
            ``None`` otherwise. See designs/SESSION_GIT_WORKTREE.md.
        :param terminal_launch_args: Optional pass-through CLI args
            for a native terminal wrapper (claude / codex), e.g.
            ``["--dangerously-skip-permissions"]``. ``None`` leaves
            the column NULL; a list (including ``[]``) is JSON-encoded
            so the runner applies it when it auto-launches the
            terminal.
        :param conversation_id: Optional caller-supplied identifier.
            ``None`` generates a new random id.
        :returns: The newly created :class:`Conversation`.
        :raises NameAlreadyExistsError: If
            ``parent_conversation_id`` is set and a sibling row
            with the same ``title`` already exists.
        :raises IntegrityError: If ``host_id`` is set without
            ``workspace`` (the check constraint catches it).
        :raises ConversationAlreadyExistsError: If a caller-supplied
            ``conversation_id`` is already in use.
        """
        from sqlalchemy.exc import IntegrityError

        from triune.stores.conversation_store import (
            ConversationNotFoundError,
            NameAlreadyExistsError,
        )

        now = now_epoch()
        new_id = conversation_id if conversation_id is not None else generate_conversation_id()
        encoded_kind = encode_conversation_kind(kind)
        encoded_terminal_launch_args = (
            json.dumps(terminal_launch_args) if terminal_launch_args is not None else None
        )
        encoded_inference_snapshot = (
            json.dumps(inference_snapshot) if inference_snapshot is not None else None
        )
        encoded_overrides = _encode_session_overrides(
            {
                "reasoning_effort": reasoning_effort,
                "codex_service_tier": codex_service_tier,
                "model_override": model_override,
                "cost_control_mode_override": cost_control_mode_override,
                "subagent_routing_override": subagent_routing_override,
                "harness_override": harness_override,
            }
        )
        prepared_labels = _prepare_label_updates(labels) if labels else {}
        try:
            # Get parent's root from AP, then write AP row and Triune meta separately.
            root_id = new_id
            if parent_conversation_id is not None:
                with self._conv_session("select_parent_conversation") as ap_sess:
                    parent_row = ap_sess.get(
                        SqlConversation,
                        (current_workspace_id(), parent_conversation_id),
                    )
                    if parent_row is None:
                        raise ConversationNotFoundError(
                            f"parent conversation {parent_conversation_id!r} does not exist"
                        )
                    root_id = parent_row.root_conversation_id
                if inference_snapshot is None:
                    parent_meta = self._get_meta(parent_conversation_id)
                    encoded_inference_snapshot = (
                        parent_meta.inference_snapshot if parent_meta else None
                    )
            _validate_inference_snapshot(encoded_inference_snapshot)
            if parent_conversation_id is not None and not title:
                title = f"untitled:{new_id}"

            def insert_conversation(ap_sess: Session) -> SqlConversation:
                # Application-level (parent, title) uniqueness — there is no DB
                # unique constraint. Only children are scoped; top-level sessions
                # (NULL parent) may reuse titles freely. The SELECT seeks this
                # parent's children via idx_conversations_parent and filters
                # title as a residual. Best-effort: a concurrent same-name create
                # can still race past this check, yielding a duplicate child
                # rather than an error (the common repeat-send path is served by
                # the runner's find-or-create pre-check, so this fires only on a
                # genuine collision).
                if parent_conversation_id is not None:
                    with query_name_scope(
                        "triune.conversation_store.select_duplicate_child_title"
                    ):
                        duplicate = ap_sess.execute(
                            select(SqlConversation.id)
                            .where(
                                SqlConversation.workspace_id == current_workspace_id(),
                                SqlConversation.parent_conversation_id == parent_conversation_id,
                                SqlConversation.title == (title or ""),
                            )
                            .limit(1)
                        ).first()
                    if duplicate is not None:
                        raise NameAlreadyExistsError(
                            f"sub-agent name already exists under parent "
                            f"{parent_conversation_id!r}: title={title!r}"
                        )
                row = SqlConversation(
                    id=new_id,
                    created_at=now,
                    updated_at=now,
                    title=title or "",
                    parent_conversation_id=parent_conversation_id,
                    root_conversation_id=root_id,
                    agent_id=agent_id,
                    session_overrides=encoded_overrides,
                )
                ap_sess.add(row)
                if prepared_labels:
                    _upsert_prepared_labels(ap_sess, new_id, prepared_labels, now)
                return row

            row = run_write_transaction(
                self._conv_session_immediate,
                "insert_conversation",
                insert_conversation,
            )

            def insert_metadata(meta_sess: Session) -> SqlConversationMetadata:
                meta = SqlConversationMetadata(
                    id=new_id,
                    kind=encoded_kind,
                    runner_id=runner_id,
                    host_id=host_id,
                    sub_agent_name=sub_agent_name,
                    workspace=workspace,
                    git_branch=git_branch,
                    terminal_launch_args=encoded_terminal_launch_args,
                    inference_snapshot=encoded_inference_snapshot,
                    project_id=project_id,
                )
                meta_sess.add(meta)
                return meta

            meta = run_write_transaction(
                self._session_immediate,
                "insert_conversation_metadata",
                insert_metadata,
            )
            return _to_conversation(row, meta, prepared_labels)
        except IntegrityError as exc:
            # Translate a caller-supplied-id PK collision into a clean exception
            # type. Per-parent title uniqueness is enforced by the SELECT above,
            # not a DB constraint, so only the id PK violation is handled here;
            # other integrity violations (FK, check constraints) re-raise.
            #
            # Detection prefers the PK constraint name (Postgres/MySQL surface it
            # directly), and falls back on SQLite's failed-column signature:
            #   Postgres → "pk_conversations" (repo naming convention; the stock
            #     "conversations_pkey" is kept as a defensive fallback)
            #   MySQL    → duplicate entry ... for key '...PRIMARY'
            #   SQLite   → "conversations.id" (dotted) in the failed-UNIQUE clause.
            msg = str(exc).lower()
            is_id_unique_violation = conversation_id is not None and (
                "pk_conversations" in msg
                or "conversations_pkey" in msg
                or (
                    "duplicate entry" in msg
                    and ("for key 'primary'" in msg or "for key 'conversations.primary'" in msg)
                )
                or ("unique" in msg and "conversations.id" in msg)
            )
            if is_id_unique_violation:
                raise ConversationAlreadyExistsError(
                    f"conversation id {conversation_id!r} already exists"
                ) from exc
            raise

    def get_conversation(self, conversation_id: str) -> Conversation | None:
        """
        Fetch a conversation by its unique ID.

        Issues three queries: the conversation row (which carries the agent
        binding + per-session override blob), the Triune-DB metadata row, and
        a label fetch on ``conversation_labels``. They run inside a
        :func:`shared_read_scope` so the whole read costs one pool checkout per
        engine — one in single-DB mode, where the metadata table would otherwise
        force a second checkout (and, with ``pool_pre_ping``, a second network
        round trip) for every session read in the product.

        :param conversation_id: Unique conversation identifier,
            e.g. ``"conv_abc123"``.
        :returns: The :class:`Conversation` if found, otherwise
            ``None``.
        """
        return self._get_conversation(conversation_id, include_execution_state=True)

    def _get_conversation(
        self, conversation_id: str, *, include_execution_state: bool
    ) -> Conversation | None:
        with shared_read_scope(), self._conv_session("select_conversation_by_id") as session:
            row = session.get(SqlConversation, (current_workspace_id(), conversation_id))
            if row is None:
                return None
            meta = self._get_meta(conversation_id, include_execution_state=include_execution_state)
            return _to_conversation(
                row,
                meta,
                _fetch_labels(session, conversation_id),
                include_execution_state=include_execution_state,
            )

    def find_conversation_by_external_session_id(
        self,
        external_session_id: str,
    ) -> Conversation | None:
        """Find an existing conversation wrapping one external (harness) session id.

        Matches the ``external_session_id`` column, which both an imported
        transcript and a natively-run session populate, so an import dedupes
        against a prior import and against a native run of the same underlying
        session alike. Returns the earliest-created match when more than one row
        carries the id (the historical duplicate a fixed dedup should collapse).
        """
        with self._session("select_conversation_by_external_session_id") as session:
            ids = list(
                session.execute(
                    select(SqlConversationMetadata.id).where(
                        SqlConversationMetadata.workspace_id == current_workspace_id(),
                        SqlConversationMetadata.external_session_id == external_session_id,
                    )
                ).scalars()
            )
        matches = sorted(
            (c for c in (self.get_conversation(cid) for cid in ids) if c is not None),
            key=lambda c: (c.created_at, c.id),
        )
        return matches[0] if matches else None

    def get_runner_ids(self, conversation_ids: list[str]) -> dict[str, str | None]:
        """
        Single ``SELECT id, runner_id WHERE id IN (...)`` — bulk
        variant of :meth:`get_conversation` for the runner-dot path.
        Missing ids are omitted; ids without a bound runner map to
        ``None``.
        """
        if not conversation_ids:
            return {}
        unique_ids = list(set(conversation_ids))
        with self._session("select_runner_ids") as session:
            rows = session.execute(
                select(SqlConversationMetadata.id, SqlConversationMetadata.runner_id).where(
                    SqlConversationMetadata.workspace_id == current_workspace_id(),
                    SqlConversationMetadata.id.in_(unique_ids),
                )
            ).all()
        return {row.id: row.runner_id for row in rows}

    def get_runner_liveness(self, conversation_id: str) -> tuple[str | None, int | None] | None:
        """Read one session's bound runner and heartbeat from the metadata DB only."""
        with self._session("get_runner_liveness") as session:
            row = session.execute(
                select(
                    SqlConversationMetadata.runner_id,
                    SqlConversationMetadata.runner_last_seen,
                ).where(
                    SqlConversationMetadata.workspace_id == current_workspace_id(),
                    SqlConversationMetadata.id == conversation_id,
                )
            ).one_or_none()
        return (row.runner_id, row.runner_last_seen) if row is not None else None

    def get_session_connectivity(
        self, conversation_ids: list[str]
    ) -> dict[str, SessionConnectivity]:
        """
        Return connectivity fields for a batch of sessions in one query.

        Two bulk ``SELECT`` s — one over ``conversations`` for the
        runner/host binding, one over ``conversation_labels`` for the
        fork-source connectivity marker — instead of the per-id
        ``get_conversation`` + labels fan-out the sidebar online-dot used
        to drive. See the abstract method for the contract.

        :param conversation_ids: Session/conversation IDs to look up,
            e.g. ``["conv_abc123", "conv_def456"]``.
        :returns: Mapping ``conversation_id -> SessionConnectivity``;
            ids without a conversation row are omitted.
        """
        if not conversation_ids:
            return {}
        unique_ids = list(set(conversation_ids))
        # runner_id and host_id are in the Triune DB (metadata).
        with self._session("get_session_connectivity") as session:
            meta_rows = session.execute(
                select(
                    SqlConversationMetadata.id,
                    SqlConversationMetadata.runner_id,
                    SqlConversationMetadata.host_id,
                    SqlConversationMetadata.runner_last_seen,
                ).where(
                    SqlConversationMetadata.workspace_id == current_workspace_id(),
                    SqlConversationMetadata.id.in_(unique_ids),
                )
            ).all()
        # Connectivity markers are in the AP DB. Both signal on presence:
        # the fork-source label forces an unbound clone to pick a workspace;
        # the import-source label marks a transcript with no live executor.
        with self._conv_session("get_session_connectivity") as ap_sess:
            label_rows = ap_sess.execute(
                select(
                    SqlConversationLabel.conversation_id,
                    SqlConversationLabel.key,
                    SqlConversationLabel.value,
                ).where(
                    SqlConversationLabel.workspace_id == current_workspace_id(),
                    SqlConversationLabel.conversation_id.in_(unique_ids),
                    SqlConversationLabel.key.in_([FORK_SOURCE_LABEL_KEY, IMPORT_SOURCE_LABEL_KEY]),
                )
            ).all()
        needs_workspace_ids = {
            row.conversation_id for row in label_rows if row.key == FORK_SOURCE_LABEL_KEY
        }
        imported_ids = {
            row.conversation_id for row in label_rows if row.key == IMPORT_SOURCE_LABEL_KEY
        }
        return {
            row.id: SessionConnectivity(
                runner_id=row.runner_id,
                host_id=row.host_id,
                needs_workspace=row.id in needs_workspace_ids,
                imported=row.id in imported_ids,
                runner_last_seen=row.runner_last_seen,
            )
            for row in meta_rows
        }

    @shared_read_scope()
    def get_conversations(
        self, conversation_ids: list[str], *, include_execution_state: bool = True
    ) -> dict[str, Conversation]:
        """
        Bulk variant of :meth:`get_conversation` — one ``SELECT ... WHERE
        id IN (...)`` for the rows plus one batched label query, so the
        watch-set rescan costs a constant number of round-trips instead
        of one per id. Missing ids are omitted from the result.

        :param conversation_ids: Conversation ids to fetch,
            e.g. ``["conv_abc123", "conv_def456"]``. Duplicates are
            tolerated; empty input returns ``{}`` without a query.
        :param include_execution_state: False skips compressed execution-only
            columns and their JSON decoding; lifecycle and list metadata stay fresh.
        :returns: Mapping ``{conversation_id: Conversation}`` for the
            ids that resolved to a row.
        """
        if not conversation_ids:
            return {}
        unique_ids = list(set(conversation_ids))
        if not include_execution_state and len(unique_ids) == 1:
            conversation = self._get_conversation(unique_ids[0], include_execution_state=False)
            return {conversation.id: conversation} if conversation is not None else {}
        with self._conv_session("get_conversations") as session:
            rows = list(
                session.execute(
                    select(SqlConversation).where(
                        SqlConversation.workspace_id == current_workspace_id(),
                        SqlConversation.id.in_(unique_ids),
                    )
                )
                .scalars()
                .all()
            )
            # Batch the labels in the same session so the bulk fetch sees a
            # consistent snapshot and avoids the per-row label fan-out that
            # get_conversation incurs. Build the entities inside the session
            # too — _to_conversation reads ORM columns, which would raise
            # DetachedInstanceError once the session closes.
            labels_by_conv = _fetch_labels_bulk(session, [row.id for row in rows])
        meta_rows: list[SqlConversationMetadata] = []
        if rows:
            row_ids = [r.id for r in rows]
            with self._session("get_conversations") as meta_sess:
                meta_rows = list(
                    meta_sess.execute(
                        select(SqlConversationMetadata)
                        .options(
                            *(
                                defer(column, raiseload=True)
                                for column in _EXECUTION_METADATA_COLUMNS
                                if not include_execution_state
                            )
                        )
                        .where(
                            SqlConversationMetadata.workspace_id == current_workspace_id(),
                            SqlConversationMetadata.id.in_(row_ids),
                        )
                    )
                    .scalars()
                    .all()
                )
        meta_by_id = {m.id: m for m in meta_rows}
        return {
            row.id: _to_conversation(
                row,
                meta_by_id.get(row.id),
                labels_by_conv.get(row.id, {}),
                include_execution_state=include_execution_state,
            )
            for row in rows
        }

    @shared_read_scope()
    def get_activity_conversations(self, conversation_ids: list[str]) -> dict[str, Conversation]:
        """Project activity facts in batches of at most 500 IDs, without ORM hydration."""
        unique_ids = list(dict.fromkeys(conversation_ids))
        result: dict[str, Conversation] = {}
        for offset in range(0, len(unique_ids), 500):
            batch = unique_ids[offset : offset + 500]
            with self._conv_session("get_activity_conversations") as session:
                rows = session.execute(
                    select(
                        SqlConversation.id,
                        SqlConversation.created_at,
                        SqlConversation.updated_at,
                        SqlConversation.sidebar_updated_at,
                        SqlConversation.parent_conversation_id,
                        SqlConversation.root_conversation_id,
                        SqlConversation.agent_id,
                        SqlConversation.archived,
                    ).where(
                        SqlConversation.workspace_id == current_workspace_id(),
                        SqlConversation.id.in_(batch),
                    )
                ).all()
                row_ids = [row.id for row in rows]
                labels = _fetch_labels_bulk(session, row_ids)
            if not rows:
                continue
            with self._session("get_activity_conversations") as session:
                metadata = {
                    row.id: row
                    for row in session.execute(
                        select(
                            SqlConversationMetadata.id,
                            SqlConversationMetadata.runner_id,
                            SqlConversationMetadata.live_status,
                            SqlConversationMetadata.pending_elicitation_count,
                            SqlConversationMetadata.project_id,
                        ).where(
                            SqlConversationMetadata.workspace_id == current_workspace_id(),
                            SqlConversationMetadata.id.in_(row_ids),
                        )
                    )
                }
            for row in rows:
                meta = metadata.get(row.id)
                result[row.id] = Conversation(
                    id=row.id,
                    created_at=row.created_at,
                    updated_at=row.updated_at,
                    sidebar_updated_at=row.sidebar_updated_at,
                    parent_conversation_id=row.parent_conversation_id,
                    root_conversation_id=row.root_conversation_id,
                    kind="sub_agent" if row.parent_conversation_id is not None else "default",
                    agent_id=row.agent_id,
                    archived=row.archived,
                    labels=labels.get(row.id, {}),
                    runner_id=meta.runner_id if meta else None,
                    live_status=(
                        decode_session_live_status(meta.live_status)
                        if meta and meta.live_status is not None
                        else None
                    ),
                    pending_elicitation_count=meta.pending_elicitation_count if meta else None,
                    project_id=meta.project_id if meta else None,
                )
        return result

    def list_child_conversation_ids_by_parent(
        self,
        parent_conversation_ids: list[str],
    ) -> dict[str, list[str]]:
        """
        Return direct sub-agent child ids grouped by parent conversation.

        A conversation has a parent iff it is a sub-agent (``kind`` is fully
        determined by parent nullness), so filtering on
        ``parent_conversation_id IN (...)`` alone already yields exactly the
        sub-agent children — no metadata ``kind`` lookup needed. This resolves
        as one batched query on the AP ``idx_conversations_parent`` index,
        giving sidebar session-list status roll-up one identity query instead
        of one full child listing per visible parent row.

        :param parent_conversation_ids: Parent conversation ids to
            inspect, e.g. ``["conv_parent1", "conv_parent2"]``.
            Duplicates are tolerated.
        :returns: Mapping from every unique input parent id to direct
            child ids. Parents with no direct sub-agent children, or ids
            that do not exist, map to an empty list.
        """
        unique_ids = list(dict.fromkeys(parent_conversation_ids))
        result: dict[str, list[str]] = {parent_id: [] for parent_id in unique_ids}
        if not unique_ids:
            return result

        with self._conv_session("list_child_conversation_ids_by_parent") as ap_sess:
            rows = ap_sess.execute(
                select(SqlConversation.parent_conversation_id, SqlConversation.id)
                .where(SqlConversation.workspace_id == current_workspace_id())
                .where(SqlConversation.parent_conversation_id.in_(unique_ids))
                .order_by(
                    SqlConversation.parent_conversation_id,
                    desc(SqlConversation.created_at),
                    desc(self._tiebreaker_col),
                )
            ).all()
        for parent_id, child_id in rows:
            if parent_id is not None:
                result[parent_id].append(child_id)
        return result

    def count_child_conversations(self, parent_conversation_ids: list[str]) -> dict[str, int]:
        """Count non-archived direct children with one grouped scan of the parent index."""
        unique_ids = list(dict.fromkeys(parent_conversation_ids))
        result = dict.fromkeys(unique_ids, 0)
        if not unique_ids:
            return result
        with self._conv_session("count_child_conversations") as session:
            for offset in range(0, len(unique_ids), 500):
                rows = session.execute(
                    select(SqlConversation.parent_conversation_id, func.count())
                    .where(
                        SqlConversation.workspace_id == current_workspace_id(),
                        SqlConversation.parent_conversation_id.in_(
                            unique_ids[offset : offset + 500]
                        ),
                        SqlConversation.archived.is_(False),
                    )
                    .group_by(SqlConversation.parent_conversation_id)
                )
                for parent_id, count in rows:
                    result[parent_id] = count
        return result

    def list_activity_child_ids(
        self, parent_ids: list[str], *, limit: int = 2048
    ) -> tuple[dict[str, list[str]], bool]:
        """Bound each edge source, deduplicate, and retain truthful coverage.

        Delegates precede branches; each source follows its covering index order.
        One extra row per source proves overflow even when both name the same edge.
        """
        parents = list(dict.fromkeys(parent_ids))
        result: dict[str, list[str]] = {parent: [] for parent in parents}
        if not parents:
            return result, True
        if limit <= 0:
            return result, False
        delegates = (
            select(SqlConversation.parent_conversation_id, SqlConversation.id)
            .where(
                SqlConversation.workspace_id == current_workspace_id(),
                SqlConversation.parent_conversation_id.in_(parents),
            )
            .order_by(
                SqlConversation.parent_conversation_id,
                SqlConversation.created_at.desc(),
                SqlConversation.id.desc(),
            )
            .limit(limit + 1)
        )
        placement = aliased(SqlConversationLabel)
        has_placement = (
            select(placement.conversation_id)
            .where(
                placement.workspace_id == SqlConversationLabel.workspace_id,
                placement.conversation_id == SqlConversationLabel.conversation_id,
                placement.key.in_((SIDEBAR_PARENT_LABEL, SUBCHAT_PARENT_LABEL)),
            )
            .exists()
        )
        has_explicit_placement = (
            select(placement.conversation_id)
            .where(
                placement.workspace_id == SqlConversationLabel.workspace_id,
                placement.conversation_id == SqlConversationLabel.conversation_id,
                placement.key == SIDEBAR_PARENT_LABEL,
            )
            .exists()
        )
        # A fixed key per arm lets SQLite merge three ordered index ranges.
        # An OR over the keys scans the workspace and sorts before applying the limit.
        edges_by_label = select(
            SqlConversationLabel.value, SqlConversationLabel.conversation_id
        ).where(
            SqlConversationLabel.workspace_id == current_workspace_id(),
            SqlConversationLabel.value.in_(parents),
        )
        branches = (
            union_all(
                edges_by_label.where(SqlConversationLabel.key == SIDEBAR_PARENT_LABEL),
                edges_by_label.where(
                    SqlConversationLabel.key == SUBCHAT_PARENT_LABEL, ~has_explicit_placement
                ),
                edges_by_label.where(
                    SqlConversationLabel.key == f"{BRANCH_LABEL_PREFIX}source_conversation_id",
                    ~has_placement,
                ),
            )
            .order_by("value", "conversation_id")
            .limit(limit + 1)
        )
        with self._conv_session("list_activity_child_ids") as session:
            edges = list(dict.fromkeys([*session.execute(delegates), *session.execute(branches)]))
        for parent, child in edges[:limit]:
            if parent in result:
                result[parent].append(child)
        return result, len(edges) <= limit

    def list_child_conversation_ids_page(
        self,
        parent_conversation_id: str,
        *,
        after: tuple[int, str] | None = None,
        limit: int = 128,
    ) -> list[tuple[str, int]]:
        if limit <= 0:
            raise ValueError("limit must be positive")
        stmt = select(SqlConversation.id, SqlConversation.created_at).where(
            SqlConversation.workspace_id == current_workspace_id(),
            SqlConversation.parent_conversation_id == parent_conversation_id,
        )
        if after is not None:
            stmt = stmt.where(tuple_(SqlConversation.created_at, SqlConversation.id) < after)
        with self._conv_session("list_child_conversation_ids_page") as ap_sess:
            return [
                (child_id, created_at)
                for child_id, created_at in ap_sess.execute(
                    stmt.order_by(
                        desc(SqlConversation.created_at), desc(SqlConversation.id)
                    ).limit(limit)
                ).all()
            ]

    def set_labels(
        self,
        conversation_id: str,
        updates: dict[str, str],
        updated_at: int | None = None,
    ) -> None:
        """
        Upsert guardrails labels on a conversation.

        Single-transaction batched UPSERT — either every key
        lands or none do (POLICIES.md §6.3). The dialect-aware
        path dispatches to ``INSERT ... ON CONFLICT`` on
        SQLite / PostgreSQL; other dialects fall back to
        SELECT-then-INSERT/UPDATE inside the same transaction.
        Empty updates is a no-op.

        :param conversation_id: The conversation to update,
            e.g. ``"conv_abc123"``.
        :param updates: Mapping from label key to new value.
            Example: ``{"integrity": "0"}``. Empty dict
            returns immediately without opening a transaction.
        :param updated_at: Caller-supplied timestamp
            (``None`` → current wall-clock). See the abstract
            method docstring for why callers may want to
            pass their own.
        """
        if not updates:
            return
        stamp = updated_at if updated_at is not None else now_epoch()
        stable_updates = dict(updates)

        def write(session: Session) -> None:
            # Serialize even inserts of absent native identity markers against
            # child rebinding and deletion, using their same stable row lock.
            if self._supports_for_update:
                self._lock_conversation(session, conversation_id)
            _upsert_labels(session, conversation_id, stable_updates, stamp)

        run_write_transaction(self._conv_session_immediate, "set_labels", write)
        if PROJECT_LABEL_KEY in stable_updates:
            session_change_signal.notify(conversation_id)

    def set_session_state(
        self,
        conversation_id: str,
        state: dict[str, Any],
    ) -> None:
        """
        Persist policy session state while preserving the reserved Plan key.

        Writes the encoded object to conversation metadata. The internal Plan
        snapshot is retained but never exposed through the caller's *state*.

        :param conversation_id: The conversation to update,
            e.g. ``"conv_abc123"``.
        :param state: The complete session-state dict to persist.
        """

        def write(session: Session) -> None:
            q = select(SqlConversationMetadata).where(
                SqlConversationMetadata.workspace_id == current_workspace_id(),
                SqlConversationMetadata.id == conversation_id,
            )
            if self._meta_supports_for_update:
                q = q.with_for_update()
            meta = session.scalars(q).first()
            if meta is not None:
                _, todos = _decode_session_state(meta.session_state)
                meta.session_state = _encode_session_state(
                    state, todos, _runtime_notices_state(meta.session_state)
                )

        run_write_transaction(self._session_immediate, "set_session_state", write)

    def set_runtime_notice_state(self, conversation_id: str, snapshot: dict[str, Any]) -> bool:
        """Replace runtime observations while preserving policy state and the native Plan."""

        def write(session: Session) -> bool:
            q = select(SqlConversationMetadata).where(
                SqlConversationMetadata.workspace_id == current_workspace_id(),
                SqlConversationMetadata.id == conversation_id,
            )
            if self._meta_supports_for_update:
                q = q.with_for_update()
            meta = session.scalars(q).first()
            if meta is None:
                return False
            state, todos = _decode_session_state(meta.session_state)
            meta.session_state = _encode_session_state(state, todos, snapshot)
            return True

        return run_write_transaction(self._session_immediate, "set_runtime_notice_state", write)

    def set_session_usage(
        self,
        conversation_id: str,
        usage: dict[str, Any],
    ) -> None:
        """
        Persist the cumulative LLM token usage for a conversation.

        Serializes *usage* as JSON and writes it to the
        ``session_usage`` column on the ``conversations`` table.

        :param conversation_id: The conversation to update,
            e.g. ``"conv_abc123"``.
        :param usage: The complete usage dict to persist, e.g.
            ``{"input_tokens": 1500, "output_tokens": 350,
            "total_tokens": 1850}``. May carry a nested ``"by_model"``
            sub-dict (per-model token/cost buckets), hence ``Any``.
        """
        import json

        encoded_usage = json.dumps(usage)

        def write(session: Session) -> None:
            session.execute(
                update(SqlConversationMetadata)
                .where(
                    SqlConversationMetadata.workspace_id == current_workspace_id(),
                    SqlConversationMetadata.id == conversation_id,
                )
                .values(session_usage=encoded_usage)
            )

        run_write_transaction(self._session_immediate, "set_session_usage", write)

    def set_session_todos(
        self,
        conversation_id: str,
        todos: list[dict[str, Any]],
    ) -> bool:
        """Store a validated Plan snapshot in metadata; empty clears it.

        :returns: ``False`` when the metadata row no longer exists, else ``True``.
        """
        validated = validate_session_todos(todos)

        def write(session: Session) -> bool:
            q = select(SqlConversationMetadata).where(
                SqlConversationMetadata.workspace_id == current_workspace_id(),
                SqlConversationMetadata.id == conversation_id,
            )
            if self._meta_supports_for_update:
                q = q.with_for_update()
            meta = session.scalars(q).first()
            if meta is None:
                return False
            state, _ = _decode_session_state(meta.session_state)
            meta.session_state = _encode_session_state(
                state, validated, _runtime_notices_state(meta.session_state)
            )
            return True

        return run_write_transaction(self._session_immediate, "set_session_todos", write)

    def set_conversation_project(
        self,
        conversation_id: str,
        project_id: str | None,
    ) -> bool:
        """
        File a conversation into a first-class project (or unfile it).

        Sets ``triune_conversation_metadata.project_id``. ``None`` unfiles the
        session. The first-class counterpart to moving a session between
        ``triune_project`` labels.

        :param conversation_id: The conversation to update, e.g. ``"conv_abc"``.
        :param project_id: The project id to file under, or ``None`` to unfile.
        :returns: ``True`` if a metadata row was updated; ``False`` if the
            conversation has no metadata row.
        """

        def write(session: Session) -> bool | None:
            row = session.get(
                SqlConversationMetadata,
                (current_workspace_id(), conversation_id),
                options=(load_only(SqlConversationMetadata.project_id),),
                with_for_update=self._meta_supports_for_update,
            )
            if row is None:
                return None
            if row.project_id == project_id:
                return False
            row.project_id = project_id
            return True

        changed = run_write_transaction(self._session_immediate, "set_conversation_project", write)
        if changed:
            session_change_signal.notify(conversation_id)
        return changed is not None

    def increment_session_usage(
        self,
        conversation_id: str,
        delta: dict[str, Any],
    ) -> dict[str, Any]:
        """
        Atomically increment the session usage for one conversation.

        Runs the read-modify-write in a single database transaction, serialising
        concurrent writers via two complementary mechanisms:

        - **PostgreSQL / MySQL / MariaDB**: ``SELECT … FOR UPDATE`` acquires an
          exclusive row lock for the duration of the transaction; a concurrent
          second writer blocks until this one commits.
        - **SQLite**: the session is opened with ``BEGIN IMMEDIATE``
          (``self._session_immediate``), which acquires SQLite's write lock
          *before* the first read. A plain ``SELECT``-then-``UPDATE`` in a
          deferred transaction would expose concurrent writers to
          ``SQLITE_BUSY_SNAPSHOT`` because each writer takes a read snapshot
          first; ``BEGIN IMMEDIATE`` prevents that by serialising at lock
          acquisition time.

        :param conversation_id: The conversation to update.
        :param delta: Usage increments (see
            :meth:`ConversationStore.increment_session_usage`).
        :returns: The updated ``session_usage`` dict.
        """
        import json

        from triune.stores.conversation_store import apply_session_usage_delta

        def write(session: Session) -> dict[str, Any]:
            q = select(SqlConversationMetadata).where(
                SqlConversationMetadata.workspace_id == current_workspace_id(),
                SqlConversationMetadata.id == conversation_id,
            )
            if self._meta_supports_for_update:
                q = q.with_for_update()
            meta = session.scalars(q).first()
            current: dict[str, Any] = (
                dict(json.loads(meta.session_usage)) if meta and meta.session_usage else {}
            )
            apply_session_usage_delta(current, delta)
            session.execute(
                update(SqlConversationMetadata)
                .where(
                    SqlConversationMetadata.workspace_id == current_workspace_id(),
                    SqlConversationMetadata.id == conversation_id,
                )
                .values(session_usage=json.dumps(current))
            )
            return current

        return run_write_transaction(
            self._session_immediate,
            "increment_session_usage",
            write,
        )

    def add_daily_cost(self, user_id: str, day_utc: str, delta_usd: float) -> None:
        """
        Atomically add *delta_usd* to a user's spend for one UTC day.

        Dialect-aware: SQLite and PostgreSQL both support
        ``INSERT ... ON CONFLICT ... DO UPDATE``, used here for a true
        atomic increment (``cost_usd = cost_usd + :delta``) so
        concurrent turns never lose updates. Other dialects fall back
        to a SELECT-then-INSERT/UPDATE inside the same transaction.
        ``delta_usd <= 0`` is a no-op (never creates a row).

        :param user_id: The user the cost is attributed to (session
            creator), e.g. ``"alice@example.com"``.
        :param day_utc: UTC day as ``"YYYY-MM-DD"``, e.g.
            ``"2026-06-05"``.
        :param delta_usd: USD amount to add; ``<= 0`` is a no-op.
        """
        if delta_usd <= 0:
            return
        now = now_epoch()

        def write(session: Session) -> None:
            require_active_account(session, user_id)
            dialect = session.bind.dialect.name if session.bind is not None else ""
            if dialect == "sqlite" or is_postgresql_family(dialect):
                self._upsert_daily_cost_dialect(session, dialect, user_id, day_utc, delta_usd, now)
                return
            # Generic dialect fallback — SELECT-then-INSERT/UPDATE in one
            # transaction (race-safe under SERIALIZABLE / SQLite's
            # single-writer semantics).
            existing = session.get(
                SqlUserDailyCost,
                (current_workspace_id(), user_id, day_utc),
            )
            if existing is None:
                session.add(
                    SqlUserDailyCost(
                        user_id=user_id,
                        day_utc=day_utc,
                        cost_usd=delta_usd,
                        updated_at=now,
                    )
                )
            else:
                existing.cost_usd = existing.cost_usd + delta_usd
                existing.updated_at = now

        run_write_transaction(
            self._session_immediate,
            "add_daily_cost",
            write,
        )

    def _upsert_daily_cost_dialect(
        self,
        session: Session,
        dialect: str,
        user_id: str,
        day_utc: str,
        delta_usd: float,
        now: int,
    ) -> None:
        """
        Atomic ``INSERT ... ON CONFLICT DO UPDATE`` increment for
        SQLite / PostgreSQL.

        Extracted from :meth:`add_daily_cost` so each method stays
        small; the outer method selects the dialect branch and this
        one executes the dedicated INSERT builder. The conflict target
        is the ``(user_id, day_utc)`` primary key; on conflict the
        existing ``cost_usd`` is incremented by the new row's value.

        :param session: Active SQLAlchemy session.
        :param dialect: ``"sqlite"`` or ``"postgresql"`` (the caller
            gates all other dialects onto the generic fallback).
        :param user_id: The user the cost is attributed to, e.g.
            ``"alice@example.com"``.
        :param day_utc: UTC day as ``"YYYY-MM-DD"``, e.g.
            ``"2026-06-05"``.
        :param delta_usd: USD amount to add (already validated ``> 0``).
        :param now: Unix epoch seconds to stamp on ``updated_at``.
        """
        # Typed as Any to sidestep the mypy variance between the two
        # dialect-specific ``Insert`` classes; their runtime shape is
        # identical for this UPSERT.
        stmt: Any
        if dialect == "sqlite":
            from sqlalchemy.dialects.sqlite import insert as sqlite_insert

            stmt = sqlite_insert(SqlUserDailyCost)
        else:
            from sqlalchemy.dialects.postgresql import insert as pg_insert

            stmt = pg_insert(SqlUserDailyCost)
        stmt = stmt.values(
            user_id=user_id,
            day_utc=day_utc,
            cost_usd=delta_usd,
            updated_at=now,
        )
        stmt = stmt.on_conflict_do_update(
            index_elements=["workspace_id", "user_id", "day_utc"],
            set_={
                "cost_usd": SqlUserDailyCost.cost_usd + stmt.excluded.cost_usd,
                "updated_at": stmt.excluded.updated_at,
            },
        )
        session.execute(stmt)

    def get_daily_cost(self, user_id: str, day_utc: str) -> float:
        """
        Return a user's accumulated LLM spend for one UTC day.

        :param user_id: The user to read, e.g. ``"alice@example.com"``.
        :param day_utc: UTC day as ``"YYYY-MM-DD"``, e.g.
            ``"2026-06-05"``.
        :returns: The accumulated ``cost_usd``, or ``0.0`` when no row
            exists for ``(user_id, day_utc)``.
        """
        with self._session("get_daily_cost") as session:
            row = session.get(
                SqlUserDailyCost,
                (current_workspace_id(), user_id, day_utc),
            )
            return float(row.cost_usd) if row is not None else 0.0

    def sum_daily_cost(self, user_id: str, since_day_utc: str) -> float:
        """
        Sum a user's LLM spend over all UTC days ``>= since_day_utc``.

        See :meth:`ConversationStore.sum_daily_cost`. Day strings compare
        lexicographically (zero-padded ``"YYYY-MM-DD"``), so the range is
        a plain ``>=`` on the string column; ``SUM`` returns ``NULL`` for
        an empty range, coalesced to ``0.0``.
        """
        with self._session("sum_daily_cost") as session:
            total = session.execute(
                select(func.coalesce(func.sum(SqlUserDailyCost.cost_usd), 0.0))
                .where(SqlUserDailyCost.workspace_id == current_workspace_id())
                .where(SqlUserDailyCost.user_id == user_id)
                .where(SqlUserDailyCost.day_utc >= since_day_utc)
                .where(func.length(SqlUserDailyCost.day_utc) == 10)
            ).scalar_one()
            return float(total or 0.0)

    def list_daily_costs(self, user_id: str, since_day_utc: str) -> list[tuple[str, float]]:
        """
        List a user's per-day LLM spend for all days ``>= since_day_utc``.

        Filters to daily rows only (``LENGTH(day_utc) = 10``) to exclude
        period rollup rows (week/month/quarter/year) stored in the same table.
        """
        with self._session("list_daily_costs") as session:
            rows = session.execute(
                select(SqlUserDailyCost.day_utc, SqlUserDailyCost.cost_usd)
                .where(SqlUserDailyCost.workspace_id == current_workspace_id())
                .where(SqlUserDailyCost.user_id == user_id)
                .where(SqlUserDailyCost.day_utc >= since_day_utc)
                .where(func.length(SqlUserDailyCost.day_utc) == 10)
                .order_by(SqlUserDailyCost.day_utc.asc())
            ).all()
            return [(row.day_utc, float(row.cost_usd)) for row in rows]

    def get_daily_cost_state(self, user_id: str, day_utc: str) -> dict[str, float]:
        """
        Return a user's daily cost rollup state for one UTC day.

        Reads both fields the per-user daily cost-budget policy needs in
        a single point lookup: the accumulated spend and the highest
        soft checkpoint already approved that day.

        :param user_id: The user to read, e.g. ``"alice@example.com"``.
        :param day_utc: UTC day as ``"YYYY-MM-DD"``, e.g.
            ``"2026-06-05"``.
        :returns: ``{"cost_usd": <float>, "ask_approved_usd": <float>}``;
            both ``0.0`` when no row exists for ``(user_id, day_utc)``.
        """
        with self._session("get_daily_cost_state") as session:
            row = session.get(
                SqlUserDailyCost,
                (current_workspace_id(), user_id, day_utc),
            )
            if row is None:
                return {"cost_usd": 0.0, "ask_approved_usd": 0.0}
            return {
                "cost_usd": float(row.cost_usd),
                "ask_approved_usd": float(row.ask_approved_usd or 0.0),
            }

    def set_daily_ask_approved(self, user_id: str, day_utc: str, ask_approved_usd: float) -> None:
        """
        Record the highest approved soft checkpoint for a user+day.

        UPSERT that sets ``ask_approved_usd`` **without touching
        ``cost_usd``** (inserts a ``cost_usd = 0`` row when none exists
        yet, otherwise updates only the approval field). Called when a
        per-user daily cost-budget ASK is approved, so the same
        checkpoint won't re-prompt for that user again that day — even
        from a different session.

        :param user_id: The user the approval is for, e.g.
            ``"alice@example.com"``.
        :param day_utc: UTC day as ``"YYYY-MM-DD"``, e.g.
            ``"2026-06-05"``.
        :param ask_approved_usd: The crossed checkpoint value (USD) the
            user approved continuing past, e.g. ``0.05``.
        """
        now = now_epoch()

        def write(session: Session) -> None:
            require_active_account(session, user_id)
            dialect = session.bind.dialect.name if session.bind is not None else ""
            if dialect == "sqlite" or is_postgresql_family(dialect):
                # Typed as Any to sidestep the mypy variance between the
                # two dialect-specific ``Insert`` classes.
                stmt: Any
                if dialect == "sqlite":
                    from sqlalchemy.dialects.sqlite import insert as sqlite_insert

                    stmt = sqlite_insert(SqlUserDailyCost)
                else:
                    from sqlalchemy.dialects.postgresql import insert as pg_insert

                    stmt = pg_insert(SqlUserDailyCost)
                stmt = stmt.values(
                    user_id=user_id,
                    day_utc=day_utc,
                    cost_usd=0.0,
                    ask_approved_usd=ask_approved_usd,
                    updated_at=now,
                )
                # On conflict touch only the approval (+ stamp) — never
                # the accumulated cost.
                stmt = stmt.on_conflict_do_update(
                    index_elements=["workspace_id", "user_id", "day_utc"],
                    set_={
                        "ask_approved_usd": stmt.excluded.ask_approved_usd,
                        "updated_at": stmt.excluded.updated_at,
                    },
                )
                session.execute(stmt)
                return
            # Generic dialect fallback — SELECT-then-INSERT/UPDATE.
            existing = session.get(
                SqlUserDailyCost,
                (current_workspace_id(), user_id, day_utc),
            )
            if existing is None:
                session.add(
                    SqlUserDailyCost(
                        user_id=user_id,
                        day_utc=day_utc,
                        cost_usd=0.0,
                        ask_approved_usd=ask_approved_usd,
                        updated_at=now,
                    )
                )
            else:
                existing.ask_approved_usd = ask_approved_usd
                existing.updated_at = now

        run_write_transaction(
            self._session_immediate,
            "set_daily_ask_approved",
            write,
        )

    def list_daily_cost_states(
        self,
        user_id: str,
        since_day_utc: str,
    ) -> list[DailyCostState]:
        """
        Return daily cost states for a user from since_day_utc onward.

        Reads cost_usd, ask_approved_usd, and day_utc for each day
        >= since_day_utc. Used by period cost policies to aggregate
        daily records at read time.
        """
        with self._session("list_daily_cost_states") as session:
            rows = session.execute(
                select(SqlUserDailyCost)
                .where(SqlUserDailyCost.workspace_id == current_workspace_id())
                .where(SqlUserDailyCost.user_id == user_id)
                .where(SqlUserDailyCost.day_utc >= since_day_utc)
                .order_by(SqlUserDailyCost.day_utc.asc())
            ).scalars()
            return [
                {
                    "cost_usd": float(row.cost_usd),
                    "ask_approved_usd": float(row.ask_approved_usd or 0.0),
                    "day_utc": row.day_utc,
                    "user_id": row.user_id,
                }
                for row in rows
            ]

    def get_session_owner(self, conversation_id: str, *, owner_only: bool = False) -> str | None:
        """
        Return the highest-privilege non-public grantee of a session.

        By default, lower-level grants are a fallback when no owner grant exists,
        preserving cost attribution for shared sessions. Use ``owner_only=True``
        for ownership checks; sharing alone does not establish ownership.

        :param conversation_id: The session to look up, e.g. ``"conv_abc123"``.
        :param owner_only: Require an explicit owner-level grant.
        :returns: The grantee's user id, or ``None`` if no qualifying grant exists.
        """
        owner = self.get_session_owner_authority(conversation_id, owner_only=owner_only)
        return owner.user_id if owner is not None else None

    def get_session_owner_authority(
        self, conversation_id: str, *, owner_only: bool = False
    ) -> AccountAuthority | None:
        """Read the owner grant and registration together, including external identities."""
        from triune.server.auth import LEVEL_OWNER, RESERVED_USER_PUBLIC

        query = (
            select(SqlSessionPermission.user_id, SqlUser.account_generation)
            .outerjoin(
                SqlUser,
                and_(
                    SqlUser.workspace_id == SqlSessionPermission.workspace_id,
                    SqlUser.id == SqlSessionPermission.user_id,
                ),
            )
            .where(SqlSessionPermission.workspace_id == current_workspace_id())
            .where(SqlSessionPermission.conversation_id == conversation_id)
            .where(SqlSessionPermission.user_id != RESERVED_USER_PUBLIC)
            .where(SqlUser.deleted_at.is_(None))
            .order_by(SqlSessionPermission.level.desc())
            .limit(1)
        )
        if owner_only:
            query = query.where(SqlSessionPermission.level >= LEVEL_OWNER)
        with self._session("select_session_owner") as session:
            row = session.execute(query).one_or_none()
            if row is None:
                return None
            return AccountAuthority(row.user_id, row.account_generation, current_workspace_id())

    def _can_search_conversation(
        self,
        conversation_id: str,
        *,
        accessible_by: str | None,
        owned_by: str | None,
        shared_only: bool,
    ) -> bool:
        """Use normal parent, public and admin access for an explicit chat."""
        from triune.server.auth import LEVEL_OWNER, LEVEL_READ
        from triune.server.permissions import check_session_access
        from triune.stores.permission_store.sqlalchemy_store import SqlAlchemyPermissionStore

        permissions = SqlAlchemyPermissionStore(self.storage_location)
        if shared_only and accessible_by is None:
            raise ValueError("shared_only=True requires accessible_by to be set")
        if accessible_by is not None and not check_session_access(
            accessible_by, conversation_id, LEVEL_READ, permissions, self
        ):
            return False
        owner_user = owned_by if owned_by is not None else accessible_by
        if shared_only or owned_by is not None:
            is_owner = check_session_access(
                owner_user, conversation_id, LEVEL_OWNER, permissions, self
            )
            return not is_owner if shared_only else is_owner
        return True

    def search_messages(
        self,
        query: str,
        *,
        conversation_id: str | None = None,
        limit: int = 40,
        cursor: str | None = None,
        accessible_by: str | None = None,
        owned_by: str | None = None,
        shared_only: bool = False,
        include_archived: bool = False,
        archived_only: bool = False,
        message_filter: MessageFilter = "all",
        include_titles: bool = False,
    ) -> MessageSearchPage:
        """Search authorized messages and optional titles, newest first with stable ties.

        Filter decoded candidate pages to support compressed payloads.
        """
        if not 1 <= limit <= 100:
            raise ValueError("Message search limit must be between 1 and 100")
        if len(query) > MAX_SEARCH_QUERY or "\x00" in query:
            raise ValueError("Invalid message search query")
        if message_filter not in ("all", "final", "user"):
            raise ValueError("Invalid message search filter")
        fingerprint = search_fingerprint(
            {
                "query": query,
                "conversation_id": conversation_id,
                "accessible_by": accessible_by,
                "owned_by": owned_by,
                "generation": account_generation(accessible_by or owned_by or ""),
                "shared_only": shared_only,
                "include_archived": include_archived,
                "archived_only": archived_only,
                "message_filter": message_filter,
                "include_titles": include_titles,
                "workspace": current_workspace_id(),
                "server": str(self._conv_engine.url),
            }
        )
        anchor = decode_search_cursor(cursor, fingerprint) if cursor else None
        if not query:
            return MessageSearchPage(data=[], has_more=False, next_cursor=None)
        if conversation_id is not None and not self._can_search_conversation(
            conversation_id,
            accessible_by=accessible_by,
            owned_by=owned_by,
            shared_only=shared_only,
        ):
            return MessageSearchPage(data=[], has_more=False, next_cursor=None)
        matcher = literal_matcher(query)
        eligible = select(
            SqlConversation.id, SqlConversation.title, SqlConversation.created_at
        ).where(
            SqlConversation.workspace_id == current_workspace_id(),
            SqlConversation.agent_id.is_not(None),
        )
        if conversation_id is not None:
            eligible = eligible.where(SqlConversation.id == conversation_id)
        else:
            # Delegates inherit root access; branches remain independent roots.
            authorized_roots, _ = self._conversation_permission_scope(
                select(SqlConversation.id).where(
                    SqlConversation.workspace_id == current_workspace_id(),
                    SqlConversation.parent_conversation_id.is_(None),
                ),
                accessible_by=accessible_by,
                owned_by=owned_by,
                shared_only=shared_only,
            )
            eligible = eligible.where(SqlConversation.root_conversation_id.in_(authorized_roots))
        if archived_only:
            eligible = eligible.where(SqlConversation.archived.is_(True))
        elif not include_archived:
            eligible = eligible.where(SqlConversation.archived.is_(False))
        chats = eligible.cte("searchable_chats")

        def contains(column: Any) -> Any:
            if self._conv_engine.dialect.name == "sqlite":
                return func.triune_message_matches(column) == 1
            return column.ilike(_like_contains_pattern(query), escape=_LIKE_ESCAPE)

        messages = (
            select(
                SqlConversationItem.conversation_id,
                chats.c.title,
                SqlConversationItem.id.label("item_id"),
                SqlConversationItem.position,
                SqlConversationItem.created_at,
                SqlConversationItem.data,
                SqlConversationItem.created_by,
                literal("message").label("kind"),
            )
            .join(chats, chats.c.id == SqlConversationItem.conversation_id)
            .where(
                SqlConversationItem.workspace_id == current_workspace_id(),
                SqlConversationItem.type == encode_item_type("message"),
                SqlConversationItem.response_id.not_in(RETAINED_INPUT_RESPONSE_IDS),
                contains(SqlConversationItem.search_text),
            )
        )
        candidates = messages.subquery()
        if include_titles:
            title_ids = select(chats.c.id).where(contains(chats.c.title))
            ranked = _ranked_latest_message_items(title_ids)
            latest = select(ranked).where(ranked.c.row_num == 1).subquery()
            titles = (
                select(
                    chats.c.id.label("conversation_id"),
                    chats.c.title,
                    func.coalesce(latest.c.id, chats.c.id).label("item_id"),
                    func.coalesce(latest.c.position, 0).label("position"),
                    func.coalesce(latest.c.created_at, chats.c.created_at).label("created_at"),
                    latest.c.data,
                    latest.c.created_by,
                    literal("chat").label("kind"),
                )
                .outerjoin(latest, latest.c.conversation_id == chats.c.id)
                .where(contains(chats.c.title))
            )
            candidates = union_all(messages, titles).subquery()
        ordering = (
            candidates.c.created_at.desc(),
            candidates.c.conversation_id,
            candidates.c.position,
            candidates.c.item_id,
            candidates.c.kind,
        )
        batch_size = max(64, limit + 1) if message_filter != "all" else limit + 1
        hits: list[tuple[MessageSearchHit, Any]] = []
        with self._conv_session("search_session_messages") as session:
            if self._conv_engine.dialect.name == "sqlite":
                connection = cast(
                    sqlite3.Connection, session.connection().connection.driver_connection
                )
                search_scope = sqlite_message_search(
                    connection, matcher, _SEARCH_STATEMENT_TIMEOUT_MS
                )
            else:
                search_scope = nullcontext()
                if is_postgresql_family(self._conv_engine.dialect.name):
                    session.execute(
                        text(f"SET LOCAL statement_timeout = {int(_SEARCH_STATEMENT_TIMEOUT_MS)}")
                    )
            with search_scope:
                while len(hits) <= limit:
                    stmt = select(candidates).order_by(*ordering).limit(batch_size)
                    if anchor:
                        cid, position, item_id, created_at, kind = anchor
                        stmt = stmt.where(
                            or_(
                                candidates.c.created_at < created_at,
                                and_(
                                    candidates.c.created_at == created_at,
                                    tuple_(
                                        candidates.c.conversation_id,
                                        candidates.c.position,
                                        candidates.c.item_id,
                                        candidates.c.kind,
                                    )
                                    > (cid, position, item_id, kind),
                                ),
                            )
                        )
                    rows = session.execute(stmt).all()
                    populated = [row for row in rows if row.data is not None]
                    decoded = iter(self._decode_item_data_batch([row.data for row in populated]))
                    for row in rows:
                        message = json.loads(next(decoded)) if row.data is not None else None
                        if row.kind == "chat":
                            hit = build_chat_hit(
                                title=row.title,
                                matcher=matcher,
                                session_id=row.conversation_id,
                                item_id=row.item_id,
                                created_at=row.created_at,
                                message=message,
                                created_by=row.created_by,
                            )
                        else:
                            assert message is not None
                            if not matches_message_filter(message, message_filter):
                                continue
                            hit = build_message_hit(
                                source=message_search_source(message),
                                matcher=matcher,
                                session_id=row.conversation_id,
                                title=row.title,
                                item_id=row.item_id,
                                role=message["role"],
                                created_at=row.created_at,
                                **message_search_metadata(message, row.created_by),
                            )
                        if hit is not None:
                            hits.append((hit, row))
                            if len(hits) > limit:
                                break
                    if len(rows) < batch_size or len(hits) > limit:
                        break
                    last = rows[-1]
                    anchor = (
                        last.conversation_id,
                        last.position,
                        last.item_id,
                        last.created_at,
                        last.kind,
                    )
        has_more = len(hits) > limit
        hits = hits[:limit]
        next_cursor = None
        if has_more:
            last = hits[-1][1]
            next_cursor = encode_search_cursor(
                fingerprint,
                last.conversation_id,
                last.position,
                last.item_id,
                last.created_at,
                last.kind,
            )
        return MessageSearchPage(
            data=[hit for hit, _row in hits], has_more=has_more, next_cursor=next_cursor
        )

    def search(
        self,
        query: str,
        conversation_id: str | None = None,
        limit: int = 20,
    ) -> list[ConversationItem]:
        """
        Full-text search over conversation items.

        Uses the FTS virtual table to match items by
        ``search_text``, ranked by relevance.

        :param query: The FTS search query string,
            e.g. ``"deployment error"``.
        :param conversation_id: Optional conversation to scope
            the search to, e.g. ``"conv_abc123"``.
        :param limit: Maximum number of results to return.
        :returns: A list of matching :class:`ConversationItem`
            objects in relevance order.
        """
        with self._conv_session("search_conversations") as session:
            # Dialect-specific search: the SQLite family (SQLite + D1) has
            # FTS5 virtual tables (MATCH + rank); PostgreSQL doesn't. ILIKE on
            # the JSON data column is a functional fallback there. Proper
            # tsvector indexing is a future optimization (tracked in GAPS.md).
            use_fts = _supports_fts5(self._conv_engine.dialect.name)
            if use_fts:
                if conversation_id is not None:
                    stmt = text(
                        "SELECT item_id FROM conversation_items_fts "
                        "WHERE conversation_id = :cid "
                        "AND search_text MATCH :query "
                        "ORDER BY rank LIMIT :limit"
                    )
                else:
                    stmt = text(
                        "SELECT item_id FROM conversation_items_fts "
                        "WHERE search_text MATCH :query "
                        "ORDER BY rank LIMIT :limit"
                    )
            else:
                # Non-SQLite fallback: LIKE/ILIKE on the data column.
                # PostgreSQL: cast MEDIUMBLOB/JSONB to text and use ILIKE.
                # MySQL: CONVERT(data USING utf8mb4) + LIKE (case-insensitive
                #        by default with utf8mb4_unicode_ci collation).
                like_pattern = f"%{query}%"
                is_mysql = self._conv_engine.dialect.name == "mysql"
                if is_mysql:
                    data_expr = "CONVERT(ci.data USING utf8mb4)"
                    like_op = "LIKE"
                else:
                    data_expr = "ci.data::text"
                    like_op = "ILIKE"
                if conversation_id is not None:
                    stmt = text(
                        f"SELECT ci.id FROM conversation_items ci "
                        f"WHERE ci.workspace_id = :ws "
                        f"AND ci.conversation_id = :cid "
                        f"AND {data_expr} {like_op} :query "
                        f"ORDER BY ci.created_at DESC LIMIT :limit"
                    )
                else:
                    stmt = text(
                        f"SELECT ci.id FROM conversation_items ci "
                        f"WHERE ci.workspace_id = :ws "
                        f"AND {data_expr} {like_op} :query "
                        f"ORDER BY ci.created_at DESC LIMIT :limit"
                    )
                query = like_pattern
            params: dict[str, str | int | bytes] = {
                "query": query,
                "limit": limit,
                "ws": current_workspace_id(),
            }
            if conversation_id is not None:
                # Raw SQL bypasses Uuid16: the FTS mirror stores hex text, but
                # conversation_items.conversation_id is 16 raw bytes — bind the
                # form each branch actually compares against.
                params["cid"] = conversation_id if use_fts else uuid_to_bytes(conversation_id)
            item_ids = [
                item_id.hex() if isinstance(item_id, (bytes, memoryview)) else item_id
                for item_id in (row[0] for row in session.execute(stmt, params).fetchall())
            ]
            if not item_ids:
                return []
            rows = (
                session.execute(
                    select(SqlConversationItem).where(
                        SqlConversationItem.workspace_id == current_workspace_id(),
                        SqlConversationItem.id.in_(item_ids),
                    )
                )
                .scalars()
                .all()
            )
            # Preserve FTS rank order
            order = {iid: i for i, iid in enumerate(item_ids)}
            ordered = sorted(rows, key=lambda r: order[r.id])
            decoded = self._decode_item_data_batch([r.data for r in ordered])
            return [_to_item(r, d) for r, d in zip(ordered, decoded, strict=True)]

    def list_host_conversation_ids(
        self,
        host_id: str,
        *,
        after: str | None = None,
        limit: int = 32,
    ) -> list[str]:
        if not 1 <= limit <= 100:
            raise ValueError("limit must be between 1 and 100")
        query = select(SqlConversationMetadata.id).where(
            SqlConversationMetadata.workspace_id == current_workspace_id(),
            SqlConversationMetadata.host_id == host_id,
        )
        if after is not None:
            query = query.where(SqlConversationMetadata.id > after)
        with self._session("list_host_conversations") as session:
            return list(session.scalars(query.order_by(SqlConversationMetadata.id).limit(limit)))

    def list_host_startup_work_ids(
        self,
        host_id: str,
        *,
        after: str | None = None,
        limit: int = 100,
    ) -> tuple[list[str], str | None]:
        page = self.list_host_conversation_ids(host_id, after=after, limit=limit)
        if not page:
            return [], None
        # Correlated probes use the label primary key and the pending-input index.
        live_label = select(SqlConversationLabel.conversation_id).where(
            SqlConversationLabel.workspace_id == SqlConversation.workspace_id,
            SqlConversationLabel.conversation_id == SqlConversation.id,
            SqlConversationLabel.key == STARTUP_LABEL,
            SqlConversationLabel.value != "failed",
        )
        undelivered = select(SqlConversationItem.id).where(
            SqlConversationItem.workspace_id == SqlConversation.workspace_id,
            SqlConversationItem.conversation_id == SqlConversation.id,
            SqlConversationItem.response_id == PENDING_INPUT_RESPONSE_ID,
            SqlConversationItem.status != encode_item_status("failed"),
        )
        query = select(SqlConversation.id).where(
            SqlConversation.workspace_id == current_workspace_id(),
            SqlConversation.id.in_(page),
            SqlConversation.archived.is_(False),
            or_(live_label.exists(), undelivered.exists()),
        )
        with self._conv_session("list_host_startup_work") as session:
            ids = sorted(session.scalars(query))
        return ids, page[-1] if len(page) == limit else None

    def _startup_rows(
        self, conversation_id: str, response_id: str
    ) -> Select[tuple[SqlConversationItem]]:
        return select(SqlConversationItem).where(
            SqlConversationItem.workspace_id == current_workspace_id(),
            SqlConversationItem.conversation_id == conversation_id,
            SqlConversationItem.response_id == response_id,
        )

    def cancel_startup_inputs(
        self, conversation_id: str, *, reason: Literal["stop", "interrupt"]
    ) -> list[str]:
        def write(session: Session) -> list[str]:
            self._lock_conversation(session, conversation_id)
            rows = list(
                session.scalars(
                    self._startup_rows(conversation_id, PENDING_INPUT_RESPONSE_ID).where(
                        SqlConversationItem.status != encode_item_status("completed")
                    )
                )
            )
            label = session.get(
                SqlConversationLabel, (current_workspace_id(), conversation_id, STARTUP_LABEL)
            )
            last_peer_failure = session.scalar(
                self._retryable_peer_failures(session, conversation_id)
                .with_only_columns(SqlConversationItem.position)
                .order_by(SqlConversationItem.position.desc())
                .limit(1)
            )
            if (
                not rows
                and last_peer_failure is None
                and (label is None or label.value != "pending")
            ):
                return []
            cancelled_at = now_epoch()
            decoded = self._decode_item_data_batch([row.data for row in rows])
            for row, data_json in zip(rows, decoded, strict=True):
                item = _to_item(row, data_json)
                if not isinstance(item.data, (MessageData, SlashCommandData)):
                    raise ValueError("Unexpected startup input type")
                receipt = StartupInputReceipt(
                    state="delivery_unknown"
                    if item.status == "incomplete"
                    else "cancelled_before_sending",
                    reason=reason,
                    cancelled_at=cancelled_at,
                )
                options = (item.data.startup_options or StartupInputOptions()).model_copy(
                    update={"receipt": receipt}
                )
                row.data = self._encode_item_data(
                    item.data.model_copy(update={"startup_options": options}).model_dump_json()
                )
                row.response_id = RETAINED_STARTUP_RESPONSE_ID
            updates = {STARTUP_LABEL: "cancelled"}
            if last_peer_failure is not None:
                # Stop fences earlier failures without rewriting their receipts.
                updates[PEER_FAILURE_STOP_POSITION_LABEL] = str(last_peer_failure)
            if rows:
                updates[STARTUP_INPUTS_RETAINED_LABEL] = "true"
            _upsert_labels(session, conversation_id, updates, cancelled_at)
            return [row.id for row in rows]

        return run_write_transaction(self._conv_session_immediate, "cancel_startup_inputs", write)

    def list_startup_receipts(
        self,
        conversation_id: str,
        *,
        before: int | None,
        limit: int,
        include_peer_failures: bool = False,
    ) -> list[ConversationItem]:
        response_ids = (
            RETAINED_INPUT_RESPONSE_IDS
            if include_peer_failures
            else (RETAINED_STARTUP_RESPONSE_ID,)
        )
        rows = []
        with self._conv_session("list_startup_receipts") as session:
            for response_id in response_ids:
                query = self._startup_rows(conversation_id, response_id)
                if before is not None:
                    query = query.where(SqlConversationItem.position < before)
                rows.extend(
                    session.scalars(
                        query.order_by(SqlConversationItem.position.desc()).limit(limit)
                    )
                )
        rows = sorted(rows, key=lambda row: row.position, reverse=True)[:limit]
        return [
            _to_item(row, data)
            for row, data in zip(
                rows, self._decode_item_data_batch([row.data for row in rows]), strict=True
            )
        ]

    def list_pending_inputs_page(
        self,
        conversation_id: str,
        *,
        after: int | None = None,
        limit: int = MAX_PENDING_INPUTS,
    ) -> tuple[list[ConversationItem], int | None]:
        # The cursor is the last returned position. The response-id index bounds
        # the read to the conversation's pending rows (append caps them at
        # MAX_PENDING_INPUTS), so ordering them by position stays small.
        query = self._startup_rows(conversation_id, PENDING_INPUT_RESPONSE_ID)
        if after is not None:
            query = query.where(SqlConversationItem.position > after)
        with self._conv_session("list_pending_inputs") as session:
            rows = list(
                session.scalars(
                    query.order_by(SqlConversationItem.position, SqlConversationItem.id).limit(
                        limit + 1
                    )
                )
            )
        more = len(rows) > limit
        rows = rows[:limit]
        decoded = self._decode_item_data_batch([row.data for row in rows])
        items = [_to_item(row, data) for row, data in zip(rows, decoded, strict=True)]
        return items, rows[-1].position if more else None

    def transition_pending_input(
        self,
        conversation_id: str,
        item_id: str,
        *,
        expected: str,
        status: str | None,
    ) -> bool:
        changeable = {PENDING_INPUT_RESPONSE_ID}
        if status is None and expected != "failed":
            # Stop retains what it cannot settle itself.
            changeable.add(RETAINED_STARTUP_RESPONSE_ID)
        item = self.get_item(conversation_id, item_id)
        if item is None or item.response_id not in changeable:
            return False
        retained_data = None
        if status == "failed" and _is_peer_message(item.data):
            options = item.data.startup_options or StartupInputOptions()
            options = options.model_copy(update={"peer_failed_at": now_epoch()})
            data = item.data.model_copy(update={"startup_options": options})
            retained_data = self._encode_item_data(data.model_dump_json())

        def write(session: Session) -> bool:
            self._lock_conversation(session, conversation_id)
            row = session.get(
                SqlConversationItem,
                (
                    current_workspace_id(),
                    conversation_id,
                    item_id,
                    item.created_at,
                ),
            )
            if (
                row is None
                or row.response_id not in changeable
                or row.status != encode_item_status(expected)
            ):
                return False
            if status is None:
                session.delete(row)
            else:
                row.status = encode_item_status(status)
                if retained_data is not None:
                    row.response_id = RETAINED_PEER_FAILURE_RESPONSE_ID
                    row.data = retained_data
                    _upsert_labels(
                        session,
                        conversation_id,
                        {PEER_FAILURES_RETAINED_LABEL: "true"},
                        now_epoch(),
                    )
            return True

        changed = run_write_transaction(
            self._conv_session_immediate, "transition_pending_input", write
        )
        if changed:
            self._invalidate_items(conversation_id, reset=True)
        return changed

    def move_items_to_end(self, conversation_id: str, item_ids: Collection[str]) -> None:
        def write(session: Session) -> bool:
            self._lock_conversation(session, conversation_id)
            workspace_id = current_workspace_id()
            conversation = session.get_one(SqlConversation, (workspace_id, conversation_id))
            rows = session.scalars(
                select(SqlConversationItem)
                .where(
                    SqlConversationItem.workspace_id == workspace_id,
                    SqlConversationItem.conversation_id == conversation_id,
                    SqlConversationItem.id.in_(item_ids),
                )
                .order_by(SqlConversationItem.position)
            ).all()
            for row in rows:
                assert conversation.next_position is not None
                row.position = conversation.next_position
                conversation.next_position += 1
            return bool(rows)

        if run_write_transaction(self._conv_session_immediate, "move_items_to_end", write):
            self._invalidate_items(conversation_id, reset=True)

    def retry_failed_startup_inputs(self, conversation_id: str) -> bool:
        failed = encode_item_status("failed")
        queued = encode_item_status("in_progress")

        def write(session: Session) -> bool:
            self._lock_conversation(session, conversation_id)
            label = session.get(
                SqlConversationLabel, (current_workspace_id(), conversation_id, STARTUP_LABEL)
            )
            if label is not None and label.value == "cancelled":
                return False
            failed_rows = list(
                session.scalars(
                    self._startup_rows(conversation_id, PENDING_INPUT_RESPONSE_ID).where(
                        SqlConversationItem.status == failed
                    )
                )
            )
            data = self._decode_item_data_batch([row.data for row in failed_rows])
            changed = False
            for row, payload in zip(failed_rows, data, strict=True):
                if not _is_peer_message(_to_item(row, payload).data):
                    row.status = queued
                    changed = True
            if changed and label is None:
                _upsert_labels(session, conversation_id, {STARTUP_LABEL: "ready"}, now_epoch())
            return changed

        changed = run_write_transaction(
            self._conv_session_immediate, "retry_failed_startup_inputs", write
        )
        if changed:
            self._invalidate_items(conversation_id, reset=True)
        return changed

    def retry_failed_peer_input(self, conversation_id: str, item_id: str) -> bool:
        failed = encode_item_status("failed")

        def write(session: Session) -> bool:
            self._lock_conversation(session, conversation_id)
            label = session.get(
                SqlConversationLabel, (current_workspace_id(), conversation_id, STARTUP_LABEL)
            )
            if label is not None and label.value == "cancelled":
                return False
            pending = self._startup_rows(conversation_id, PENDING_INPUT_RESPONSE_ID)
            row = session.scalar(
                self._retryable_peer_failures(session, conversation_id).where(
                    SqlConversationItem.id == item_id, SqlConversationItem.status == failed
                )
            )
            retained = row is not None
            if row is None:
                row = session.scalar(
                    pending.where(
                        SqlConversationItem.id == item_id, SqlConversationItem.status == failed
                    )
                )
                if row is None:
                    return False
                [payload] = self._decode_item_data_batch([row.data])
                if not _is_peer_message(_to_item(row, payload).data):
                    return False
            statuses = list(session.scalars(pending.with_only_columns(SqlConversationItem.status)))
            if sum(status != failed for status in statuses) >= MAX_ACTIVE_PEER_INPUTS or (
                retained and len(statuses) >= MAX_PENDING_INPUTS
            ):
                return False
            row.response_id = PENDING_INPUT_RESPONSE_ID
            row.status = encode_item_status("in_progress")
            if label is None:
                _upsert_labels(session, conversation_id, {STARTUP_LABEL: "ready"}, now_epoch())
            return True

        changed = run_write_transaction(
            self._conv_session_immediate, "retry_failed_peer_input", write
        )
        if changed:
            self._invalidate_items(conversation_id, reset=True)
        return changed

    def _retryable_peer_failures(
        self, session: Session, conversation_id: str
    ) -> Select[tuple[SqlConversationItem]]:
        label = session.get(
            SqlConversationLabel,
            (current_workspace_id(), conversation_id, PEER_FAILURE_STOP_POSITION_LABEL),
        )
        return self._startup_rows(conversation_id, RETAINED_PEER_FAILURE_RESPONSE_ID).where(
            SqlConversationItem.position > (int(label.value) if label else -1)
        )

    def _retain_legacy_peer_failures(self, session: Session, conversation_id: str) -> int:
        rows = list(
            session.scalars(
                self._startup_rows(conversation_id, PENDING_INPUT_RESPONSE_ID).where(
                    SqlConversationItem.status == encode_item_status("failed")
                )
            )
        )
        retained = 0
        decoded = self._decode_item_data_batch([row.data for row in rows])
        for row, payload in zip(rows, decoded, strict=True):
            if _is_peer_message(_to_item(row, payload).data):
                row.response_id = RETAINED_PEER_FAILURE_RESPONSE_ID
                retained += 1
        if retained:
            _upsert_labels(
                session, conversation_id, {PEER_FAILURES_RETAINED_LABEL: "true"}, now_epoch()
            )
        return retained

    def get_item(self, conversation_id: str, item_id: str) -> ConversationItem | None:
        """
        Fetch one persisted item by id, or ``None`` when absent.

        A point lookup on the ``(workspace_id, conversation_id, id)`` primary key.

        :param conversation_id: The conversation to look in, e.g. ``"conv_abc123"``.
        :param item_id: The item id, e.g. a source-derived ``stable_id``.
        :returns: The item, or ``None``.
        """
        with self._conv_session("get_item") as session:
            row = session.execute(
                select(*_ITEM_COLUMNS).where(
                    SqlConversationItem.workspace_id == current_workspace_id(),
                    SqlConversationItem.conversation_id == conversation_id,
                    SqlConversationItem.id == item_id,
                )
            ).one_or_none()
            if row is None:
                return None
            [data] = self._decode_item_data_batch([row.data])
            return _to_item(row, data)

    def confirm_framework_input(
        self,
        conversation_id: str,
        item_id: str,
        response_id: str,
        *,
        receipt: str = "transcript",
    ) -> ConversationItem | None:
        if receipt not in {"transcript", "model_consumed"}:
            raise ValueError("Invalid framework receipt")

        def write(session: Session) -> ConversationItem | None:
            self._lock_conversation(session, conversation_id)
            row = session.execute(
                select(SqlConversationItem).where(
                    SqlConversationItem.workspace_id == current_workspace_id(),
                    SqlConversationItem.conversation_id == conversation_id,
                    SqlConversationItem.id == item_id,
                )
            ).scalar_one_or_none()
            if row is None:
                return None
            [decoded] = self._decode_item_data_batch([row.data])
            item = _to_item(row, decoded)
            origin = item.data.communication if isinstance(item.data, MessageData) else None
            if origin is None or origin.kind != "system" or origin.message_id != item_id:
                raise ValueError("Framework receipt requires a registered system input")
            if origin.delivery_state == "confirmed" and origin.receipt == receipt:
                return None
            if origin.task_id == "native_child_completion":
                from triune.server.subagent_activity import codex_failure_receipt

                failure_receipts = [
                    codex_failure_receipt(ref.child_id, ref.thread_id, ref.turn_id, item_id)
                    for ref in origin.child_results or ()
                    if ref.outcome == "failed"
                ]
                if failure_receipts:
                    _, append = self._prepare_append(conversation_id, failure_receipts)
                    append(session)
            updated = item.data.model_copy(
                update={
                    "communication": origin.model_copy(
                        update={"delivery_state": "confirmed", "receipt": receipt}
                    ),
                    "user_authored": False,
                }
            )
            row.data = self._encode_item_data(updated.model_dump_json())
            row.response_id = response_id
            row.status = encode_item_status("completed")
            row.created_by = None
            return item.model_copy(
                update={
                    "data": updated,
                    "response_id": response_id,
                    "status": "completed",
                    "created_by": None,
                }
            )

        item = run_write_transaction(
            self._conv_session_immediate, "confirm_framework_input", write
        )
        if item is not None:
            self._invalidate_items(conversation_id, reset=True)
        return item

    def enrich_resource_event(
        self, conversation_id: str, item_id: str, data: dict[str, Any]
    ) -> ConversationItem | None:
        def write(session: Session) -> ConversationItem | None:
            self._lock_conversation(session, conversation_id)
            row = session.execute(
                select(SqlConversationItem).where(
                    SqlConversationItem.workspace_id == current_workspace_id(),
                    SqlConversationItem.conversation_id == conversation_id,
                    SqlConversationItem.id == item_id,
                )
            ).scalar_one_or_none()
            if row is None:
                return None
            [decoded] = self._decode_item_data_batch([row.data])
            item = _to_item(row, decoded)
            if not isinstance(item.data, ResourceEventData) or not isinstance(
                item.data.resource, dict
            ):
                return None
            resource = dict(item.data.resource)
            if resource.get("dispatch_id") != data.get("dispatch_id"):
                return None
            if (
                data.get("agent_name_source") == "native"
                and resource.get("agent_name_source") != "native"
            ):
                resource["agent_name"] = data.get("agent_name", resource.get("agent_name"))
                resource["agent_name_source"] = "native"
            if data.get("task_summary") and not resource.get("task_summary"):
                resource["title"] = data["task_summary"]
            from triune.entities.report_finality import REPORT_FIELDS, replace_report_snapshot

            resource = replace_report_snapshot(resource, data)
            for key, value in data.items():
                if key in REPORT_FIELDS:
                    continue
                previous = resource.get(key)
                if key == "task_input_position":
                    if (
                        previous is None
                        and isinstance(value, int)
                        and not isinstance(value, bool)
                        and value >= 0
                    ):
                        resource[key] = value
                    continue
                if not value:
                    continue
                if not previous or (
                    key == "task_input"
                    and isinstance(value, str)
                    and isinstance(previous, str)
                    and len(value) > len(previous)
                ):
                    resource[key] = value
            if resource == item.data.resource:
                return None
            updated = item.data.model_copy(update={"resource": resource})
            row.data = self._encode_item_data(updated.model_dump_json())
            return item.model_copy(update={"data": updated})

        item = run_write_transaction(self._conv_session_immediate, "enrich_resource_event", write)
        if item is not None:
            self._invalidate_items(conversation_id, reset=True, item_id=item_id)
        return item

    def list_items(
        self,
        conversation_id: str,
        limit: int = 100,
        after: str | None = None,
        before: str | None = None,
        order: str = "asc",
        type: str | None = None,
        *,
        after_position: int | None = None,
        through_position: int | None = None,
        response_id: str | None = None,
    ) -> PagedList[ConversationItem]:
        """
        List items in a conversation with cursor-based pagination.

        :param conversation_id: Unique conversation identifier,
            e.g. ``"conv_abc123"``.
        :param limit: Maximum number of items to return.
        :param after: Cursor item ID; return items appearing
            after this item in sort order,
            e.g. ``"msg_xyz789"``.
        :param before: Cursor item ID; return items appearing
            before this item in sort order.
        :param order: Sort direction on position,
            ``"asc"`` or ``"desc"``.
        :param type: Optional item type filter. When provided, only items
            with this type are returned, e.g. ``"compaction"``. ``None``
            means return all types.
        :returns: A :class:`PagedList` of
            :class:`ConversationItem` objects.
        """
        with self._conv_session("list_items") as session:
            is_asc = order == "asc"
            sort_fn = asc if is_asc else desc
            stmt = select(*_ITEM_COLUMNS).where(
                SqlConversationItem.workspace_id == current_workspace_id(),
                SqlConversationItem.conversation_id == conversation_id,
                SqlConversationItem.response_id.not_in(NON_TRANSCRIPT_RESPONSE_IDS),
            )
            if response_id is not None:
                stmt = stmt.where(SqlConversationItem.response_id == response_id)
            if after_position is not None:
                stmt = stmt.where(SqlConversationItem.position > after_position)
            if through_position is not None:
                stmt = stmt.where(SqlConversationItem.position <= through_position)
            if type is not None:
                stmt = stmt.where(SqlConversationItem.type == encode_item_type(type))
            if after:
                after_pos = self._resolve_item_cursor_position(session, conversation_id, after)
                # "after" = further in sort direction
                stmt = stmt.where(
                    SqlConversationItem.position > after_pos
                    if is_asc
                    else SqlConversationItem.position < after_pos
                )
            if before:
                before_pos = self._resolve_item_cursor_position(session, conversation_id, before)
                # "before" = opposite of sort direction
                stmt = stmt.where(
                    SqlConversationItem.position < before_pos
                    if is_asc
                    else SqlConversationItem.position > before_pos
                )
            # Never ask the backend for more than the per-statement row cap:
            # deployed managed Postgres failed one oversized read of a large
            # conversation while serving the same rows fine in smaller
            # statements. Chunks stitch on position (unique per conversation
            # via the append counter); pages at or under the cap remain the
            # single statement they always were.
            stmt = stmt.order_by(sort_fn(SqlConversationItem.position))
            target = limit + 1  # one sentinel row decides has_more
            rows: list[Row[Any]] = []
            last_position: int | None = None
            while len(rows) < target:
                chunk_stmt = stmt
                if last_position is not None:
                    chunk_stmt = chunk_stmt.where(
                        SqlConversationItem.position > last_position
                        if is_asc
                        else SqlConversationItem.position < last_position
                    )
                chunk_size = min(target - len(rows), _LIST_ITEMS_MAX_ROWS_PER_STATEMENT)
                chunk = session.execute(chunk_stmt.limit(chunk_size)).all()
                rows.extend(chunk)
                if len(chunk) < chunk_size:
                    break
                last_position = chunk[-1].position
            has_more = len(rows) > limit
            if has_more:
                rows = rows[:limit]
            decoded = self._decode_item_data_batch([r.data for r in rows])
            items = [_to_item(r, d) for r, d in zip(rows, decoded, strict=True)]
            return PagedList(
                data=items,
                first_id=items[0].id if items else None,
                last_id=items[-1].id if items else None,
                has_more=has_more,
            )

    def legacy_peer_failure_receipts(
        self, keys: list[tuple[str, str]]
    ) -> dict[tuple[str, str], ConversationItem]:
        """Probe receipt keys in batches without scanning a child's item history."""
        result: dict[tuple[str, str], ConversationItem | None] = {}
        workspace = current_workspace_id()
        item = SqlConversationItem
        parent = aliased(SqlConversation)
        persisted_parent = (
            select(parent.id)
            .select_from(SqlConversation)
            .join(
                parent,
                and_(
                    parent.workspace_id == SqlConversation.workspace_id,
                    parent.id == SqlConversation.parent_conversation_id,
                ),
            )
            .where(
                SqlConversation.workspace_id == item.workspace_id,
                SqlConversation.id == item.conversation_id,
                SqlConversation.parent_conversation_id != SqlConversation.id,
            )
            .exists()
        )
        keys = list(dict.fromkeys(keys))
        with self._conv_session("legacy_peer_failure_receipts") as session:
            for start in range(0, len(keys), 64):
                by_child: dict[str, list[str]] = {}
                for child_id, input_id in keys[start : start + 64]:
                    by_child.setdefault(child_id, []).append(input_id)
                queries = [
                    select(item).where(
                        item.workspace_id == workspace,
                        item.conversation_id == child_id,
                        item.id.in_(input_ids),
                        persisted_parent,
                    )
                    for child_id, input_ids in by_child.items()
                ]
                query = (
                    queries[0]
                    if len(queries) == 1
                    else select(item).from_statement(union_all(*queries))
                )
                rows = list(session.scalars(query))
                payloads = self._decode_item_data_batch([row.data for row in rows])
                for row, payload in zip(rows, payloads, strict=True):
                    key = (row.conversation_id, row.id)
                    if key in result:
                        # The persistence contract gives this key one row.
                        result[key] = None
                    else:
                        result[key] = None
                        with suppress(ValueError):
                            result[key] = _to_item(row, payload)
        return {key: receipt for key, receipt in result.items() if receipt is not None}

    def latest_transcript_items(
        self, conversation_ids: list[str], *, before_positions: Mapping[str, int] | None = None
    ) -> dict[str, ConversationItem | None]:
        result: dict[str, ConversationItem | None] = dict.fromkeys(conversation_ids)
        if not result:
            return result
        workspace = current_workspace_id()
        conversation = SqlConversation
        item = SqlConversationItem
        tail = aliased(item)
        # Correlated index probes stop at the newest transcript position, even
        # when a visible session has a long history.
        tail_query = select(tail.position).where(
            tail.workspace_id == workspace,
            tail.conversation_id == conversation.id,
            tail.response_id.not_in(NON_TRANSCRIPT_RESPONSE_IDS),
        )
        if before_positions:
            upper_bound = case(
                {uuid_to_bytes(cid): position for cid, position in before_positions.items()},
                value=conversation.id,
            )
            tail_query = tail_query.where(tail.position < upper_bound)
        position = (
            tail_query.order_by(tail.position.desc())
            .limit(1)
            .correlate(conversation)
            .scalar_subquery()
        )
        with self._conv_session("latest_transcript_items") as session:
            rows = session.execute(
                select(*_ITEM_COLUMNS, item.conversation_id)
                .select_from(conversation)
                .join(
                    item,
                    and_(
                        item.workspace_id == workspace,
                        item.conversation_id == conversation.id,
                        item.position == position,
                    ),
                )
                .where(conversation.workspace_id == workspace, conversation.id.in_(result))
            ).all()
            decoded = self._decode_item_data_batch([row.data for row in rows])
            for row, data in zip(rows, decoded, strict=True):
                result[row.conversation_id] = _to_item(row, data)
        return result

    @staticmethod
    def _invalidate_items(
        conversation_id: str, *, reset: bool, item_id: str | None = None
    ) -> None:
        from triune.runtime.session_stream import mark_items_changed

        mark_items_changed(conversation_id, reset=reset, item_id=item_id)

    def item_checkpoint(
        self,
        conversation_id: str,
        *,
        through_position: int | None = None,
        after_position: int | None = None,
    ) -> dict[str, Any]:
        """Return committed count and tail identity in one body-free statement."""
        criteria = [
            SqlConversationItem.workspace_id == current_workspace_id(),
            SqlConversationItem.conversation_id == conversation_id,
            SqlConversationItem.response_id.not_in(NON_TRANSCRIPT_RESPONSE_IDS),
        ]
        if through_position is not None:
            criteria.append(SqlConversationItem.position <= through_position)
        older_criteria = list(criteria)
        if after_position is not None:
            criteria.append(SqlConversationItem.position > after_position)
        tail_id = (
            select(SqlConversationItem.id)
            .where(*criteria)
            .order_by(SqlConversationItem.position.desc())
            .limit(1)
            .scalar_subquery()
        )
        columns: list[ColumnElement[Any]] = [
            func.count(SqlConversationItem.id),
            func.coalesce(func.max(SqlConversationItem.position), -1),
            tail_id,
        ]
        if after_position is not None:
            columns.extend(
                [
                    select(SqlConversationItem.id)
                    .where(*criteria)
                    .order_by(SqlConversationItem.position.asc())
                    .limit(1)
                    .scalar_subquery(),
                    select(SqlConversationItem.id)
                    .where(*older_criteria, SqlConversationItem.position <= after_position)
                    .exists(),
                ]
            )
        with self._conv_session("item_checkpoint") as session:
            result = session.execute(select(*columns).where(*criteria)).one()
        checkpoint = {
            "last_position": result[1],
            "item_count": result[0],
            "last_item_id": result[2],
        }
        if after_position is not None:
            checkpoint.update(first_item_id=result[3], has_older_items=result[4])
        return checkpoint

    @staticmethod
    def _resolve_item_cursor_position(
        session: Session,
        conversation_id: str,
        cursor_id: str,
    ) -> int:
        """
        Resolve an item cursor id to its ``position`` at read time.

        Scoped to ``conversation_id`` so the lookup lands on the
        ``(workspace_id, conversation_id, id)`` primary key as a point
        lookup, and so another conversation's cursor id can never supply a
        cutoff position. Resolving eagerly (instead of a correlated scalar
        subquery, which yields NULL for a missing row) makes an
        unresolvable cursor distinguishable from a completed enumeration
        rather than silently truncating it.

        :param session: Open conversation-DB session.
        :param conversation_id: The conversation being listed.
        :param cursor_id: The ``after``/``before`` item id.
        :returns: The cursor item's position.
        :raises StaleCursorError: If no such item exists in this
            conversation — deleted between two page fetches, or a cursor
            id from another conversation.
        """
        # The primary-key timestamp prevents SQLite from preferring a covering
        # position index that must scan the conversation to find this ID.
        position = session.execute(
            select(SqlConversationItem.position, SqlConversationItem.created_at).where(
                SqlConversationItem.workspace_id == current_workspace_id(),
                SqlConversationItem.conversation_id == conversation_id,
                SqlConversationItem.id == cursor_id,
            )
        ).scalar_one_or_none()
        if position is None:
            raise StaleCursorError(cursor_id)
        return position

    def list_latest_message_items_for_conversations(
        self,
        conversation_ids: list[str],
        per_conversation_limit: int = 10,
    ) -> dict[str, list[ConversationItem]]:
        """
        Return newest message items for multiple conversations.

        Uses ``row_number() over (partition by conversation_id order by
        position desc)`` so the database returns at most
        ``per_conversation_limit`` message rows per conversation. This keeps
        child-session summary rendering to one query instead of an N+1
        ``list_items`` fan-out.

        :param conversation_ids: Conversation ids to fetch messages for,
            e.g. ``["conv_child1", "conv_child2"]``.
        :param per_conversation_limit: Maximum number of message items per
            conversation, e.g. ``10``.
        :returns: Mapping from every unique input id to its newest message
            items in descending position order.
        """
        unique_ids = list(dict.fromkeys(conversation_ids))
        result: dict[str, list[ConversationItem]] = {cid: [] for cid in unique_ids}
        if not unique_ids or per_conversation_limit <= 0:
            return result

        with self._conv_session("list_latest_message_items_for_conversations") as session:
            ranked = _ranked_latest_message_items(unique_ids)
            rows = session.execute(
                select(ranked)
                .where(ranked.c.row_num <= per_conversation_limit)
                .order_by(ranked.c.conversation_id, ranked.c.position.desc())
            ).all()
            decoded = self._decode_item_data_batch([row.data for row in rows])
            for row, data_json in zip(rows, decoded, strict=True):
                result[row.conversation_id].append(_to_item(row, data_json))
        return result

    def _encode_item_data(self, data_json: str) -> str:
        """
        Transform an item's serialized ``data`` JSON on its way into the
        ``conversation_items.data`` column. Inverse of
        :meth:`_decode_item_data_batch`.

        The default is identity — the column stays plaintext ``Text`` and the
        JSON is returned unchanged. A subclass may override to compress or
        encrypt the payload, provided it applies the matching inverse in
        :meth:`_decode_item_data_batch` (and maps the column to a binary type if
        the transform yields non-text bytes).
        """
        return data_json

    def _encode_item_data_batch(self, data_jsons: list[str]) -> list[str]:
        """
        Encode a whole page of item ``data`` JSONs on write, the write-side
        mirror of :meth:`_decode_item_data_batch`. Returns one encoded value per
        input, in order.

        The default fans out to per-item :meth:`_encode_item_data`, so a store
        that overrides only the per-item hook is unaffected. A subclass whose
        encode carries a per-call cost (e.g. one encrypt RPC) should override
        *this* method to transform every item in a single call instead of one
        per item — :meth:`append` invokes it once for the whole batch.
        """
        return [self._encode_item_data(data_json) for data_json in data_jsons]

    def _decode_item_data_batch(self, stored: list[str]) -> list[str]:
        """
        Inverse of :meth:`_encode_item_data` for a whole page of rows, applied
        when reading. Returns one decoded ``data`` JSON per input, in order.

        The default returns the values unchanged (the column is plaintext). A
        subclass that encoded the column on write reverses it here; overriding
        the *batch* — rather than a per-row hook — lets it decode the page in a
        single pass (e.g. one bulk decrypt call) instead of once per row.
        """
        return stored

    def _item_search_text(self, item: NewConversationItem) -> str | None:
        """
        Plain-text extraction of *item* persisted in ``search_text`` and indexed
        for full-text search by :meth:`append`.

        The default extracts the searchable text as before. A subclass whose
        schema omits ``search_text`` (e.g. because ``data`` is stored opaquely
        and cannot be searched in SQL) returns ``None`` to skip persisting the
        column and its FTS row entirely.
        """
        return strip_nul_bytes(extract_search_text(item))

    def append(
        self,
        conversation_id: str,
        items: list[NewConversationItem],
    ) -> list[ConversationItem]:
        """
        Append items to a conversation.

        Assigns a globally unique ID, timestamp, and incrementing
        position to each item. Also inserts FTS records for
        searchability.

        :param conversation_id: Unique conversation identifier,
            e.g. ``"conv_abc123"``.
        :param items: List of :class:`NewConversationItem` objects
            to persist.
        :returns: The persisted :class:`ConversationItem` list
            with store-assigned IDs and timestamps.
        """
        _, append_items = self._prepare_append(conversation_id, items)

        def write(session: Session) -> list[ConversationItem]:
            self._lock_conversation(session, conversation_id)
            return append_items(session)

        persisted = run_write_transaction(
            self._conv_session_immediate, "append_conversation_items", write
        )
        if any(not item.deduplicated for item in persisted):
            self._invalidate_items(
                conversation_id, reset=any(item.replaces_pending_id is not None for item in items)
            )
        return persisted

    def admit_native_child_completion(
        self,
        parent_id: str,
        marker: NewConversationItem,
        wake: NewConversationItem,
        *,
        active: bool,
        parent_response_id: str | None,
        waited: bool,
    ) -> None:
        _, record = self._prepare_append(parent_id, [marker])
        _, enqueue = self._prepare_append(parent_id, [wake])
        wake_label = "triune.codex_native.child_completion_wake"

        def write(session: Session) -> bool:
            self._lock_conversation(session, parent_id)
            [saved] = record(session)
            if saved.deduplicated:
                if saved.data != marker.data:
                    raise TriuneError(
                        "Child completion identity conflict", code=ErrorCode.CONFLICT
                    )
                return False
            workspace = current_workspace_id()
            prior = session.get(SqlConversationLabel, (workspace, parent_id, wake_label))
            if active:
                # Codex already surfaces results to a user-initiated turn or an explicit wait.
                # A wake turn received only the children present in its claimed input.
                if waited or prior is None or parent_response_id is None:
                    return True
                rows = list(
                    session.scalars(
                        self._startup_rows(parent_id, parent_response_id)
                        .where(SqlConversationItem.type == encode_item_type("message"))
                        .order_by(SqlConversationItem.position)
                    )
                )
                inputs: list[MessageData] = []
                decoded_rows = self._decode_item_data_batch([row.data for row in rows])
                for row, decoded in zip(rows, decoded_rows, strict=True):
                    data = _to_item(row, decoded).data
                    if isinstance(data, MessageData) and data.role == "user":
                        inputs.append(data)
                if not inputs:
                    # The child can beat the parent's native echo. Roll back the marker
                    # so the adapter's durable outbox can retry the same decision.
                    raise TriuneError(
                        "Waiting for the parent turn input receipt",
                        code=ErrorCode.RUNNER_UNAVAILABLE,
                    )
                if any(
                    input_data.communication is None
                    or input_data.communication.kind != "system"
                    or input_data.communication.task_id != "native_child_completion"
                    for input_data in inputs
                ):
                    return True
            previous = (
                session.scalar(
                    self._startup_rows(parent_id, PENDING_INPUT_RESPONSE_ID).where(
                        SqlConversationItem.id == prior.value,
                        SqlConversationItem.status == encode_item_status("in_progress"),
                    )
                )
                if prior is not None
                else None
            )
            combined = None
            combined_origin = None
            if previous is not None:
                [decoded] = self._decode_item_data_batch([previous.data])
                previous_input = _to_item(previous, decoded)
                origin = (
                    previous_input.data.communication
                    if isinstance(previous_input.data, MessageData)
                    else None
                )
                if (
                    origin is not None
                    and origin.kind == "system"
                    and origin.task_id == "native_child_completion"
                    and origin.message_id == previous_input.id
                    and origin.destination_conversation_id == parent_id
                    and previous_input.created_by is None
                    and isinstance(previous_input.data, MessageData)
                    and isinstance(wake.data, MessageData)
                    and wake.data.communication is not None
                    and origin.child_results is not None
                    and len(origin.child_results) == len(previous_input.data.content)
                    and wake.data.communication.child_results is not None
                    and len(previous_input.data.content) < 64
                ):
                    # Supersede only an unclaimed occurrence. A worker holding the old
                    # payload must lose its input-id CAS before it can submit.
                    combined = [*previous_input.data.content, *wake.data.content]
                    combined_origin = wake.data.communication.model_copy(
                        update={
                            "child_results": [
                                *origin.child_results,
                                *wake.data.communication.child_results,
                            ],
                        }
                    )
                    session.delete(previous)
            [queued] = enqueue(session)
            if queued.deduplicated:
                raise TriuneError("Child wake identity conflict", code=ErrorCode.CONFLICT)
            if combined is not None:
                row = session.scalar(
                    self._startup_rows(parent_id, PENDING_INPUT_RESPONSE_ID).where(
                        SqlConversationItem.id == queued.id
                    )
                )
                assert row is not None
                row.data = self._encode_item_data(
                    queued.data.model_copy(
                        update={"content": combined, "communication": combined_origin}
                    ).model_dump_json(exclude_none=True)
                )
            labels = {wake_label: queued.id}
            if session.get(SqlConversationLabel, (workspace, parent_id, STARTUP_LABEL)) is None:
                labels[STARTUP_LABEL] = "ready"
            _upsert_labels(session, parent_id, labels, now_epoch())
            return True

        if run_write_transaction(
            self._conv_session_immediate, "admit_native_child_completion", write
        ):
            self._invalidate_items(parent_id, reset=False)

    def append_peer_input(
        self,
        source_id: str,
        outgoing: NewConversationItem,
        target_id: str,
        incoming: NewConversationItem,
    ) -> tuple[ConversationItem | None, ConversationItem]:
        """Commit recipient admission and its sender outbox in one transaction."""
        [prepared_outgoing], write_outgoing = self._prepare_append(source_id, [outgoing])
        existing = self.get_item(source_id, outgoing.stable_id) if outgoing.stable_id else None
        outgoing_data = prepared_outgoing.data
        incoming_data = incoming.data
        if (
            not isinstance(outgoing_data, MessageData)
            or not isinstance(incoming_data, MessageData)
            or (incoming_origin := incoming_data.communication) is None
        ):
            raise ValueError("Peer input requires communication metadata")
        source_data = existing.data if existing is not None else outgoing_data
        if isinstance(source_data, MessageData) and source_data.resource_scope is not None:
            origin = incoming_origin.model_copy(
                update={"source_resource_scope": source_data.resource_scope}
            )
            incoming = incoming.model_copy(
                update={"data": incoming_data.model_copy(update={"communication": origin})}
            )
        _, write_incoming = self._prepare_append(target_id, [incoming])

        def write(session: Session) -> tuple[ConversationItem | None, ConversationItem]:
            # Opposite-direction sends take the same two locks in the same order.
            for conversation_id in sorted((source_id, target_id)):
                self._lock_conversation(session, conversation_id)
            [saved] = write_incoming(session)
            if saved.deduplicated:
                return None, saved
            [sender_item] = write_outgoing(session)
            actual = sender_item.data
            if (
                not isinstance(actual, MessageData)
                or actual.content != outgoing_data.content
                or actual.communication is None
                or any(
                    getattr(actual.communication, key) != getattr(incoming_origin, key)
                    for key in ("destination_conversation_id", "reply_to_message_id", "task_id")
                )
            ):
                raise TriuneError(
                    "message_id already names a different outgoing message",
                    code=ErrorCode.CONFLICT,
                )
            return sender_item, saved

        sender_item, saved = run_write_transaction(
            self._conv_session_immediate, "append_peer_input", write
        )
        if not saved.deduplicated:
            self._invalidate_items(target_id, reset=False)
        if sender_item is not None and not sender_item.deduplicated:
            self._invalidate_items(source_id, reset=False)
        return sender_item, saved

    def _prepare_append(
        self, conversation_id: str, items: list[NewConversationItem]
    ) -> tuple[list[NewConversationItem], Callable[[Session], list[ConversationItem]]]:
        now = now_epoch()
        from triune.entities.conversation import MessageData
        from triune.stores.host_store import HostStore

        if any(item.response_id in RETAINED_INPUT_RESPONSE_IDS for item in items):
            raise TriuneError("Reserved startup receipt response ID", code=ErrorCode.INVALID_INPUT)
        has_messages = any(isinstance(item.data, MessageData) for item in items)
        if has_messages:
            # The binding lives in metadata. The write transaction checks the parent under lock.
            meta = self._get_meta(conversation_id, include_execution_state=False)
            scope = None
            if meta is not None and meta.workspace:
                host = (
                    HostStore(self.storage_location).get_host(meta.host_id)
                    if meta.host_id
                    else None
                )
                scope = {
                    "host_id": meta.host_id,
                    "workspace": meta.workspace,
                    "runner_id": meta.runner_id,
                    "generation": (
                        host.sandbox_id
                        if host.sandbox_provider
                        else f"{host.created_at}:{host.account_generation or 'external'}"
                    )
                    if host
                    else None,
                }
            items = [
                item.model_copy(
                    update={"data": item.data.model_copy(update={"resource_scope": scope})}
                )
                if isinstance(item.data, MessageData)
                else item
                for item in items
            ]

        if any(isinstance(item.data, CompactionData) for item in items):
            items = list(items)
            for index, item in enumerate(items):
                if isinstance(item.data, CompactionData) and item.data.compacted_messages:
                    rows = bind_snapshot(conversation_id, item.data.compacted_messages)
                    data = item.data.model_copy(update={"compacted_messages": rows})
                    items[index] = item.model_copy(update={"data": data})

        staged = self._stage_item_attachments(conversation_id, items, now=now)
        items = [item for item, _ in staged]

        # Encode every item payload up front, in one batch, BEFORE opening the
        # write transaction. The transform depends only on item data, not on any
        # row we lock, so a subclass whose encode is a per-call RPC (encrypt)
        # issues one call for the page and never holds the conversation's
        # FOR UPDATE lock while it round-trips. strip_nul_bytes runs here so a
        # Postgres text column never sees a NUL (tool output can embed one, e.g.
        # reading a binary file), which would abort the whole INSERT.
        raw_jsons = [
            strip_nul_bytes(json.dumps(item.data.model_dump(exclude_none=True))) for item in items
        ]
        encoded_data = self._encode_item_data_batch(raw_jsons)
        workspace_id = current_workspace_id()
        # Precompute per-item row values (sans position) BEFORE the write
        # transaction so a CockroachDB 40001 replay reuses the same generated
        # ids: a retry must be indistinguishable from the first attempt. A
        # stable id doubles as the row id so an idempotent re-post targets the
        # same primary key (see the dedup probe inside ``write``).
        prepared_rows: list[tuple[NewConversationItem, dict[str, object], str | None]] = []
        for item, data in zip(items, encoded_data, strict=True):
            search = self._item_search_text(item)
            if item.response_id == PENDING_INPUT_RESPONSE_ID and search is not None:
                search = ""
            item_id = item.stable_id or generate_item_id(item.type)
            values: dict[str, object] = {
                "workspace_id": workspace_id,
                "id": item_id,
                "conversation_id": conversation_id,
                "response_id": item.response_id,
                "created_at": now,
                "status": encode_item_status(item.status),
                "type": encode_item_type(item.type),
                "data": data,
                "created_by": item.created_by,
            }
            # A backend may omit search_text (see _item_search_text): when it
            # returns None we drop the column so a schema without it still
            # works, and skip its FTS row. The hook is all-or-nothing per
            # store, so the key set stays uniform across the executemany.
            if search is not None:
                values["search_text"] = search
            prepared_rows.append((item, values, search))

        def write(session: Session) -> list[ConversationItem]:
            # Built fresh on every attempt: a CockroachDB 40001 replay must
            # re-run the dedup probe against a fresh snapshot and rebuild the
            # result list rather than appending to a previous attempt's.
            persisted: list[ConversationItem] = []
            # Idempotent-append probe: one query for the whole batch. Rows
            # already persisted under a stable id ARE those items' append
            # result; running under the lock just taken serializes with a
            # concurrent retry (READ COMMITTED gives this statement a fresh
            # snapshot after the lock wait), so it cannot double-insert.
            stable_ids = [item.stable_id for item in items if item.stable_id is not None]
            existing_by_id: dict[str, SqlConversationItem] = {}
            deduped_by_id: dict[str, ConversationItem] = {}
            if stable_ids:
                existing_rows = (
                    session.execute(
                        select(SqlConversationItem).where(
                            SqlConversationItem.workspace_id == current_workspace_id(),
                            SqlConversationItem.conversation_id == conversation_id,
                            SqlConversationItem.id.in_(stable_ids),
                        )
                    )
                    .scalars()
                    .all()
                )
                replaced_ids = {item.replaces_pending_id for item in items}
                existing_rows = [
                    row
                    for row in existing_rows
                    if not (
                        row.id in replaced_ids and row.response_id in NON_TRANSCRIPT_RESPONSE_IDS
                    )
                ]
                existing_by_id = {row.id: row for row in existing_rows}
                decoded = self._decode_item_data_batch([row.data for row in existing_rows])
                deduped_by_id.update(
                    {
                        row.id: _to_item(row, data).model_copy(update={"deduplicated": True})
                        for row, data in zip(existing_rows, decoded, strict=True)
                    }
                )
                if all(item.stable_id in existing_by_id for item in items):
                    # Pure duplicate re-post: nothing inserts, so leave
                    # ``updated_at`` and the position counter untouched — a
                    # retry must not make an old conversation look active.
                    # Membership (not a length compare) so a batch repeating
                    # one persisted stable id still counts as pure.
                    return [
                        deduped_by_id[item.stable_id]
                        for item in items
                        if item.stable_id is not None
                    ]

            replacements: dict[str, tuple[int | None, int]] = {}
            for item, prepared, _ in prepared_rows:
                if item.replaces_pending_id is None or item.stable_id in existing_by_id:
                    continue
                row = session.scalar(
                    select(SqlConversationItem)
                    .where(
                        SqlConversationItem.workspace_id == workspace_id,
                        SqlConversationItem.conversation_id == conversation_id,
                        SqlConversationItem.id == item.replaces_pending_id,
                        SqlConversationItem.response_id.in_(NON_TRANSCRIPT_RESPONSE_IDS),
                    )
                    .limit(1)
                )
                if row is not None:
                    if row.response_id == RETAINED_PEER_FAILURE_RESPONSE_ID:
                        raise TriuneError(
                            "Peer input failed before submission", code=ErrorCode.CONFLICT
                        )
                    if row.response_id == RETAINED_STARTUP_RESPONSE_ID:
                        [decoded] = self._decode_item_data_batch([row.data])
                        original = _to_item(row, decoded)
                        options = (
                            original.data.startup_options
                            if isinstance(original.data, (MessageData, SlashCommandData))
                            else None
                        )
                        if (
                            not item.exact_startup_receipt
                            or not options
                            or not options.receipt
                            or options.receipt.state != "delivery_unknown"
                        ):
                            raise TriuneError(
                                "Startup input has already been stopped", code=ErrorCode.CONFLICT
                            )
                    # Delivered after a compaction, it belongs after the marker: a rebuilt
                    # chat starts there and would lose it at the position it waited in.
                    compacted = session.scalar(
                        select(SqlConversationItem.id)
                        .where(
                            SqlConversationItem.workspace_id == workspace_id,
                            SqlConversationItem.conversation_id == conversation_id,
                            SqlConversationItem.type == encode_item_type("compaction"),
                            SqlConversationItem.position > row.position,
                        )
                        .limit(1)
                    )
                    replacements[cast(str, prepared["id"])] = (
                        None if compacted else row.position,
                        row.created_at,
                    )
                    session.execute(
                        delete(SqlConversationItem).where(
                            SqlConversationItem.workspace_id == workspace_id,
                            SqlConversationItem.conversation_id == conversation_id,
                            SqlConversationItem.id == row.id,
                            SqlConversationItem.created_at == row.created_at,
                        )
                    )

            new_pending = {
                cast(str, values["id"])
                for item, values, _ in prepared_rows
                if item.response_id == PENDING_INPUT_RESPONSE_ID
                and item.stable_id not in existing_by_id
            }
            if new_pending:
                label = session.get(
                    SqlConversationLabel, (workspace_id, conversation_id, STARTUP_LABEL)
                )
                if label is not None and label.value == "cancelled":
                    raise TriuneError(
                        "Startup was stopped before this input was accepted",
                        code=ErrorCode.CONFLICT,
                    )
                admits_peer = any(
                    values["id"] in new_pending and _is_peer_message(item.data)
                    for item, values, _ in prepared_rows
                )
                queued = list(
                    session.scalars(
                        select(SqlConversationItem.status)
                        .where(
                            SqlConversationItem.workspace_id == workspace_id,
                            SqlConversationItem.conversation_id == conversation_id,
                            SqlConversationItem.response_id == PENDING_INPUT_RESPONSE_ID,
                        )
                        .limit(MAX_PENDING_INPUTS)
                    )
                )
                failed = encode_item_status("failed")
                if (
                    admits_peer
                    and sum(status != failed for status in queued) + len(new_pending)
                    > MAX_ACTIVE_PEER_INPUTS
                ):
                    raise TriuneError("Recipient peer queue is full", code=ErrorCode.CONFLICT)
                # Legacy failures have no failure timestamp. Move them without changing data.
                moved = (
                    self._retain_legacy_peer_failures(session, conversation_id)
                    if admits_peer and failed in queued
                    else 0
                )
                if len(queued) - moved + len(new_pending) > MAX_PENDING_INPUTS:
                    raise TriuneError(
                        "Too many messages waiting for startup", code=ErrorCode.CONFLICT
                    )

            conv_row = session.get(SqlConversation, (current_workspace_id(), conversation_id))
            if conv_row is None and has_messages:
                raise TriuneError("Session not found", code=ErrorCode.NOT_FOUND)
            has_new_conversation_activity = any(
                item.type != "resource_event"
                and (item.stable_id is None or item.stable_id not in existing_by_id)
                for item in items
            )
            if conv_row is not None and has_new_conversation_activity:
                conv_row.updated_at = now

            # Allocate item positions from the conversation's maintained
            # next_position counter instead of running a MAX(position) aggregate
            # on every append. Reading + advancing the counter under
            # _lock_conversation keeps allocation O(1), drops a query per write,
            # and stays collision-free. The aggregate is an index lookup on this
            # schema (ix_conversation_items_conversation_id_position), but a
            # maintained counter avoids the per-append round-trip regardless and
            # scales to backends where that same allocation is a full scan.
            #
            # Backwards compatibility: conversations created before this counter
            # existed have next_position = NULL; fall back to a one-time
            # MAX(position) scan (coalesce to -1 so the first item gets 0), then
            # persist the counter below so every later append is scan-free.
            if conv_row is not None and conv_row.next_position is not None:
                next_pos = conv_row.next_position
            else:
                next_pos = (
                    session.execute(
                        select(func.coalesce(func.max(SqlConversationItem.position), -1)).where(
                            SqlConversationItem.workspace_id == current_workspace_id(),
                            SqlConversationItem.conversation_id == conversation_id,
                        )
                    ).scalar_one()
                    + 1
                )

            fts_rows: list[tuple[str, str, str]] = []
            row_values: list[dict[str, object]] = []
            batch_stable: dict[str, ConversationItem] = {}
            accepted_files: dict[str, StoredFile] = {}
            for (item, prepared, search), (_, staged_files) in zip(
                prepared_rows, staged, strict=True
            ):
                if item.stable_id is not None:
                    if item.stable_id in existing_by_id:
                        persisted.append(deduped_by_id[item.stable_id])
                        continue
                    if item.stable_id in batch_stable:
                        # Same stable id twice in one batch: the first
                        # occurrence is this one's result too (inserting both
                        # would collide on the primary key).
                        persisted.append(
                            batch_stable[item.stable_id].model_copy(update={"deduplicated": True})
                        )
                        continue
                accepted_files.update((file.id, file) for file in staged_files)
                values = dict(prepared)
                kept_position, created_at = replacements.get(cast(str, values["id"]), (None, None))
                if created_at is not None:
                    values["created_at"] = created_at
                position = next_pos if kept_position is None else kept_position
                if kept_position is None:
                    next_pos += 1
                values["position"] = position
                item_id = cast(str, values["id"])
                if search:
                    fts_rows.append((item_id, conversation_id, search))
                row_values.append(values)
                if conv_row is not None and _is_sidebar_final_answer(item):
                    conv_row.sidebar_updated_at = max(conv_row.sidebar_updated_at, now)
                persisted.append(
                    ConversationItem(
                        id=item_id,
                        type=item.type,
                        status=item.status,
                        response_id=item.response_id,
                        created_at=cast(int, values["created_at"]),
                        data=item.data,
                        created_by=item.created_by,
                        position=position,
                    )
                )
                if item.stable_id is not None:
                    batch_stable[item.stable_id] = persisted[-1]
            if accepted_files:
                if conv_row is None:
                    raise TriuneError("Session not found", code=ErrorCode.NOT_FOUND)
                self._insert_staged_files(session, workspace_id, accepted_files)
            # One executemany for the batch: positions are pre-allocated above so
            # the rows carry no inter-row dependency, and a single round-trip
            # persists all N. A per-row ORM add round-trips per item, which
            # dominates append latency against a remote managed Postgres.
            if row_values:
                session.execute(insert(SqlConversationItem), row_values)
            insert_fts_bulk(session, fts_rows)

            # Persist the advanced counter so the next append reads it instead
            # of scanning; this also lazily backfills a pre-counter conversation.
            if conv_row is not None:
                conv_row.next_position = next_pos

            return persisted

        return items, write

    def _stage_item_attachments(
        self, conversation_id: str, items: list[NewConversationItem], *, now: int
    ) -> list[tuple[NewConversationItem, list[StoredFile]]]:
        from triune.runtime import get_artifact_store, get_file_store
        from triune.runtime.chat_attachments import stage_attachments
        from triune.stores.file_store.sqlalchemy_store import SqlAlchemyFileStore

        files = get_file_store()
        artifacts = get_artifact_store() if files is not None else None
        atomic = (
            self._conv_engine is self._engine
            and isinstance(files, SqlAlchemyFileStore)
            and files.storage_location == self.storage_location
        )
        return [
            stage_attachments(
                conversation_id, item, artifacts, now=now, split_files=None if atomic else files
            )
            for item in items
        ]

    def _insert_staged_files(
        self, session: Session, workspace_id: int, files: dict[str, StoredFile]
    ) -> None:
        """Publish files for new items in the same transaction as the transcript insert."""
        existing = {
            row.id: row
            for row in session.scalars(
                select(SqlFile)
                .where(SqlFile.workspace_id == workspace_id, SqlFile.id.in_(tuple(files)))
                .with_for_update()
            )
        }
        rows = []
        for file in files.values():
            row = existing.get(file.id)
            if row is not None:
                if row.session_id != file.session_id or (row.blob_key or row.id) != file.blob_key:
                    raise TriuneError(
                        "Attachment identifier already in use", code=ErrorCode.CONFLICT
                    )
                continue
            rows.append(
                {
                    "workspace_id": workspace_id,
                    "id": file.id,
                    "created_at": file.created_at,
                    "filename": file.filename,
                    "bytes": file.bytes,
                    "content_type": file.content_type,
                    "session_id": file.session_id,
                    "blob_key": file.blob_key,
                    "source_metadata": json.dumps(file.source_metadata),
                }
            )
        if rows:
            session.execute(insert(SqlFile), rows)

    def finalize_codex_aside_partial(
        self, conversation_id: str, canonical: NewConversationItem
    ) -> ConversationItem | None:
        """Replace an exact saved aside partial with its completed assistant message."""
        data = canonical.data
        item_id = canonical.stable_id
        if (
            canonical.type != "message"
            or not isinstance(data, MessageData)
            or data.role != "assistant"
            or data.native_aside_partial
            or canonical.status != "completed"
            or item_id is None
            or re.fullmatch(r"[0-9a-f]{32}", item_id) is None
            or not canonical.response_id.strip()
            or canonical.response_id in NON_TRANSCRIPT_RESPONSE_IDS
        ):
            raise ValueError(
                "Aside finalization requires an identified, completed assistant message"
            )

        [(canonical, staged)] = self._stage_item_attachments(
            conversation_id, [canonical], now=now_epoch()
        )
        data = canonical.data
        assert isinstance(data, MessageData)

        def write(session: Session) -> ConversationItem | None:
            self._lock_conversation(session, conversation_id)
            row = session.execute(
                select(SqlConversationItem).where(
                    SqlConversationItem.workspace_id == current_workspace_id(),
                    SqlConversationItem.conversation_id == conversation_id,
                    SqlConversationItem.id == item_id,
                    SqlConversationItem.response_id == canonical.response_id,
                    SqlConversationItem.type == encode_item_type("message"),
                )
            ).scalar_one_or_none()
            if row is None:
                return None
            [decoded] = self._decode_item_data_batch([row.data])
            saved = _to_item(row, decoded)
            saved_data = saved.data
            if (
                not isinstance(saved_data, MessageData)
                or saved_data.role != "assistant"
                or not saved_data.native_aside_partial
            ):
                return None

            if staged:
                self._insert_staged_files(
                    session, current_workspace_id(), {file.id: file for file in staged}
                )
            updated = data.model_copy(update={"resource_scope": saved_data.resource_scope})
            [row.data] = self._encode_item_data_batch(
                [strip_nul_bytes(json.dumps(updated.model_dump(exclude_none=True)))]
            )
            row.status = encode_item_status("completed")
            search = self._item_search_text(canonical.model_copy(update={"data": updated}))
            if search is not None and search != row.search_text:
                if _supports_fts5(self._conv_engine.dialect.name):
                    if row.search_text:
                        session.execute(
                            text(
                                "DELETE FROM conversation_items_fts WHERE rowid = ("
                                "SELECT rowid FROM conversation_items_fts WHERE "
                                "conversation_id = :cid AND item_id = :item_id "
                                "AND search_text = :old_text LIMIT 1)"
                            ),
                            {
                                "cid": conversation_id,
                                "item_id": item_id,
                                "old_text": row.search_text,
                            },
                        )
                    if search:
                        insert_fts(session, item_id, conversation_id, search)
                row.search_text = search
            return saved.model_copy(update={"data": updated, "status": "completed"})

        item = run_write_transaction(
            self._conv_session_immediate, "finalize_codex_aside_partial", write
        )
        if item is not None:
            self._invalidate_items(conversation_id, reset=True, item_id=item.id)
        return item

    def list_projects(
        self,
        accessible_by: str | None = None,
        owned_by: str | None = None,
    ) -> list[str]:
        """
        Return all distinct project names, ordered alphabetically.

        Projects are implicit: they exist as long as at least one
        *non-archived* ``conversation_labels`` row with ``key="triune_project"``
        references them. Archived sessions keep their project label (so
        unarchiving restores a session to its original project), but a project
        whose every member is archived drops out of this list — that is what
        makes "Delete project" (which archives all members) remove the folder
        while leaving the sessions recoverable. The label key is namespaced
        (``triune_*``) to keep this internal storage key distinct from the
        user-facing "project" term and from any future reserved keys; it is
        never surfaced as a label in the UI.

        :param accessible_by: When set, restrict to sessions that
            ``accessible_by`` has a permission row for (mirrors the
            ``list_conversations`` ACL filter).
        :param owned_by: When set, restrict to projects that contain at
            least one session ``owned_by`` owns (an ``owner``-level grant).
            Filing into a project is owner-only, so the sidebar renders
            folders only on "My sessions"; scoping by ownership keeps a
            project shared *with* the user (but owned by someone else) from
            surfacing as one of their own folders.
        :returns: List of project names ordered ascending.
        """
        from triune.server.auth import LEVEL_OWNER

        # ACL strategy mirrors list_conversations: single-DB pushes the
        # permission check into the labels query as correlated EXISTS (no
        # id materialization); split-DB keeps the prefetch fallback since a
        # cross-DB EXISTS is impossible. Archived lives on the AP
        # conversations table and is filtered inline below either way.
        needs_acl = accessible_by is not None or owned_by is not None
        acl_pushdown = needs_acl and self._conv_engine is self._engine

        permission_ids: list[str] | None = None
        if needs_acl and not acl_pushdown:
            with self._session("list_projects") as meta_sess:
                accessible_set: set[str] | None = None
                owned_set: set[str] | None = None
                if accessible_by is not None:
                    accessible_set = set(
                        meta_sess.execute(
                            select(SqlSessionPermission.conversation_id).where(
                                SqlSessionPermission.workspace_id == current_workspace_id(),
                                SqlSessionPermission.user_id == accessible_by,
                            )
                        ).scalars()
                    )
                if owned_by is not None:
                    owned_set = set(
                        meta_sess.execute(
                            select(SqlSessionPermission.conversation_id).where(
                                SqlSessionPermission.workspace_id == current_workspace_id(),
                                SqlSessionPermission.user_id == owned_by,
                                SqlSessionPermission.level >= LEVEL_OWNER,
                            )
                        ).scalars()
                    )
                if accessible_set is not None and owned_set is not None:
                    permission_ids = list(accessible_set & owned_set)
                else:
                    permission_ids = list(
                        accessible_set if accessible_set is not None else owned_set or set()
                    )
        with self._conv_session("list_projects") as ap_sess:
            # Non-archived conversations, resolved on the AP table.
            non_archived_ids = select(SqlConversation.id).where(
                SqlConversation.workspace_id == current_workspace_id(),
                SqlConversation.archived.is_(False),
            )
            stmt = (
                select(SqlConversationLabel.value)
                .where(
                    SqlConversationLabel.workspace_id == current_workspace_id(),
                    SqlConversationLabel.key == PROJECT_LABEL_KEY,
                    SqlConversationLabel.conversation_id.in_(non_archived_ids),
                )
                .distinct()
                .order_by(SqlConversationLabel.value)
            )
            if permission_ids is not None:
                stmt = stmt.where(SqlConversationLabel.conversation_id.in_(permission_ids))
            if acl_pushdown:
                if accessible_by is not None:
                    stmt = stmt.where(
                        select(SqlSessionPermission.conversation_id)
                        .where(
                            SqlSessionPermission.workspace_id == SqlConversationLabel.workspace_id,
                            SqlSessionPermission.conversation_id
                            == SqlConversationLabel.conversation_id,
                            SqlSessionPermission.user_id == accessible_by,
                        )
                        .exists()
                    )
                if owned_by is not None:
                    stmt = stmt.where(
                        select(SqlSessionPermission.conversation_id)
                        .where(
                            SqlSessionPermission.workspace_id == SqlConversationLabel.workspace_id,
                            SqlSessionPermission.conversation_id
                            == SqlConversationLabel.conversation_id,
                            SqlSessionPermission.user_id == owned_by,
                            SqlSessionPermission.level >= LEVEL_OWNER,
                        )
                        .exists()
                    )
            return [row[0] for row in ap_sess.execute(stmt).all()]

    def delete_label(
        self,
        conversation_id: str,
        key: str,
    ) -> None:
        """
        Delete a single label key from a conversation.

        No-op if the label does not exist.

        :param conversation_id: The conversation to update.
        :param key: The label key to remove, e.g. ``"triune_project"``.
        """

        def write(session: Session) -> bool:
            if self._supports_for_update:
                self._lock_conversation(session, conversation_id)
            result = cast(
                _RowCountResult,
                session.execute(
                    delete(SqlConversationLabel).where(
                        SqlConversationLabel.workspace_id == current_workspace_id(),
                        SqlConversationLabel.conversation_id == conversation_id,
                        SqlConversationLabel.key == key,
                    )
                ),
            )
            return result.rowcount == 1

        deleted = run_write_transaction(self._conv_session_immediate, "delete_label", write)
        if key == PROJECT_LABEL_KEY or (deleted and key.startswith(f"{PINNED_LABEL_KEY}.")):
            session_change_signal.notify(conversation_id)

    @staticmethod
    def _sidebar_label(
        row: Any, key: str, *excluded: str | ColumnElement[str]
    ) -> ColumnElement[str]:
        # CockroachDB 23.2 cannot plan NULLIF around a correlated scalar subquery.
        # Exclude sentinel values inside the same workspace-scoped label lookup.
        value = SqlConversationLabel.value
        return (
            select(value)
            .where(
                SqlConversationLabel.workspace_id == row.workspace_id,
                SqlConversationLabel.conversation_id == row.id,
                SqlConversationLabel.key == key,
                *(value != sentinel for sentinel in excluded),
            )
            .correlate(row)
            .scalar_subquery()
        )

    @staticmethod
    def _sidebar_id(row_id: Any, postgres: bool) -> ColumnElement[str]:
        return func.encode(row_id, "hex") if postgres else func.lower(func.hex(row_id))

    def _sidebar_parent(self, row: Any, postgres: bool) -> ColumnElement[str]:
        """Mirror the sidebar's durable and legacy placement labels."""

        def label(key: str, *excluded: str | ColumnElement[str]) -> ColumnElement[str]:
            return self._sidebar_label(row, key, *excluded)

        row_id = self._sidebar_id(row.id, postgres)
        native_side_source = func.nullif(
            self._sidebar_id(row.parent_conversation_id, postgres), ""
        )
        source = func.coalesce(
            label(f"{BRANCH_LABEL_PREFIX}source_conversation_id", ""),
            case(
                (label("triune.codex_native.agent_nickname") == "Side chat", native_side_source),
                else_=None,
            ),
            label(SIDE_CHAT_SOURCE_LABEL_KEY, ""),
            label(FORK_SOURCE_LABEL_KEY, ""),
        )
        return case(
            (
                and_(
                    row.parent_conversation_id.is_(None), label(SIDEBAR_PARENT_LABEL).is_not(None)
                ),
                label(SIDEBAR_PARENT_LABEL, "", row_id),
            ),
            (
                and_(
                    source.is_not(None),
                    source != row_id,
                    or_(
                        label(SUBCHAT_POLICY_LABEL) == row_id,
                        label(SIDE_CHAT_LABEL_KEY) == "1",
                        label(SIDE_CHAT_SOURCE_LABEL_KEY, "").is_not(None),
                        label(QUOTE_SUBCHAT_HISTORY_LABEL, "")
                        == label(f"{BRANCH_LABEL_PREFIX}source_item_id"),
                        row.parent_conversation_id.is_not(None),
                    ),
                ),
                # An explicit empty or self parent suppresses the source fallback.
                case(
                    (
                        label(SUBCHAT_PARENT_LABEL).is_not(None),
                        label(SUBCHAT_PARENT_LABEL, "", row_id),
                    ),
                    else_=source,
                ),
            ),
            else_=None,
        )

    @staticmethod
    def _sidebar_parent_spellings(parent_text: Any) -> tuple[ColumnElement[str], ...]:
        canonical = type_coerce(parent_text, String())
        dashed = (
            func.substr(canonical, 1, 8, type_=String())
            + "-"
            + func.substr(canonical, 9, 4, type_=String())
            + "-"
            + func.substr(canonical, 13, 4, type_=String())
            + "-"
            + func.substr(canonical, 17, 4, type_=String())
            + "-"
            + func.substr(canonical, 21, 12, type_=String())
        )
        return (canonical, literal("conv_") + canonical, dashed, literal("conv_") + dashed)

    def _sidebar_children(
        self, row: Any, parent_id: Any, parent_text: Any, postgres: bool
    ) -> ColumnElement[bool]:
        spellings = self._sidebar_parent_spellings(parent_text)
        labelled = (
            select(SqlConversationLabel.conversation_id)
            .where(
                SqlConversationLabel.workspace_id == current_workspace_id(),
                SqlConversationLabel.key.in_(_SIDEBAR_PARENT_KEYS),
                SqlConversationLabel.value.in_(spellings),
            )
            .correlate_except(SqlConversationLabel)
        )
        native = aliased(SqlConversation)
        delegated = (
            select(native.id)
            .where(
                native.workspace_id == current_workspace_id(),
                native.parent_conversation_id == parent_id,
            )
            .correlate_except(native)
        )
        return and_(
            row.id.in_(union_all(labelled, delegated)),
            self._sidebar_parent(row, postgres).in_(spellings),
        )

    @staticmethod
    def _sidebar_parent_matches(
        parent_id: Any, parent_text: ColumnElement[str], dialect: str
    ) -> ColumnElement[bool]:
        if is_postgresql_family(dialect):
            normalized = func.replace(func.regexp_replace(parent_text, "^conv_", ""), "-", "")
            return parent_id == case(
                (normalized.op("~")("^[0-9a-fA-F]{32}$"), func.decode(normalized, "hex")),
                else_=None,
            )
        if dialect == "mysql":
            return parent_id == func.unhex(
                func.replace(func.replace(parent_text, "conv_", ""), "-", "")
            )
        if sqlite3.sqlite_version_info >= (3, 41):
            return parent_id == func.unhex(func.replace(parent_text, "conv_", ""), "-")
        return func.lower(func.hex(parent_id)) == parent_text

    def _cockroach_sidebar_placements(self) -> CTE:
        # Resolve only possible children before CockroachDB runs the correlated
        # parent ACL check. Otherwise it repeats that check for every root.
        row = SqlConversation
        workspace = current_workspace_id()
        labelled = select(SqlConversationLabel.conversation_id).where(
            SqlConversationLabel.workspace_id == workspace,
            SqlConversationLabel.key.in_(_SIDEBAR_PARENT_KEYS),
        )
        delegated = select(row.id).where(
            row.workspace_id == workspace, row.parent_conversation_id.is_not(None)
        )
        return (
            select(row.id, self._sidebar_parent(row, postgres=True).label("parent_id"))
            .where(row.workspace_id == workspace, row.id.in_(union_all(labelled, delegated)))
            .cte("sidebar_placements")
            .prefix_with("MATERIALIZED")
        )

    def _sidebar_project_query(self, row: Any, column: Any) -> Select:
        return (
            select(column)
            .select_from(SqlProject)
            .join(SqlConversationMetadata, SqlConversationMetadata.project_id == SqlProject.id)
            .where(
                SqlConversationMetadata.workspace_id == row.workspace_id,
                SqlConversationMetadata.id == row.id,
                SqlProject.workspace_id == row.workspace_id,
            )
            .correlate(row)
        )

    def _sidebar_project(self, row: Any) -> ColumnElement[str]:
        legacy = self._sidebar_label(row, PROJECT_LABEL_KEY, "")
        if self._conv_engine is not self._engine:
            return legacy
        return func.coalesce(
            legacy, self._sidebar_project_query(row, SqlProject.name).scalar_subquery()
        )

    def _sidebar_same_section(
        self, child: Any, parent: Any, viewer: str | None
    ) -> ColumnElement[bool]:
        child_project = self._sidebar_project(child)
        return and_(
            child.archived == parent.archived,
            or_(
                child.archived.is_(True),
                self._sidebar_label(child, pinned_label_key(viewer)).is_(None),
            ),
            or_(
                child.archived.is_(True),
                self._sidebar_label(child, SIDEBAR_PARENT_LABEL).is_not(None),
                self._sidebar_label(child, SUBCHAT_PARENT_LABEL).is_not(None),
                child_project.is_(None),
                child_project == self._sidebar_project(parent),
            ),
        )

    def sidebar_parents_with_children(
        self, parent_ids: list[str], *, accessible_by: str | None, pinned_owner: str | None
    ) -> set[str]:
        """Probe each indexed edge source for the first authorized match."""
        if not parent_ids:
            return set()
        with self._conv_session("sidebar_child_hints") as session:
            postgres = is_postgresql_family(session.get_bind().dialect.name)
            parent = aliased(SqlConversation)
            child = SqlConversation
            spellings = self._sidebar_parent_spellings(self._sidebar_id(parent.id, postgres))
            candidates, _ = self._conversation_permission_scope(
                select(child.id)
                .where(
                    child.workspace_id == parent.workspace_id,
                    child.agent_id.is_not(None),
                    self._sidebar_parent(child, postgres).in_(spellings),
                    self._sidebar_same_section(child, parent, pinned_owner),
                )
                .correlate(parent),
                accessible_by=accessible_by,
                owned_by=None,
                shared_only=False,
                sidebar=True,
            )
            labelled = candidates.join(
                SqlConversationLabel,
                and_(
                    SqlConversationLabel.workspace_id == child.workspace_id,
                    SqlConversationLabel.conversation_id == child.id,
                ),
            ).where(
                SqlConversationLabel.workspace_id == current_workspace_id(),
                SqlConversationLabel.key.in_(_SIDEBAR_PARENT_KEYS),
                SqlConversationLabel.value.in_(spellings),
            )
            native = candidates.where(
                child.workspace_id == current_workspace_id(),
                child.parent_conversation_id == parent.id,
            )
            return set(
                session.scalars(
                    select(parent.id).where(
                        parent.workspace_id == current_workspace_id(),
                        parent.id.in_(parent_ids),
                        or_(labelled.exists(), native.exists()),
                    )
                )
            )

    def working_session_ids(self) -> set[str]:
        with self._session("working_session_ids") as session:
            return set(
                session.scalars(
                    select(SqlConversationMetadata.id).where(
                        SqlConversationMetadata.workspace_id == current_workspace_id(),
                        SqlConversationMetadata.live_status.in_(
                            [
                                encode_session_live_status("running"),
                                encode_session_live_status("waiting"),
                            ]
                        ),
                    )
                )
            )

    def delegation_lineage_ids(
        self, session_ids: set[str], *, exclude_closed_sources: bool = False
    ) -> set[str]:
        if not session_ids:
            return set()
        row = SqlConversation
        workspace = current_workspace_id()
        sources = select(row.id, row.parent_conversation_id).where(
            row.workspace_id == workspace, row.id.in_(session_ids)
        )
        if exclude_closed_sources:
            sources = sources.where(
                self._sidebar_label(row, CLOSED_LABEL_KEY).is_distinct_from(CLOSED_LABEL_VALUE),
                func.replace(row.title, CLOSED_TITLE_INFIX, "") == row.title,
            )
        tree = sources.cte(recursive=True)
        tree = tree.union(
            select(row.id, row.parent_conversation_id).where(
                row.workspace_id == workspace, row.id == tree.c.parent_conversation_id
            )
        )
        with self._conv_session("delegation_lineage_ids") as session:
            return set(session.scalars(select(tree.c.id)))

    def sidebar_descendant_edges(
        self, parent_ids: list[str], *, viewer: str | None
    ) -> dict[str, list[tuple[str, str]]] | None:
        """Read the same authorized edges as branch paging within one bounded window."""
        if not parent_ids:
            return {}
        # Cross-bind project membership cannot be resolved by the edge query.
        if self._conv_engine is not self._engine:
            return None

        workspace = current_workspace_id()
        root = SqlConversation
        parent = aliased(root)
        child = aliased(root)
        with self._conv_session("sidebar_descendant_edges") as session:
            postgres = is_postgresql_family(session.get_bind().dialect.name)
            tree = (
                select(
                    root.id.label("root_id"),
                    root.id.label("id"),
                    root.id.label("parent_id"),
                    literal(0).label("depth"),
                )
                .where(root.workspace_id == workspace, root.id.in_(parent_ids))
                .cte(recursive=True)
            )
            edges, _ = self._conversation_permission_scope(
                select(tree.c.root_id, child.id, parent.id, tree.c.depth + 1)
                .select_from(tree)
                .join(parent, and_(parent.workspace_id == workspace, parent.id == tree.c.id))
                .join(
                    child,
                    and_(
                        child.workspace_id == workspace,
                        self._sidebar_children(
                            child, parent.id, self._sidebar_id(parent.id, postgres), postgres
                        ),
                    ),
                )
                .where(
                    tree.c.depth < 63,
                    child.id != tree.c.root_id,
                    child.agent_id.is_not(None),
                    self._sidebar_same_section(child, parent, viewer),
                ),
                accessible_by=viewer,
                owned_by=None,
                shared_only=False,
                row=child,
                sidebar=True,
            )
            tree = tree.union_all(edges)
            # Stop before hydrating state for an oversized forest. Keep the
            # disclosure hint and report unknown coverage for that batch.
            max_edges = 512
            rows = session.execute(select(tree).where(tree.c.depth > 0).limit(max_edges + 1)).all()
        if len(rows) > max_edges:
            return None
        result: dict[str, list[tuple[str, str]]] = {cid: [] for cid in parent_ids}
        for row in sorted(rows, key=lambda row: (row.depth, row.id)):
            result[row.root_id].append((row.id, row.parent_id))
        return result

    def _conversation_permission_scope(
        self,
        stmt: Select,
        *,
        accessible_by: str | None,
        owned_by: str | None,
        shared_only: bool,
        row: Any = SqlConversation,
        sidebar: bool = False,
    ) -> tuple[Select, list[str] | None]:
        """Apply the session-list ACL in either shared-DB or split-DB mode."""
        from triune.server.auth import LEVEL_OWNER

        # kind and archived both live on the AP ``conversations`` table now
        # (kind derived from parent-nullness, archived a real column), so they
        # are filtered directly on the AP query below. The only filters that
        # still require Triune-side data are the permission scopes.
        # shared_only (accessible − owned) is a permission scope too.
        needs_meta_filter = (accessible_by is not None) or (owned_by is not None) or shared_only
        if shared_only and accessible_by is None:
            raise ValueError("shared_only=True requires accessible_by to be set")

        # ACL strategy. Single-DB (the AP and Triune tables share one bind):
        # push the permission check into the conversations query as a
        # correlated EXISTS, so LIMIT bounds the work and no ids round-trip
        # through Python — the prefetch otherwise costs O(all-accessible) per
        # request (ids out, ids back in as an IN clause, two UUID conversions
        # each). Split-DB: a cross-DB EXISTS is impossible, so keep the
        # prefetch fallback.
        acl_id = row.root_conversation_id if sidebar else row.id
        acl_pushdown = needs_meta_filter and self._conv_engine is self._engine

        qualifying_ids: list[str] | None = None
        if needs_meta_filter and not acl_pushdown:
            # Pre-fetch permission-qualifying IDs from the Triune DB
            # (session_permissions), then filter the AP query. accessible_by and
            # owned_by are intersected (both applied) to match the prior
            # behaviour.
            with self._session("list_conversations") as meta_sess:
                accessible_set: set[str] | None = None
                owned_set: set[str] | None = None
                if accessible_by is not None or shared_only:
                    acl_user = accessible_by
                    accessible_set = set(
                        meta_sess.execute(
                            select(SqlSessionPermission.conversation_id).where(
                                SqlSessionPermission.workspace_id == current_workspace_id(),
                                SqlSessionPermission.user_id == acl_user,
                            )
                        ).scalars()
                    )
                if owned_by is not None or shared_only:
                    # shared_only needs the owned set to subtract from the
                    # accessible set; use accessible_by as the user anchor when
                    # owned_by isn't explicitly set (they refer to the same user).
                    owner_user = owned_by if owned_by is not None else accessible_by
                    owned_set = set(
                        meta_sess.execute(
                            select(SqlSessionPermission.conversation_id).where(
                                SqlSessionPermission.workspace_id == current_workspace_id(),
                                SqlSessionPermission.user_id == owner_user,
                                SqlSessionPermission.level >= LEVEL_OWNER,
                            )
                        ).scalars()
                    )
                if shared_only:
                    # shared_only = accessible but NOT owned
                    qualifying_ids = list((accessible_set or set()) - (owned_set or set()))
                elif accessible_set is not None and owned_set is not None:
                    qualifying_ids = list(accessible_set & owned_set)
                else:
                    qualifying_ids = list(
                        accessible_set if accessible_set is not None else owned_set or set()
                    )

        if qualifying_ids is not None:
            stmt = stmt.where(acl_id.in_(qualifying_ids))

        if acl_pushdown:
            # Correlated on both PK members so Postgres can drive the
            # semi-join off pk_session_permissions
            # (workspace_id, user_id, conversation_id). accessible_by and
            # owned_by are intersected (both applied), matching the
            # prefetch path.
            if accessible_by is not None:
                stmt = stmt.where(
                    select(SqlSessionPermission.conversation_id)
                    .where(
                        SqlSessionPermission.workspace_id == row.workspace_id,
                        SqlSessionPermission.conversation_id == acl_id,
                        SqlSessionPermission.user_id == accessible_by,
                    )
                    .exists()
                )
            if shared_only:
                # shared_only = accessible but NOT owned: an anti-semi-join
                # (NOT EXISTS on an owner-level grant) mirrors the prefetch
                # path's set difference row by row.
                owner_user = owned_by if owned_by is not None else accessible_by
                stmt = stmt.where(
                    ~select(SqlSessionPermission.conversation_id)
                    .where(
                        SqlSessionPermission.workspace_id == row.workspace_id,
                        SqlSessionPermission.conversation_id == acl_id,
                        SqlSessionPermission.user_id == owner_user,
                        SqlSessionPermission.level >= LEVEL_OWNER,
                    )
                    .exists()
                )
            elif owned_by is not None:
                stmt = stmt.where(
                    select(SqlSessionPermission.conversation_id)
                    .where(
                        SqlSessionPermission.workspace_id == row.workspace_id,
                        SqlSessionPermission.conversation_id == acl_id,
                        SqlSessionPermission.user_id == owned_by,
                        SqlSessionPermission.level >= LEVEL_OWNER,
                    )
                    .exists()
                )

        return stmt, qualifying_ids

    @shared_read_scope()
    def list_conversations(
        self,
        limit: int = 20,
        after: str | None = None,
        before: str | None = None,
        kind: str | None = "default",
        parent_conversation_id: str | None = None,
        root_conversation_id: str | None = None,
        agent_id: str | None = None,
        agent_name: str | None = None,
        has_agent_id: bool | None = None,
        order: str = "desc",
        sort_by: str = "created_at",
        search_query: str | None = None,
        search_scope: str = "all",
        accessible_by: str | None = None,
        owned_by: str | None = None,
        shared_only: bool = False,
        include_archived: bool = False,
        archived_only: bool = False,
        project: str | None = None,
        pinned: bool = False,
        pinned_owner: str | None = None,
        title: str | None = None,
        *,
        include_execution_state: bool = True,
        sidebar_roots: bool = False,
        sidebar_rows: bool = False,
        sidebar_parent_id: str | None = None,
    ) -> PagedList[Conversation]:
        """
        List conversations with cursor-based pagination.

        ``include_execution_state=False`` omits compressed execution-only
        metadata, matching :meth:`get_conversations` without changing filters.

        :param limit: Maximum number of conversations to return.
        :param after: Cursor conversation ID; return
            conversations appearing after this one in sort
            order, e.g. ``"conv_abc123"``.
        :param before: Cursor conversation ID; return
            conversations appearing before this one in sort
            order.
        :param kind: Filter to conversations of this kind.
        :param parent_conversation_id: Phase 4 — when set, only
            return conversations whose parent matches. ``None``
            disables the filter.
        :param agent_id: When set, only return conversations
            that have at least one task whose ``agent_id``
            matches. Implemented as an EXISTS subquery on
            ``tasks`` so the resulting rows stay distinct (no
            JOIN duplication). ``None`` disables the filter.
        :param agent_name: When set, only return conversations
            whose bound ``conversations.agent_id`` points at an
            agent row with this name. Unlike ``agent_id``, this
            intentionally matches session-scoped agents that share
            a user-authored name. ``None`` disables the filter.
        :param has_agent_id: When ``True``, only return
            conversations whose ``agent_id`` column is not
            ``None``. Powers ``GET /v1/sessions`` — sessions
            always have an agent binding. ``None`` disables.
        :param order: Sort direction, ``"desc"`` or ``"asc"``.
        :param sort_by: Column to sort on, ``"created_at"``, ``"updated_at"``,
            or the sidebar's ``"sidebar_updated_at"``.
        :param search_query: Case-insensitive substring filter on
            the session title OR conversation item content.
            ``None`` or empty string disables the filter;
            otherwise matches conversations where
            ``LOWER(title) LIKE %query%`` or any
            ``conversation_items.search_text`` contains the
            query. Implemented with the SQL ``LIKE`` operator
            (no FTS) so it works against both SQLite and
            Postgres without extra extensions.
        :param search_scope: Which matches ``search_query`` returns:
            ``"all"`` (title or content), ``"title"`` (title matches
            only), or ``"content"`` (content matches whose title does
            not match), so the two groups never overlap. Ignored when
            ``search_query`` is empty.
        :param include_archived: When ``False`` (default), exclude
            rows where ``archived`` is true. When ``True``, include
            archived rows alongside non-archived ones.
        :param project: Filter by project NAME, dual-reading both storage
            paths. A non-empty string returns sessions that EITHER have a
            first-class membership (``metadata.project_id`` → ``owned_by``'s
            project of this name) OR carry the legacy ``triune_project`` label
            with this value. ``""`` returns sessions with NEITHER (unfiled).
            ``None`` disables the filter. The name→id resolution is scoped to
            ``owned_by`` (projects are owner-private), so pass ``owned_by``
            alongside a specific name for the first-class half to resolve.
        :param pinned: When ``True``, restrict to sessions ``pinned_owner`` has
            pinned (their per-user ``triune.pinned.<user>`` label — the
            sidebar's Pinned section). ``False`` (default) disables the filter.
            Lets the client enumerate its pinned sessions independent of the
            loaded pagination window.
        :param pinned_owner: The user whose pins ``pinned=True`` filters to.
            ``None`` → the single-user ``local`` sentinel.
        :param owned_by: When set, restrict to sessions the user owns
            (an ``owner``-level grant) — stricter than ``accessible_by``,
            which also matches sessions merely shared with them. Powers
            the per-project folder fetch. ``None`` disables the filter.
        :param shared_only: When ``True``, restrict to sessions the user
            can access but does NOT own — i.e. sessions shared with them
            by another user. Requires ``accessible_by`` to be set.
            ``False`` (default) disables the filter.
        :returns: A :class:`PagedList` of :class:`Conversation`
            objects.
        :raises ValueError: If ``search_scope`` is not a known scope.
        """
        sort_col = self._resolve_sort_column(sort_by)
        is_desc = order == "desc"
        sort_fn = desc if is_desc else asc

        # ``kind`` is fully determined by ``parent_conversation_id`` nullness — a
        # child always has a parent, a top-level session never does — so the kind
        # filter is expressed directly on the AP ``conversations`` table below
        # instead of prefetching the metadata ``kind`` column across the pool.
        kind_requires_parent: bool | None = None
        if kind == "sub_agent":
            kind_requires_parent = True
        elif kind == "default":
            kind_requires_parent = False

        if search_scope not in _SEARCH_SCOPES:
            raise ValueError(f"invalid search_scope: {search_scope!r}")

        with self._conv_session("list_conversations") as session:
            # Bound the content-search scan server-side (Postgres only). SET
            # LOCAL scopes to this transaction and reverts on commit, so it
            # can't leak to the connection's next pooled use. See
            # _SEARCH_STATEMENT_TIMEOUT_MS. A worker-thread query is not stopped
            # by a client disconnect, so this is the only server-side bound.
            dialect = session.get_bind().dialect.name
            is_postgres = is_postgresql_family(dialect)
            if search_query and is_postgres:
                # Postgres SET does not accept a bind parameter, so the value is
                # inlined. Safe from injection: it is an int module constant, not
                # caller input — coerced through int() to keep it that way.
                session.execute(
                    text(f"SET LOCAL statement_timeout = {int(_SEARCH_STATEMENT_TIMEOUT_MS)}")
                )

            stmt = select(SqlConversation).where(
                SqlConversation.workspace_id == current_workspace_id()
            )

            stmt, qualifying_ids = self._conversation_permission_scope(
                stmt,
                accessible_by=accessible_by,
                owned_by=owned_by,
                shared_only=shared_only,
                sidebar=sidebar_roots or sidebar_rows or sidebar_parent_id is not None,
            )

            if sidebar_parent_id is not None:
                parent = aliased(SqlConversation)
                stmt = stmt.where(
                    self._sidebar_children(
                        SqlConversation,
                        literal(uuid_to_bytes(sidebar_parent_id), LargeBinary()),
                        literal(sidebar_parent_id),
                        is_postgres,
                    ),
                    select(parent.id)
                    .where(
                        parent.workspace_id == current_workspace_id(),
                        parent.id == sidebar_parent_id,
                        self._sidebar_same_section(SqlConversation, parent, pinned_owner),
                    )
                    .correlate(SqlConversation)
                    .exists(),
                )
            elif sidebar_roots:
                parent = aliased(SqlConversation)
                placements = (
                    self._cockroach_sidebar_placements() if dialect == "cockroachdb" else None
                )
                parent_text = (
                    placements.c.parent_id
                    if placements is not None
                    else self._sidebar_parent(SqlConversation, is_postgres)
                )
                parents, _ = self._conversation_permission_scope(
                    select(parent.id)
                    .where(
                        parent.workspace_id == current_workspace_id(),
                        parent.agent_id.is_not(None),
                        self._sidebar_parent_matches(parent.id, parent_text, dialect),
                        self._sidebar_same_section(SqlConversation, parent, pinned_owner),
                    )
                    .correlate_except(parent),
                    accessible_by=accessible_by,
                    owned_by=owned_by,
                    shared_only=shared_only,
                    row=parent,
                    sidebar=True,
                )
                if self._conv_engine is self._engine:
                    hidden_project = (
                        self._sidebar_project_query(parent, SqlProject.id)
                        .where(SqlProject.archived.is_(True))
                        .exists()
                    )
                    parents = parents.where(or_(parent.archived.is_(True), ~hidden_project))
                elif project:
                    # Project membership is stored on another bind. Keep its own
                    # folder candidates and let the loaded section resolve placement.
                    parents = parents.where(
                        or_(
                            self._sidebar_label(SqlConversation, SIDEBAR_PARENT_LABEL).is_not(
                                None
                            ),
                            self._sidebar_label(SqlConversation, SUBCHAT_PARENT_LABEL).is_not(
                                None
                            ),
                        )
                    )
                if placements is not None:
                    placement_match = placements.c.id == SqlConversation.id
                    nested = (
                        select(SqlConversation.id)
                        .join(placements, placement_match)
                        .where(
                            SqlConversation.workspace_id == current_workspace_id(),
                            parent_text.is_not(None),
                            parents.exists(),
                        )
                    )
                    stmt = stmt.outerjoin(placements, placement_match).where(
                        SqlConversation.id.not_in(nested)
                    )
                else:
                    stmt = stmt.where(~parents.exists())
                stmt = stmt.where(
                    or_(
                        SqlConversation.parent_conversation_id.is_(None),
                        parent_text.is_not(None),
                    )
                )

            if sidebar_rows:
                stmt = stmt.where(
                    or_(
                        SqlConversation.parent_conversation_id.is_(None),
                        self._sidebar_parent(SqlConversation, is_postgres).is_not(None),
                    )
                )

            # Kind filter as parent-nullness (see above): sub_agent ⇔ parent set.
            if kind_requires_parent is True:
                stmt = stmt.where(SqlConversation.parent_conversation_id.is_not(None))
            elif kind_requires_parent is False:
                stmt = stmt.where(SqlConversation.parent_conversation_id.is_(None))

            # archived lives on the AP conversations table, so exclude it inline
            # (no metadata prefetch, no post-fetch filtering).
            if archived_only:
                stmt = stmt.where(SqlConversation.archived.is_(True))
            elif not include_archived:
                stmt = stmt.where(SqlConversation.archived.is_(False))

            if parent_conversation_id is not None:
                stmt = stmt.where(
                    SqlConversation.parent_conversation_id == parent_conversation_id,
                )
            if root_conversation_id is not None:
                stmt = stmt.where(
                    SqlConversation.root_conversation_id == root_conversation_id,
                )
            if has_agent_id is True:
                stmt = stmt.where(SqlConversation.agent_id.is_not(None))
            if agent_name is not None:
                # Agents live in the Triune DB — resolve to IDs first, then
                # filter on the conversations.agent_id column directly.
                with self._session("list_conversations") as agent_sess:
                    agent_ids_for_name = list(
                        agent_sess.execute(
                            select(SqlAgent.id).where(
                                SqlAgent.workspace_id == current_workspace_id(),
                                SqlAgent.name == agent_name,
                            )
                        )
                        .scalars()
                        .all()
                    )
                stmt = stmt.where(SqlConversation.agent_id.in_(agent_ids_for_name))
            if agent_id is not None:
                # Conversations without an agent binding (legacy rows) correctly
                # return no results: their agent_id column is NULL.
                stmt = stmt.where(SqlConversation.agent_id == agent_id)
            if title is not None:
                stmt = stmt.where(SqlConversation.title == title)
            if search_query:
                pattern = _like_contains_pattern(search_query)
                title_match = func.lower(SqlConversation.title).like(pattern, escape=_LIKE_ESCAPE)
                # Correlated EXISTS rather than ``id IN (SELECT ...)``: the IN
                # form is uncorrelated, so the match set is built for the WHOLE
                # workspace before the outer query discards every row the caller
                # cannot see. Correlating on conversation_id keeps each probe on
                # the (workspace_id, conversation_id) index and lets it stop at
                # the first matching item per conversation.
                # ``ILIKE`` on the raw column, NOT ``lower(search_text) LIKE``:
                # the latter matches the ``lower(search_text)`` pg_trgm index
                # expression, and the planner then prefers that index — scanning
                # every item in the workspace out of a multi-GB index that does
                # not fit in shared_buffers. ILIKE is the same case-insensitive
                # match but cannot use that index, so the probe stays on the
                # (workspace_id, conversation_id) btree above. Do not "simplify"
                # this back to lower(...) LIKE; see the covering test.
                content_match = (
                    select(SqlConversationItem.conversation_id)
                    .where(
                        SqlConversationItem.workspace_id == current_workspace_id(),
                        SqlConversationItem.conversation_id == SqlConversation.id,
                        SqlConversationItem.search_text.ilike(pattern, escape=_LIKE_ESCAPE),
                    )
                    .exists()
                )
                if search_scope == "title":
                    stmt = stmt.where(title_match)
                elif search_scope == "content":
                    stmt = stmt.where(~title_match, content_match)
                else:
                    stmt = stmt.where(or_(title_match, content_match))
            if project is not None:
                # Dual-read by project NAME: a session is "in <name>" if it has
                # EITHER the first-class membership (metadata.project_id → the
                # owner's project of that name) OR the legacy ``triune_project``
                # label. The label is colocated on the AP DB (inline subquery);
                # projects + metadata are on the Triune DB, so member ids are
                # resolved there first, then combined with the label subquery.
                label_filed = select(SqlConversationLabel.conversation_id).where(
                    SqlConversationLabel.workspace_id == current_workspace_id(),
                    SqlConversationLabel.key == PROJECT_LABEL_KEY,
                )
                if project == "":
                    # Unfiled: no first-class membership AND no label.
                    first_class_stmt = select(SqlConversationMetadata.id).where(
                        SqlConversationMetadata.workspace_id == current_workspace_id(),
                        SqlConversationMetadata.project_id.is_not(None),
                    )
                    if self._conv_engine is self._engine:
                        # Single-DB: metadata is colocated with conversations, so
                        # push the exclusion down as a NOT IN subquery — no need to
                        # pull every filed id into Python.
                        first_class_filed: Any = first_class_stmt
                    else:
                        # Split-DB: metadata lives elsewhere, so prefetch the ids.
                        # Bound to qualifying_ids (when permission-scoped) so the
                        # NOT IN list stays capped to the caller's own sessions.
                        if qualifying_ids is not None:
                            first_class_stmt = first_class_stmt.where(
                                SqlConversationMetadata.id.in_(qualifying_ids)
                            )
                        with self._session("list_conversations") as meta_sess:
                            first_class_filed = list(meta_sess.execute(first_class_stmt).scalars())
                    stmt = stmt.where(
                        SqlConversation.id.not_in(first_class_filed),
                        SqlConversation.id.not_in(label_filed),
                    )
                else:
                    # Resolve the owner's project of this name → its member ids
                    # (one join). No such project yields an empty match, so the
                    # filter collapses to the label match alone (v1 behaviour).
                    member_stmt = (
                        select(SqlConversationMetadata.id)
                        .join(
                            SqlProject,
                            SqlConversationMetadata.project_id == SqlProject.id,
                        )
                        .where(
                            SqlConversationMetadata.workspace_id == current_workspace_id(),
                            SqlProject.workspace_id == current_workspace_id(),
                            SqlProject.user_id == owned_by,
                            SqlProject.name == project,
                        )
                    )
                    if self._conv_engine is self._engine:
                        # Single-DB: metadata + projects are colocated with
                        # conversations, so use the SELECT as an IN subquery — no
                        # need to pull member ids into Python.
                        member_match: Any = member_stmt
                    else:
                        # Split-DB: resolve member ids first, bounded to
                        # qualifying_ids (when permission-scoped) so the IN list
                        # stays capped to the caller's own sessions.
                        if qualifying_ids is not None:
                            member_stmt = member_stmt.where(
                                SqlConversationMetadata.id.in_(qualifying_ids)
                            )
                        with self._session("list_conversations") as meta_sess:
                            member_match = list(meta_sess.execute(member_stmt).scalars())
                    stmt = stmt.where(
                        or_(
                            SqlConversation.id.in_(member_match),
                            SqlConversation.id.in_(
                                label_filed.where(SqlConversationLabel.value == project)
                            ),
                        )
                    )
            if pinned:
                # Restrict to sessions the caller has pinned. Pins are per-user,
                # so match the caller's own key (``triune.pinned.<user>``), not
                # a shared key — otherwise one user's pin would surface for every
                # user with access. The row exists only while pinned (unpin
                # deletes it), so key presence alone is the filter; the value is
                # the pin timestamp, not a flag. Colocated on the AP DB, so an
                # inline IN-subquery is enough (no cross-DB prefetch).
                stmt = stmt.where(
                    SqlConversation.id.in_(
                        select(SqlConversationLabel.conversation_id).where(
                            SqlConversationLabel.workspace_id == current_workspace_id(),
                            SqlConversationLabel.key == pinned_label_key(pinned_owner),
                        )
                    )
                )
            if after:
                stmt = self._apply_cursor(
                    session,
                    stmt,
                    after,
                    sort_col,
                    is_desc,
                    tiebreaker_col=self._tiebreaker_col,
                    forward=True,
                )
            if before:
                stmt = self._apply_cursor(
                    session,
                    stmt,
                    before,
                    sort_col,
                    is_desc,
                    tiebreaker_col=self._tiebreaker_col,
                    forward=False,
                )
            stmt = stmt.order_by(
                sort_fn(sort_col),
                sort_fn(self._tiebreaker_col),  # insertion-order tiebreaker for timestamp ties
            ).limit(limit + 1)
            rows = list(session.execute(stmt).scalars().all())
            has_more = len(rows) > limit
            if has_more:
                rows = rows[:limit]
            row_ids = [r.id for r in rows]
            # Fetch labels for all returned conversations in a single IN-clause
            # query so the list-path is O(1) queries regardless of page size.
            # The agent binding + overrides ride on each conversation row.
            labels_by_conv = _fetch_labels_bulk(session, row_ids)
            # On a content search, fetch a preview excerpt of the matching
            # chat text so the UI can show *where* each session matched (the
            # match is often invisible in the title). Title-only matches keep
            # search_snippet=None — the title already shows the hit. Items
            # are AP-side, so this must run inside the conv session.
            snippets = (
                _fetch_search_snippets(session, row_ids, search_query)
                if search_query and search_scope != "title"
                else {}
            )
            # Build AP-only entities; metadata fetched separately below.
            ap_entities = [(r, labels_by_conv.get(r.id, {})) for r in rows]

        # Fetch metadata from Triune DB and merge.
        meta_by_id: dict[str, SqlConversationMetadata] = {}
        if row_ids:
            with self._session("list_conversations") as meta_sess:
                meta_rows = (
                    meta_sess.execute(
                        select(SqlConversationMetadata)
                        .options(
                            *(
                                defer(column, raiseload=True)
                                for column in _EXECUTION_METADATA_COLUMNS
                                if not include_execution_state
                            )
                        )
                        .where(
                            SqlConversationMetadata.workspace_id == current_workspace_id(),
                            SqlConversationMetadata.id.in_(row_ids),
                        )
                    )
                    .scalars()
                    .all()
                )
                # Access .id inside the session to avoid DetachedInstanceError.
                meta_by_id = {m.id: m for m in meta_rows}
                convs = [
                    _to_conversation(
                        r,
                        meta_by_id.get(r.id),
                        labels,
                        include_execution_state=include_execution_state,
                    )
                    for r, labels in ap_entities
                ]
        else:
            convs = []
        for conv in convs:
            conv.search_snippet = snippets.get(conv.id)
        return PagedList(
            data=convs,
            first_id=convs[0].id if convs else None,
            last_id=convs[-1].id if convs else None,
            has_more=has_more,
        )

    @staticmethod
    def _resolve_sort_column(sort_by: str) -> QueryableAttribute[int]:
        """
        Map a ``sort_by`` string to the corresponding
        :class:`SqlConversation` column.

        :param sort_by: Timestamp column name.
        :returns: The mapped column attribute.
        :raises ValueError: If ``sort_by`` is not a valid column
            name.
        """
        allowed = {
            "created_at": SqlConversation.created_at,
            "updated_at": SqlConversation.updated_at,
            "sidebar_updated_at": SqlConversation.sidebar_updated_at,
        }
        col = allowed.get(sort_by)
        if col is None:
            raise ValueError(f"invalid sort_by: {sort_by!r}")
        return col

    @staticmethod
    def _apply_cursor(
        session: Session,
        stmt: Select[tuple[SqlConversation]],
        cursor_id: str,
        sort_col: QueryableAttribute[int],
        is_desc: bool,
        tiebreaker_col: ColumnElement[Any],
        forward: bool,
    ) -> Select[tuple[SqlConversation]]:
        """
        Add a cursor-based WHERE clause to the query.

        Add a ``(sort_col, tiebreaker_col)`` composite WHERE clause so
        that cursor pagination is consistent with the ORDER BY key. The
        cursor row's position is resolved here with a point lookup and
        embedded as literal bounds (a keyset cursor) rather than left as a
        correlated scalar subquery: on a row deleted between two page
        fetches the subquery yields NULL, every comparison evaluates to
        NULL, and the page reads as empty with ``has_more=False`` — silent
        truncation indistinguishable from a completed enumeration. A
        vanished cursor row now raises instead, and a delete landing after
        the lookup still pages from the resolved position.

        :param session: Open conversation-DB session used to resolve the
            cursor row's position.
        :param stmt: The current SELECT statement to augment.
        :param cursor_id: The conversation ID acting as the page cursor,
            e.g. ``"conv_abc123"``.
        :param sort_col: Primary timestamp sort column.
        :param is_desc: ``True`` for descending, ``False`` for ascending.
        :param tiebreaker_col: Secondary sort column; must match the
            secondary ORDER BY column. See ``_tiebreaker_col`` in
            ``__init__`` for the SQLite/non-SQLite choice.
        :param forward: ``True`` for ``after`` cursors, ``False`` for
            ``before`` cursors.
        :returns: The statement with the cursor WHERE clause applied.
        :raises StaleCursorError: If the cursor row no longer exists (it
            was deleted between two page fetches).
        """
        # Point lookup on the (workspace_id, id) key. For the non-SQLite id
        # tiebreaker this re-selects cursor_id; for SQLite it fetches rowid.
        cursor_row = session.execute(
            select(sort_col, tiebreaker_col).where(
                SqlConversation.workspace_id == current_workspace_id(),
                SqlConversation.id == cursor_id,
            )
        ).first()
        if cursor_row is None:
            raise StaleCursorError(cursor_id)
        sort_val, tiebreaker_val = cursor_row
        # "after" (forward=True) = further in sort direction;
        # "before" (forward=False) = opposite of sort direction.
        #
        # Emitted as a ROW-VALUES comparison — ``(sort, tiebreak) < (:ts, :id)``
        # — not the equivalent ``sort < :ts OR (sort = :ts AND tiebreak < :id)``.
        # The two are semantically identical, but PostgreSQL can only turn the
        # row-values form into an index range condition; the OR form is left as
        # a residual Filter, so a deep cursor re-reads and discards every row
        # between the index start and the cursor (cost growing with cursor
        # depth, not page size). Row values are supported by every dialect the
        # store targets (PostgreSQL, SQLite >= 3.15, MySQL).
        row = tuple_(sort_col, tiebreaker_col)
        # Bind the tiebreaker with its column's type. Inside ``tuple_`` a bare
        # Python value gets no type context, so the ``Uuid16`` decorator never
        # runs and PostgreSQL is handed a hex string against a ``bytea``
        # column ("operator does not exist: bytea < character varying"). The
        # SQLite-rowid branch is an untyped ``literal_column``, whose plain int
        # value SQLAlchemy already binds correctly.
        cursor_tiebreaker = (
            literal(tiebreaker_val, tiebreaker_col.type)
            if isinstance(tiebreaker_col, QueryableAttribute)
            else tiebreaker_val
        )
        cursor_row_values = tuple_(literal(sort_val, sort_col.type), cursor_tiebreaker)
        descending_scan = is_desc if forward else not is_desc
        return stmt.where(row < cursor_row_values if descending_scan else row > cursor_row_values)

    def _locked_tree_rows(self, session: Session, ids: list[str]) -> list[SqlConversation]:
        query = (
            select(SqlConversation)
            .where(
                SqlConversation.workspace_id == current_workspace_id(),
                SqlConversation.id.in_(ids),
            )
            .order_by(SqlConversation.id)
        )
        if self._supports_for_update:
            query = query.with_for_update()
        return list(session.scalars(query))

    def move_subchat(self, conversation_id: str, parent_id: str | None) -> tuple[str, ...]:
        """Change the sidebar edge while preserving the source and the runner tree."""

        def move(session: Session) -> tuple[str, ...]:
            source = next(iter(self._locked_tree_rows(session, [conversation_id])), None)
            if source is None:
                raise ConversationNotFoundError(conversation_id)
            labels = _fetch_labels(session, conversation_id)
            if not is_sidebar_placement_chat(
                source.id, labels, source.agent_id, source.parent_conversation_id
            ):
                raise ValueError("Only an ordinary chat or human subchat can be moved")
            if source.archived:
                raise ValueError("Restore the chat before moving it")
            old_parent = subchat_sidebar_parent(conversation_id, labels)
            if old_parent is not None and old_parent != conversation_id:
                self._locked_tree_rows(session, [old_parent])
            ancestor = parent_id
            visited = {conversation_id}
            while ancestor is not None:
                if ancestor in visited:
                    raise ValueError("A chat cannot be moved under itself or a descendant")
                visited.add(ancestor)
                row = next(iter(self._locked_tree_rows(session, [ancestor])), None)
                if row is None:
                    if ancestor == parent_id:
                        raise ConversationNotFoundError(ancestor)
                    break
                ancestor_labels = _fetch_labels(session, ancestor)
                if ancestor == parent_id and (
                    row.archived
                    or not is_sidebar_placement_chat(
                        row.id, ancestor_labels, row.agent_id, row.parent_conversation_id
                    )
                ):
                    raise ValueError("Choose an active chat as the parent")
                ancestor = subchat_sidebar_parent(
                    ancestor, ancestor_labels, row.parent_conversation_id
                )
            if old_parent == parent_id:
                return ()
            now = now_epoch()
            _upsert_labels(session, conversation_id, {SIDEBAR_PARENT_LABEL: parent_id or ""}, now)
            source.updated_at = now
            return tuple(
                dict.fromkeys(value for value in (conversation_id, old_parent, parent_id) if value)
            )

        changed = run_write_transaction(self._conv_session_immediate, "move_subchat", move)
        if changed:
            session_change_signal.notify(*changed)
        return changed

    def _archive_tree(
        self,
        session: Session,
        root: SqlConversation,
        operation: str,
        can_archive_root: Callable[[str], bool],
        now: int,
    ) -> tuple[str, ...]:
        changed: list[str] = []
        visited = {root.id}
        frontier = [root]
        while frontier:
            parents = {row.id for row in frontier}
            for row in frontier:
                if row.archived:
                    continue
                row.archived = True
                row.updated_at = now
                _upsert_labels(
                    session,
                    row.id,
                    {ARCHIVED_AT_LABEL_KEY: str(now), ARCHIVE_OPERATION_LABEL_KEY: operation},
                    now,
                )
                changed.append(row.id)
            frontier = []
            parent_list = sorted(parents)
            for offset in range(0, len(parent_list), 500):
                batch = parent_list[offset : offset + 500]
                placed = select(SqlConversationLabel.conversation_id).where(
                    SqlConversationLabel.workspace_id == current_workspace_id(),
                    SqlConversationLabel.key.in_(_SIDEBAR_PARENT_KEYS),
                    SqlConversationLabel.value.in_(batch),
                )
                candidates = list(
                    session.scalars(
                        select(SqlConversation.id).where(
                            SqlConversation.workspace_id == current_workspace_id(),
                            or_(
                                SqlConversation.parent_conversation_id.in_(batch),
                                SqlConversation.id.in_(placed),
                            ),
                        )
                    )
                )
                for start in range(0, len(candidates), 500):
                    rows = self._locked_tree_rows(session, candidates[start : start + 500])
                    labels = _fetch_labels_bulk(
                        session, [row.id for row in rows if row.parent_conversation_id is None]
                    )
                    for row in rows:
                        if row.id in visited:
                            continue
                        if row.parent_conversation_id is not None:
                            if row.parent_conversation_id not in parents:
                                continue
                        elif subchat_sidebar_parent(
                            row.id, labels.get(row.id, {})
                        ) not in parents or not can_archive_root(row.id):
                            continue
                        visited.add(row.id)
                        frontier.append(row)
        return tuple(changed)

    def undo_archive(
        self, archive_operation: str, can_archive_root: Callable[[str], bool]
    ) -> tuple[str, ...]:
        """Keep independently archived rows and recompute ownership on restore."""

        def restore(session: Session) -> tuple[str, ...]:
            changed: list[str] = []
            stamped = list(
                session.scalars(
                    select(SqlConversationLabel.conversation_id).where(
                        SqlConversationLabel.workspace_id == current_workspace_id(),
                        SqlConversationLabel.key == ARCHIVE_OPERATION_LABEL_KEY,
                        SqlConversationLabel.value == archive_operation,
                    )
                )
            )
            now = now_epoch()
            for offset in range(0, len(stamped), 500):
                rows = self._locked_tree_rows(session, stamped[offset : offset + 500])
                labels = _fetch_labels_bulk(session, [row.id for row in rows])
                for row in rows:
                    if (
                        not row.archived
                        or labels.get(row.id, {}).get(ARCHIVE_OPERATION_LABEL_KEY)
                        != archive_operation
                        or not can_archive_root(row.root_conversation_id)
                    ):
                        continue
                    row.archived = False
                    row.updated_at = now
                    changed.append(row.id)
            for offset in range(0, len(changed), 500):
                session.execute(
                    delete(SqlConversationLabel).where(
                        SqlConversationLabel.workspace_id == current_workspace_id(),
                        SqlConversationLabel.conversation_id.in_(changed[offset : offset + 500]),
                        SqlConversationLabel.key.in_(
                            (ARCHIVED_AT_LABEL_KEY, ARCHIVE_OPERATION_LABEL_KEY)
                        ),
                    )
                )
            return tuple(changed)

        changed = run_write_transaction(self._conv_session_immediate, "undo_archive", restore)
        if changed:
            session_change_signal.notify(*changed)
        return changed

    def update_conversation_with_changes(
        self,
        conversation_id: str,
        title: str | None = None,
        reasoning_effort: str | None = None,
        _unset_reasoning_effort: bool = False,
        model_override: str | None = None,
        _unset_model_override: bool = False,
        cost_control_mode_override: str | None = None,
        _unset_cost_control_mode_override: bool = False,
        subagent_routing_override: str | None = None,
        _unset_subagent_routing_override: bool = False,
        harness_override: str | None = None,
        _unset_harness_override: bool = False,
        share_workspace_files: bool | None = None,
        terminal_launch_args: list[str] | None = None,
        archived: bool | None = None,
        reported_model: str | None = None,
        *,
        archive_operation: str | None = None,
        can_archive_root: Callable[[str], bool] | None = None,
        codex_service_tier: str | None = None,
        _unset_codex_service_tier: bool = False,
    ) -> ConversationUpdateResult | None:
        """
        Update mutable fields on a conversation.

        :param conversation_id: Unique conversation identifier,
            e.g. ``"conv_abc123"``.
        :param title: New title, or ``None`` to leave unchanged.
        :param reasoning_effort: Per-session reasoning effort,
            e.g. ``"high"``. ``None`` leaves unchanged.
        :param _unset_reasoning_effort: When ``True``, clear
            ``reasoning_effort`` to ``None``.
        :param model_override: Per-session LLM model override — the
            user's request, e.g. ``"claude-opus-4-7"``. ``None``
            leaves unchanged.
        :param _unset_model_override: When ``True``, clear
            ``model_override`` to ``None``.
        :param reported_model: The model the harness last reported the
            session is actually on, verbatim, e.g.
            ``"claude-opus-4-8[1m]"``. ``None`` leaves unchanged.
            No ``_unset`` variant — reports only ever move forward.
        :param cost_control_mode_override: Per-session cost-control
            switch, ``"on"`` or ``"off"``. ``None`` leaves unchanged.
        :param _unset_cost_control_mode_override: When ``True``, clear
            ``cost_control_mode_override`` to ``None``.
        :param subagent_routing_override: Per-session subagent-routing
            switch, ``"on"`` or ``"off"``. ``None`` leaves unchanged.
        :param _unset_subagent_routing_override: When ``True``, clear
            ``subagent_routing_override`` to ``None``, which reads as
            Default (the switch is two-state; nothing is inherited).
        :param harness_override: Per-session brain-harness override,
            e.g. ``"pi"``. ``None`` leaves unchanged.
        :param _unset_harness_override: When ``True``, clear
            ``harness_override`` to ``None`` (used to replace the
            ``"auto"`` sentinel after first-message routing resolves).
        :param share_workspace_files: Whether view-level collaborators may
            browse the workspace. ``True`` stores the share flag, ``False``
            clears it (back to edit-only), ``None`` leaves it unchanged.
        :param terminal_launch_args: Per-session native-terminal
            pass-through args, e.g.
            ``["--dangerously-skip-permissions"]``. ``None`` leaves
            unchanged; a list (including ``[]``) replaces the stored
            value wholesale (resume is last-write-wins, never an
            append). JSON-encoded into the column.
        :param archived: New archived state. ``True`` archives,
            ``False`` unarchives, ``None`` leaves unchanged.
        :returns: The updated conversation and requested model-setting change
            flags, or ``None`` if the conversation does not exist.
        """
        now = now_epoch()
        encoded_terminal_launch_args = (
            json.dumps(terminal_launch_args) if terminal_launch_args is not None else None
        )

        # Two transactions: AP (the conversation row, which carries the agent
        # binding + per-session override blob) and Triune (metadata).
        def update_ap(
            ap_sess: Session,
        ) -> tuple[SqlConversation, dict[str, str], bool, bool, tuple[str, ...]] | None:
            row_query = select(SqlConversation).where(
                SqlConversation.workspace_id == current_workspace_id(),
                SqlConversation.id == conversation_id,
            )
            if self._supports_for_update:
                row_query = row_query.with_for_update()
            row = ap_sess.scalar(row_query)
            if not row:
                return None
            ap_changed = False
            if title is not None:
                row.title = title or ""
                ap_changed = True
            # This pure JSON merge stays beside the locked read so partial updates
            # preserve keys changed by another writer. It is deterministic on replay.
            overrides = _decode_session_overrides(row.session_overrides)
            overrides_changed = False
            reasoning_effort_changed = False
            model_override_changed = False
            previous_model = overrides["model_override"] or overrides["reported_model"]
            if _unset_codex_service_tier or codex_service_tier is not None:
                overrides["codex_service_tier"] = (
                    None if _unset_codex_service_tier else codex_service_tier
                )
                overrides_changed = True
            if _unset_reasoning_effort:
                reasoning_effort_changed = overrides["reasoning_effort"] is not None
                overrides["reasoning_effort"] = None
                overrides_changed = True
            elif reasoning_effort is not None:
                reasoning_effort_changed = overrides["reasoning_effort"] != reasoning_effort
                overrides["reasoning_effort"] = reasoning_effort
                overrides_changed = True
            if _unset_model_override:
                model_override_changed = overrides["model_override"] is not None
                overrides["model_override"] = None
                overrides_changed = True
            elif model_override is not None:
                model_override_changed = overrides["model_override"] != model_override
                overrides["model_override"] = model_override
                overrides_changed = True
            if reported_model is not None:
                # The first native report can confirm a launch-time selection.
                # Later reports also cover switches made directly in the terminal.
                prior_report = overrides["reported_model"] or previous_model
                if (
                    overrides["codex_service_tier"] == "priority"
                    and prior_report
                    and prior_report != reported_model
                ):
                    overrides["codex_service_tier"] = "default"
                overrides["reported_model"] = reported_model
                overrides_changed = True
            if (
                model_override_changed
                and overrides["codex_service_tier"] == "priority"
                and (_unset_model_override or model_override != previous_model)
            ):
                overrides["codex_service_tier"] = "default"
            if _unset_cost_control_mode_override:
                overrides["cost_control_mode_override"] = None
                overrides_changed = True
            elif cost_control_mode_override is not None:
                overrides["cost_control_mode_override"] = cost_control_mode_override
                overrides_changed = True
            if _unset_subagent_routing_override:
                overrides["subagent_routing_override"] = None
                overrides_changed = True
            elif subagent_routing_override is not None:
                overrides["subagent_routing_override"] = subagent_routing_override
                overrides_changed = True
            if _unset_harness_override:
                overrides["harness_override"] = None
                overrides_changed = True
            elif harness_override is not None:
                overrides["harness_override"] = harness_override
                overrides_changed = True
            # Two-state flag: True stores ``"on"``, False clears it (edit-only
            # again), None leaves it untouched.
            if share_workspace_files is not None:
                overrides["share_workspace_files"] = "on" if share_workspace_files else None
                overrides_changed = True
            if overrides_changed:
                row.session_overrides = _encode_session_overrides(overrides)
                ap_changed = True
            archive_changed_ids: tuple[str, ...] = ()
            if archived and archive_operation is not None and can_archive_root is not None:
                archive_changed_ids = self._archive_tree(
                    ap_sess, row, archive_operation, can_archive_root, now
                )
            elif archived is not None and archived != row.archived:
                # archived lives on the AP conversations row; a visible state change.
                # Record the archive time as a label on the false->true transition
                # only, so a redundant re-archive PATCH can't reset the retention
                # clock; unarchiving clears it. Same transaction as the flag, and
                # ahead of the _fetch_labels below, so the response carries it.
                if archived:
                    _upsert_labels(
                        ap_sess, conversation_id, {ARCHIVED_AT_LABEL_KEY: str(now)}, now
                    )
                else:
                    ap_sess.execute(
                        delete(SqlConversationLabel).where(
                            SqlConversationLabel.workspace_id == current_workspace_id(),
                            SqlConversationLabel.conversation_id == conversation_id,
                            SqlConversationLabel.key.in_(
                                (ARCHIVED_AT_LABEL_KEY, ARCHIVE_OPERATION_LABEL_KEY)
                            ),
                        )
                    )
                row.archived = archived
                ap_changed = True
                archive_changed_ids = (row.id,)
            if ap_changed:
                row.updated_at = now
            labels = _fetch_labels(ap_sess, conversation_id)
            return (
                row,
                labels,
                reasoning_effort_changed,
                model_override_changed,
                archive_changed_ids,
            )

        ap_result = run_write_transaction(
            self._conv_session_immediate,
            "update_conversation",
            update_ap,
        )
        if ap_result is None:
            return None
        row, labels, reasoning_effort_changed, model_override_changed, archive_changed_ids = (
            ap_result
        )
        if archive_changed_ids:
            session_change_signal.notify(*archive_changed_ids)
        if terminal_launch_args is not None:
            recreated_metadata_kind = encode_conversation_kind(
                "sub_agent" if row.parent_conversation_id else "default"
            )

            def update_metadata(meta_sess: Session) -> SqlConversationMetadata:
                meta = meta_sess.get(
                    SqlConversationMetadata, (current_workspace_id(), conversation_id)
                )
                if meta is None:
                    # Orphaned conversation (a crash between the AP and
                    # metadata transactions during creation left no metadata
                    # row). Recreate it rather than silently dropping the
                    # update; kind derives from the parent pointer, same as
                    # at creation.
                    _logger.warning(
                        "conversation %s has no metadata row; recreating it",
                        conversation_id,
                    )
                    meta = SqlConversationMetadata(
                        id=conversation_id,
                        kind=recreated_metadata_kind,
                    )
                    meta_sess.add(meta)
                meta.terminal_launch_args = encoded_terminal_launch_args
                return meta

            meta = run_write_transaction(
                self._session_immediate,
                "update_conversation_metadata",
                update_metadata,
            )
        else:
            meta = self._get_meta(conversation_id)
        return ConversationUpdateResult(
            conversation=_to_conversation(row, meta, labels),
            reasoning_effort_changed=reasoning_effort_changed,
            model_override_changed=model_override_changed,
            archive_changed_ids=archive_changed_ids,
        )

    def update_conversation(
        self,
        conversation_id: str,
        title: str | None = None,
        reasoning_effort: str | None = None,
        _unset_reasoning_effort: bool = False,
        model_override: str | None = None,
        _unset_model_override: bool = False,
        cost_control_mode_override: str | None = None,
        _unset_cost_control_mode_override: bool = False,
        subagent_routing_override: str | None = None,
        _unset_subagent_routing_override: bool = False,
        harness_override: str | None = None,
        _unset_harness_override: bool = False,
        share_workspace_files: bool | None = None,
        terminal_launch_args: list[str] | None = None,
        archived: bool | None = None,
        reported_model: str | None = None,
        *,
        codex_service_tier: str | None = None,
        _unset_codex_service_tier: bool = False,
    ) -> Conversation | None:
        """Update a conversation, preserving the legacy return contract."""
        result = self.update_conversation_with_changes(
            conversation_id=conversation_id,
            title=title,
            reasoning_effort=reasoning_effort,
            _unset_reasoning_effort=_unset_reasoning_effort,
            codex_service_tier=codex_service_tier,
            _unset_codex_service_tier=_unset_codex_service_tier,
            model_override=model_override,
            _unset_model_override=_unset_model_override,
            cost_control_mode_override=cost_control_mode_override,
            _unset_cost_control_mode_override=_unset_cost_control_mode_override,
            subagent_routing_override=subagent_routing_override,
            _unset_subagent_routing_override=_unset_subagent_routing_override,
            harness_override=harness_override,
            _unset_harness_override=_unset_harness_override,
            share_workspace_files=share_workspace_files,
            terminal_launch_args=terminal_launch_args,
            archived=archived,
            reported_model=reported_model,
        )
        return result.conversation if result is not None else None

    def restore_session_settings_if_matches(
        self,
        conversation_id: str,
        *,
        previous: Conversation,
        attempted: Conversation,
        restore_effort: bool = True,
        restore_model: bool = False,
    ) -> None:
        """Roll back refused settings under the row lock, retaining newer field values."""
        settings: dict[str, tuple[str | None, str | None]] = {}
        if restore_effort:
            settings["reasoning_effort"] = (attempted.reasoning_effort, previous.reasoning_effort)
        if restore_model:
            settings["model_override"] = (attempted.model_override, previous.model_override)
        if not settings:
            return

        def restore(session: Session) -> None:
            query = select(SqlConversation).where(
                SqlConversation.workspace_id == current_workspace_id(),
                SqlConversation.id == conversation_id,
            )
            if self._supports_for_update:
                query = query.with_for_update()
            row = session.scalar(query)
            if row is None:
                return
            overrides = _decode_session_overrides(row.session_overrides)
            changed = False
            for key, (expected, original) in settings.items():
                if overrides.get(key) == expected and expected != original:
                    overrides[key] = original
                    changed = True
            if changed:
                row.session_overrides = _encode_session_overrides(overrides)
                row.updated_at = now_epoch()

        run_write_transaction(
            self._conv_session_immediate, "restore_session_settings_if_matches", restore
        )

    def clear_model_override_if_matches(
        self,
        conversation_id: str,
        expected_model_override: str,
    ) -> bool:
        """Clear only a matching model selection with an atomic settings compare-and-swap."""
        workspace_id = current_workspace_id()
        with self._conv_session("clear_model_override_if_matches") as session:
            original = session.scalar(
                select(SqlConversation.session_overrides).where(
                    SqlConversation.workspace_id == workspace_id,
                    SqlConversation.id == conversation_id,
                )
            )
            overrides: dict[str, Any] = json.loads(original) if original else {}
            if overrides.get("model_override") != expected_model_override:
                return False
            del overrides["model_override"]
            if overrides.get("codex_service_tier") == "priority":
                overrides["codex_service_tier"] = "default"
            encoded = json.dumps(overrides, separators=(",", ":")) if overrides else None
            unchanged = SqlConversation.session_overrides == original
            if self._conv_engine.dialect.name == "mysql":
                # MySQL text collations can equate distinct, case-only model selections.
                unchanged = SqlConversation.session_overrides.cast(LargeBinary) == (
                    original.encode("utf-8") if original is not None else None
                )
            # Comparing the whole blob preserves concurrent updates to sibling settings too.
            result = cast(
                _RowCountResult,
                session.execute(
                    update(SqlConversation)
                    .where(
                        SqlConversation.workspace_id == workspace_id,
                        SqlConversation.id == conversation_id,
                        unchanged,
                    )
                    .values(session_overrides=encoded, updated_at=now_epoch())
                ),
            )
            return result.rowcount == 1

    def rename_conversation_if_title_matches(
        self,
        conversation_id: str,
        expected_title: str,
        title: str,
    ) -> Conversation | None:
        """Rename a conversation with an atomic title compare-and-swap."""
        updated_at = now_epoch()

        def write(session: Session) -> bool:
            result = cast(
                _RowCountResult,
                session.execute(
                    update(SqlConversation)
                    .where(
                        SqlConversation.workspace_id == current_workspace_id(),
                        SqlConversation.id == conversation_id,
                        SqlConversation.title == expected_title,
                    )
                    .values(
                        title=title,
                        updated_at=updated_at,
                    )
                ),
            )
            return result.rowcount == 1

        if not run_write_transaction(
            self._conv_session_immediate,
            "rename_conversation_if_title_matches",
            write,
        ):
            return None
        # Bulk UPDATE leaves no in-session ORM row to reuse; re-read.
        return self.get_conversation(conversation_id)

    def set_task_summary(self, conversation_id: str, task_summary: str) -> Conversation | None:
        """Set a human-readable task summary on a sub-agent conversation."""

        def write(session: Session) -> bool:
            result = cast(
                _RowCountResult,
                session.execute(
                    update(SqlConversationMetadata)
                    .where(
                        SqlConversationMetadata.workspace_id == current_workspace_id(),
                        SqlConversationMetadata.id == conversation_id,
                    )
                    .values(task_summary=task_summary)
                ),
            )
            return result.rowcount == 1

        if not run_write_transaction(self._session_immediate, "set_task_summary", write):
            return None
        return self.get_conversation(conversation_id)

    def set_runner_id(self, conversation_id: str, runner_id: str) -> bool:
        """
        Pin a conversation to a runner via atomic
        ``UPDATE ... WHERE runner_id IS NULL``.

        See :meth:`ConversationStore.set_runner_id` for the
        contract. Implementation: a single ``UPDATE`` statement
        whose ``WHERE`` clause matches both the conversation id
        and ``runner_id IS NULL``. Concurrent first-dispatches
        racing to pin the same conversation are serialized by
        the database — exactly one wins, the other's UPDATE
        affects zero rows and returns ``False``. The caller can
        then re-read the row to discover the winning runner.

        :param conversation_id: Conversation to pin.
        :param runner_id: Runner UUID to pin to.
        :returns: ``True`` if this call won the race and
            transitioned the row from NULL → ``runner_id``;
            ``False`` if the row was already pinned or doesn't
            exist.
        """
        from sqlalchemy import update

        def write(session: Session) -> bool:
            stmt = (
                update(SqlConversationMetadata)
                .where(
                    SqlConversationMetadata.workspace_id == current_workspace_id(),
                    SqlConversationMetadata.id == conversation_id,
                )
                .where(SqlConversationMetadata.runner_id.is_(None))
                .values(runner_id=runner_id)
            )
            result = cast(_RowCountResult, session.execute(stmt))
            return result.rowcount == 1

        return run_write_transaction(self._session_immediate, "set_runner_id", write)

    def touch_runner_liveness(self, runner_ids: list[str], now: int) -> None:
        """
        Stamp ``runner_last_seen`` for sessions bound to live runners.

        One bulk ``UPDATE`` on ``triune_conversation_metadata``, so
        ``conversations.updated_at`` (sidebar ordering) is untouched by
        construction. See the abstract method.

        :param runner_ids: Runner ids with a live tunnel. Empty = no-op.
        :param now: Epoch seconds to stamp.
        """
        if not runner_ids:
            return
        from sqlalchemy import update

        def write(session: Session) -> None:
            session.execute(
                update(SqlConversationMetadata)
                .where(
                    SqlConversationMetadata.workspace_id == current_workspace_id(),
                    SqlConversationMetadata.runner_id.in_(runner_ids),
                )
                .values(runner_last_seen=now)
            )

        run_write_transaction(self._session_immediate, "touch_runner_liveness", write)

    def clear_runner_liveness(self, runner_id: str, not_after: int | None = None) -> None:
        """
        Clear ``runner_last_seen`` for sessions bound to a runner.

        Lives on ``triune_conversation_metadata``, so ``conversations.updated_at``
        (sidebar ordering) is untouched by construction. See the abstract method.

        :param runner_id: The disconnected runner's id.
        :param not_after: When given, skip a row whose stamp is newer —
            another replica already re-stamped it after the runner
            reconnected there.
        """
        from sqlalchemy import update

        def write(session: Session) -> None:
            stmt = update(SqlConversationMetadata).where(
                SqlConversationMetadata.workspace_id == current_workspace_id(),
                SqlConversationMetadata.runner_id == runner_id,
            )
            if not_after is not None:
                stmt = stmt.where(
                    or_(
                        SqlConversationMetadata.runner_last_seen.is_(None),
                        SqlConversationMetadata.runner_last_seen <= not_after,
                    )
                )
            session.execute(stmt.values(runner_last_seen=None))

        run_write_transaction(self._session_immediate, "clear_runner_liveness", write)

    def set_session_live_status(self, conversation_id: str, status: str) -> None:
        """
        Persist the relay-observed turn status for one session.

        Lives on ``triune_conversation_metadata``, so ``conversations.updated_at``
        (sidebar ordering) is untouched by construction. See the abstract method.

        :param conversation_id: Session/conversation identifier.
        :param status: One of ``enum_codecs.SESSION_LIVE_STATUS``.
        """
        from sqlalchemy import update

        encoded_status = encode_session_live_status(status)

        def write(session: Session) -> None:
            session.execute(
                update(SqlConversationMetadata)
                .where(
                    SqlConversationMetadata.workspace_id == current_workspace_id(),
                    SqlConversationMetadata.id == conversation_id,
                )
                .values(live_status=encoded_status)
            )

        run_write_transaction(self._session_immediate, "set_session_live_status", write)

    def settle_intentionally_stopped_session(self, conversation_id: str, runner_id: str) -> bool:
        """Settle stop intent without overwriting a replacement runner or failure."""

        def write(session: Session) -> bool:
            result = cast(
                _RowCountResult,
                session.execute(
                    update(SqlConversationMetadata)
                    .where(
                        SqlConversationMetadata.workspace_id == current_workspace_id(),
                        SqlConversationMetadata.id == conversation_id,
                        SqlConversationMetadata.runner_id == runner_id,
                        or_(
                            SqlConversationMetadata.live_status.is_(None),
                            SqlConversationMetadata.live_status.in_(
                                [
                                    encode_session_live_status("idle"),
                                    encode_session_live_status("running"),
                                    encode_session_live_status("waiting"),
                                ]
                            ),
                        ),
                    )
                    .values(live_status=encode_session_live_status("idle"))
                ),
            )
            return result.rowcount == 1

        return run_write_transaction(
            self._session_immediate, "settle_intentionally_stopped_session", write
        )

    def settle_orphaned_live_status(
        self, conversation_id: str, runner_id: str, stale_before: int
    ) -> bool:
        """Settle a stale running row still bound to the observed runner."""

        def write(session: Session) -> bool:
            result = cast(
                _RowCountResult,
                session.execute(
                    update(SqlConversationMetadata)
                    .where(
                        SqlConversationMetadata.workspace_id == current_workspace_id(),
                        SqlConversationMetadata.id == conversation_id,
                        SqlConversationMetadata.runner_id == runner_id,
                        SqlConversationMetadata.live_status.in_(
                            [
                                encode_session_live_status("running"),
                                encode_session_live_status("waiting"),
                            ]
                        ),
                        or_(
                            SqlConversationMetadata.runner_last_seen.is_(None),
                            SqlConversationMetadata.runner_last_seen < stale_before,
                        ),
                    )
                    .values(live_status=encode_session_live_status("idle"))
                ),
            )
            return result.rowcount == 1

        return run_write_transaction(self._session_immediate, "settle_orphaned_live_status", write)

    def set_pending_elicitation_count(
        self,
        conversation_id: str,
        count: int,
        *,
        approval_attempts: list[tuple[str, str, str]] | None = None,
    ) -> None:
        """
        Persist the outstanding elicitation count for one session.

        Lives on ``triune_conversation_metadata``, so ``conversations.updated_at``
        (sidebar ordering) is untouched by construction. See the abstract method.

        :param conversation_id: Session/conversation identifier.
        :param count: Outstanding elicitations, ``>= 0``.
        """
        from sqlalchemy import update

        def write(session: Session) -> None:
            from triune.db.db_models import SqlApprovalDelivery
            from triune.server.approval_delivery_store import held_approval_count

            held = held_approval_count(session, conversation_id)
            settled = 0
            for target_id, eid, attempt_id in approval_attempts or []:
                attempt = session.get(
                    SqlApprovalDelivery, (current_workspace_id(), target_id, eid)
                )
                if (
                    attempt is not None
                    and attempt.state == "accepted"
                    and json.loads(attempt.payload)["identity"]["attempt_id"] == attempt_id
                ):
                    settled += 1
            session.execute(
                update(SqlConversationMetadata)
                .where(
                    SqlConversationMetadata.workspace_id == current_workspace_id(),
                    SqlConversationMetadata.id == conversation_id,
                )
                .values(pending_elicitation_count=max(count - settled, held))
            )

        run_write_transaction(self._session_immediate, "set_pending_elicitation_count", write)

    def replace_runner_id(
        self, conversation_id: str, runner_id: str | None, *, expected_runner_id: str | None = None
    ) -> Conversation:
        """
        Atomically overwrite ``conversations.runner_id``.

        Public ``PATCH /v1/sessions/{id}`` callers validate
        session-scoped agent ownership in the route before calling
        this method. Internal sub-agent code may also use this to
        rebind child conversations to their parent's current runner.

        :param conversation_id: Session/conversation identifier,
            e.g. ``"conv_abc123"``.
        :param runner_id: New runner id, e.g. ``"runner_abc123"``, or None to detach.
        :returns: The updated :class:`Conversation`.
        :raises ConversationNotFoundError: If no conversation row
            exists for ``conversation_id``.
        """

        def write(session: Session) -> SqlConversationMetadata:
            meta = session.get(SqlConversationMetadata, (current_workspace_id(), conversation_id))
            if meta is None:
                raise ConversationNotFoundError(
                    f"conversation {conversation_id!r} does not exist",
                )
            if expected_runner_id is None:
                meta.runner_id = runner_id
            else:
                session.execute(
                    update(SqlConversationMetadata)
                    .where(
                        SqlConversationMetadata.workspace_id == current_workspace_id(),
                        SqlConversationMetadata.id == conversation_id,
                        SqlConversationMetadata.runner_id == expected_runner_id,
                    )
                    .values(runner_id=runner_id)
                )
                session.refresh(meta)
            return meta

        meta = run_write_transaction(self._session_immediate, "replace_runner_id", write)
        with self._conv_session("replace_runner_id") as ap_sess:
            ap_row = ap_sess.get(SqlConversation, (current_workspace_id(), conversation_id))
            if ap_row is None:
                raise ConversationNotFoundError(
                    f"conversation {conversation_id!r} does not exist",
                )
            labels = _fetch_labels(ap_sess, conversation_id)
        return _to_conversation(ap_row, meta, labels)

    def rebind_codex_native_child_runner(
        self,
        conversation_id: str,
        *,
        parent_id: str,
        thread_id: str,
        authenticated_runner_id: str | None,
        expected_child_runner_id: str | None,
    ) -> bool:
        """Reconcile an ordinary Codex child using its exact persisted thread identity."""
        return self._rebind_native_child_runner(
            conversation_id,
            parent_id=parent_id,
            native_id=thread_id,
            identity="codex",
            authenticated_runner_id=authenticated_runner_id,
            expected_child_runner_id=expected_child_runner_id,
        )

    def rebind_claude_native_child_runner(
        self,
        conversation_id: str,
        *,
        parent_id: str,
        subagent_id: str,
        authenticated_runner_id: str | None,
        expected_child_runner_id: str | None,
    ) -> bool:
        """Reconcile an ordinary Claude child using its exact persisted subagent identity."""
        return self._rebind_native_child_runner(
            conversation_id,
            parent_id=parent_id,
            native_id=subagent_id,
            identity="claude",
            authenticated_runner_id=authenticated_runner_id,
            expected_child_runner_id=expected_child_runner_id,
        )

    def recover_claude_native_child_identity(
        self,
        conversation_id: str,
        *,
        parent_id: str,
        subagent_id: str,
        agent_type: str,
        description: str,
        tool_use_id: str,
        authenticated_runner_id: str | None,
        expected_child_runner_id: str | None,
    ) -> bool:
        """Recover only an unchanged unlabeled creation; never infer runner ownership."""
        return self._rebind_native_child_runner(
            conversation_id,
            parent_id=parent_id,
            native_id=subagent_id,
            identity="claude",
            authenticated_runner_id=authenticated_runner_id,
            expected_child_runner_id=expected_child_runner_id,
            claude_recovery=(
                f"{agent_type}:{subagent_id}",
                {
                    WRAPPER_LABEL_KEY: "claude-code-native-ui-subagent",
                    "triune.claude_native.subagent_id": subagent_id,
                    "triune.claude_native.tool_use_id": tool_use_id,
                    "triune.claude_native.description": description,
                },
            ),
        )

    def _rebind_native_child_runner(
        self,
        conversation_id: str,
        *,
        parent_id: str,
        native_id: str,
        identity: Literal["codex", "claude"],
        authenticated_runner_id: str | None,
        expected_child_runner_id: str | None,
        claude_recovery: tuple[str, dict[str, str]] | None = None,
    ) -> bool:
        """Hold native identity locks across the atomic parent/child binding check."""
        from triune.harnesses.codex_native.side_chat import is_side_chat_child

        if authenticated_runner_id == "" or not native_id or conversation_id == parent_id:
            return False
        if identity == "codex":
            wrapper = "codex-native-ui-subagent"
            native_id_label = "triune.codex_native.subagent_thread_id"
        elif identity == "claude":
            wrapper = "claude-code-native-ui-subagent"
            native_id_label = "triune.claude_native.subagent_id"
        else:
            return False
        query_name = (
            "recover_claude_native_child_identity"
            if claude_recovery is not None
            else f"rebind_{identity}_native_child_runner"
        )
        workspace_id = current_workspace_id()
        metadata_fence: ExitStack | None = None

        def bind_metadata(session: Session, recovering_unlabeled: bool) -> bool:
            query = (
                select(SqlConversationMetadata)
                .where(
                    SqlConversationMetadata.workspace_id == workspace_id,
                    SqlConversationMetadata.id.in_([parent_id, conversation_id]),
                )
                .order_by(SqlConversationMetadata.id)
            )
            if self._meta_supports_for_update:
                query = query.with_for_update()
            rows = {row.id: row for row in session.scalars(query)}
            parent = rows.get(parent_id)
            child = rows.get(conversation_id)
            if (
                parent is None
                or child is None
                or parent.runner_id != authenticated_runner_id
                or child.runner_id != expected_child_runner_id
                or child.kind != encode_conversation_kind("sub_agent")
                or child.host_id is not None
            ):
                return False
            if recovering_unlabeled:
                # Missing identity can be recovered only without assigning a runner.
                return child.runner_id == parent.runner_id
            if authenticated_runner_id is None:
                # Legacy unbound registrations carry no runner authority.
                return child.runner_id is None
            child.runner_id = authenticated_runner_id
            return True

        def check_identity(session: Session) -> bool:
            query = select(SqlConversation).where(
                SqlConversation.workspace_id == workspace_id,
                SqlConversation.id.in_([parent_id, conversation_id])
                if claude_recovery is not None
                else SqlConversation.id == conversation_id,
            )
            label_query = select(SqlConversationLabel).where(
                SqlConversationLabel.workspace_id == workspace_id,
                SqlConversationLabel.conversation_id == conversation_id,
            )
            if self._supports_for_update:
                query = query.order_by(SqlConversation.id).with_for_update()
            rows = {row.id: row for row in session.scalars(query)}
            child = rows.get(conversation_id)
            parent = rows.get(parent_id)
            labels = {row.key: row.value for row in session.scalars(label_query)}
            recovering_unlabeled = (
                claude_recovery is not None
                and not labels
                and child is not None
                and child.title == claude_recovery[0]
                and parent is not None
                and child.agent_id is not None
                and child.agent_id == parent.agent_id
            )
            if (
                child is None
                or child.parent_conversation_id != parent_id
                or (
                    not recovering_unlabeled
                    and (
                        labels.get(WRAPPER_LABEL_KEY) != wrapper
                        or labels.get(native_id_label) != native_id
                    )
                )
                or labels.get(SIDE_CHAT_LABEL_KEY)
                or is_side_chat_child(labels)
            ):
                return False
            if self._conv_engine is self._engine:
                accepted = bind_metadata(session, recovering_unlabeled)
            elif recovering_unlabeled:
                # Identity is the sole write. Hold its binding fence through AP commit.
                assert metadata_fence is not None
                metadata_session = metadata_fence.enter_context(
                    self._session_immediate("recover_claude_native_child_identity")
                )
                accepted = bind_metadata(metadata_session, True)
            else:
                # Keep the AP identity locks until metadata commits in split stores.
                accepted = run_write_transaction(
                    self._session_immediate,
                    query_name,
                    lambda metadata_session: bind_metadata(metadata_session, recovering_unlabeled),
                )
            if accepted and recovering_unlabeled and claude_recovery is not None:
                _upsert_labels(session, conversation_id, claude_recovery[1], now_epoch())
            return accepted

        if claude_recovery is not None and self._conv_engine is not self._engine:
            conversation_sessions = self._conv_session_immediate

            class RecoverySessions:
                engine = conversation_sessions.engine
                query_name_prefix = conversation_sessions.query_name_prefix

                @contextmanager
                def __call__(self, query_name: str) -> Iterator[Session]:
                    nonlocal metadata_fence
                    # Each retry releases both transactions before reacquiring identity.
                    with (
                        ExitStack() as metadata_fence,
                        conversation_sessions(query_name) as session,
                    ):
                        yield session

            return run_write_transaction(RecoverySessions(), query_name, check_identity)
        return run_write_transaction(self._conv_session_immediate, query_name, check_identity)

    def clear_runner_id(self, conversation_id: str) -> Conversation:
        """
        Null out ``conversations.runner_id``. Atomic last-write-wins.

        :param conversation_id: Session/conversation identifier,
            e.g. ``"conv_abc123"``.
        :returns: The updated :class:`Conversation`.
        :raises ConversationNotFoundError: If no conversation row
            exists for ``conversation_id``.
        """

        def write(session: Session) -> SqlConversationMetadata:
            meta = session.get(SqlConversationMetadata, (current_workspace_id(), conversation_id))
            if meta is None:
                raise ConversationNotFoundError(
                    f"conversation {conversation_id!r} does not exist",
                )
            meta.runner_id = None
            return meta

        meta = run_write_transaction(self._session_immediate, "clear_runner_id", write)
        with self._conv_session("clear_runner_id") as ap_sess:
            ap_row = ap_sess.get(SqlConversation, (current_workspace_id(), conversation_id))
            if ap_row is None:
                raise ConversationNotFoundError(
                    f"conversation {conversation_id!r} does not exist",
                )
            labels = _fetch_labels(ap_sess, conversation_id)
        return _to_conversation(ap_row, meta, labels)

    def supports_atomic_host_switch(self) -> bool:
        """Host metadata and the host-specific settings must commit together."""
        return self._engine is self._conv_engine

    @staticmethod
    def _has_model_context(session: Session, conversation_id: str, since: int = 0) -> bool:
        """Whether committed items from *since* on carry context a native harness must see."""
        return (
            session.scalar(
                select(SqlConversationItem.id)
                .where(
                    SqlConversationItem.workspace_id == current_workspace_id(),
                    SqlConversationItem.conversation_id == conversation_id,
                    SqlConversationItem.position >= since,
                    SqlConversationItem.type.not_in(_NON_CONTEXT_ITEM_TYPES),
                    SqlConversationItem.response_id.not_in(NON_TRANSCRIPT_RESPONSE_IDS),
                )
                .limit(1)
            )
            is not None
        )

    def has_model_context(self, conversation_id: str) -> bool:
        """Whether switching this chat requires a rebuilt native recording."""
        with self._session("has_model_context") as session:
            return self._has_model_context(session, conversation_id)

    @staticmethod
    def _replace_binding_labels(
        session: Session, conversation_id: str, old: dict[str, str], new: dict[str, str]
    ) -> None:
        session.execute(
            delete(SqlConversationLabel).where(
                SqlConversationLabel.workspace_id == current_workspace_id(),
                SqlConversationLabel.conversation_id == conversation_id,
                SqlConversationLabel.key.in_(old),
            )
        )
        if new:
            _upsert_labels(session, conversation_id, new, now_epoch())

    def switch_native_agent(
        self,
        previous: Conversation,
        *,
        phase: Literal["reserve", "confirm"],
        runner_id: str,
        agent_id: str,
        harness: str,
        account_id: str | None,
        launch_args: list[str] | None,
        presentation: dict[str, str],
        operation_id: str,
    ) -> None:
        """Reserve one runner generation, then accept it once it proved its recording."""
        if not self.supports_atomic_host_switch():
            raise TriuneError(
                "Switching requires a single session database", code=ErrorCode.CONFLICT
            )
        bridge_key = f"triune.{harness.replace('-', '_')}.bridge_id"
        bridge_id = f"{previous.id}:switch:{operation_id}"

        def write(session: Session) -> None:
            identity = (current_workspace_id(), previous.id)
            row = session.get(SqlConversation, identity, with_for_update=True)
            meta = session.get(SqlConversationMetadata, identity, with_for_update=True)
            if row is None or meta is None:
                raise _switch_conflict()
            labels = _fetch_labels(session, previous.id)
            current = _to_conversation(row, meta, labels)
            if (
                (current.host_id, current.workspace, current.git_branch)
                != (previous.host_id, previous.workspace, previous.git_branch)
                or current.archived
                or current.parent_conversation_id
                or current.inference_snapshot is not None
                or current.live_status in ("running", "waiting", "launching")
                or current.pending_elicitation_count
                or session.scalar(
                    self._startup_rows(previous.id, PENDING_INPUT_RESPONSE_ID).limit(1)
                )
                is not None
            ):
                raise _switch_conflict()
            state = json.loads(meta.workspace_transition or "{}")
            if phase == "confirm":
                if harness == "claude-native" and launch_args:
                    reported = ["--permission-mode", labels.get(_CLAUDE_PERMISSION_LABEL)]
                    if current.terminal_launch_args != launch_args or launch_args != reported:
                        raise _switch_conflict()
                if (
                    state.get("id") != operation_id
                    or state.get("kind") != "native_switch"
                    or current.runner_id != runner_id
                    or current.agent_id != agent_id
                    or current.harness_override != harness
                    or labels.get(bridge_key) != bridge_id
                    or labels.get("triune.harness_account_id") != account_id
                    or any(labels.get(key) != value for key, value in presentation.items())
                ):
                    raise _switch_conflict()
                backup = state["_native_backup"]
                # Startup may append terminal and error notices, but a message the new
                # recording never saw would be lost to the target harness.
                if self._has_model_context(session, previous.id, backup["position"]) or (
                    not meta.external_session_id and self._has_model_context(session, previous.id)
                ):
                    raise _switch_conflict()
                meta.workspace_transition = backup["transition"]
                return

            old_labels = _binding_labels(labels)
            if (
                state.get("blocked")
                or current.workspace_transition != previous.workspace_transition
                or current.runner_id != previous.runner_id
                or current.agent_id != previous.agent_id
                or current.external_session_id != previous.external_session_id
                or current.harness_override != previous.harness_override
                or current.model_override != previous.model_override
                or current.reasoning_effort != previous.reasoning_effort
                or current.terminal_launch_args != previous.terminal_launch_args
                or not native_switch_labels_match(previous, current)
            ):
                raise _switch_conflict()
            if previous.runner_id and session.scalar(
                select(SqlConversationMetadata.id)
                .where(
                    SqlConversationMetadata.workspace_id == current_workspace_id(),
                    SqlConversationMetadata.runner_id == previous.runner_id,
                    SqlConversationMetadata.id != previous.id,
                )
                .limit(1)
            ):
                raise _switch_conflict()
            last_position = session.scalar(
                select(func.max(SqlConversationItem.position)).where(
                    SqlConversationItem.workspace_id == current_workspace_id(),
                    SqlConversationItem.conversation_id == previous.id,
                )
            )
            # Persist recovery material before the new runner can read the binding.
            backup = {
                "agent": row.agent_id,
                "overrides": row.session_overrides,
                "external": meta.external_session_id,
                "args": meta.terminal_launch_args,
                "labels": old_labels,
                "transition": meta.workspace_transition,
                "position": 0 if last_position is None else last_position + 1,
            }
            meta.workspace_transition = json.dumps(
                {
                    "id": operation_id,
                    "kind": "native_switch",
                    "phase": "starting",
                    "blocked": True,
                    "updated_at": time.time(),
                    "previous_workspace": meta.workspace,
                    "target_workspace": meta.workspace,
                    "previous_git_branch": meta.git_branch,
                    "_native_backup": backup,
                }
            )
            overrides = _decode_session_overrides(row.session_overrides)
            row.agent_id = agent_id
            row.session_overrides = _encode_session_overrides(
                {
                    "share_workspace_files": overrides["share_workspace_files"],
                    "harness_override": harness,
                    # A new account's catalog can default to the paid tier.
                    "codex_service_tier": "default" if harness == "codex-native" else None,
                }
            )
            meta.runner_id = runner_id
            meta.runner_last_seen = None
            meta.external_session_id = None
            # The new terminal starts in this approval mode, not one applied afterwards.
            meta.terminal_launch_args = None if launch_args is None else json.dumps(launch_args)
            updates = {**presentation, bridge_key: bridge_id}
            if account_id is not None:
                updates["triune.harness_account_id"] = account_id
            self._replace_binding_labels(session, previous.id, old_labels, updates)

        run_write_transaction(self._session_immediate, "switch_native_agent", write)

    def restore_native_switch(
        self, conversation_id: str, *, operation_id: str, runner_id: str
    ) -> None:
        """Return an unconfirmed switch to the binding saved when it was reserved."""

        def write(session: Session) -> None:
            identity = (current_workspace_id(), conversation_id)
            row = session.get(SqlConversation, identity, with_for_update=True)
            meta = session.get(SqlConversationMetadata, identity, with_for_update=True)
            state = json.loads(meta.workspace_transition or "{}") if meta else {}
            if (
                row is None
                or meta is None
                or state.get("id") != operation_id
                or state.get("kind") != "native_switch"
                or meta.runner_id != runner_id
            ):
                raise _switch_conflict()
            backup = state["_native_backup"]
            row.agent_id = backup["agent"]
            row.session_overrides = backup["overrides"]
            # A retired runner token must never regain authority.
            meta.runner_id = None
            meta.runner_last_seen = None
            meta.external_session_id = backup["external"]
            meta.terminal_launch_args = backup["args"]
            meta.workspace_transition = backup["transition"]
            self._replace_binding_labels(
                session,
                conversation_id,
                _binding_labels(_fetch_labels(session, conversation_id)),
                backup["labels"],
            )

        run_write_transaction(self._session_immediate, "restore_native_switch", write)

    def list_native_switches(self, host_id: str) -> list[str]:
        """List chats on a machine whose harness switch never settled."""
        with self._session("list_native_switches") as session:
            rows = session.execute(
                select(
                    SqlConversationMetadata.id, SqlConversationMetadata.workspace_transition
                ).where(
                    SqlConversationMetadata.workspace_id == current_workspace_id(),
                    SqlConversationMetadata.host_id == host_id,
                    SqlConversationMetadata.workspace_transition.is_not(None),
                )
            ).all()
        return [
            conversation_id
            for conversation_id, raw in rows
            if json.loads(raw).get("kind") == "native_switch"
        ]

    def switch_host_if_unchanged(
        self,
        previous: Conversation,
        *,
        phase: Literal["reserve", "confirm", "restore"],
        runner_id: str,
        host_id: str,
        workspace: str,
        worktree_label: str,
    ) -> bool:
        """Reserve authority before spawn, then settle only the matching generation."""
        if not self.supports_atomic_host_switch():
            return False

        def write(session: Session) -> bool:
            identity = (current_workspace_id(), previous.id)
            row = session.get(SqlConversation, identity, with_for_update=True)
            meta = session.get(SqlConversationMetadata, identity, with_for_update=True)
            if row is None or meta is None:
                return False
            current = _to_conversation(row, meta, _fetch_labels(session, previous.id))
            expected = (
                (previous.host_id, previous.runner_id, previous.workspace)
                if phase == "reserve"
                else (host_id, runner_id, workspace)
            )
            if (current.host_id, current.runner_id, current.workspace) != expected:
                return False
            overrides = json.loads(row.session_overrides or "{}")
            if phase == "restore":
                meta.host_id = previous.host_id
                meta.runner_id = previous.runner_id
                meta.runner_last_seen = previous.runner_last_seen
                meta.workspace = previous.workspace
                meta.git_branch = previous.git_branch
                if previous.model_override is not None:
                    overrides.setdefault("model_override", previous.model_override)
                if previous.reported_model is not None:
                    overrides["reported_model"] = previous.reported_model
                else:
                    overrides.pop("reported_model", None)
                row.session_overrides = (
                    json.dumps(overrides, separators=(",", ":")) if overrides else None
                )
                if worktree_label in previous.labels:
                    _upsert_labels(
                        session,
                        previous.id,
                        {worktree_label: previous.labels[worktree_label]},
                        now_epoch(),
                    )
                return True
            if (
                current.archived
                or current.live_status in ("running", "waiting", "launching")
                or current.pending_elicitation_count
                or current.workspace_transition != previous.workspace_transition
                or current.agent_id != previous.agent_id
                or current.harness_override != previous.harness_override
            ):
                return False
            if phase == "confirm":
                # Initialization can legitimately refresh runtime observation labels.
                return current.labels.get("triune.harness_account_id") == previous.labels.get(
                    "triune.harness_account_id"
                )
            if (
                current.git_branch != previous.git_branch
                or current.model_override != previous.model_override
                or current.labels != previous.labels
            ):
                return False
            # The runner can read this row before it acknowledges initialization.
            meta.host_id = host_id
            meta.runner_id = runner_id
            meta.runner_last_seen = None
            meta.workspace = workspace
            meta.git_branch = None
            overrides.pop("model_override", None)
            overrides.pop("reported_model", None)
            row.session_overrides = (
                json.dumps(overrides, separators=(",", ":")) if overrides else None
            )
            session.execute(
                delete(SqlConversationLabel).where(
                    SqlConversationLabel.workspace_id == current_workspace_id(),
                    SqlConversationLabel.conversation_id == previous.id,
                    SqlConversationLabel.key == worktree_label,
                )
            )
            return True

        changed = run_write_transaction(self._session_immediate, "switch_host", write)
        if changed and phase != "reserve":
            session_change_signal.notify(previous.id)
        return changed

    def clear_host_binding(self, conversation_id: str) -> Conversation:
        """
        NULL ``host_id``/``workspace``/``git_branch``/``runner_id`` together.

        Single-transaction full unbind — see
        :meth:`ConversationStore.clear_host_binding`. ``host_id`` and
        ``workspace`` are cleared together so the row never violates
        ``ck_conversations_workspace_required_for_host`` mid-update.

        :param conversation_id: Session/conversation identifier,
            e.g. ``"conv_abc123"``.
        :returns: The updated :class:`Conversation`.
        :raises ConversationNotFoundError: If no conversation row
            exists for ``conversation_id``.
        """

        def write(session: Session) -> SqlConversationMetadata:
            meta = session.get(SqlConversationMetadata, (current_workspace_id(), conversation_id))
            if meta is None:
                raise ConversationNotFoundError(
                    f"conversation {conversation_id!r} does not exist",
                )
            meta.host_id = None
            meta.workspace = None
            meta.git_branch = None
            meta.runner_id = None
            return meta

        meta = run_write_transaction(self._session_immediate, "clear_host_binding", write)
        with self._conv_session("clear_host_binding") as ap_sess:
            ap_row = ap_sess.get(SqlConversation, (current_workspace_id(), conversation_id))
            if ap_row is None:
                raise ConversationNotFoundError(
                    f"conversation {conversation_id!r} does not exist",
                )
            labels = _fetch_labels(ap_sess, conversation_id)
        return _to_conversation(ap_row, meta, labels)

    def list_runner_session_statuses(
        self, runner_id: str, *, after: str | None = None, limit: int = 200
    ) -> list[tuple[str, str | None]]:
        """Page teardown candidates through the workspace/runner/session-ID index."""
        if not 1 <= limit <= 1000:
            raise ValueError("limit must be between 1 and 1000")
        statement = select(SqlConversationMetadata.id, SqlConversationMetadata.live_status).where(
            SqlConversationMetadata.workspace_id == current_workspace_id(),
            SqlConversationMetadata.runner_id == runner_id,
        )
        if after is not None:
            statement = statement.where(SqlConversationMetadata.id > after)
        statement = statement.order_by(SqlConversationMetadata.id).limit(limit)
        with self._session("list_runner_session_statuses") as session:
            rows = session.execute(statement).all()
        statuses: list[tuple[str, str | None]] = []
        for session_id, status in rows:
            try:
                decoded = decode_session_live_status(status) if status is not None else None
            except ValueError:
                # A newer replica's status must not discard the rest of this page.
                _logger.debug(
                    "Unknown live status %r for session %s during runner teardown",
                    status,
                    session_id,
                )
                decoded = None
            statuses.append((session_id, decoded))
        return statuses

    def list_conversations_by_runner_id(
        self,
        runner_id: str,
    ) -> list[Conversation]:
        """
        Return all conversations bound to the given ``runner_id``.

        :param runner_id: Runner identifier, e.g.
            ``"runner_token_a1b2c3d4..."``.
        :returns: List of :class:`Conversation` entities.
        """
        with self._session("list_conversations_by_runner_id") as session:
            meta_rows = (
                session.execute(
                    select(SqlConversationMetadata).where(
                        SqlConversationMetadata.workspace_id == current_workspace_id(),
                        SqlConversationMetadata.runner_id == runner_id,
                    )
                )
                .scalars()
                .all()
            )
        if not meta_rows:
            return []
        conv_ids = [m.id for m in meta_rows]
        meta_by_id = {m.id: m for m in meta_rows}
        with self._conv_session("list_conversations_by_runner_id") as ap_sess:
            ap_rows = (
                ap_sess.execute(
                    select(SqlConversation).where(
                        SqlConversation.workspace_id == current_workspace_id(),
                        SqlConversation.id.in_(conv_ids),
                    )
                )
                .scalars()
                .all()
            )
            # Hydrate labels (one batched query, no N+1): the runner
            # session-init envelope is built from ``conversation.labels``, and
            # the reconnect path (``_on_runner_connect``) sources its
            # conversations here. Without this the envelope ships empty labels,
            # so fork directives (carry-history / source transcript) never reach
            # the runner and a forked native session launches without history.
            labels_by_conv = _fetch_labels_bulk(ap_sess, conv_ids)
        return [
            _to_conversation(r, meta_by_id.get(r.id), labels_by_conv.get(r.id, {}))
            for r in ap_rows
        ]

    def set_host_id(
        self,
        conversation_id: str,
        host_id: str,
        workspace: str | None = None,
        git_branch: str | None = None,
    ) -> Conversation:
        """
        Set the host that launched (or should launch) the runner.

        Last-write-wins — mirrors :meth:`replace_runner_id`.

        ``workspace`` is updated together with ``host_id`` when
        provided so the row never violates
        ``ck_conversations_workspace_required_for_host`` mid-update.
        Callers that already populated ``workspace`` at session
        create can pass ``None`` to leave it untouched.

        :param conversation_id: Session/conversation identifier,
            e.g. ``"conv_abc123"``.
        :param host_id: Host identifier, e.g.
            ``"host_a1b2c3d4..."``.
        :param workspace: Optional canonical absolute workspace
            path to set alongside ``host_id``, e.g.
            ``"/Users/corey/projects/myapp"``. ``None`` (default)
            leaves the existing workspace value untouched —
            useful when the workspace was set at session create.
        :param git_branch: Optional git branch checked out in a
            server-created worktree, e.g. ``"feature/login"``. Set
            together with ``host_id``/``workspace`` when binding an
            existing session to a freshly created worktree (the fork
            resume path). ``None`` preserves the branch on the same
            host/workspace, but clears it when the host or an explicitly
            supplied workspace changes.
        :returns: The updated :class:`Conversation`.
        :raises ConversationNotFoundError: If no conversation row
            exists for ``conversation_id``.
        :raises IntegrityError: If the resulting row violates
            ``ck_conversations_workspace_required_for_host`` (i.e.
            ``host_id`` is being set on a row with no ``workspace``
            and the caller did not supply one).
        """

        def write(session: Session) -> SqlConversationMetadata:
            meta = session.get(SqlConversationMetadata, (current_workspace_id(), conversation_id))
            if meta is None:
                raise ConversationNotFoundError(
                    f"conversation {conversation_id!r} does not exist",
                )
            binding_changed = meta.host_id != host_id or (
                workspace is not None and meta.workspace != workspace
            )
            meta.host_id = host_id
            if workspace is not None:
                meta.workspace = workspace
            if git_branch is not None or binding_changed:
                meta.git_branch = git_branch
            return meta

        meta = run_write_transaction(self._session_immediate, "set_host_id", write)
        with self._conv_session("set_host_id") as ap_sess:
            ap_row = ap_sess.get(SqlConversation, (current_workspace_id(), conversation_id))
            if ap_row is None:
                raise ConversationNotFoundError(
                    f"conversation {conversation_id!r} does not exist",
                )
            labels = _fetch_labels(ap_sess, conversation_id)
        return _to_conversation(ap_row, meta, labels)

    def set_external_session_id(
        self,
        conversation_id: str,
        value: str,
    ) -> Conversation:
        """
        Persist the runtime-native session id this conversation wraps.

        Idempotent on same-value writes; raises ``ValueError`` on
        attempted overwrite of an existing different value. See
        :meth:`ConversationStore.set_external_session_id` for the
        full contract.

        :param conversation_id: Conversation to update, e.g.
            ``"conv_abc123"``.
        :param value: Runtime-native session id, e.g.
            ``"a1b2c3d4-..."``.
        :returns: The updated :class:`Conversation`.
        :raises ConversationNotFoundError: If no conversation row
            exists for ``conversation_id``.
        :raises ValueError: If the row already has a different
            ``external_session_id``.
        """
        updated_at = now_epoch()

        def update_metadata(session: Session) -> tuple[SqlConversationMetadata, bool]:
            meta_query = select(SqlConversationMetadata).where(
                SqlConversationMetadata.workspace_id == current_workspace_id(),
                SqlConversationMetadata.id == conversation_id,
            )
            if self._meta_supports_for_update:
                meta_query = meta_query.with_for_update()
            meta = session.scalar(meta_query)
            if meta is None:
                raise ConversationNotFoundError(
                    f"conversation {conversation_id!r} does not exist",
                )
            existing = meta.external_session_id
            if existing is not None and existing != value:
                raise ValueError(
                    f"conversation {conversation_id!r} already has "
                    f"external_session_id={existing!r}; refusing to "
                    f"overwrite with {value!r}",
                )
            changed = existing != value
            if changed:
                meta.external_session_id = value
            return meta, changed

        meta, changed = run_write_transaction(
            self._session_immediate,
            "set_external_session_id_metadata",
            update_metadata,
        )

        def update_ap(ap_sess: Session) -> tuple[SqlConversation, dict[str, str]]:
            ap_row = ap_sess.get(SqlConversation, (current_workspace_id(), conversation_id))
            if ap_row is None:
                raise ConversationNotFoundError(
                    f"conversation {conversation_id!r} does not exist",
                )
            if changed:
                ap_row.updated_at = updated_at
            labels = _fetch_labels(ap_sess, conversation_id)
            return ap_row, labels

        ap_row, labels = run_write_transaction(
            self._conv_session_immediate,
            "set_external_session_id_conversation",
            update_ap,
        )
        return _to_conversation(ap_row, meta, labels)

    def create_session_with_agent(
        self,
        *,
        agent_id: str,
        agent_name: str,
        agent_bundle_location: str,
        agent_description: str | None,
        title: str | None = None,
        labels: dict[str, str] | None = None,
        reasoning_effort: str | None = None,
        model_override: str | None = None,
        workspace: str | None = None,
        terminal_launch_args: list[str] | None = None,
        parent_conversation_id: str | None = None,
        runner_id: str | None = None,
        project_id: str | None = None,
        host_id: str | None = None,
        inference_snapshot: dict[str, Any] | None = None,
        created_by: str | None = None,
        codex_service_tier: str | None = None,
    ) -> CreatedSession:
        """
        Insert a conversation row and session-scoped agent.

        The AP conversation phase commits before the Triune agent and
        metadata phase. Each transaction retries independently on CRDB;
        the split databases cannot provide one atomic commit across both.

        :param agent_id: Pre-generated agent id, e.g.
            ``"ag_abc123"``.
        :param agent_name: Human-readable agent name from the
            uploaded spec, e.g. ``"code-assistant"``.
        :param agent_bundle_location: Artifact-store key for the
            uploaded bundle, e.g. ``"ag_abc123/a1b2c3d4"``.
        :param agent_description: Optional spec description.
            ``None`` when the spec omits it.
        :param title: Optional session title, e.g.
            ``"debugging auth flow"``.
        :param labels: Optional initial guardrails labels,
            e.g. ``{"env": "test"}``. ``None`` writes no labels.
        :param reasoning_effort: Optional per-session
            reasoning-effort hint, e.g. ``"high"``. ``None``
            means use the agent default.
        :param workspace: Optional starting cwd to record on the
            session for display, e.g.
            ``"/Users/corey/projects/myapp"``. CLI-launched
            sessions populate this with ``os.getcwd()``;
            multipart bundle uploads from the Web UI may pass
            ``None`` — but only when ``host_id`` is also unset (the
            ``ck_conversations_workspace_required_for_host``
            constraint requires the pair).
        :param terminal_launch_args: Optional pass-through CLI args
            for a native terminal wrapper (claude / codex), e.g.
            ``["--dangerously-skip-permissions"]``. ``None`` leaves
            the column NULL.
        :param parent_conversation_id: Optional parent conversation
            id, e.g. ``"conv_parent1"``. When set, the new session
            is a sub-agent child of that conversation
            (``kind="sub_agent"``) and inherits its spawn-tree root.
            ``None`` creates a top-level session.
        :param runner_id: Optional runner binding to persist at
            creation time, e.g. ``"runner_abc123"``. Child sessions
            inherit the parent's binding through this field so
            runner dispatch remains explicit in store state.
        :param host_id: Optional external host the session binds to,
            e.g. ``"host_a1b2c3d4..."``. Persisted at creation so a
            bundled create with a caller-supplied host can launch a
            runner on it, mirroring the JSON create path. Requires a
            non-``None`` ``workspace``.
        :param created_by: Identity of the creating user, recorded on the
            session-scoped agent so its code can only be mutated by the
            owner. ``None`` in single-user mode.
        :returns: A :class:`CreatedSession` with both entities.
        :raises ConversationNotFoundError: If
            ``parent_conversation_id`` is set but no such
            conversation exists.
        """
        return self._create_session_with_agent_with_id(
            generate_conversation_id(),
            agent_id=agent_id,
            agent_name=agent_name,
            agent_bundle_location=agent_bundle_location,
            agent_description=agent_description,
            title=title,
            labels=labels,
            reasoning_effort=reasoning_effort,
            codex_service_tier=codex_service_tier,
            model_override=model_override,
            workspace=workspace,
            terminal_launch_args=terminal_launch_args,
            parent_conversation_id=parent_conversation_id,
            runner_id=runner_id,
            project_id=project_id,
            host_id=host_id,
            inference_snapshot=inference_snapshot,
            created_by=created_by,
        )

    def _create_session_with_agent_with_id(
        self,
        conversation_id: str,
        *,
        agent_id: str,
        agent_name: str,
        agent_bundle_location: str,
        agent_description: str | None,
        title: str | None = None,
        labels: dict[str, str] | None = None,
        reasoning_effort: str | None = None,
        model_override: str | None = None,
        workspace: str | None = None,
        terminal_launch_args: list[str] | None = None,
        parent_conversation_id: str | None = None,
        runner_id: str | None = None,
        project_id: str | None = None,
        host_id: str | None = None,
        inference_snapshot: dict[str, Any] | None = None,
        created_by: str | None = None,
        codex_service_tier: str | None = None,
    ) -> CreatedSession:
        """Body of :meth:`create_session_with_agent` under a caller-supplied
        ``conversation_id``. The public method generates a fresh id; this seam
        lets a subclass inject one (MAS's WHS-homed store injects the WHS node id)."""
        from triune.stores.conversation_store import ConversationNotFoundError

        now = now_epoch()
        encoded_overrides = _encode_session_overrides(
            {
                "reasoning_effort": reasoning_effort,
                "codex_service_tier": codex_service_tier,
                "model_override": model_override,
            }
        )
        encoded_inference_snapshot = (
            json.dumps(inference_snapshot) if inference_snapshot is not None else None
        )
        prepared_labels = _prepare_label_updates(labels) if labels else {}

        # Conversation + labels go to AP; agent + metadata go to Triune.
        # Get parent root_id from AP first.
        root_conversation_id: str | None = None
        if parent_conversation_id is not None:
            with self._conv_session("create_session_with_agent") as ap_sess:
                parent_row = ap_sess.get(
                    SqlConversation, (current_workspace_id(), parent_conversation_id)
                )
                if parent_row is None:
                    raise ConversationNotFoundError(
                        f"parent conversation {parent_conversation_id!r} does not exist"
                    )
                root_conversation_id = parent_row.root_conversation_id
            if inference_snapshot is None:
                parent_meta = self._get_meta(parent_conversation_id)
                encoded_inference_snapshot = (
                    parent_meta.inference_snapshot if parent_meta else None
                )

        _validate_inference_snapshot(encoded_inference_snapshot)

        def insert_ap(ap_sess: Session) -> SqlConversation:
            conversation_row = _new_session_conversation_row(
                conversation_id,
                now,
                title,
                parent_conversation_id=parent_conversation_id,
                root_conversation_id=root_conversation_id,
                agent_id=agent_id,
                session_overrides=encoded_overrides,
            )
            ap_sess.add(conversation_row)
            if prepared_labels:
                _upsert_prepared_labels(ap_sess, conversation_id, prepared_labels, now)
            return conversation_row

        conversation_row = run_write_transaction(
            self._conv_session_immediate,
            "create_session_with_agent_conversation",
            insert_ap,
        )

        def insert_metadata(
            session: Session,
        ) -> tuple[SqlConversationMetadata, SqlAgent]:
            agent_row = _new_session_agent_row(
                created_by=created_by,
                agent_id=agent_id,
                agent_name=agent_name,
                agent_bundle_location=agent_bundle_location,
                agent_description=agent_description,
                now=now,
            )
            meta_row = _new_session_metadata_row(
                conversation_id,
                parent_conversation_id=parent_conversation_id,
                runner_id=runner_id,
                project_id=project_id,
                workspace=workspace,
                terminal_launch_args=terminal_launch_args,
                host_id=host_id,
                inference_snapshot=encoded_inference_snapshot,
            )
            session.add(agent_row)
            session.add(meta_row)
            return meta_row, agent_row

        meta_row, agent_row = run_write_transaction(
            self._session_immediate,
            "create_session_with_agent_metadata",
            insert_metadata,
        )

        return _created_session_from_rows(
            conversation_row,
            meta_row,
            agent_row,
            prepared_labels,
        )

    def capture_fork_compaction(
        self,
        conversation_id: str,
        *,
        replay_format: str,
        up_to_item_id: str | None = None,
        up_to_response_id: str | None = None,
    ) -> ForkCompactionRequest:
        """Record the exact committed prefix before an adapter starts compaction."""
        if not replay_format or len(replay_format) > 128:
            raise ValueError("Invalid fork compaction replay format")
        if up_to_item_id is not None and up_to_response_id is not None:
            raise ValueError("Choose either up_to_item_id or up_to_response_id")
        boundary_id = uuid_to_bytes(up_to_item_id).hex() if up_to_item_id is not None else None
        request_id = generate_item_id("compaction")
        workspace = current_workspace_id()

        def capture(session: Session) -> ForkCompactionRequest:
            self._lock_conversation(session, conversation_id)
            if session.get(SqlConversation, (workspace, conversation_id)) is None:
                raise LookupError(f"conversation not found: {conversation_id!r}")
            query = _fork_source_items(conversation_id)
            if boundary_id is not None or up_to_response_id is not None:
                boundary = query.where(
                    SqlConversationItem.id == boundary_id
                    if boundary_id is not None
                    else SqlConversationItem.response_id == up_to_response_id
                )
                cutoff = session.scalar(
                    boundary.with_only_columns(SqlConversationItem.position)
                    .order_by(None)
                    .order_by(SqlConversationItem.position.desc())
                    .limit(1)
                )
                if cutoff is None:
                    raise ValueError("Fork compaction boundary is not committed in the source")
                query = query.where(SqlConversationItem.position <= cutoff)
            items = list(session.scalars(query))
            if not items:
                raise ValueError("Fork compaction requires a committed source prefix")
            request = ForkCompactionRequest(
                request_id=request_id,
                conversation_id=conversation_id,
                boundary_item_id=items[-1].id,
                prefix_digest=_fork_prefix_digest(items),
                replay_format=replay_format,
            )
            session.add(
                SqlForkCompaction(
                    workspace_id=workspace,
                    conversation_id=conversation_id,
                    request_id=request_id,
                    boundary_item_id=request.boundary_item_id,
                    prefix_digest=request.prefix_digest,
                    replay_format=replay_format,
                )
            )
            return request

        return run_write_transaction(
            self._conv_session_immediate, "capture_fork_compaction", capture
        )

    def complete_fork_compaction(
        self, request: ForkCompactionRequest, result: CompactionData
    ) -> ForkCompactionBaseline:
        """Persist a baseline from a trusted adapter that verified its native input prefix.

        The producer must correlate the durable native result to this request and
        attest that replaying the stored payload reconstructs the compacted context.
        The store checks the captured transcript independently.
        """
        if result.last_item_id != request.boundary_item_id or not result.compacted_messages:
            raise ValueError("Fork compaction requires a replay baseline for the captured item")
        # Receipts retain the adapter payload for exact retries. Reject supplied item IDs
        # before accepting a result, and derive coverage again when consuming the receipt.
        bind_snapshot(request.conversation_id, result.compacted_messages)
        payload = strip_nul_bytes(result.model_dump_json())
        [encoded] = self._encode_item_data_batch([payload])
        workspace = current_workspace_id()

        def complete(session: Session) -> None:
            self._lock_conversation(session, request.conversation_id)
            receipt = session.get(
                SqlForkCompaction, (workspace, request.conversation_id, request.request_id)
            )
            if receipt is None or (
                receipt.boundary_item_id,
                receipt.prefix_digest,
                receipt.replay_format,
            ) != (request.boundary_item_id, request.prefix_digest, request.replay_format):
                raise ValueError("Fork compaction request does not match the capture")
            query = _fork_source_items(request.conversation_id)
            cutoff = (
                query.with_only_columns(SqlConversationItem.position)
                .where(SqlConversationItem.id == receipt.boundary_item_id)
                .order_by(None)
                .scalar_subquery()
            )
            items = list(session.scalars(query.where(SqlConversationItem.position <= cutoff)))
            if _fork_prefix_digest(items) != receipt.prefix_digest:
                raise ValueError("Fork compaction source prefix changed")
            if receipt.result is None:
                receipt.result = encoded
            elif self._decode_item_data_batch([receipt.result]) != [payload]:
                raise ValueError("Fork compaction request already has a different result")

        run_write_transaction(self._conv_session_immediate, "complete_fork_compaction", complete)
        return ForkCompactionBaseline(request.request_id, request.replay_format)

    def fork_conversation(
        self,
        source_conversation_id: str,
        *,
        title: str | None = None,
        agent_id: str | None = None,
        cloned_agent_name: str | None = None,
        cloned_agent_bundle_location: str | None = None,
        cloned_agent_description: str | None = None,
        copy_model_settings: bool = True,
        copy_terminal_launch_args: bool = True,
        override_model_override: str | None = None,
        override_model_override_set: bool = False,
        override_reasoning_effort: str | None = None,
        override_reasoning_effort_set: bool = False,
        override_terminal_launch_args: list[str] | None = None,
        override_terminal_launch_args_set: bool = False,
        dropped_label_keys: frozenset[str] = frozenset(),
        extra_labels: dict[str, str] | None = None,
        carry_history_into_native: bool = False,
        resume_source_native_session: bool = True,
        presentation_labels: dict[str, str] | None = None,
        up_to_response_id: str | None = None,
        up_to_item_id: str | None = None,
        empty_history: bool = False,
        reference_history: bool = False,
        compaction_baseline: ForkCompactionBaseline | None = None,
        project_id: str | None = None,
        file_id_map: Mapping[str, str] | None = None,
        created_by: str | None = None,
    ) -> Conversation:
        """
        Deep-copy a conversation and its items into a new conversation.

        Reads the source conversation and all its items in one
        transaction, creates a new top-level ``SqlConversation``
        (``kind="default"``, ``parent_conversation_id=None``)
        with the source's ``reasoning_effort``,
        ``terminal_launch_args``, and (unless overridden)
        ``agent_id``, copies each item with a fresh ID and position
        while preserving its original timestamp, and inserts FTS records
        for each copied item. Identity-bound
        columns (``external_session_id``, ``workspace``,
        ``git_branch``) are deliberately NOT copied — a fork is a
        fresh session that re-binds those on its own launch. Source
        ``workspace_missing`` errors become notices about that old binding.
        Labels are copied EXCEPT instance-scoped ones
        (:data:`_INSTANCE_SCOPED_LABEL_KEYS` — native bridge ids,
        context metrics), which belong to the source's running instance
        and would mis-route or mis-display on the clone.
        When the source had a ``workspace`` — or is a runner-bound native
        session whose workspace metadata was lost — the fork is additionally
        stamped with ``FORK_SOURCE_LABEL_KEY`` (value = source id) so the
        unbound clone reports offline until it rebinds a directory (see
        :class:`SessionConnectivity`).

        :param source_conversation_id: ID of the conversation to
            fork, e.g. ``"conv_abc123"``.
        :param title: Title for the new conversation. When
            ``None``, defaults to ``"Fork of <source_title>"``
            (or ``"Fork of <source_id>"`` when the source has no
            title).
        :param agent_id: Agent ID to bind the fork to. When ``None``,
            the fork inherits the source's ``agent_id``. With
            ``cloned_agent_bundle_location`` set, a fresh agent row is
            created with this id; otherwise it must name an existing
            agent, whose ``session_id`` is repointed at the fork.
        :param cloned_agent_name: Name for the cloned agent row.
            Required when ``cloned_agent_bundle_location`` is set.
        :param cloned_agent_bundle_location: When set, clone this
            bundle into a new session-scoped agent row (id
            ``agent_id``) in the same Triune transaction as the fork
            metadata. ``None`` keeps the legacy bind-existing behavior.
        :param cloned_agent_description: Optional description for the
            cloned agent row. Ignored unless
            ``cloned_agent_bundle_location`` is set.
        :param copy_model_settings: When ``True`` (default), copy the
            source's ``model_override`` and ``reasoning_effort``. When
            ``False``, both are left ``None`` so the fork falls back to
            the bound agent's defaults — used when the fork switches to
            an agent in a different provider family, where the source's
            model id is meaningless (a model is provider-bound).
        :param override_model_override: Explicit ``model_override`` for the
            fork, applied only when ``override_model_override_set`` is
            ``True`` — then it supersedes the ``copy_model_settings`` copy
            (a value pins that model; ``None`` clears to the agent default).
        :param override_model_override_set: Whether the caller chose an
            explicit ``model_override`` (the fork dialog's model picker).
            ``False`` (default) inherits per ``copy_model_settings``.
        :param override_reasoning_effort: Explicit ``reasoning_effort`` for
            the fork, applied only when ``override_reasoning_effort_set`` is
            ``True``.
        :param override_reasoning_effort_set: Whether the caller chose an
            explicit ``reasoning_effort``. ``False`` (default) inherits per
            ``copy_model_settings``.
        :param override_terminal_launch_args: Explicit
            ``terminal_launch_args`` for the fork (e.g. the permission-mode
            selector's ``["--permission-mode", "auto"]``), applied only when
            ``override_terminal_launch_args_set`` is ``True`` — then it
            supersedes the ``copy_terminal_launch_args`` copy (``[]`` clears
            them, ``None`` also clears).
        :param override_terminal_launch_args_set: Whether the caller chose
            explicit launch args. ``False`` (default) inherits per
            ``copy_terminal_launch_args``.
        :param dropped_label_keys: Source labels to NOT copy onto the fork,
            beyond the always-dropped instance-scoped set. The fork route
            passes the permission-mode / codex-bypass label keys here when
            the dialog picks explicit launch args, so the stale copied label
            can't shadow the freshly chosen mode.
        :param extra_labels: Labels to stamp on the fork AFTER the copy /
            drop / presentation-label logic, so a deliberate opt-in wins over
            the always-drop rule. The fork route passes the DANGEROUS
            ``codex_native.bypass_sandbox`` label here when the dialog's
            approval selector explicitly re-arms bypass — the only path that
            sets it, since the source's own bypass label is always dropped.
        :param carry_history_into_native: When ``True``, stamp
            :data:`FORK_CARRY_HISTORY_LABEL_KEY` on the fork so a native
            target harness rebuilds its transcript instead of starting
            fresh. Set by the route only for native targets whose harness can
            replay fork history.
        :param resume_source_native_session: When ``True`` (default), a
            full fork of a source with a native session stamps
            :data:`FORK_SOURCE_EXTERNAL_SESSION_LABEL_KEY` so the runner
            clones the source's local native transcript. ``False`` on a
            cross-family agent switch: the source's native transcript is
            the wrong format for the target harness, so the directive is
            skipped and the runner builds the native transcript from the
            copied Triune items instead.
        :param presentation_labels: When not ``None``, drop the source's
            ``triune.ui`` / ``triune.wrapper`` labels from the clone
            and apply these instead, so the clone's Web UI mode matches the
            switched-to TARGET harness (native → ``{ui: terminal, wrapper:
            ...}``; SDK → ``{}``). ``None`` keeps the copied labels (same-
            agent fork).
        :param up_to_item_id: Exact inclusive source item boundary, excluding queued inputs.
        :param empty_history: Copy zero items even if the source has since advanced.
            Mutually exclusive with ``up_to_response_id``.
        :param reference_history: Add a durable reference-only boundary after inherited
            history and rebuild native context from that snapshot instead of the source.
        :param up_to_response_id: When set, copy only the items up to and
            including the last item of this response (by position), e.g.
            ``"resp_abc123"`` — a "fork from this response" truncation.
            A truncated fork skips the
            :data:`FORK_SOURCE_EXTERNAL_SESSION_LABEL_KEY` directive so a
            native target rebuilds its transcript from the truncated
            items (the carry-history fork-rebuild path) instead of
            resuming the source's full native transcript; when the
            response is the source's last one the copy is equivalent to a
            full fork, so the directive is kept. ``None`` (default)
            copies the full history.
        :param project_id: First-class project to file the fork into
            (``metadata.project_id``), or ``None`` (default) to leave it
            unfiled. The caller resolves whether the fork keeps the
            source's project — projects are owner-private, so the route
            passes the source's id only when the forker owns it.
        :param file_id_map: Source file id → fork-owned file id for the
            session-scoped file resources the caller copies into the fork.
            Copied items referencing a mapped id are rewritten to the
            fork's copy; ``None`` or empty copies every payload verbatim.
        :param created_by: Identity of the forking user, recorded on the
            cloned session-scoped agent (when a clone is created) so its
            code can only be mutated by the owner. ``None`` in single-user
            mode, or when the fork binds an existing agent (no clone).
        :returns: The newly created :class:`Conversation`.
        :raises LookupError: If no conversation with
            *source_conversation_id* exists.
        :raises ValueError: If *up_to_response_id* is set but no item in
            the source conversation has that ``response_id``.
        """
        return self._fork_conversation_with_id(
            generate_conversation_id(),
            source_conversation_id,
            title=title,
            agent_id=agent_id,
            cloned_agent_name=cloned_agent_name,
            cloned_agent_bundle_location=cloned_agent_bundle_location,
            cloned_agent_description=cloned_agent_description,
            copy_model_settings=copy_model_settings,
            copy_terminal_launch_args=copy_terminal_launch_args,
            override_model_override=override_model_override,
            override_model_override_set=override_model_override_set,
            override_reasoning_effort=override_reasoning_effort,
            override_reasoning_effort_set=override_reasoning_effort_set,
            override_terminal_launch_args=override_terminal_launch_args,
            override_terminal_launch_args_set=override_terminal_launch_args_set,
            dropped_label_keys=dropped_label_keys,
            extra_labels=extra_labels,
            carry_history_into_native=carry_history_into_native,
            resume_source_native_session=resume_source_native_session,
            presentation_labels=presentation_labels,
            up_to_response_id=up_to_response_id,
            up_to_item_id=up_to_item_id,
            empty_history=empty_history,
            reference_history=reference_history,
            compaction_baseline=compaction_baseline,
            project_id=project_id,
            file_id_map=file_id_map,
            created_by=created_by,
        )

    def _fork_conversation_with_id(
        self,
        conversation_id: str,
        source_conversation_id: str,
        *,
        title: str | None = None,
        agent_id: str | None = None,
        cloned_agent_name: str | None = None,
        cloned_agent_bundle_location: str | None = None,
        cloned_agent_description: str | None = None,
        copy_model_settings: bool = True,
        copy_terminal_launch_args: bool = True,
        override_model_override: str | None = None,
        override_model_override_set: bool = False,
        override_reasoning_effort: str | None = None,
        override_reasoning_effort_set: bool = False,
        override_terminal_launch_args: list[str] | None = None,
        override_terminal_launch_args_set: bool = False,
        dropped_label_keys: frozenset[str] = frozenset(),
        extra_labels: dict[str, str] | None = None,
        carry_history_into_native: bool = False,
        resume_source_native_session: bool = True,
        presentation_labels: dict[str, str] | None = None,
        up_to_response_id: str | None = None,
        up_to_item_id: str | None = None,
        empty_history: bool = False,
        reference_history: bool = False,
        compaction_baseline: ForkCompactionBaseline | None = None,
        project_id: str | None = None,
        file_id_map: Mapping[str, str] | None = None,
        created_by: str | None = None,
    ) -> Conversation:
        """Body of :meth:`fork_conversation` under a caller-supplied
        ``conversation_id``. The public method generates a fresh id; this seam
        lets a subclass inject one (MAS's WHS-homed store injects the WHS node id
        so a forked session keeps a single identity across storage backends)."""
        if compaction_baseline is not None and up_to_item_id is None:
            raise ValueError("A fork compaction result requires its captured item boundary")
        if compaction_baseline is not None:
            uuid_to_bytes(compaction_baseline.request_id)
        if up_to_response_id is not None and up_to_item_id is not None:
            raise ValueError("Choose either up_to_item_id or up_to_response_id")
        if up_to_response_id in NON_TRANSCRIPT_RESPONSE_IDS:
            raise ValueError("Pending input is not a committed fork boundary")
        if empty_history and (up_to_item_id is not None or up_to_response_id is not None):
            raise ValueError("An empty fork cannot specify another boundary")
        now = now_epoch()
        new_conv_id = conversation_id
        creating_clone = cloned_agent_bundle_location is not None
        encoded_default_kind = encode_conversation_kind("default")
        encoded_session_agent_kind = encode_agent_kind("user")

        # Fetch source metadata (workspace, external_session_id, terminal_launch_args)
        # from the Triune DB before opening the AP session.
        with self._session("fork_conversation") as meta_sess:
            source_meta_ref: SqlConversationMetadata | None = meta_sess.get(
                SqlConversationMetadata, (current_workspace_id(), source_conversation_id)
            )

        _validate_inference_snapshot(
            source_meta_ref.inference_snapshot if source_meta_ref else None
        )

        with self._conv_session("prepare_fork_conversation") as session:
            source = session.get(SqlConversation, (current_workspace_id(), source_conversation_id))
            if source is None:
                raise LookupError(f"conversation not found: {source_conversation_id!r}")
            source_overrides = _decode_session_overrides(source.session_overrides)

            fork_title = (
                title
                if title is not None
                else (
                    f"Fork of {source.title}"
                    if source.title
                    else f"Fork of {source_conversation_id[:16]}…"
                )
            )
            # Model-family-bound overrides (reasoning_effort, model_override, and
            # — same gate — harness_override) copy only when copy_model_settings.
            # The routing switches (cost_control_mode_override,
            # subagent_routing_override) are intentionally never carried onto a fork.
            # An explicit dialog pick (override_*_set) supersedes the inherited
            # value — the fork dialog seeds the picker from the source, so an
            # untouched picker sends nothing and inheritance stands.
            fork_effort = (
                override_reasoning_effort
                if override_reasoning_effort_set
                else (source_overrides["reasoning_effort"] if copy_model_settings else None)
            )
            fork_model = (
                override_model_override
                if override_model_override_set
                else (source_overrides["model_override"] if copy_model_settings else None)
            )
            fork_overrides = _encode_session_overrides(
                {
                    "reasoning_effort": fork_effort,
                    "model_override": fork_model,
                    "harness_override": (
                        source_overrides["harness_override"] if copy_model_settings else None
                    ),
                }
            )
            new_conv_values: dict[str, Any] = {
                "id": new_conv_id,
                "created_at": now,
                "updated_at": now,
                "title": fork_title or "",  # None → empty string at DB layer
                # A fork is a fresh top-level conversation, so its
                # root mirrors its own id (matches the
                # ``_new_session_conversation_row`` invariant).
                "root_conversation_id": new_conv_id,
                # An explicit agent_id (clone or existing) beats inheriting the
                # source's binding.
                "agent_id": agent_id if agent_id is not None else source.agent_id,
                "session_overrides": fork_overrides,
            }

            # Resolve the truncation cutoff: the position of the LAST item
            # of the selected response, so the fork never ends mid-turn.
            # When the selected response is also the conversation's last
            # one, the "truncation" copies everything — treat it as a full
            # fork (``truncated`` stays False) so the native fork-resume
            # directive below is preserved and the runner can still clone
            # the source's native transcript verbatim.
            truncated = empty_history
            cutoff_position: int | None = None
            if up_to_response_id is not None:
                cutoff_position = session.execute(
                    select(func.max(SqlConversationItem.position)).where(
                        SqlConversationItem.workspace_id == current_workspace_id(),
                        SqlConversationItem.conversation_id == source_conversation_id,
                        SqlConversationItem.response_id == up_to_response_id,
                    )
                ).scalar_one()
                if cutoff_position is None:
                    raise ValueError(
                        f"response not found in conversation "
                        f"{source_conversation_id!r}: {up_to_response_id!r}"
                    )
                last_position = session.execute(
                    select(func.max(SqlConversationItem.position)).where(
                        SqlConversationItem.workspace_id == current_workspace_id(),
                        SqlConversationItem.conversation_id == source_conversation_id,
                    )
                ).scalar_one()
                truncated = cutoff_position < last_position

            if up_to_item_id is not None:
                try:
                    uuid_to_bytes(up_to_item_id)
                except ValueError as exc:
                    raise ValueError(
                        "Fork boundary item not found in source conversation"
                    ) from exc
                cutoff_position = session.execute(
                    select(SqlConversationItem.position).where(
                        SqlConversationItem.workspace_id == current_workspace_id(),
                        SqlConversationItem.conversation_id == source_conversation_id,
                        SqlConversationItem.id == up_to_item_id,
                        SqlConversationItem.response_id.not_in(NON_TRANSCRIPT_RESPONSE_IDS),
                    )
                ).scalar_one_or_none()
                if cutoff_position is None:
                    raise ValueError("Fork boundary item not found in source conversation")
                # A native transcript may advance while creation is deferred.
                truncated = True

            # Copy items ordered by position so the fork preserves
            # the original chronological order.
            items_query = _fork_source_items(source_conversation_id)
            if cutoff_position is not None:
                items_query = items_query.where(SqlConversationItem.position <= cutoff_position)
            source_items = [] if empty_history else session.execute(items_query).scalars().all()
            if up_to_item_id is not None and (
                not source_items or source_items[-1].id != uuid_to_bytes(up_to_item_id).hex()
            ):
                raise ValueError("Fork boundary item changed. Retry.")
            compaction_payload = None
            prefix_digest = None
            if compaction_baseline is not None:
                receipt = session.get(
                    SqlForkCompaction,
                    (
                        current_workspace_id(),
                        source_conversation_id,
                        compaction_baseline.request_id,
                    ),
                )
                if receipt is None or receipt.result is None:
                    raise ValueError(
                        "Fork compaction request has no durable result for this source"
                    )
                if (
                    not source_items
                    or source_items[-1].id != receipt.boundary_item_id
                    or compaction_baseline.replay_format != receipt.replay_format
                ):
                    raise ValueError(
                        "Fork compaction result does not match the boundary or target"
                    )
                prefix_digest = receipt.prefix_digest
                if _fork_prefix_digest(source_items) != prefix_digest:
                    raise ValueError("Fork compaction source prefix changed")
                [payload] = self._decode_item_data_batch([receipt.result])
                compaction_payload = CompactionData.model_validate_json(payload)
                if (
                    compaction_payload.last_item_id != receipt.boundary_item_id
                    or not compaction_payload.compacted_messages
                ):
                    raise ValueError("Fork compaction result has no usable replay baseline")
                compaction_payload.compacted_messages = bind_snapshot(
                    source_conversation_id, compaction_payload.compacted_messages
                )

            if reference_history and source_items and prefix_digest is None:
                # Ignore later appends, but reject edits or deletions within the copied prefix.
                items_query = items_query.where(
                    SqlConversationItem.position <= source_items[-1].position
                )
                prefix_digest = _fork_prefix_digest(source_items)

            # Compaction cursors refer to item IDs. Since every copied item gets
            # a fresh ID, build the complete mapping before copying any payloads
            # so compaction records can point at the fork's boundary item.
            copied_item_ids = {
                src_item.id: generate_item_id(decode_item_type(src_item.type))
                for src_item in source_items
            }

            # A fork binds its own workspace. Keep the source diagnosis as a
            # historical notice, preserving item order and compaction cursors.
            error_positions = [
                pos
                for pos, item in enumerate(source_items)
                if decode_item_type(item.type) == "error"
            ]
            remapped_error_data: dict[int, str] = {}
            remapped_error_search_text: dict[int, str | None] = {}
            if error_positions:
                decoded_errors = self._decode_item_data_batch(
                    [source_items[pos].data for pos in error_positions]
                )
                changed_positions: list[int] = []
                changed_errors: list[str] = []
                for pos, payload in zip(error_positions, decoded_errors, strict=True):
                    error_data = json.loads(payload)
                    if error_data.get("code") != ErrorCode.WORKSPACE_MISSING:
                        continue
                    error_data.update(
                        code="source_workspace_missing",
                        level="info",
                        title="The original session’s workspace was unavailable.",
                        cause=None,
                        remediation=None,
                    )
                    changed_positions.append(pos)
                    changed_errors.append(json.dumps(error_data))
                    remapped_error_search_text[pos] = self._item_search_text(
                        NewConversationItem(
                            type="error",
                            response_id=source_items[pos].response_id,
                            data=parse_item_data("error", error_data),
                        )
                    )
                if changed_errors:
                    remapped_error_data = dict(
                        zip(
                            changed_positions,
                            self._encode_item_data_batch(changed_errors),
                            strict=True,
                        )
                    )
            # Payload rewrites use batch codecs before the insert transaction;
            # a CockroachDB retry repeats SQL only. Unchanged payloads reuse
            # their stored encoding, avoiding per-item codec round-trips.
            compaction_positions = [
                pos
                for pos, src_item in enumerate(source_items)
                if decode_item_type(src_item.type) == "compaction"
            ]
            remapped_compaction_data: dict[int, str] = {}
            if compaction_positions:
                decoded_compactions = self._decode_item_data_batch(
                    [source_items[pos].data for pos in compaction_positions]
                )
                remapped: list[str] = []
                for decoded_data in decoded_compactions:
                    compaction_data = json.loads(decoded_data)
                    boundary_id = compaction_data.get("last_item_id")
                    mapped_boundary_id = copied_item_ids.get(boundary_id)
                    if mapped_boundary_id is not None:
                        compaction_data["last_item_id"] = mapped_boundary_id
                    if snapshot := compaction_data.get("compacted_messages"):
                        compaction_data["compacted_messages"] = fork_snapshot(
                            source_conversation_id, new_conv_id, snapshot, copied_item_ids
                        )
                    remapped.append(json.dumps(compaction_data))
                remapped_compaction_data = dict(
                    zip(
                        compaction_positions,
                        self._encode_item_data_batch(remapped),
                        strict=True,
                    )
                )

            # Rewrite file references against the same snapshot used for the copied rows.
            remapped_file_data: dict[int, str] = {}
            if file_id_map or (
                isinstance(file_id_map, ForkFileIdMap) and file_id_map.has_published_files()
            ):
                referenced_file_ids: set[str] = set()
                file_ref_positions = [
                    pos
                    for pos, src_item in enumerate(source_items)
                    if decode_item_type(src_item.type) in FORK_FILE_REFERENCE_ITEM_TYPES
                ]
                if file_ref_positions:
                    decoded_payloads = self._decode_item_data_batch(
                        [source_items[pos].data for pos in file_ref_positions]
                    )
                    changed_positions: list[int] = []
                    changed_payloads: list[str] = []
                    for ref_pos, decoded_payload in zip(
                        file_ref_positions, decoded_payloads, strict=True
                    ):
                        item_data = json.loads(decoded_payload)
                        remapped_ids = _remap_item_file_references(
                            item_data,
                            file_id_map,
                            new_conv_id,
                            referenced_file_ids=referenced_file_ids,
                        )
                        if remapped_ids:
                            changed_positions.append(ref_pos)
                            changed_payloads.append(json.dumps(item_data))
                    if changed_payloads:
                        remapped_file_data = dict(
                            zip(
                                changed_positions,
                                self._encode_item_data_batch(changed_payloads),
                                strict=True,
                            )
                        )
                if isinstance(file_id_map, ForkFileIdMap):
                    file_id_map.validate_snapshot(referenced_file_ids)

            # Keep each ancestor's location and metadata, but only the new boundary
            # may instruct the child. Preserve row IDs for compaction cursors.
            inherited_markers: dict[int, str] = {}
            if reference_history:
                marker_positions = [
                    pos
                    for pos, item in enumerate(source_items)
                    if item.response_id == "branch_reference_boundary"
                    and decode_item_type(item.type) == "message"
                ]
                if marker_positions:
                    markers = self._decode_item_data_batch(
                        [source_items[pos].data for pos in marker_positions]
                    )
                    for pos, payload in zip(marker_positions, markers, strict=True):
                        marker = MessageData.model_validate_json(payload)
                        if not marker.is_meta or len(marker.content) != 1:
                            continue
                        text = marker.content[0].get("text", "")
                        metadata = text.partition("\n\n")[2].partition("\n")[0]
                        if metadata.startswith(
                            ("Fork source metadata:", "Subchat source metadata:")
                        ):
                            marker.content[0]["text"] = metadata
                            inherited_markers[pos] = self._encode_item_data_batch(
                                [marker.model_dump_json()]
                            )[0]

            prepared_item_rows: list[dict[str, Any]] = []
            fts_rows: list[tuple[str, str, str]] = []
            for pos, src_item in enumerate(source_items):
                # Rewrite referenced IDs and historical workspace notices;
                # other payloads are copied verbatim.
                new_item_id = copied_item_ids[src_item.id]
                search_text = remapped_error_search_text.get(pos, src_item.search_text)
                # Forked items keep the source item's original timestamp
                # (#6924); only the conversation row itself is stamped `now`.
                prepared_item_rows.append(
                    {
                        "id": new_item_id,
                        # Complete primary keys let MySQL batch ORM inserts without RETURNING.
                        "workspace_id": src_item.workspace_id,
                        "conversation_id": new_conv_id,
                        "response_id": src_item.response_id,
                        "created_at": src_item.created_at,
                        "status": src_item.status,
                        "position": pos,
                        "type": src_item.type,
                        "data": remapped_compaction_data.get(
                            pos,
                            remapped_file_data.get(
                                pos,
                                remapped_error_data.get(
                                    pos, inherited_markers.get(pos, src_item.data)
                                ),
                            ),
                        ),
                        "search_text": search_text,
                        "created_by": src_item.created_by,
                    }
                )
                fts_rows.append((new_item_id, new_conv_id, search_text or ""))

            if compaction_payload is not None:
                compaction_payload.last_item_id = copied_item_ids[compaction_payload.last_item_id]
                assert compaction_payload.compacted_messages
                compaction_payload.compacted_messages = fork_snapshot(
                    source_conversation_id,
                    new_conv_id,
                    compaction_payload.compacted_messages,
                    copied_item_ids,
                )
                compaction_item_id = generate_item_id("compaction")
                [encoded_payload] = self._encode_item_data_batch(
                    [compaction_payload.model_dump_json()]
                )
                prepared_item_rows.append(
                    {
                        "id": compaction_item_id,
                        "workspace_id": current_workspace_id(),
                        "conversation_id": new_conv_id,
                        "response_id": f"compact_{compaction_item_id}",
                        "created_at": now,
                        "status": encode_item_status("completed"),
                        "position": len(prepared_item_rows),
                        "type": encode_item_type("compaction"),
                        "data": encoded_payload,
                        "search_text": "",
                        "created_by": None,
                    }
                )

            # The clone copied len(source_items) items at dense positions
            # 0..N-1, so its position allocator starts at N. Seed it from the
            # snapshot (not the source row's counter) so the fork is correct
            # even when the source predates the counter.
            boundary_id: str | None = None
            if reference_history and source_items:
                boundary_id = generate_item_id("message")
                source_item = source_items[-1]
                boundary_text = branch_reference_instructions(
                    source_conversation_id=source_conversation_id,
                    source_title=source.title,
                    source_item_id=source_item.id,
                    source_response_id=source_item.response_id,
                    subchat=SUBCHAT_POLICY_LABEL in (extra_labels or {}),
                )
                boundary_data = MessageData(
                    role="user",
                    is_meta=True,
                    content=[{"type": "input_text", "text": boundary_text}],
                )
                prepared_item_rows.append(
                    {
                        "id": boundary_id,
                        "workspace_id": current_workspace_id(),
                        "conversation_id": new_conv_id,
                        "response_id": "branch_reference_boundary",
                        "created_at": now,
                        "status": encode_item_status("completed"),
                        "position": len(prepared_item_rows),
                        "type": encode_item_type("message"),
                        "data": self._encode_item_data_batch([boundary_data.model_dump_json()])[0],
                        "search_text": "",
                        "created_by": None,
                    }
                )
            new_conv_values["next_position"] = len(prepared_item_rows)

            # Cloned agent: the row itself is written to the Triune DB after
            # the AP session commits (see the block below the with-statement);
            # the fork's binding already lives on new_conv.agent_id.
            if creating_clone:
                assert (
                    agent_id is not None
                    and cloned_agent_name is not None
                    and cloned_agent_bundle_location is not None
                )

            # Copy labels from the source conversation, minus the
            # instance-scoped ones (native bridge ids, context metrics)
            # — those belong to the source's running instance and would
            # mis-route or mis-display on the clone
            # (see _INSTANCE_SCOPED_LABEL_KEYS). When the source had a
            # working directory, also stamp the fork-source label: the
            # clone is unbound (workspace/host not copied) and must rebind
            # a directory before it can run, so the online-dot reports it
            # offline and the UI opens the directory picker on the first
            # message instead of dropping it. A runner-bound native source
            # with no workspace gets the same recovery treatment because
            # that combination reflects lost metadata, not a chat-only
            # session. Other workspace-less sources resume in-process like
            # a brand-new chat session.
            # Per-user pin keys (``triune.pinned.<user>``) and per-repo sandbox
            # labels (``triune.sandbox.repo.<index>``) are dynamic-suffix, so
            # they're never in the exact-match drop sets — drop them by prefix
            # instead. A fork is a NEW conversation; inheriting the source's pins
            # would show the clone as pinned for the forker AND carry every other
            # user's pin key along as dead data, and inheriting the repo labels
            # would re-clone the source's repos even into a fork asked for empty.
            source_labels = _fetch_labels(session, source_conversation_id)
            source_workspace_missing = (
                source_labels.get("triune.last_task_error_code") == ErrorCode.WORKSPACE_MISSING
            )
            fork_labels = {
                key: value
                for key, value in source_labels.items()
                if key
                not in (
                    _INSTANCE_SCOPED_LABEL_KEYS
                    | _FORK_ONLY_DROPPED_LABEL_KEYS
                    | SUBCHAT_LABEL_KEYS
                    | {SIDEBAR_PARENT_LABEL}
                    | dropped_label_keys
                )
                and not key.startswith(BRANCH_LABEL_PREFIX)
                and not key.startswith(f"{PINNED_LABEL_KEY}.")
                and not key.startswith(f"{_SANDBOX_REPO_LABEL_KEY}.")
                and not (source_workspace_missing and key.startswith("triune.last_task_error_"))
            }
            source_workspace = source_meta_ref.workspace if source_meta_ref else None
            source_ext_session = source_meta_ref.external_session_id if source_meta_ref else None
            # ``terminal_launch_args`` are CLI-specific launch flags. A fork
            # that switches CLI family (e.g. claude-code → pi) must NOT inherit
            # them: the source's flags are meaningless or rejected by the new
            # CLI — Claude Code's ``--permission-mode auto`` makes ``pi`` exit 1
            # at launch (unknown option), which surfaces as
            # ``required_terminal_exited``. Drop them on a switching fork.
            # An explicit dialog pick (the permission-/approval-mode selector)
            # supersedes the inherited launch args; an untouched picker sends
            # nothing, so the same-agent copy / switch-drop rule stands. The
            # metadata column stores the JSON-encoded string, so the copy path
            # reuses the source's already-encoded value while an override list
            # is encoded here (matching create_conversation).
            source_terminal_args = (
                (
                    json.dumps(override_terminal_launch_args)
                    if override_terminal_launch_args is not None
                    else None
                )
                if override_terminal_launch_args_set
                else (
                    source_meta_ref.terminal_launch_args
                    if source_meta_ref and copy_terminal_launch_args
                    else None
                )
            )
            source_has_bound_native_runner = bool(
                source_meta_ref
                and source_meta_ref.runner_id
                and native_coding_agent_for_wrapper_label(source_labels.get(WRAPPER_LABEL_KEY))
                is not None
            )
            if source_workspace is not None or source_has_bound_native_runner:
                fork_labels[FORK_SOURCE_LABEL_KEY] = source_conversation_id
            # Carry the source's native session id as a one-shot fork
            # directive so a native harness can resume + branch the source's
            # local transcript into the clone (see
            # FORK_SOURCE_EXTERNAL_SESSION_LABEL_KEY). external_session_id
            # itself stays NULL — the clone isn't that session yet. A
            # TRUNCATED fork must not resume the source's full transcript,
            # and a CROSS-FAMILY fork can't (wrong transcript format —
            # ``resume_source_native_session=False``); in both cases the
            # directive is skipped so the runner's carry-history
            # fork-rebuild path synthesizes the native transcript from the
            # copied items instead.
            if (
                source_ext_session
                and not truncated
                and resume_source_native_session
                and not reference_history
            ):
                fork_labels[FORK_SOURCE_EXTERNAL_SESSION_LABEL_KEY] = source_ext_session
            # When the fork binds a native target, mark it so the runner
            # rebuilds the native transcript (clone the source's native
            # transcript when same-family, else build from the copied
            # Triune items) rather than launching fresh (see
            # FORK_CARRY_HISTORY_LABEL_KEY).
            if carry_history_into_native and not empty_history:
                fork_labels[FORK_CARRY_HISTORY_LABEL_KEY] = "1"
            # On an agent switch, the harness-presentation labels
            # (triune.ui / triune.wrapper) must reflect the TARGET
            # harness, not the source's: copying the source's would leave an
            # SDK clone of a claude-native session wrongly in terminal-first
            # mode (a stale interactive terminal + the source's transcript).
            # Drop the source's and apply the route-computed target labels.
            if presentation_labels is not None:
                for _pkey in (UI_MODE_LABEL_KEY, WRAPPER_LABEL_KEY):
                    fork_labels.pop(_pkey, None)
                fork_labels.update(presentation_labels)
            # Caller-supplied labels stamped LAST so a deliberate opt-in beats
            # both the copy and the always-drop rules — e.g. the fork dialog
            # re-arming the DANGEROUS codex bypass. The source's own bypass
            # label was already dropped (it's instance-scoped), so this is the
            # only path that sets it, and only from an explicit request field.
            if extra_labels:
                fork_labels.update(extra_labels)
            source_branch = conversation_branch(
                source_labels, parent_conversation_id=source.parent_conversation_id
            )
            last_item = source_items[-1] if source_items else None
            fork_labels.update(
                branch_labels(
                    ConversationBranch(
                        source_conversation_id=source_conversation_id,
                        root_conversation_id=(
                            source_branch.root_conversation_id
                            if source_branch
                            else source_conversation_id
                        ),
                        source_item_id=last_item.id if last_item else None,
                        source_response_id=last_item.response_id if last_item else None,
                        inherited_item_count=len(source_items),
                        inherited_last_item_id=copied_item_ids[last_item.id]
                        if last_item
                        else None,
                        reference_boundary_item_id=boundary_id,
                        created_at=now,
                        reference_only=reference_history,
                        recovery="replay",
                    )
                )
            )

            if extra_labels and SUBCHAT_POLICY_LABEL in extra_labels:
                fork_labels[SUBCHAT_POLICY_LABEL] = new_conv_id
                if last_item:
                    fork_labels[SUBCHAT_HISTORY_LABEL] = copied_item_ids[last_item.id]

        def insert_ap(session: Session) -> SqlConversation:
            if prefix_digest is not None:
                self._lock_conversation(session, source_conversation_id)
            if (
                session.get(
                    SqlConversation,
                    (current_workspace_id(), source_conversation_id),
                )
                is None
            ):
                raise LookupError(f"conversation not found: {source_conversation_id!r}")
            if (
                prefix_digest is not None
                and _fork_prefix_digest(session.execute(items_query).scalars().all())
                != prefix_digest
            ):
                raise ValueError(
                    "Fork compaction source prefix changed"
                    if compaction_baseline
                    else "Fork source prefix changed. Retry."
                )
            new_conv = SqlConversation(**new_conv_values)
            session.add(new_conv)
            for item_values in prepared_item_rows:
                session.add(SqlConversationItem(**item_values))
            insert_fts_bulk(session, fts_rows)
            if fork_labels:
                _upsert_labels(session, new_conv_id, fork_labels, now)
            return new_conv

        new_conv = run_write_transaction(
            self._conv_session_immediate,
            "insert_fork_conversation",
            insert_ap,
        )

        # Write fork metadata (and cloned agent if any) to the Triune DB.
        def insert_metadata(
            meta_sess: Session,
        ) -> SqlConversationMetadata:
            fork_meta = SqlConversationMetadata(
                id=new_conv_id,
                kind=encoded_default_kind,
                terminal_launch_args=source_terminal_args,
                inference_snapshot=(
                    source_meta_ref.inference_snapshot if source_meta_ref else None
                ),
                project_id=project_id,
            )
            meta_sess.add(fork_meta)
            if creating_clone and agent_id is not None:
                assert cloned_agent_name is not None and cloned_agent_bundle_location is not None
                meta_sess.add(
                    SqlAgent(
                        id=agent_id,
                        created_at=now,
                        name=cloned_agent_name,
                        bundle_location=cloned_agent_bundle_location,
                        version=1,
                        kind=encoded_session_agent_kind,
                        description=cloned_agent_description,
                        created_by=created_by,
                    )
                )
            return fork_meta

        fork_meta = run_write_transaction(
            self._session_immediate,
            "insert_fork_metadata",
            insert_metadata,
        )

        self._invalidate_items(new_conv.id, reset=True)
        return _to_conversation(new_conv, fork_meta, fork_labels)

    def list_session_roots_for_agent(self, agent_id: str, limit: int) -> list[str]:
        """
        Up to *limit* distinct roots of sessions using *agent_id* (see the protocol docstring).

        Pages ``ix_conversations_agent_id`` in id order and dedupes as it goes, so
        one tree's children never crowd out other roots.
        """
        # ponytail: reads at most 1,000 rows, so an agent used by more sessions can
        # hide later roots; an index on (agent_id, root_conversation_id) lifts that.
        page_size, max_pages = 200, 5
        roots: dict[str, None] = {}
        after: str | None = None
        with self._conv_session("list_session_roots_for_agent") as session:
            for _ in range(max_pages):
                stmt = select(SqlConversation.id, SqlConversation.root_conversation_id).where(
                    SqlConversation.workspace_id == current_workspace_id(),
                    SqlConversation.agent_id == agent_id,
                )
                if after is not None:
                    stmt = stmt.where(SqlConversation.id > after)
                rows = session.execute(stmt.order_by(SqlConversation.id).limit(page_size)).all()
                roots.update(
                    dict.fromkeys(
                        row.root_conversation_id for row in rows if row.root_conversation_id
                    )
                )
                if len(rows) < page_size or len(roots) >= limit:
                    break
                after = rows[-1].id
        return list(roots)[:limit]

    def count_sessions_for_agent(self, agent_id: str, cap: int) -> int:
        """Unordered ``LIMIT`` over ``ix_conversations_agent_id``; reads at most *cap* rows."""
        with self._conv_session("count_sessions_for_agent") as session:
            rows = (
                select(SqlConversation.id)
                .where(
                    SqlConversation.workspace_id == current_workspace_id(),
                    SqlConversation.agent_id == agent_id,
                )
                .limit(cap)
                .subquery()
            )
            return session.execute(select(func.count()).select_from(rows)).scalar_one()

    def has_other_live_session_in_workspace(
        self,
        *,
        host_id: str,
        workspace: str,
        exclude_conversation_id: str,
        include_subdirectories: bool = False,
    ) -> bool:
        """
        Is another non-archived conversation sitting in this ``(host_id, workspace)``?
        See the protocol docstring for the semantics.

        Two queries, not one: ``host_id`` / ``workspace`` live on the metadata
        table (Triune DB) while ``archived`` lives on ``conversations`` (AP
        DB, which may be a separate engine), so they cannot be joined. They
        are ordered so the overwhelmingly common answer — nothing else is in
        the directory — costs a single metadata query and returns before the AP
        DB is touched at all.
        """
        workspace_column: ColumnElement[str | None] = SqlConversationMetadata.workspace.expression
        workspace_match: ColumnElement[bool] = workspace_column == workspace
        windows_workspace = include_subdirectories and PureWindowsPath(workspace).is_absolute()
        if include_subdirectories:
            if windows_workspace:
                workspace = workspace.replace("\\", "/").lower()
            prefix = workspace.rstrip("/") + "/"
            if windows_workspace:
                # SQL lower() is not consistently Unicode-aware across databases.
                workspace_match = workspace_column.is_not(None)
            else:
                workspace_match = or_(
                    workspace_column == workspace,
                    # SQLite LIKE ignores ASCII case even for case-sensitive POSIX paths.
                    func.substr(workspace_column, 1, len(prefix)) == prefix,
                )
        with self._session("check_workspace_used_by_other_session") as meta_sess:
            candidates = list(
                meta_sess.execute(
                    select(SqlConversationMetadata.id, workspace_column)
                    .where(
                        SqlConversationMetadata.workspace_id == current_workspace_id(),
                        SqlConversationMetadata.host_id == host_id,
                        workspace_match,
                        SqlConversationMetadata.id != exclude_conversation_id,
                    )
                    .limit(_WORKSPACE_SHARER_SCAN_LIMIT)
                )
            )
        if not candidates:
            return False
        if len(candidates) >= _WORKSPACE_SHARER_SCAN_LIMIT:
            # The candidate bound was reached. "In use" is the safe
            # answer: a wrong "free" deletes a directory out from under a
            # running session, while a wrong "in use" only leaves it behind.
            return True
        if windows_workspace:
            candidate_ids = []
            prefix = workspace.rstrip("/") + "/"
            for candidate_id, candidate_workspace in candidates:
                normalized = (candidate_workspace or "").replace("\\", "/").lower()
                if normalized == workspace or normalized.startswith(prefix):
                    candidate_ids.append(candidate_id)
        else:
            candidate_ids = [candidate_id for candidate_id, _ in candidates]
        if not candidate_ids:
            return False
        with self._conv_session("check_workspace_sharers_are_archived") as conv_sess:
            return (
                conv_sess.scalar(
                    select(SqlConversation.id)
                    .where(
                        SqlConversation.workspace_id == current_workspace_id(),
                        SqlConversation.id.in_(candidate_ids),
                        SqlConversation.archived.is_(False),
                    )
                    .limit(1)
                )
                is not None
            )

    async def delete_conversation(self, conversation_id: str) -> bool:
        """
        Delete a conversation and all of its descendants, cleaning up
        every related row explicitly (no DB-level CASCADE).

        Collects the full subtree of conversation IDs (the target plus
        all direct/indirect children), then deletes their items, labels,
        comments, policies, and session-permission rows before deleting
        the conversation rows themselves (children before parent).

        :param conversation_id: Unique conversation identifier,
            e.g. ``"conv_abc123"``.
        :returns: ``True`` if the conversation existed,
            ``False`` otherwise.
        """
        # AP rows are deleted first so the conversation is immediately unreachable;
        # Triune-side rows (metadata/comments/policies/permissions) are cleaned up
        # second. A failure of the second transaction leaves orphaned Triune rows
        # for a conversation that no longer exists — an acceptable best-effort tradeoff.
        # Agent rows are never deleted here: agents outlive the sessions using them
        # and only an explicit agent removal deletes one.

        def delete_ap(ap_sess: Session) -> list[str] | None:
            row = ap_sess.get(SqlConversation, (current_workspace_id(), conversation_id))
            if not row:
                return None
            cte = (
                select(SqlConversation.id)
                .where(
                    SqlConversation.workspace_id == current_workspace_id(),
                    SqlConversation.id == conversation_id,
                )
                .cte(name="subtree", recursive=True)
            )
            cte = cte.union_all(
                select(SqlConversation.id).where(
                    SqlConversation.workspace_id == current_workspace_id(),
                    SqlConversation.parent_conversation_id == cte.c.id,
                )
            )
            subtree_ids = [
                cast(str, result[0]) for result in ap_sess.execute(select(cte.c.id)).fetchall()
            ]
            if self._supports_for_update:
                # All label writers and native rebinding take conversation
                # locks first. Lock the whole subtree in a stable order.
                ap_sess.execute(
                    select(SqlConversation.id)
                    .where(
                        SqlConversation.workspace_id == current_workspace_id(),
                        SqlConversation.id.in_(subtree_ids),
                    )
                    .order_by(SqlConversation.id)
                    .with_for_update()
                ).all()
            delete_fts_by_conversation_ids(ap_sess, list(subtree_ids))
            ap_sess.execute(
                delete(SqlForkCompaction).where(
                    SqlForkCompaction.workspace_id == current_workspace_id(),
                    SqlForkCompaction.conversation_id.in_(subtree_ids),
                )
            )
            ap_sess.execute(
                delete(SqlConversationItem).where(
                    SqlConversationItem.workspace_id == current_workspace_id(),
                    SqlConversationItem.conversation_id.in_(subtree_ids),
                )
            )
            ap_sess.execute(
                delete(SqlConversationLabel).where(
                    SqlConversationLabel.workspace_id == current_workspace_id(),
                    SqlConversationLabel.conversation_id.in_(subtree_ids),
                )
            )
            ap_sess.execute(
                delete(SqlConversation).where(
                    SqlConversation.workspace_id == current_workspace_id(),
                    SqlConversation.id.in_(subtree_ids),
                    SqlConversation.id != conversation_id,
                )
            )
            ap_sess.delete(row)
            return subtree_ids

        ap_result = run_write_transaction(
            self._conv_session_immediate,
            "delete_conversation_rows",
            delete_ap,
        )
        if ap_result is None:
            return False
        subtree_ids = ap_result
        for deleted_id in subtree_ids:
            self._invalidate_items(deleted_id, reset=True)

        def delete_metadata(session: Session) -> None:
            from triune.db.db_models import (
                SqlApprovalDelivery,
                SqlApprovalDeliveryTarget,
                SqlSessionCommandReceipt,
            )

            session.execute(
                delete(SqlSessionCommandReceipt).where(
                    SqlSessionCommandReceipt.workspace_id == current_workspace_id(),
                    SqlSessionCommandReceipt.conversation_id.in_(subtree_ids),
                )
            )
            session.execute(
                delete(SqlApprovalDeliveryTarget).where(
                    SqlApprovalDeliveryTarget.workspace_id == current_workspace_id(),
                    SqlApprovalDeliveryTarget.conversation_id.in_(subtree_ids),
                )
            )
            session.execute(
                delete(SqlApprovalDelivery).where(
                    SqlApprovalDelivery.workspace_id == current_workspace_id(),
                    SqlApprovalDelivery.conversation_id.in_(subtree_ids),
                )
            )
            session.execute(
                delete(SqlComment).where(
                    SqlComment.workspace_id == current_workspace_id(),
                    SqlComment.conversation_id.in_(subtree_ids),
                )
            )
            session.execute(
                delete(SqlPolicy).where(
                    SqlPolicy.workspace_id == current_workspace_id(),
                    SqlPolicy.session_id.in_(subtree_ids),
                )
            )
            session.execute(
                delete(SqlSessionPermission).where(
                    SqlSessionPermission.workspace_id == current_workspace_id(),
                    SqlSessionPermission.conversation_id.in_(subtree_ids),
                )
            )
            session.execute(
                delete(SqlConversationMetadata).where(
                    SqlConversationMetadata.workspace_id == current_workspace_id(),
                    SqlConversationMetadata.id.in_(subtree_ids),
                )
            )

        run_write_transaction(
            self._session_immediate,
            "delete_conversation_metadata",
            delete_metadata,
        )

        return True
