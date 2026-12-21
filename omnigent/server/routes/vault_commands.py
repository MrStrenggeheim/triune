# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""One private chat, one owner decision, one exact credentialed request."""

from __future__ import annotations

import asyncio
import os
import secrets
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import Field, TypeAdapter, ValidationError, model_validator

from omnigent.db.db_models import current_workspace_id
from omnigent.runner.identity import RUNNER_TUNNEL_TOKEN_HEADER, token_bound_runner_id
from omnigent.server import vault_commands, vault_items
from omnigent.server.auth import LEVEL_OWNER, AuthProvider
from omnigent.server.preference_requests import read_preference_payload
from omnigent.server.routes._auth_helpers import require_user
from omnigent.server.routes._content_type import require_json_content_type
from omnigent.server.routes._origin import require_trusted_origin
from omnigent.server.vault_commands.models import CommandRequest, Operation, WireModel
from omnigent.stores import ConversationStore, PermissionStore
from omnigent.stores.credential_store.sqlalchemy_store import CredentialStore
from omnigent.vault import VaultStore

_TTL = 300


def require_vault_owner(request: Request) -> None:
    """Only the authenticated preview gateway can attest to an owner browser."""
    origin = os.environ.get("PREVIEW_ORIGIN")
    filename = os.environ.get("TRIUNE_VAULT_OWNER_FILE")
    proofs = request.headers.getlist("x-triune-vault-owner")
    denied = HTTPException(403, "Use your own Triune browser session.")
    if (
        not origin
        or not filename
        or len(proofs) != 1
        or request.headers.get("sec-fetch-site") != "same-origin"
        or request.headers.get("origin", origin if request.method == "GET" else "") != origin
        or RUNNER_TUNNEL_TOKEN_HEADER in request.headers
        or "authorization" in request.headers
    ):
        raise denied
    try:
        expected = Path(filename).read_bytes().strip()
    except OSError:
        raise denied from None
    if not expected or not secrets.compare_digest(expected, proofs[0].encode()):
        raise denied


class _Proposal(WireModel):
    operation: Operation
    item_hint: str | None = Field(
        default=None, min_length=1, max_length=256, pattern=r"^[^\p{C}]+$"
    )

    @model_validator(mode="after")
    def fixed_destination(self) -> _Proposal:
        if self.operation.kind == "cli" or self.operation.parameters:
            raise ValueError("A fixed HTTPS request is required.")
        return self


class _Poll(WireModel):
    request_id: str = Field(pattern=r"^[a-f0-9]{32}$")


class _Decision(WireModel):
    approved: bool
    item_id: str | None = Field(
        default=None, pattern=r"^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$"
    )

    @model_validator(mode="after")
    def selected_item(self) -> _Decision:
        if self.approved != (self.item_id is not None):
            raise ValueError("Select exactly one item when approving.")
        return self


_RUN = TypeAdapter(_Proposal | _Poll)
_DECIDE = TypeAdapter(_Decision)


@dataclass(frozen=True)
class _Identity:
    workspace_id: int
    user: str | None
    session_id: str
    runner_id: str | None
    agent_id: str | None
    host_id: str | None
    workspace: str | None
    project_id: str | None


@dataclass
class _Review:
    identity: _Identity
    proposal: _Proposal
    expires_at: int
    version: tuple[str, int] | None = None
    choices: frozenset[str] = frozenset()
    claimed: bool = False
    result: dict[str, Any] | None = None


def _matches(operation: Operation, item: dict[str, Any]) -> bool:
    expected = "login" if operation.auth == "basic" else "apiKey"
    if item["kind"] != expected:
        return False
    host = urlsplit(operation.url).netloc
    url = item["url"]
    return url == f"https://{host}"


async def _body[T](request: Request, adapter: TypeAdapter[T]) -> T:
    data = await read_preference_payload(request, 32 * 1024)
    try:
        return adapter.validate_json(data)
    except ValidationError:
        raise HTTPException(422, "Invalid Vault request.") from None


def create_vault_requests_router(
    vault: VaultStore,
    credentials: CredentialStore | None,
    conversations: ConversationStore,
    permissions: PermissionStore | None,
    auth: AuthProvider | None,
) -> APIRouter:
    router = APIRouter(prefix="/sessions/{session_id}/vault-requests")
    # Only the app event loop touches these records. Never retain a credential here.
    reviews: dict[str, _Review] = {}

    def identity(user: str | None, session_id: str) -> _Identity:
        chat = conversations.get_conversation(session_id)
        if not chat or chat.archived:
            raise HTTPException(404, "Chat unavailable.")
        if user is not None:
            if permissions is None:
                raise HTTPException(403, "A private owner chat is required.")
            grants, _ = permissions.list_for_session(session_id, limit=2)
            if len(grants) != 1 or grants[0].user_id != user or grants[0].level != LEVEL_OWNER:
                raise HTTPException(403, "A private owner chat is required.")
        return _Identity(
            current_workspace_id(),
            user,
            session_id,
            chat.runner_id,
            chat.agent_id,
            chat.host_id,
            chat.workspace,
            chat.project_id,
        )

    def lookup(actor: _Identity, request_id: str) -> _Review:
        review = reviews.get(request_id)
        if not review or review.identity != actor or review.expires_at <= time.time():
            raise HTTPException(409, "Vault request expired or chat changed.")
        return review

    @router.post("", dependencies=[Depends(require_json_content_type)])
    async def run(request: Request, response: Response, session_id: str) -> dict[str, Any]:
        response.headers["Cache-Control"] = "private, no-store"
        user = require_user(request, auth)
        token = request.headers.get(RUNNER_TUNNEL_TOKEN_HEADER)
        body = await _body(request, _RUN)
        actor = await asyncio.to_thread(identity, user, session_id)
        if not token or actor.runner_id != token_bound_runner_id(token):
            raise HTTPException(403, "The current chat's bound runner is required.")
        if isinstance(body, _Poll):
            request_id = body.request_id
            review = lookup(actor, request_id)
            if review.result is not None:
                del reviews[request_id]
                return review.result
        else:
            if (
                not vault_commands.available()
                or credentials is None
                or not os.environ.get("TRIUNE_VAULT_OWNER_FILE")
            ):
                raise HTTPException(503, "Vault execution unavailable.")
            if len(reviews) >= 512 or sum(r.identity == actor for r in reviews.values()) >= 20:
                raise HTTPException(429, "Too many pending Vault requests.")
            request_id = secrets.token_hex(16)
            review = _Review(actor, body, int(time.time()) + _TTL)
            reviews[request_id] = review
            asyncio.get_running_loop().call_later(_TTL, reviews.pop, request_id, None)
        return {
            "requires_approval": True,
            "request_id": request_id,
            "expires_at": review.expires_at,
        }

    @router.get("")
    async def pending(request: Request, response: Response, session_id: str) -> dict[str, Any]:
        response.headers["Cache-Control"] = "private, no-store"
        user = require_user(request, auth)
        require_vault_owner(request)
        actor = await asyncio.to_thread(identity, user, session_id)
        candidates = [
            (key, review)
            for key, review in reviews.items()
            if review.identity == actor and not review.claimed and review.expires_at > time.time()
        ]
        if not candidates or credentials is None:
            return {"requests": []}
        try:
            binding, revision, items = await asyncio.to_thread(
                vault_items.list_items, vault, credentials, user
            )
        except Exception:  # noqa: BLE001 — storage errors may include private data
            raise HTTPException(503, "Vault items unavailable.") from None
        requests = []
        for key, review in candidates:
            if review.claimed or review.expires_at <= time.time():
                continue
            if review.version and review.version != (binding, revision):
                reviews.pop(key, None)
                continue
            operation = review.proposal.operation
            matches = [
                {field: item[field] for field in ("id", "kind", "name", "username")}
                for item in items
                if _matches(operation, item)
            ]
            if matches:
                review.version = (binding, revision)
                review.choices = frozenset(item["id"] for item in matches)
            requests.append(
                {
                    "id": key,
                    "session_id": session_id,
                    "agent_id": actor.agent_id,
                    "host_id": actor.host_id,
                    "operation": operation.model_dump(mode="json"),
                    "url": operation.url,
                    "item_hint": review.proposal.item_hint,
                    "expires_at": review.expires_at,
                    "items": matches,
                }
            )
        return {"requests": requests}

    @router.post(
        "/{request_id}",
        dependencies=[Depends(require_trusted_origin), Depends(require_json_content_type)],
    )
    async def decide(request: Request, session_id: str, request_id: str) -> dict[str, bool]:
        user = require_user(request, auth)
        require_vault_owner(request)
        body = await _body(request, _DECIDE)
        actor = await asyncio.to_thread(identity, user, session_id)
        review = lookup(actor, request_id)
        if review.claimed:
            raise HTTPException(409, "Vault request already decided.")
        if not body.approved:
            review.claimed = True
            review.result = {"error": "The owner denied this Vault request."}
            return {"ok": True}
        if (
            credentials is None
            or not review.version
            or not body.item_id
            or body.item_id not in review.choices
        ):
            raise HTTPException(409, "Select a matching Vault item from this review.")
        operation = review.proposal.operation
        # Claim before yielding so concurrent decisions cannot dispatch a second request.
        review.claimed = True
        try:
            item = await asyncio.to_thread(
                vault_items.get_item, vault, credentials, user, *review.version, body.item_id
            )
            if item["id"] != body.item_id or not _matches(operation, item):
                raise ValueError("Vault item changed.")
            command = CommandRequest(
                operation=operation,
                token=item["secret"],
                username=item["username"] if operation.auth == "basic" else None,
            )
            # Decryption can outlive a concurrent edit or account change.
            actor = await asyncio.to_thread(identity, user, session_id)
            current = await asyncio.to_thread(vault.read_vault, user_id=user)
            if (current.binding, current.revision) != review.version:
                raise ValueError("Vault changed.")
        except Exception:  # noqa: BLE001 — never propagate credentials or storage diagnostics
            review.result = {"error": "Vault request unavailable."}
            raise HTTPException(409, "Vault changed or credential unavailable.") from None

        lookup(actor, request_id)
        try:
            result = await vault_commands.execute(
                operation, command.token, username=command.username
            )
            review.result = result.checked(command).model_dump(exclude_none=True)
        except Exception:  # noqa: BLE001 — upstream data must never reach the chat on failure
            review.result = {"error": "Outcome unknown. Check the destination before retrying."}
        return {"ok": True}

    return router
