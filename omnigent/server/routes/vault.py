# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Owner-scoped snapshot and conditional replacement for the personal vault."""

from functools import partial

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import ValidationError

from omnigent.server.auth import AuthProvider
from omnigent.server.preference_requests import read_preference_payload, run_preference_work
from omnigent.server.routes._auth_helpers import require_user
from omnigent.server.routes._content_type import require_json_content_type
from omnigent.server.routes._origin import require_trusted_origin
from omnigent.server.routes.vault_browser import create_vault_browser_router
from omnigent.vault import MAX_VAULT_REQUEST, VaultSnapshot, VaultStore, VaultWrite


def create_vault_router(store: VaultStore, auth_provider: AuthProvider | None) -> APIRouter:
    router = APIRouter(prefix="/vault")
    router.include_router(create_vault_browser_router(store, auth_provider))

    def owner(request: Request, response: Response) -> str | None:
        if request.headers.get("sec-fetch-site") in {"cross-site", "same-site"}:
            raise HTTPException(403, "Use your own Triune origin")
        response.headers["Cache-Control"] = "private, no-store"
        return require_user(request, auth_provider)

    @router.get("")
    async def read(request: Request, response: Response) -> VaultSnapshot:
        user = owner(request, response)
        return await run_preference_work(user, partial(store.read_vault, user_id=user))

    @router.put(
        "", dependencies=[Depends(require_json_content_type), Depends(require_trusted_origin)]
    )
    async def write(request: Request, response: Response) -> dict[str, int]:
        user = owner(request, response)
        raw = await read_preference_payload(request, MAX_VAULT_REQUEST)
        try:
            operation = VaultWrite.model_validate_json(raw)
        except ValidationError as exc:
            raise HTTPException(422, "Invalid encrypted vault update") from exc
        revision = await run_preference_work(
            user, partial(store.write_vault, operation, user_id=user)
        )
        return {"revision": revision}

    return router
