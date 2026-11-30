"""Authenticated completion notification device API."""

from __future__ import annotations

import asyncio

from fastapi import APIRouter, HTTPException, Request, Response

from omnigent.server.auth import AuthProvider
from omnigent.server.completion_notifications import (
    CompletionAck,
    CompletionClaim,
    CompletionNotificationService,
    DeviceEnrollment,
    account_key,
)
from omnigent.server.routes._auth_helpers import require_user


def create_completion_notifications_router(
    service: CompletionNotificationService, auth_provider: AuthProvider | None
) -> APIRouter:
    router = APIRouter(prefix="/completion-notifications")

    def identity(request: Request) -> str:
        return account_key(require_user(request, auth_provider))

    @router.get("/key")
    async def key(request: Request) -> dict[str, str | bool | None]:
        identity(request)
        return {"enabled": service.push_enabled, "public_key": service.vapid_public_key}

    @router.put("/devices/{device_id}", status_code=204)
    async def enroll(request: Request, device_id: str, body: DeviceEnrollment) -> Response:
        if not device_id or len(device_id) > 128:
            raise HTTPException(422, "Invalid device id")
        await asyncio.to_thread(service.enroll, identity(request), device_id, body)
        return Response(status_code=204)

    @router.get("/devices/{device_id}")
    async def status(request: Request, device_id: str) -> dict[str, bool]:
        return {
            "enrolled": await asyncio.to_thread(service.enrolled, identity(request), device_id)
        }

    @router.patch("/devices/{device_id}", status_code=204)
    async def sync_mode(request: Request, device_id: str, body: DeviceEnrollment) -> Response:
        if len(device_id) > 128 or body.push is not None:
            raise HTTPException(422, "Invalid notification device update")
        await asyncio.to_thread(
            service.enroll, identity(request), device_id, body, replace_push=False
        )
        return Response(status_code=204)

    @router.delete("/devices/{device_id}", status_code=204)
    async def remove(request: Request, device_id: str) -> Response:
        await asyncio.to_thread(service.remove, identity(request), device_id)
        return Response(status_code=204)

    @router.get("/completions/{completion_id}/display")
    async def display(
        request: Request, response: Response, completion_id: str
    ) -> dict[str, object]:
        contents = await asyncio.to_thread(service.display, identity(request), completion_id)
        if contents is None:
            raise HTTPException(
                404, "Notification unavailable", headers={"Cache-Control": "no-store"}
            )
        response.headers["Cache-Control"] = "no-store"
        return contents

    @router.post("/completions/{completion_id}/ack", status_code=204)
    async def acknowledge(request: Request, completion_id: str, body: CompletionAck) -> Response:
        changed = await asyncio.to_thread(
            service.acknowledge, identity(request), completion_id, body
        )
        if not changed:
            raise HTTPException(404, "Completion or notification device not found")
        return Response(status_code=204)

    @router.post("/completions/{completion_id}/claim")
    async def claim_completion(
        request: Request, completion_id: str, body: CompletionClaim
    ) -> dict[str, object]:
        lease = await asyncio.to_thread(service.claim, identity(request), completion_id, body)
        if lease is None:
            raise HTTPException(409, "Completion is not claimable")
        token, remaining_ms = lease
        return {"lease_token": token, "lease_expires_in_ms": remaining_ms}

    return router
