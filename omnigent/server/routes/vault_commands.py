# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Owner-authored, fixed credentialed operations and session-bound invocation."""

from __future__ import annotations

import asyncio
import os
import secrets
import time
from functools import partial
from typing import Annotated, Any, Literal, TypeVar

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator

from omnigent.entities import Conversation
from omnigent.runner.identity import RUNNER_TUNNEL_TOKEN_HEADER, token_bound_runner_id
from omnigent.server import vault_commands
from omnigent.server.auth import LEVEL_OWNER, RESERVED_USER_LOCAL, AuthProvider
from omnigent.server.preference_requests import read_preference_payload
from omnigent.server.routes._auth_helpers import require_user
from omnigent.server.routes._content_type import require_json_content_type
from omnigent.server.routes._origin import require_trusted_origin
from omnigent.server.vault_command_scope import SCHEDULE_SCOPE_LABEL, schedule_scope, session_scope
from omnigent.server.vault_commands.models import CommandRequest, Operation
from omnigent.stores import ConversationStore, PermissionStore
from omnigent.stores.conversation_store import SCHEDULED_TASK_ORIGIN_LABEL_KEY
from omnigent.stores.credential_store.sqlalchemy_store import CredentialStore, GrantConflictError
from omnigent.stores.preference_store.sqlalchemy_store import SqlAlchemyPreferenceStore
from omnigent.stores.scheduled_task_store import ScheduledTaskStore
from omnigent.vault import VaultStore

PROVIDER = "vault-command"
APPROVAL_WAIT_SECONDS = 8
_Id = Annotated[str, Field(pattern=r"^[a-f0-9]{32}$")]
_T = TypeVar("_T", bound=BaseModel)


class _Input(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, hide_input_in_errors=True)


class _Owner(_Input):
    binding: str = Field(pattern=r"^[a-f0-9]{64}$")
    revision: int = Field(gt=0)


class _Scope(_Owner):
    mode: Literal["ask", "session", "schedule"]
    target_id: str | None = Field(default=None, pattern=r"^[a-zA-Z0-9_-]{1,128}$")

    @model_validator(mode="after")
    def check_target(self) -> _Scope:
        if (self.mode == "ask") != (self.target_id is None):
            raise ValueError("Choose one target for a reusable command")
        return self


class _Create(_Scope):
    title: str = Field(min_length=1, max_length=128, pattern=r"^[^\p{C}]+$")
    item_id: str = Field(pattern=r"^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$")
    operation: Operation
    secret: str = Field(min_length=1, max_length=16384, repr=False)
    username: str | None = Field(default=None, max_length=512, repr=False)

    @model_validator(mode="after")
    def check_command(self) -> _Create:
        CommandRequest(operation=self.operation, token=self.secret, username=self.username)
        if (
            not self.title.strip()
            or self.secret in self.title
            or any(self.secret in field for field in self.operation.fields)
        ):
            raise ValueError("Invalid public command description")
        return self


class _Change(_Scope):
    version: _Id


class _Revoke(_Owner):
    version: _Id


class _Decision(_Owner):
    approved: bool


class _Run(_Input):
    command_id: _Id
    request_id: _Id | None = None


async def _body(request: Request, kind: type[_T]) -> _T:
    data = await read_preference_payload(request, 128 * 1024)
    try:
        return kind.model_validate_json(data)
    except ValidationError:
        raise HTTPException(422, "Invalid command or credential. Check the fields.") from None


def _pending(command: dict[str, Any]) -> list[dict[str, Any]]:
    return [r for r in command.get("requests", []) if r["expires_at"] > int(time.time())]


def _public_command(command: dict[str, Any]) -> dict[str, Any]:
    public = {
        key: command[key]
        for key in ("id", "title", "item_id", "operation", "mode", "target_id", "version")
    }
    public["usage"] = [
        {"at": row["at"], "session_id": row["tool"], "succeeded": row["succeeded"]}
        for row in command["usage"]
    ]
    return public


def _approve_reply(command_id: str, approval: dict[str, Any]) -> dict[str, Any]:
    return {
        "requires_approval": True,
        "review_path": "/settings/vault",
        "command_id": command_id,
        "request_id": approval["id"],
        "expires_at": approval["expires_at"],
        "message": (
            "Open Settings → Vault to approve this use. After approval, call "
            "sys_vault_run again with this command_id and request_id."
        ),
    }


def create_vault_commands_router(
    vault: VaultStore,
    credentials: CredentialStore | None,
    conversations: ConversationStore,
    permissions: PermissionStore | None,
    tasks: ScheduledTaskStore | None,
    auth: AuthProvider | None,
) -> APIRouter:
    router = APIRouter()
    mutations = [Depends(require_trusted_origin), Depends(require_json_content_type)]

    def owner(request: Request) -> str | None:
        user = require_user(request, auth)
        origin = os.environ.get("PREVIEW_ORIGIN")
        if (
            not origin
            or request.headers.get("sec-fetch-site") != "same-origin"
            or request.headers.get("origin", origin if request.method == "GET" else "") != origin
            or request.headers.get(RUNNER_TUNNEL_TOKEN_HEADER)
            or request.headers.get("authorization")
        ):
            raise HTTPException(403, "Use the owner's Vault settings.")
        return user

    def storage() -> CredentialStore:
        if credentials is None or not isinstance(vault, SqlAlchemyPreferenceStore):
            raise HTTPException(503, "Command storage unavailable.")
        return credentials

    def check(user: str | None, body: _Owner):
        if not isinstance(vault, SqlAlchemyPreferenceStore):
            raise HTTPException(503, "Command storage unavailable.")
        return partial(
            vault.check_vault_revision, user_id=user, binding=body.binding, revision=body.revision
        )

    def commands(user: str) -> list[dict[str, Any]]:
        return [row.metadata for row in storage().list_for_user(user) if row.provider == PROVIDER]

    def private_chat(user: str | None, chat_id: str) -> Conversation:
        chat = conversations.get_conversation(chat_id)
        if not chat or chat.archived:
            raise HTTPException(404, "Chat unavailable.")
        if user is not None:
            if permissions is None:
                raise HTTPException(403, "A private owner chat is required.")
            grants, _ = permissions.list_for_session(chat_id, limit=2)
            if len(grants) != 1 or grants[0].user_id != user or grants[0].level != LEVEL_OWNER:
                raise HTTPException(403, "A private owner chat is required.")
        return chat

    def scope(user: str | None, body: _Scope) -> dict[str, Any]:
        target = body.target_id
        signature = None
        if target and body.mode == "session":
            signature = session_scope(private_chat(user, target))
        if target and body.mode == "schedule":
            task = tasks.get(target) if tasks else None
            if not task or task.user_id != user or task.state == "deleted":
                raise HTTPException(404, "Automation unavailable.")
            signature = schedule_scope(task)
        version = secrets.token_hex(16)
        return {
            "mode": body.mode,
            "target_id": target,
            "signature": signature,
            "version": version,
            "grant_id": version,
            "requests": [],
        }

    def owner_catalog(user: str | None) -> dict[str, Any]:
        if credentials is None or not isinstance(vault, SqlAlchemyPreferenceStore):
            return {
                "available": False,
                "commands": [],
                "requests": [],
                "sessions": [],
                "schedules": [],
            }
        records = commands(user or RESERVED_USER_LOCAL)
        chats = conversations.list_conversations(
            limit=200, owned_by=user, include_execution_state=False
        ).data
        if user is not None and permissions:
            grants = permissions.list_for_sessions([chat.id for chat in chats])
            chats = [
                chat
                for chat in chats
                if len(grants.get(chat.id, [])) == 1
                and grants[chat.id][0].user_id == user
                and grants[chat.id][0].level == LEVEL_OWNER
            ]
        schedules = tasks.list(owner_user_id=user) if tasks else []
        requests = [
            {k: r[k] for k in ("id", "command_id", "session_id", "expires_at", "status")}
            for c in records
            for r in _pending(c)
        ]
        return {
            "available": vault_commands.available(),
            "commands": [_public_command(c) for c in records],
            "requests": requests,
            "sessions": [
                {"id": chat.id, "title": chat.title or chat.id}
                for chat in chats
                if not chat.archived
            ],
            "schedules": [{"id": t.id, "title": t.name} for t in schedules if t.user_id == user],
        }

    @router.get("/vault/commands")
    async def catalog(request: Request, response: Response) -> dict[str, Any]:
        response.headers["Cache-Control"] = "private, no-store"
        return await asyncio.to_thread(owner_catalog, owner(request))

    @router.post("/vault/commands", dependencies=mutations)
    async def create(request: Request) -> dict[str, bool]:
        user = owner(request)
        if not vault_commands.available():
            raise HTTPException(503, "Command executor unavailable.")
        body = await _body(request, _Create)
        reference = secrets.token_hex(16)
        metadata = await asyncio.to_thread(scope, user, body)
        operation = body.operation.model_dump(mode="json")
        metadata.update(
            id=reference,
            title=body.title.strip(),
            item_id=body.item_id,
            operation=operation,
            usage=[],
        )
        try:
            await asyncio.to_thread(
                storage().upsert,
                user or RESERVED_USER_LOCAL,
                PROVIDER,
                account_id=reference,
                metadata=metadata,
                secret={"token": body.secret, "username": body.username, "operation": operation},
                require_unclaimed=True,
                check_vault=check(user, body),
            )
        except Exception:  # noqa: BLE001 — no sensitive provider or cipher error details
            raise HTTPException(409, "Vault changed or credential storage unavailable.") from None
        return {"ok": True}

    @router.put("/vault/commands/{command_id}", dependencies=mutations)
    @router.delete("/vault/commands/{command_id}", dependencies=mutations)
    async def modify(request: Request, command_id: str) -> dict[str, bool]:
        user = owner(request)
        body = (
            await _body(request, _Change)
            if request.method == "PUT"
            else await _body(request, _Revoke)
        )
        replacement = (
            await asyncio.to_thread(scope, user, body) if isinstance(body, _Change) else None
        )

        def mutate(meta):
            if meta["version"] != body.version:
                raise HTTPException(409, "Command changed.")
            return meta | replacement if replacement else None

        try:
            await asyncio.to_thread(
                storage().change_vault_command,
                user or RESERVED_USER_LOCAL,
                command_id,
                mutate,
                check_vault=check(user, body),
            )
        except GrantConflictError:
            raise HTTPException(409, "Command changed.") from None
        return {"ok": True}

    @router.post("/vault/commands/requests/{request_id}", dependencies=mutations)
    async def decide(request: Request, request_id: str) -> dict[str, bool]:
        user = owner(request)
        body = await _body(request, _Decision)
        key = user or RESERVED_USER_LOCAL
        rows = await asyncio.to_thread(commands, key)
        command_id = next(
            (c["id"] for c in rows if any(r["id"] == request_id for r in _pending(c))), None
        )
        if command_id is None:
            raise HTTPException(409, "Request expired.")

        def update(meta):
            for item in _pending(meta):
                if item["id"] == request_id and item["status"] == "pending":
                    item["status"] = "approved" if body.approved else "denied"
                    return meta
            raise HTTPException(409, "Request is no longer pending.")

        try:
            await asyncio.to_thread(
                storage().change_vault_command,
                key,
                command_id,
                update,
                check_vault=check(user, body),
            )
        except GrantConflictError:
            raise HTTPException(409, "Command changed.") from None
        return {"ok": True}

    def actor(user: str | None, chat_id: str, token: str) -> Conversation:
        chat = private_chat(user, chat_id)
        if not token or chat.runner_id != token_bound_runner_id(token):
            raise HTTPException(403, "The current chat's bound runner is required.")
        return chat

    def eligible(user: str | None, chat: Conversation, meta: dict[str, Any]) -> bool:
        if meta["mode"] == "ask":
            return True
        if meta["mode"] == "session":
            return meta["target_id"] == chat.id and meta["signature"] == session_scope(chat)
        if meta["mode"] != "schedule" or not tasks:
            return False
        tid = chat.labels.get(SCHEDULED_TASK_ORIGIN_LABEL_KEY)
        if (
            not tid
            or tid != meta["target_id"]
            or chat.labels.get(SCHEDULE_SCOPE_LABEL) != meta["signature"]
        ):
            return False
        task = tasks.get(tid)
        run = tasks.get_running_run_by_conversation(chat.id)
        return bool(
            task
            and task.user_id == user
            and task.state != "deleted"
            and run
            and run.scheduled_task_id == tid
            and task.agent_id == chat.agent_id
            and schedule_scope(task) == meta["signature"]
        )

    @router.get("/sessions/{session_id}/vault-commands")
    async def discover(request: Request, response: Response, session_id: str) -> dict[str, Any]:
        response.headers["Cache-Control"] = "private, no-store"
        user = require_user(request, auth)
        token = request.headers.get(RUNNER_TUNNEL_TOKEN_HEADER, "")

        def listing():
            chat = actor(user, session_id, token)
            if not vault_commands.available() or credentials is None:
                return []
            return [
                {
                    "id": row["id"],
                    "title": row["title"],
                    "kind": row["operation"]["kind"],
                    "requires_approval": row["mode"] == "ask",
                }
                for row in commands(user or RESERVED_USER_LOCAL)
                if eligible(user, chat, row)
            ]

        return {"commands": await asyncio.to_thread(listing)}

    @router.post(
        "/sessions/{session_id}/vault-commands", dependencies=[Depends(require_json_content_type)]
    )
    async def invoke(request: Request, session_id: str) -> dict[str, Any]:
        user = require_user(request, auth)
        token = request.headers.get(RUNNER_TUNNEL_TOKEN_HEADER, "")
        body = await _body(request, _Run)
        store = storage()
        key = user or RESERVED_USER_LOCAL
        if not vault_commands.available():
            raise HTTPException(503, "Command executor unavailable.")
        chat = await asyncio.to_thread(actor, user, session_id, token)
        row = await asyncio.to_thread(store.get, key, PROVIDER, account_id=body.command_id)
        if not row or not await asyncio.to_thread(eligible, user, chat, row.metadata):
            raise HTTPException(403, "Command unavailable for this chat.")
        version = row.metadata["version"]
        session_pin = session_scope(chat)
        approval = body.request_id

        def claim(meta):
            nonlocal pending
            if meta["version"] != version:
                raise HTTPException(409, "Command changed.")
            if meta["mode"] != "ask":
                if approval is not None:
                    raise HTTPException(403, "Invalid request.")
                return meta
            requests = meta["requests"] = _pending(meta)
            found = next(
                (
                    r
                    for r in requests
                    if r["session_id"] == session_id
                    and r["signature"] == session_pin
                    and (r["id"] == approval if approval else r["status"] == "pending")
                ),
                None,
            )
            if found is not None and found["status"] == "approved" and approval:
                requests.remove(found)
                pending = None
                return meta
            if approval and (not found or found["status"] == "denied"):
                raise HTTPException(403, "Approval unavailable or already used.")
            if not found:
                if len(requests) >= 20:
                    raise HTTPException(429, "Too many pending requests.")
                found = {
                    "id": secrets.token_hex(16),
                    "status": "pending",
                    "command_id": body.command_id,
                    "session_id": session_id,
                    "signature": session_pin,
                    "expires_at": int(time.time()) + 300,
                }
                requests.append(found)
            pending = found
            return meta

        pending: dict[str, Any] | None = None
        try:
            await asyncio.to_thread(store.change_vault_command, key, body.command_id, claim)
            if pending is not None:
                approval = pending["id"]
                deadline = time.monotonic() + APPROVAL_WAIT_SECONDS
                while time.monotonic() < deadline:
                    await asyncio.sleep(0.5)
                    fresh = await asyncio.to_thread(
                        store.get, key, PROVIDER, account_id=body.command_id
                    )
                    if not fresh or fresh.metadata["version"] != version:
                        raise HTTPException(409, "Command changed.")
                    if not any(
                        r["id"] == approval and r["status"] == "pending"
                        for r in _pending(fresh.metadata)
                    ):
                        await asyncio.to_thread(
                            store.change_vault_command, key, body.command_id, claim
                        )
                        break
                if pending is not None:
                    return _approve_reply(body.command_id, pending)
            chat = await asyncio.to_thread(actor, user, session_id, token)
            if session_scope(chat) != session_pin or not await asyncio.to_thread(
                eligible, user, chat, row.metadata
            ):
                raise HTTPException(403, "Chat changed.")
            success = False
            try:
                current = await asyncio.to_thread(
                    store.get, key, PROVIDER, account_id=body.command_id, with_secret=True
                )
                if (
                    not current
                    or not current.secret
                    or current.metadata["version"] != version
                    or current.secret.get("operation") != current.metadata["operation"]
                ):
                    return {"error": "Command changed or credential unavailable."}
                operation = Operation.model_validate(current.metadata["operation"])
                result = await vault_commands.execute(
                    operation, current.secret["token"], username=current.secret.get("username")
                )
                result.checked(
                    CommandRequest(
                        operation=operation,
                        token=current.secret["token"],
                        username=current.secret.get("username"),
                    )
                )
                success = True
            except Exception:  # noqa: BLE001 — never propagate upstream response data
                return {"error": "The approved operation did not return a usable result."}
            finally:
                try:
                    await asyncio.to_thread(
                        store.record_tool_usage,
                        key,
                        PROVIDER,
                        account_id=body.command_id,
                        grant_id=version,
                        tool=session_id,
                        succeeded=success,
                    )
                except Exception:  # noqa: BLE001 — activity writes must not disclose backend diagnostics
                    raise HTTPException(
                        503, "Usage could not be recorded. Check before retrying."
                    ) from None
            return result.model_dump(exclude_none=True)
        except GrantConflictError:
            raise HTTPException(409, "Command changed.") from None

    return router
