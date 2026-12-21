# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Owner-scoped snapshot and conditional replacement for the personal vault."""

import os
from functools import partial

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import ValidationError

from omnigent.errors import OmnigentError
from omnigent.server.auth import AuthProvider
from omnigent.server.preference_requests import read_preference_payload, run_preference_work
from omnigent.server.routes._auth_helpers import require_user
from omnigent.server.routes._content_type import require_json_content_type
from omnigent.server.routes._origin import require_trusted_origin
from omnigent.server.routes.vault_browser import create_vault_browser_router
from omnigent.server.routes.vault_commands import require_vault_owner
from omnigent.stores.credential_store.secret_cipher import SecretTooLargeError
from omnigent.stores.credential_store.sqlalchemy_store import CredentialStore
from omnigent.vault import MAX_VAULT_REQUEST, VaultSnapshot, VaultStore, VaultSync, VaultWrite


def create_vault_router(
    store: VaultStore,
    auth_provider: AuthProvider | None,
    credentials: CredentialStore | None = None,
) -> APIRouter:
    router = APIRouter(prefix="/vault")
    router.include_router(create_vault_browser_router(store, auth_provider))

    def owner(request: Request, response: Response) -> str | None:
        if request.headers.get("sec-fetch-site") in {"cross-site", "same-site"}:
            raise HTTPException(403, "Use your own Triune origin")
        response.headers["Cache-Control"] = "private, no-store"
        if os.environ.get("TRIUNE_VAULT_OWNER_FILE"):
            require_vault_owner(request)
        return require_user(request, auth_provider)

    def enabled() -> bool:
        return credentials is not None and bool(os.environ.get("TRIUNE_VAULT_OWNER_FILE"))

    @router.get("")
    async def read(request: Request, response: Response) -> VaultSnapshot:
        user = owner(request, response)
        record = await run_preference_work(user, partial(store.read_vault_record, user_id=user))
        state = "required" if record.envelope and record.copies is None else "ready"
        response.headers["X-Triune-Vault-Sync"] = state if enabled() else "disabled"
        return record.snapshot()

    guards = [Depends(require_json_content_type), Depends(require_trusted_origin)]

    @router.put("", dependencies=guards)
    @router.post("/sync", dependencies=guards)
    async def write(request: Request, response: Response) -> dict[str, int]:
        user = owner(request, response)
        sync = request.method == "POST"
        raw = await read_preference_payload(request, MAX_VAULT_REQUEST * (1 if sync else 2))
        try:
            operation = (VaultSync if sync else VaultWrite).model_validate_json(raw)
        except ValidationError:
            raise HTTPException(422, "Invalid vault update") from None
        if (sync or operation.copies) and not enabled():
            raise HTTPException(503, "Vault chat credentials unavailable")
        cipher_store = (
            credentials if enabled() and "copies" in operation.model_fields_set else None
        )
        try:
            revision = await run_preference_work(
                user, partial(store.write_vault, operation, user_id=user, credentials=cipher_store)
            )
        except (HTTPException, OmnigentError):
            raise
        except SecretTooLargeError:
            raise HTTPException(422, "Vault credential exceeds storage limit") from None
        except Exception:  # noqa: BLE001 — cipher diagnostics must not expose credential inputs
            raise HTTPException(503, "Vault storage unavailable") from None
        return {"revision": revision}

    return router
