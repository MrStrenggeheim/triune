# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Owner-authored, fixed credentialed operations and session-bound invocation."""

from __future__ import annotations

import asyncio
import json
import secrets
import time
from functools import partial
from typing import Annotated, Any, Literal, TypeVar

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator

from omnigent.entities import Conversation
from omnigent.runner.identity import RUNNER_TUNNEL_TOKEN_HEADER, token_bound_runner_id
from omnigent.server import vault_action_trust as trust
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


def _task_owner(user: str | None) -> str | None:
    return None if user == RESERVED_USER_LOCAL else user


class _Input(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, hide_input_in_errors=True)


class _Owner(_Input):
    binding: str = Field(pattern=r"^[a-f0-9]{64}$")
    revision: int = Field(gt=0)


class _Scope(_Owner):
    mode: Literal["auto", "ask", "session", "schedule"]
    target_id: str | None = Field(default=None, pattern=r"^[a-zA-Z0-9_-]{1,128}$")
    allow_exact_write: bool = False

    @model_validator(mode="after")
    def check_target(self) -> _Scope:
        if (self.mode in {"auto", "ask"}) != (self.target_id is None):
            raise ValueError("Choose one target for a reusable command")
        if self.allow_exact_write and not self.target_id:
            raise ValueError("Exact changes require one selected chat or schedule")
        return self


class _Create(_Scope):
    mode: Literal["auto", "ask", "session", "schedule"] = "auto"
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
    session_id: str | None = None


class _Run(_Input):
    command_id: _Id
    request_id: _Id | None = None
    arguments: dict[str, str | int | bool] = Field(default_factory=dict, max_length=8)


async def _body(request: Request, kind: type[_T]) -> _T:
    data = await read_preference_payload(request, 128 * 1024)
    try:
        return kind.model_validate_json(data)
    except (ValidationError, vault_commands.CommandError):
        raise HTTPException(422, "Invalid command or credential. Check the fields.") from None


def _pending(command: dict[str, Any]) -> list[dict[str, Any]]:
    return [
        r
        for r in command.get("requests", [])
        if r["expires_at"] > int(time.time()) and "action_digest" in r
    ]


def _template(meta: dict[str, Any]) -> Operation:
    try:
        op = Operation.model_validate(meta["operation"])
        op.validate_definition()
        return op
    except (ValidationError, vault_commands.CommandError):
        raise HTTPException(409, "The saved action changed. Review it in Vault.") from None


def _validate_write_choice(operation: Operation, enabled: bool) -> None:
    if enabled and not trust.exact_write(operation):
        raise HTTPException(
            422, "Only a fixed trusted non-payment change can be approved in advance."
        )


def _match_digest(
    command: dict[str, Any],
    chat: Conversation,
    user: str | None,
    action: Operation,
    args: dict[str, Any],
) -> str:
    return trust.digest(
        command["id"],
        command["version"],
        user,
        session_scope(chat),
        chat.runner_id,
        action.model_dump(mode="json"),
        args,
    )


def _public_command(command: dict[str, Any]) -> dict[str, Any]:
    public = {
        key: command[key]
        for key in ("id", "title", "item_id", "operation", "mode", "target_id", "version")
    }
    public["usage"] = [
        {
            "at": row["at"],
            "session_id": row["tool"],
            "succeeded": row["succeeded"],
            **{k: row[k] for k in ("category", "reason") if k in row},
        }
        for row in command["usage"]
    ]
    public["allow_exact_write"] = command.get("allow_exact_write", False)
    try:
        public["category"] = trust.category(_template(command))
    except (HTTPException, vault_commands.CommandError):
        public["category"] = "unknown"
    return public


def _approve_reply(command_id: str, approval: dict[str, Any]) -> dict[str, Any]:
    return {
        "requires_approval": True,
        "review_path": "/settings/vault",
        "command_id": command_id,
        "request_id": approval["id"],
        "expires_at": approval["expires_at"],
        "category": approval["category"],
        "reason": approval["reason"],
        "message": (
            "Open Settings → Vault to approve this use. After approval, call "
            "sys_vault_run again with this command_id, identical arguments and request_id."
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
        if not trust.owner_browser(request):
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
            if not task or task.user_id != _task_owner(user) or task.state == "deleted":
                raise HTTPException(404, "Automation unavailable.")
            signature = schedule_scope(task)
        version = secrets.token_hex(16)
        return {
            "mode": body.mode,
            "allow_exact_write": body.allow_exact_write,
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
        schedules = tasks.list(owner_user_id=_task_owner(user)) if tasks else []
        requests = []
        for record in records:
            for item in _pending(record):
                try:
                    operation = _template(record).resolve(item["arguments"])
                except (HTTPException, ValidationError, vault_commands.CommandError):
                    continue
                requests.append(
                    {
                        **{
                            k: item[k]
                            for k in (
                                "id",
                                "command_id",
                                "session_id",
                                "expires_at",
                                "status",
                                "reason",
                                "category",
                                "arguments",
                                "agent_id",
                                "host_id",
                            )
                        },
                        "operation": operation.model_dump(mode="json"),
                    }
                )
        return {
            "available": vault_commands.available(),
            "cli": vault_commands.cli_catalog(),
            "commands": [_public_command(c) for c in records],
            "requests": requests,
            "sessions": [
                {"id": chat.id, "title": chat.title or chat.id}
                for chat in chats
                if not chat.archived
            ],
            "schedules": [
                {"id": t.id, "title": t.name} for t in schedules if t.user_id == _task_owner(user)
            ],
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
        try:
            body.operation.validate_definition()
            _validate_write_choice(body.operation, body.allow_exact_write)
        except vault_commands.CommandError:
            raise HTTPException(422, "Unrecognized action definition.") from None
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
            if replacement:
                _validate_write_choice(_template(meta), replacement["allow_exact_write"])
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
        selected = next(((c, r) for c in rows for r in _pending(c) if r["id"] == request_id), None)
        if selected is None:
            raise HTTPException(409, "Request expired.")
        command, review = selected
        command_id = command["id"]
        if body.approved:
            target = review["session_id"]
            chat = await asyncio.to_thread(private_chat, user, target)
            receipt = request.app.state.vault_owner_receipts.get(target, user)
            if (receipt.revision if receipt else None) != review[
                "owner_request"
            ] or not await asyncio.to_thread(eligible, user, chat, command):
                raise HTTPException(409, "The owner request or its scope changed.")
            try:
                template = await asyncio.to_thread(_template, command)
                action = await asyncio.to_thread(template.resolve, review["arguments"])
            except (ValidationError, vault_commands.CommandError):
                raise HTTPException(409, "Action unavailable.") from None
            if (
                _match_digest(command, chat, user, action, review["arguments"])
                != review["action_digest"]
            ):
                raise HTTPException(409, "Action or chat changed.")

        def update(meta):
            for item in _pending(meta):
                if item["id"] == request_id and item["status"] == "pending":
                    if body.session_id is not None and body.session_id != item["session_id"]:
                        raise HTTPException(409, "Approval belongs to another chat.")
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
        if meta["mode"] in {"auto", "ask"}:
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
            and task.user_id == _task_owner(user)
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
            found = []
            for row in commands(user or RESERVED_USER_LOCAL):
                if not eligible(user, chat, row):
                    continue
                try:
                    template = _template(row)
                    category = trust.category(template)
                except (HTTPException, vault_commands.CommandError):
                    continue
                found.append(
                    {
                        "id": row["id"],
                        "title": row["title"],
                        "kind": template.kind,
                        "category": category,
                        "parameters": template.parameter_schema(),
                        "requires_approval": row["mode"] == "ask"
                        or category == "payment"
                        or (template.writes and not row.get("allow_exact_write")),
                    }
                )
            return found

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
        receipts = request.app.state.vault_owner_receipts
        receipt = receipts.get(session_id, user)
        revision = receipt.revision if receipt else None
        intent = await asyncio.to_thread(trust.current_intent, conversations, chat, user, receipt)
        try:
            template = await asyncio.to_thread(_template, row.metadata)
            operation = await asyncio.to_thread(template.resolve, body.arguments)
            decision = trust.decide(
                row.metadata, template, operation, body.arguments, chat, intent
            )
        except (ValidationError, vault_commands.CommandError):
            raise HTTPException(422, "Review the action and inputs in Vault.") from None
        if decision.once and intent:
            # Matching a name or resource shared by several accounts cannot choose one.
            rows = await asyncio.to_thread(commands, key)
            for other in rows:
                if other["id"] == body.command_id:
                    continue
                try:
                    candidate = _template(other).resolve(body.arguments)
                    if trust.matches_request(
                        intent.text, other["title"], candidate, body.arguments
                    ):
                        decision = trust.Decision(
                            decision.category,
                            "More than one saved action matches this request.",
                            True,
                        )
                        break
                except (ValidationError, HTTPException, vault_commands.CommandError):
                    continue
        fingerprint = _match_digest(row.metadata, chat, user, operation, body.arguments)

        def claim(meta):
            nonlocal pending
            if meta["version"] != version:
                raise HTTPException(409, "Command changed.")
            if not decision.ask and approval is None:
                if decision.once:
                    previous = meta.get("executions", [])
                    if decision.once in previous:
                        raise HTTPException(
                            409, "This action was already claimed for this request."
                        )
                    meta["executions"] = [decision.once, *previous[:127]]
                return meta
            requests = meta["requests"] = _pending(meta)
            found = next(
                (
                    r
                    for r in requests
                    if r["session_id"] == session_id
                    and r["signature"] == session_pin
                    and r["action_digest"] == fingerprint
                    and (
                        r["owner_request"] == revision
                        or (
                            r["status"] == "approved"
                            and approval
                            and intent
                            and receipt
                            and receipt.resumes is not None
                            and r["owner_request"] == receipt.resumes
                        )
                    )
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
                    "action_digest": fingerprint,
                    "owner_request": revision,
                    "reason": decision.reason,
                    "category": decision.category,
                    "arguments": body.arguments,
                    "agent_id": chat.agent_id,
                    "host_id": chat.host_id,
                    "expires_at": int(time.time()) + 300,
                }
                requests.append(found)
                if len(json.dumps(meta).encode()) > 55_000:
                    raise HTTPException(429, "Review pending requests before adding another.")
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
            if (
                receipts.get(session_id, user) != receipt
                or _match_digest(row.metadata, chat, user, operation, body.arguments)
                != fingerprint
            ):
                raise HTTPException(409, "Request or actor changed.")
            if (
                decision.once
                and intent
                and await asyncio.to_thread(
                    trust.current_intent, conversations, chat, user, receipt
                )
                != intent
            ):
                raise HTTPException(409, "Owner request changed.")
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
                resolved = _template(current.metadata).resolve(body.arguments)
                if (
                    _match_digest(current.metadata, chat, user, resolved, body.arguments)
                    != fingerprint
                ):
                    raise HTTPException(409, "Action changed.")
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
                if operation.kind in {"http", "cli"}:
                    return {
                        "error": (
                            "Outcome unknown. Check the destination before trying again. "
                            "Do not retry automatically."
                        )
                    }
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
                        category=decision.category,
                        reason="You approved this use." if approval else decision.reason,
                    )
                except Exception:  # noqa: BLE001 — activity writes must not disclose backend diagnostics
                    raise HTTPException(
                        503, "Usage could not be recorded. Check before retrying."
                    ) from None
            return result.model_dump(exclude_none=True)
        except GrantConflictError:
            raise HTTPException(409, "Command changed.") from None

    return router
