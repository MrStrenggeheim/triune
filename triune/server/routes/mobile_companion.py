# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Opt-in mobile disclosures and private, user-initiated reports to the publisher."""

from __future__ import annotations

import asyncio
import hashlib
import os
import time
from collections.abc import Callable
from typing import Annotated, Literal

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    HttpUrl,
    StringConstraints,
    ValidationError,
    field_validator,
)
from starlette.datastructures import Headers
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

from triune.server.auth import RESERVED_USER_LOCAL, RESERVED_USER_PUBLIC, AuthProvider
from triune.server.routes._auth_helpers import get_user_id
from triune.server.routes._content_type import require_json_content_type
from triune.server.routes._oauth import SlidingWindowRateLimiter

Label = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100)]


class MobileDisclosure(BaseModel):
    """Public information that can be shown before a user connects."""

    model_config = ConfigDict(extra="forbid", frozen=True)
    version: Literal[1] = 1
    operator: Label
    recipients: tuple[Label, ...] = Field(min_length=1, max_length=24)
    privacy_url: HttpUrl

    @field_validator("version", mode="before")
    @classmethod
    def numeric_version(cls, value: object) -> object:
        if type(value) is not int:
            raise ValueError("The mobile disclosure version must be an integer")
        return value

    @field_validator("operator", "recipients")
    @classmethod
    def validate_labels(cls, value: str | tuple[str, ...]) -> str | tuple[str, ...]:
        labels = (value,) if isinstance(value, str) else value
        if not all(name.isprintable() for name in labels):
            raise ValueError("Use printable display names")
        return value

    @field_validator("privacy_url")
    @classmethod
    def public_policy(cls, url: HttpUrl) -> HttpUrl:
        host = (url.host or "").rstrip(".")
        suffix = host.rsplit(".", 1)[-1]
        if (
            url.scheme != "https"
            or url.username
            or url.password
            or url.query
            or url.fragment
            or "." not in host
            or suffix.isdecimal()
            or suffix
            in {"local", "localhost", "internal", "lan", "home", "invalid", "test", "arpa"}
        ):
            raise ValueError("Use a public HTTPS privacy page")
        return url


class MobileProfile(MobileDisclosure):
    """Public version of one operator configuration, including a change detector."""

    revision: str = Field(pattern=r"^[a-f0-9]{64}$")


class MobilePolicy(BaseModel):
    """Operator settings. Only the disclosure is public."""

    model_config = ConfigDict(extra="forbid", frozen=True)
    disclosure: MobileDisclosure
    reports_url: HttpUrl = Field(repr=False)
    deployment_revision: Label = "1"

    def profile(self) -> MobileProfile:
        # A revision identifies what the person saw. It is not a credential.
        revision = hashlib.sha256(self.model_dump_json().encode()).hexdigest()
        return MobileProfile(revision=revision, **self.disclosure.model_dump())

    @field_validator("reports_url")
    @classmethod
    def publisher_url(cls, url: HttpUrl) -> HttpUrl:
        if url.scheme != "https" or url.username or url.password or url.query or url.fragment:
            raise ValueError("Use an HTTPS report endpoint without credentials or URL parameters")
        return url


class MobileDisclosureMiddleware:
    """Refuse a stale store-client write before any route can admit or publish its input."""

    def __init__(self, app: ASGIApp, current: Callable[[], MobileProfile | None]) -> None:
        self.app = app
        self.current = current

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http" and scope["method"] not in {"GET", "HEAD", "OPTIONS"}:
            versions = Headers(scope=scope).getlist("x-triune-mobile-disclosure")
            if versions:
                active = self.current()
                if active is None or versions != [active.revision]:
                    response = JSONResponse(
                        {"detail": "Review mobile privacy information before sending."},
                        status_code=412,
                        headers={
                            "X-Triune-Mobile-Review": "required",
                            "Cache-Control": "no-store",
                        },
                    )
                    await response(scope, receive, send)
                    return
        await self.app(scope, receive, send)


def mobile_policy() -> MobilePolicy | None:
    raw = os.getenv("TRIUNE_MOBILE_COMPANION")
    if raw is None:
        return None
    try:
        return MobilePolicy.model_validate_json(raw)
    except ValidationError:
        # Never include environment values in startup diagnostics.
        raise ValueError(
            "Invalid TRIUNE_MOBILE_COMPANION. Check disclosure and reports_url."
        ) from None


class ContentReport(BaseModel):
    """No implicit user, message, workspace or conversation identifiers leave the server."""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True, strict=True)
    category: Literal["unsafe", "sexual", "hate", "harassment", "spam", "other"]
    comment: str = Field(default="", max_length=1000)


class ReportReceipt(BaseModel):
    model_config = ConfigDict(extra="forbid")
    receipt: str = Field(pattern=r"^[a-zA-Z0-9_-]{1,64}$")


async def _deliver(url: HttpUrl, report: ContentReport) -> ReportReceipt:
    """A positive acknowledgement requires a receipt from the developer's intake."""
    async with (
        asyncio.timeout(10),
        httpx.AsyncClient(trust_env=False, timeout=6, follow_redirects=False) as client,
        client.stream(
            "POST",
            str(url),
            headers={"Accept-Encoding": "identity", "Accept": "application/json"},
            json=report.model_dump(),
        ) as response,
    ):
        if (
            response.status_code != 201
            or response.headers.get("content-encoding", "identity") != "identity"
            or response.headers.get("content-type", "").split(";")[0].strip() != "application/json"
        ):
            raise ValueError("Missing report acknowledgement")
        raw = bytearray()
        async for part in response.aiter_bytes():
            if len(raw) + len(part) > 1024:
                raise ValueError("Oversized acknowledgement")
            raw.extend(part)
        return ReportReceipt.model_validate_json(raw)


def create_mobile_router(
    auth_provider: AuthProvider | None, policy: MobilePolicy | None
) -> APIRouter:
    router = APIRouter()
    limiter = SlidingWindowRateLimiter(max_events=6, window_seconds=60, max_keys=4096)

    @router.post(
        "/api/mobile/reports", status_code=201, dependencies=[Depends(require_json_content_type)]
    )
    async def report_content(request: Request) -> ReportReceipt:
        """Forward only an explicitly authored report to the configured publisher."""
        if policy is None:
            raise HTTPException(404, "Mobile reporting is unavailable")
        user = get_user_id(request, auth_provider)
        if user is None or user.strip() in ("", RESERVED_USER_LOCAL, RESERVED_USER_PUBLIC):
            raise HTTPException(401, "Authentication required")
        if not limiter.allow(user, time.monotonic()):
            raise HTTPException(429, "Please wait a minute before reporting again")
        raw = bytearray()
        try:
            async with asyncio.timeout(5):
                async for chunk in request.stream():
                    if len(raw) + len(chunk) > 8192:
                        raise HTTPException(413, "Report too long")
                    raw.extend(chunk)
        except TimeoutError:
            raise HTTPException(408, "Report upload timed out") from None
        try:
            report = ContentReport.model_validate_json(raw)
        except ValidationError:
            raise HTTPException(422, "Invalid report category or comment") from None
        try:
            return await _deliver(policy.reports_url, report)
        except (httpx.HTTPError, TimeoutError, ValueError):
            raise HTTPException(502, "The publisher did not confirm delivery") from None

    return router
