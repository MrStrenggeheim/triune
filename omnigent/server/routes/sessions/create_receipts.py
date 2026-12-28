# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Bind a browser create token to one server-assigned session."""

from __future__ import annotations

import asyncio
import hashlib
import json
import re
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any
from uuid import NAMESPACE_URL, uuid5

import anyio
from fastapi import Request
from sqlalchemy import select
from starlette.datastructures import UploadFile

from omnigent.db.db_models import SqlConversationLabel, current_workspace_id
from omnigent.db.utils import get_or_create_engine, make_named_managed_session_maker
from omnigent.errors import ErrorCode, OmnigentError
from omnigent.server.auth import LEVEL_OWNER
from omnigent.server.schemas import (
    CreatedSessionResponse,
    SessionCreateInput,
    SessionCreateMetadata,
    SessionEventInput,
    SessionResponse,
)
from omnigent.server.session_command_receipts import SessionCommandReceipts
from omnigent.stores import ConversationStore
from omnigent.stores.permission_store import PermissionStore

CREATE_TOKEN = "omnigent.client_create_token"
CreateResponse = SessionResponse | CreatedSessionResponse


def web_create_token(labels: object) -> str | None:
    """Earlier clients used ordinary opaque labels without retry semantics."""
    token = labels.get(CREATE_TOKEN) if isinstance(labels, dict) else None
    return token if isinstance(token, str) and re.fullmatch("[0-9a-f]{32}", token) else None


async def _uploads(request: Request) -> list[tuple[str, str | None, str | None, str]]:
    """Fingerprint the ordered files without retaining another copy or consuming the upload."""
    files = []
    if request.headers.get("content-type", "").lower().startswith("multipart/form-data"):
        for field, part in (await request.form()).multi_items():
            if isinstance(part, UploadFile) and field in {"bundle", "initial_files"}:
                digest = hashlib.sha256()
                while chunk := await part.read(1024 * 1024):
                    digest.update(chunk)
                await part.seek(0)
                files.append((field, part.filename, part.content_type, digest.hexdigest()))
    return files


def _surviving_create(
    store: ConversationStore, permissions: PermissionStore | None, actor: str | None, token: str
) -> bool:
    """Look up only the indexed label, including partial writes and pre-receipt chats."""
    location = store.conversation_storage_location or store.storage_location
    session = make_named_managed_session_maker(
        get_or_create_engine(location), query_name_prefix="omnigent.session_create"
    )
    with session("find_create_token") as db:
        ids = list(
            db.scalars(
                select(SqlConversationLabel.conversation_id).where(
                    SqlConversationLabel.workspace_id == current_workspace_id(),
                    SqlConversationLabel.key == CREATE_TOKEN,
                    SqlConversationLabel.value == token,
                )
            )
        )
    if not ids or permissions is None:
        return bool(ids)
    # Ownership follows insertion. An unowned row may be this attempt's partial write.
    for grants in permissions.list_for_sessions(ids).values():
        owners = {grant.user_id for grant in grants if grant.level == LEVEL_OWNER}
        if not owners or actor in owners:
            return True
    return False


@dataclass(frozen=True)
class Replay:
    session_id: str
    agent_id: str
    initial_input_id: str | None


async def create_once(
    request: Request,
    store: ConversationStore,
    permissions: PermissionStore | None,
    actor: str | None,
    body: SessionCreateInput | SessionCreateMetadata,
    create: Callable[[], Awaitable[CreateResponse]],
) -> CreateResponse | Replay:
    token = web_create_token(body.labels)
    if token is None:
        return await create()
    # The receipt scope is private to the actor. Never use a client-chosen id for a chat.
    scope = uuid5(NAMESPACE_URL, "triune:session-create:" + json.dumps(actor)).hex
    # Project and personal defaults distinguish omitted overrides from explicit nulls.
    metadata = body.model_dump(mode="json", exclude_unset=True)
    event = SessionEventInput(
        type="session_create",
        data={
            "metadata": metadata,
            "files": await _uploads(request),
        },
    )
    result: CreateResponse | None = None
    failure: Exception | None = None

    async def persisted() -> bool:
        return await asyncio.to_thread(_surviving_create, store, permissions, actor, token)

    async def dispatch() -> dict[str, Any]:
        nonlocal result, failure
        # A legacy label alone cannot prove that the request or attachments match.
        if await persisted():
            return {"failed": True}
        try:
            result = await create()
        except Exception as exc:
            # Only a refusal before persistence or a completed rollback frees the key.
            # A launch can fail after acceptance. Preserve the error on the original POST.
            failure = exc
            if await persisted():
                return {"failed": True}
            return {"denied": True}
        return {
            "session_id": result.id if isinstance(result, SessionResponse) else result.session_id,
            "agent_id": result.agent_id,
            "initial_input_id": result.initial_input_id,
        }

    # Finish even when the browser disappears. Keep multipart files open until then.
    receipts = SessionCommandReceipts(store.storage_location)
    task = asyncio.create_task(receipts.execute(scope, actor, token, event, dispatch))
    try:
        receipt = await asyncio.shield(task)
    except asyncio.CancelledError:
        with anyio.CancelScope(shield=True):
            await task
        raise
    if failure is not None:
        raise failure
    if result is not None:
        return result
    if receipt.get("failed"):
        raise OmnigentError(
            "Check the original chat before retrying. No new chat was created.",
            code=ErrorCode.CONFLICT,
        )
    return Replay(**receipt)
