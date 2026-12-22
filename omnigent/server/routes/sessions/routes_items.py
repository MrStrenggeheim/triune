# Modified for Triune.

"""Items and child-session routes."""

from __future__ import annotations

import asyncio
import hashlib
from typing import Annotated, Any, Literal

from fastapi import (
    APIRouter,
    Query,
    Request,
)
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from omnigent.entities.communication import MessageCommunication
from omnigent.entities.conversation import (
    ConversationItem,
    MessageData,
    SlashCommandData,
    StartupInputReceipt,
)
from omnigent.errors import ErrorCode, OmnigentError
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
    LEVEL_READ,
    AuthProvider,
)
from omnigent.server.background_session_titles import (
    BackgroundSessionTitleCoordinator,
    background_session_titles_enabled,
)
from omnigent.server.legacy_peer_delivery import (
    legacy_peer_candidate_id,
    project_legacy_peer_delivery,
)
from omnigent.server.routes._auth_helpers import (
    get_user_id as _get_user_id,
)
from omnigent.server.routes._auth_helpers import (
    require_access_and_level as _require_access_and_level,
)
from omnigent.server.routes._errors import (
    STALE_CURSOR_RESPONSE,
)
from omnigent.server.routes._errors import session_not_found as _session_not_found
from omnigent.server.routes._sessions.common import (
    get_server_runner_router,
    set_server_runner_router,
)
from omnigent.server.routes._sessions.orchestration import (
    _child_session_summaries_from_conversations,
    _start_missing_child_task_summaries,
)
from omnigent.server.schemas import (
    ChildSessionList,
    PaginatedList,
)
from omnigent.server.session_recovery import saved_item_bytes
from omnigent.server.stream_observation import (
    DisplayBatch,
    save_display_batch,
    stream_observation_capability,
)
from omnigent.server.subagent_activity import recover_subagent_activity
from omnigent.stores import AgentStore, ConversationStore
from omnigent.stores.conversation_store import (
    MAX_HISTORY_CONTEXT_ITEMS,
    NON_TRANSCRIPT_RESPONSE_IDS,
    RETAINED_PEER_FAILURE_RESPONSE_ID,
)
from omnigent.stores.conversation_store.transcript_journal import TranscriptJournal
from omnigent.stores.permission_store import PermissionStore


class SystemReceiptOrigin(BaseModel):
    kind: Literal["system"] = "system"


def _is_system_input(row: ConversationItem) -> bool:
    return (
        isinstance(row.data, MessageData)
        and row.data.communication is not None
        and row.data.communication.kind == "system"
    )


class RetainedStartupInput(StartupInputReceipt):
    item_id: str
    position: int
    created_at: int
    content: list[dict[str, Any]]
    communication: SystemReceiptOrigin | None = Field(default=None, exclude_if=lambda v: v is None)
    user_authored: Literal[False] | None = Field(default=None, exclude_if=lambda v: v is None)


class RetainedPeerFailure(BaseModel):
    item_id: str
    position: int
    created_at: int
    state: Literal["failed_before_submission"]
    failed_at: int | None
    content: list[dict[str, Any]]
    communication: MessageCommunication


class StartupInputReceiptPage(BaseModel):
    data: list[Annotated[RetainedStartupInput | RetainedPeerFailure, Field(discriminator="state")]]
    has_more: bool


class HistoryPage(PaginatedList):
    history_revision: int
    history_count: int


def _history_changed() -> OmnigentError:
    return OmnigentError("Session history changed. Restart the read.", code=ErrorCode.CONFLICT)


def register_items_routes(
    router: APIRouter,
    *,
    conversation_store: ConversationStore,
    agent_store: AgentStore,
    auth_provider: AuthProvider | None = None,
    permission_store: PermissionStore | None = None,
    background_title_coordinator: BackgroundSessionTitleCoordinator | None = None,
) -> None:
    """Register the items routes on router."""
    from .context_references import register_context_reference_routes

    register_context_reference_routes(
        router,
        conversation_store=conversation_store,
        auth_provider=auth_provider,
        permission_store=permission_store,
    )

    @router.get("/sessions/{session_id}/startup-input-receipts")
    async def list_startup_input_receipts(
        request: Request,
        session_id: str,
        before_position: int | None = Query(default=None, ge=0),
        limit: int = Query(default=100, ge=1, le=100),
        include_peer_failures: bool = False,
        include_system_receipts: bool = False,
    ) -> StartupInputReceiptPage:
        """Return retained startup messages in descending position order for this session."""
        from omnigent.server.startup_inputs import input_content

        user_id = _get_user_id(request, auth_provider)
        access = await _require_access_and_level(
            user_id, session_id, LEVEL_READ, permission_store, conversation_store
        )
        if (
            access.conversation is None
            and await asyncio.to_thread(conversation_store.get_conversation, session_id) is None
        ):
            raise _session_not_found()
        # Older clients turn every cancellation into a restorable user bubble.
        # Count only visible rows so hidden wakes cannot strand an older draft.
        rows: list[ConversationItem] = []
        while len(rows) <= limit:
            batch = await asyncio.to_thread(
                conversation_store.list_startup_receipts,
                session_id,
                before=before_position,
                limit=limit + 1,
                include_peer_failures=include_peer_failures,
            )
            rows.extend(
                row for row in batch if include_system_receipts or not _is_system_input(row)
            )
            if len(batch) <= limit:
                break
            before_position = batch[-1].position
            if before_position is None:
                raise ValueError("Retained startup input is missing its position")
        data: list[RetainedStartupInput | RetainedPeerFailure] = []
        for row in rows[:limit]:
            options = (
                row.data.startup_options
                if isinstance(row.data, (MessageData, SlashCommandData))
                else None
            )
            if row.position is None:
                raise ValueError("Retained startup input is missing its position")
            if row.response_id == RETAINED_PEER_FAILURE_RESPONSE_ID:
                origin = row.data.communication if isinstance(row.data, MessageData) else None
                if origin is None:
                    raise ValueError("Retained peer input is missing its receipt")
                data.append(
                    RetainedPeerFailure(
                        item_id=row.id,
                        position=row.position,
                        created_at=row.created_at,
                        state="failed_before_submission",
                        failed_at=options.peer_failed_at if options else None,
                        content=input_content(row),
                        communication=origin.model_copy(update={"delivery_state": "failed"}),
                    )
                )
                continue
            if options is None or options.receipt is None:
                raise ValueError("Retained startup input is missing its receipt")
            system = _is_system_input(row)
            data.append(
                RetainedStartupInput(
                    item_id=row.id,
                    position=row.position,
                    created_at=row.created_at,
                    **options.receipt.model_dump(),
                    content=[] if system else input_content(row),
                    communication=SystemReceiptOrigin() if system else None,
                    user_authored=False if system else None,
                )
            )
        return StartupInputReceiptPage(data=data, has_more=len(rows) > limit)

    @router.post("/sessions/{session_id}/display-receipts", include_in_schema=False)
    async def display_receipts(
        request: Request, session_id: str, body: DisplayBatch
    ) -> dict[str, int]:
        if not stream_observation_capability():
            raise _session_not_found()
        user_id = _get_user_id(request, auth_provider)
        access = await _require_access_and_level(
            user_id, session_id, LEVEL_READ, permission_store, conversation_store
        )
        if (
            access.conversation is None
            and await asyncio.to_thread(conversation_store.get_conversation, session_id) is None
        ):
            raise _session_not_found()
        await asyncio.to_thread(save_display_batch, session_id, body)
        return {"accepted": len(body.records)}

    @router.get(
        "/sessions/{session_id}/items",
        response_model=None,
        responses={200: {"model": PaginatedList}, **STALE_CURSOR_RESPONSE},
    )
    async def list_session_items(
        request: Request,
        session_id: str,
        limit: int = Query(default=100, ge=1, le=1000),
        after: str | None = Query(default=None),
        before: str | None = Query(default=None),
        order: str = Query(default="asc", pattern="^(asc|desc)$"),
        around_item_id: str | None = Query(default=None, min_length=1, max_length=128),
        resolve_response_id: bool = Query(default=False),
        before_count: int = Query(default=5, ge=0, lt=MAX_HISTORY_CONTEXT_ITEMS),
        after_count: int = Query(default=5, ge=0, lt=MAX_HISTORY_CONTEXT_ITEMS),
        history_revision: int | None = Query(default=None, ge=-1, include_in_schema=False),
    ) -> PaginatedList:
        """
        List items in a session with cursor-based pagination.

        Delegates to the conversation items store — session_id is
        the conversation_id. Same pagination contract as
        ``GET /v1/conversations/{id}/items``.

        :param session_id: Session/conversation identifier,
            e.g. ``"conv_abc123"``.
        :param limit: Maximum number of items to return
            (1-1000, default 100).
        :param after: Cursor — return items after this item ID,
            e.g. ``"msg_abc123"``.
        :param before: Cursor — return items before this item ID.
        :param order: Sort order, ``"asc"`` (chronological,
            default) or ``"desc"``.
        :param around_item_id: Include this saved transcript item and its surrounding context.
        :param resolve_response_id: Also accept an assistant response ID as the anchor.
        :param before_count: Maximum number of items before the anchor.
        :param after_count: Maximum number of items after the anchor.
        :param history_revision: Start a restore at -1, then echo the returned revision.
        :returns: A :class:`PaginatedList` of conversation items.
        :raises OmnigentError: 404 if no session exists.
        """
        user_id = _get_user_id(request, auth_provider)
        access = await _require_access_and_level(
            user_id, session_id, LEVEL_READ, permission_store, conversation_store
        )
        conversation = access.conversation
        if conversation is None:
            conversation = await asyncio.to_thread(conversation_store.get_conversation, session_id)
        if conversation is None:
            raise _session_not_found()
        journal = getattr(conversation_store, "transcript_journal", None)
        snapshot: tuple[TranscriptJournal, int, int] | None = None
        through_position = None
        if history_revision is not None:
            if before is not None or around_item_id is not None or order != "asc":
                raise OmnigentError(
                    "History restore requires ascending pagination.", code=ErrorCode.INVALID_INPUT
                )
            if isinstance(journal, TranscriptJournal):
                revision = await asyncio.to_thread(journal.revision, session_id)
                if history_revision not in (-1, revision):
                    raise _history_changed()
                checkpoint = await asyncio.to_thread(
                    conversation_store.item_checkpoint, session_id
                )
                through_position = checkpoint["last_position"]
                snapshot = journal, revision, checkpoint["item_count"]
            elif history_revision != -1:
                raise _history_changed()
        if around_item_id is not None:
            if before is not None or after is not None or order != "asc":
                raise OmnigentError(
                    "An around-item window cannot be combined with pagination cursors or descending order",
                    code=ErrorCode.INVALID_INPUT,
                )
            if before_count + after_count + 1 > MAX_HISTORY_CONTEXT_ITEMS:
                raise OmnigentError(
                    f"The history window must contain at most {MAX_HISTORY_CONTEXT_ITEMS} items",
                    code=ErrorCode.INVALID_INPUT,
                )
            page = await asyncio.to_thread(
                conversation_store.list_items_around,
                session_id,
                around_item_id,
                before=before_count,
                after=after_count,
                resolve_response_id=resolve_response_id,
            )
        else:
            page = await asyncio.to_thread(
                conversation_store.list_items,
                session_id,
                limit=limit,
                after=after,
                before=before,
                order=order,
                through_position=through_position,
            )

        async def can_read(source_id: str) -> bool:
            try:
                await _require_access_and_level(
                    user_id, source_id, LEVEL_READ, permission_store, conversation_store
                )
                return True
            except OmnigentError as exc:
                if exc.code in {ErrorCode.FORBIDDEN, ErrorCode.NOT_FOUND}:
                    return False
                raise

        items = await recover_subagent_activity(
            session_id, page.data, conversation_store, can_read
        )
        items = await project_legacy_peer_delivery(conversation, items, conversation_store)
        data = [m.to_api_dict() for m in items]
        if snapshot is not None:
            journal, revision, item_count = snapshot
            if await asyncio.to_thread(journal.revision, session_id) != revision:
                raise _history_changed()
            return HistoryPage(
                data=data,
                first_id=page.first_id,
                last_id=page.last_id,
                has_more=page.has_more,
                history_revision=revision,
                history_count=item_count,
            )
        return PaginatedList(
            data=data,
            first_id=page.first_id,
            last_id=page.last_id,
            has_more=page.has_more,
        )

    @router.get(
        "/sessions/{session_id}/items/{item_id}/stream-content",
        response_model=None,
        responses={
            200: {
                "description": "Digest-verified JSON body for the advertised saved item.",
                "headers": {"ETag": {"schema": {"type": "string"}}},
            },
            409: {"description": "The advertised position or representation changed."},
        },
    )
    async def get_stream_item_content(
        request: Request,
        session_id: str,
        item_id: str,
        position: int = Query(ge=0),
        sha256: str = Query(pattern=r"^[0-9a-f]{64}$"),
        consumed: bool = False,
    ) -> StreamingResponse:
        """Read the exact authorized representation advertised to a transcript subscriber."""
        user_id = _get_user_id(request, auth_provider)

        access = await _require_access_and_level(
            user_id, session_id, LEVEL_READ, permission_store, conversation_store
        )

        async def authorize(source_id: str) -> None:
            await _require_access_and_level(
                user_id, source_id, LEVEL_READ, permission_store, conversation_store
            )

        saved = await asyncio.to_thread(conversation_store.get_item, session_id, item_id)
        if (
            saved is None
            or saved.response_id in NON_TRANSCRIPT_RESPONSE_IDS
            or saved.position != position
        ):
            raise OmnigentError("Saved item changed", code=ErrorCode.CONFLICT)
        sources = {session_id}

        async def can_read(source_id: str) -> bool:
            try:
                await authorize(source_id)
            except OmnigentError as exc:
                if exc.code in {ErrorCode.FORBIDDEN, ErrorCode.NOT_FOUND}:
                    return False
                raise
            sources.add(source_id)
            return True

        if consumed:
            body = saved_item_bytes(saved.data.model_dump())
        else:
            # A page may exhaust its optional enrichment budget and advertise the stored row.
            body = saved_item_bytes(saved.to_api_dict())
            if hashlib.sha256(body).hexdigest() != sha256:
                [projected] = await recover_subagent_activity(
                    session_id, [saved], conversation_store, can_read
                )
                if legacy_peer_candidate_id(session_id, projected) is not None:
                    conversation = access.conversation
                    if conversation is None:
                        conversation = await asyncio.to_thread(
                            conversation_store.get_conversation, session_id
                        )
                    if conversation is not None:
                        [projected] = await project_legacy_peer_delivery(
                            conversation, [projected], conversation_store
                        )
                body = saved_item_bytes(projected.to_api_dict())
        if hashlib.sha256(body).hexdigest() != sha256:
            raise OmnigentError("Saved item changed", code=ErrorCode.CONFLICT)
        for source_id in sources:
            await authorize(source_id)

        async def chunks():
            for start in range(0, len(body), 65536):
                yield body[start : start + 65536]

        return StreamingResponse(
            chunks(),
            media_type="application/json",
            headers={
                "Cache-Control": "no-store",
                "ETag": f'"{sha256}"',
                "Content-Length": str(len(body)),
                "Access-Control-Expose-Headers": "ETag",
            },
        )

    # ── GET /sessions/{session_id}/child_sessions ────────────────

    @router.get(
        "/sessions/{session_id}/child_sessions",
        response_model=None,
        responses={200: {"model": ChildSessionList}, **STALE_CURSOR_RESPONSE},
    )
    async def list_child_sessions(
        request: Request,
        session_id: str,
        limit: int = Query(default=20, ge=1, le=1000),
        after: str | None = Query(default=None),
        before: str | None = Query(default=None),
        order: str = Query(default="desc", pattern="^(asc|desc)$"),
        tool: str | None = Query(default=None),
        session_name: str | None = Query(default=None),
    ) -> PaginatedList:
        """
        List sub-agent (child) sessions under a parent session.

        Returns a page of :class:`ChildSessionSummary` objects
        derived from child conversations (``kind="sub_agent"``,
        ``parent_conversation_id=session_id``) plus each child's
        latest task. Powers the web / REPL debug surfaces' "child
        sessions" panel without parsing parent
        ``function_call_output`` JSON handles. Pagination contract
        matches :func:`list_session_items` so existing client code
        can reuse the same cursor logic.

        :param request: Inbound HTTP request; carries the caller
            identity used to authorize READ on the parent session.
        :param session_id: Parent session/conversation identifier,
            e.g. ``"conv_abc123"``.
        :param limit: Maximum number of children to return
            (1-1000, default 20 — sub-agent fan-out is typically
            sparse compared to conversation items).
        :param after: Cursor — return children whose id appears
            after this one in sort order,
            e.g. ``"conv_child123"``.
        :param before: Cursor — return children before this one.
        :param order: Sort direction, ``"desc"`` (newest-first,
            default) or ``"asc"``. Sort column is ``created_at``.
        :param tool: When set, only return children whose title
            starts with this agent type (the segment before the
            ``":"``). Combined with ``session_name`` to form the
            exact title ``"{tool}:{session_name}"`` for server-side
            filtering.
        :param session_name: When set alongside ``tool``, only
            return children whose title matches
            ``"{tool}:{session_name}"`` exactly.
        :returns: A :class:`PaginatedList` of
            :class:`ChildSessionSummary` objects.
        :raises OmnigentError: 403 if the caller lacks READ on
            ``session_id``; 404 if no session exists there.
        """
        user_id = _get_user_id(request, auth_provider)
        # Require READ on the parent before listing its children (no cross-user enumeration).
        access = await _require_access_and_level(
            user_id, session_id, LEVEL_READ, permission_store, conversation_store
        )
        parent = access.conversation
        if parent is None:
            parent = await asyncio.to_thread(conversation_store.get_conversation, session_id)
        if parent is None:
            raise _session_not_found()
        title_filter: str | None = None
        if tool and session_name:
            title_filter = f"{tool}:{session_name}"
        page = await asyncio.to_thread(
            conversation_store.list_conversations,
            limit=limit,
            after=after,
            before=before,
            kind="sub_agent",
            parent_conversation_id=session_id,
            order=order,
            sort_by="created_at",
            title=title_filter,
        )

        async def can_read_child(child_id: str) -> bool:
            try:
                await _require_access_and_level(
                    user_id, child_id, LEVEL_READ, permission_store, conversation_store
                )
                return True
            except OmnigentError as exc:
                if exc.code in {ErrorCode.FORBIDDEN, ErrorCode.NOT_FOUND}:
                    return False
                raise

        if background_session_titles_enabled(request.headers):
            _start_missing_child_task_summaries(
                page.data, conversation_store, background_title_coordinator, can_read_child
            )
        data = await _child_session_summaries_from_conversations(
            page.data,
            session_id,
            conversation_store,
        )
        return PaginatedList(
            data=data,
            first_id=page.first_id,
            last_id=page.last_id,
            has_more=page.has_more,
        )
