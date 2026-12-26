# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Read-only public release metadata for ordinary Triune sessions."""

import asyncio
import json
import re
from time import monotonic
from typing import Literal

import httpx
from fastapi import APIRouter, Request
from pydantic import BaseModel

from omnigent.server.auth import AuthProvider
from omnigent.server.routes._auth_helpers import require_user

_LATEST = "https://api.github.com/repos/MrStrenggeheim/triune/releases/latest"
_MAX_BYTES = 256 * 1024
_TIMEOUT = 5
_SUCCESS_TTL = 6 * 60 * 60
_RETRY_TTL = 15 * 60
_REFRESH_INTERVAL = 2 * 60
_VERSION = re.compile(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}")
_METADATA = re.compile(
    r"Activated Triune build [0-9]+\.[0-9]+\.[0-9]+-[0-9a-f]{12}"
    r"|Commit: [0-9a-f]{40}|Manifest SHA-256: [0-9a-f]{64}"
)


class ReleaseNotice(BaseModel):
    status: Literal["available", "up_to_date", "offline"]
    current_version: str
    version: str | None = None
    notes: str | None = None


async def _latest_release() -> object:
    headers = {"Accept": "application/vnd.github+json", "Accept-Encoding": "identity"}
    async with (
        httpx.AsyncClient(trust_env=False, timeout=_TIMEOUT) as client,
        client.stream("GET", _LATEST, headers=headers) as response,
    ):
        if (
            response.status_code != 200
            or response.headers.get("content-encoding", "identity") != "identity"
        ):
            raise ValueError("Unexpected release response")
        data = bytearray()
        async for chunk in response.aiter_bytes():
            if len(data) + len(chunk) > _MAX_BYTES:
                raise ValueError("Release response too large")
            data.extend(chunk)
    return json.loads(data.decode("utf-8"))


def _notice(current: str, release: object) -> ReleaseNotice:
    if (
        not isinstance(release, dict)
        or release.get("draft") is not False
        or release.get("prerelease") is not False
    ):
        raise ValueError("Expected a stable release")
    tag = release.get("tag_name")
    if not isinstance(tag, str) or not tag.startswith("triune-v") or len(tag) > 72:
        raise ValueError("Invalid release tag")
    version = tag.removeprefix("triune-v")
    if not _VERSION.fullmatch(version) or not _VERSION.fullmatch(current):
        raise ValueError("Invalid version")
    if tuple(map(int, version.split("."))) <= tuple(map(int, current.split("."))):
        return ReleaseNotice(status="up_to_date", current_version=current)
    notes = release.get("body")
    if notes is not None:
        if not isinstance(notes, str):
            raise ValueError("Invalid release notes")
        notes.encode("utf-8")  # Reject unpaired surrogates before caching.
        lines = (line for line in notes.splitlines() if not _METADATA.fullmatch(line.strip()))
        notes = "\n".join(lines).strip() or None
    return ReleaseNotice(status="available", current_version=current, version=version, notes=notes)


def create_release_notice_router(auth_provider: AuthProvider | None, current: str) -> APIRouter:
    router = APIRouter()
    lock = asyncio.Lock()
    cached: ReleaseNotice | None = None
    expires = 0.0
    refresh_after = 0.0

    @router.get("/api/release-notice")
    async def release_notice(request: Request, refresh: bool = False) -> ReleaseNotice:
        nonlocal cached, expires, refresh_after
        require_user(request, auth_provider)
        async with lock:
            now = monotonic()
            if cached is None or now >= expires or (refresh and now >= refresh_after):
                refresh_after = now + _REFRESH_INTERVAL
                try:
                    async with asyncio.timeout(_TIMEOUT):
                        cached = _notice(current, await _latest_release())
                except (httpx.HTTPError, OSError, ValueError, RecursionError):
                    cached = ReleaseNotice(status="offline", current_version=current)
                expires = monotonic() + (
                    _RETRY_TTL if cached.status == "offline" else _SUCCESS_TTL
                )
            return cached

    return router
