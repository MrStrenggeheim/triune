"""Manage personal MCP endpoint templates separately from live session tools."""

from functools import partial
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Path, Request, Response
from pydantic import ValidationError

from omnigent.mcp_presets import McpPreset, McpPresetInput, McpPresets
from omnigent.server.auth import AuthProvider
from omnigent.server.preference_requests import read_preference_payload, run_preference_work
from omnigent.server.routes._auth_helpers import require_user
from omnigent.server.routes._content_type import require_json_content_type
from omnigent.server.routes._origin import require_trusted_origin
from omnigent.server.schemas import _MCP_SERVER_NAME_RE
from omnigent.stores.preference_store import McpPresetStore

PresetName = Annotated[str, Path(pattern=_MCP_SERVER_NAME_RE)]


def create_mcp_presets_router(
    store: McpPresetStore, auth_provider: AuthProvider | None
) -> APIRouter:
    router = APIRouter(prefix="/mcp-presets")

    @router.get("", response_model_exclude={"generations"})
    async def list_presets(request: Request, response: Response) -> McpPresets:
        user = require_user(request, auth_provider)
        response.headers["Cache-Control"] = "no-store"
        return await run_preference_work(user, partial(store.read_mcp_presets, user_id=user))

    @router.put(
        "/{name}",
        dependencies=[Depends(require_json_content_type), Depends(require_trusted_origin)],
    )
    async def save_preset(request: Request, name: PresetName) -> McpPreset:
        user = require_user(request, auth_provider)
        payload = await read_preference_payload(request, 16384)
        try:
            body = McpPresetInput.model_validate_json(payload)
        except ValidationError as exc:
            raise HTTPException(
                422, "Enter a title and an HTTPS URL without credentials, query or fragment."
            ) from exc
        preset = McpPreset(name=name, title=body.title, url=body.url)
        await run_preference_work(user, partial(store.set_mcp_preset, name, preset, user_id=user))
        return preset

    @router.delete("/{name}", status_code=204, dependencies=[Depends(require_trusted_origin)])
    async def delete_preset(request: Request, name: PresetName) -> Response:
        user = require_user(request, auth_provider)
        await run_preference_work(user, partial(store.set_mcp_preset, name, None, user_id=user))
        return Response(status_code=204)

    return router
