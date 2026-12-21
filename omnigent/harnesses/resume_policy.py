# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Shared decision for restoring committed conversation context."""

from __future__ import annotations

from collections.abc import Sequence
from enum import Enum
from urllib.parse import quote

import httpx

from omnigent.util.json_types import JsonObject


class ResumeUnavailable(RuntimeError):
    """The requested history cannot be restored safely by this adapter."""


class ResumeAction(Enum):
    FRESH = "fresh"
    REUSE = "reuse"
    REBUILD = "rebuild"


def decide_resume(
    harness: str, *, has_history: bool, verified: bool = False, can_rebuild: bool = True
) -> ResumeAction:
    """Adapters supply evidence of continuity, never just a saved session ID."""
    if not has_history:
        return ResumeAction.FRESH
    if verified:
        return ResumeAction.REUSE
    if can_rebuild:
        return ResumeAction.REBUILD
    raise ResumeUnavailable(
        f"{harness} cannot verify the saved session or import this history. "
        "The conversation is intact. Choose a harness that can import it."
    )


def reject_resume_flags(args: Sequence[str]) -> None:
    """A stored passthrough flag cannot select another history behind the adapter."""
    if any(
        arg.split("=", 1)[0]
        in {"--resume", "--resume-id", "--continue", "--session", "--session-id", "--conversation"}
        for arg in args
    ):
        raise ResumeUnavailable("A manual resume flag would bypass history verification.")


def has_context(items: Sequence[JsonObject]) -> bool:
    """Ignore display metadata, but never silently discard unknown content."""
    return any(
        item.get("type")
        not in {"resource_event", "error", "routing_decision", "slash_command", "terminal_command"}
        for item in items
    )


async def fetch_history(client: httpx.AsyncClient | None, session_id: str) -> list[JsonObject]:
    """Require a complete authorized history before deciding to start empty."""
    if client is None:
        raise ResumeUnavailable("Cannot check saved history without a session server.")
    items: list[JsonObject] = []
    params: dict[str, int | str] = {"limit": 1000, "order": "asc"}
    cursors: set[str] = set()
    while True:
        try:
            response = await client.get(
                f"/v1/sessions/{quote(session_id, safe='')}/items", params=params
            )
            if response.status_code != 200:
                raise ResumeUnavailable(
                    f"History request returned HTTP {response.status_code}. Retry the session."
                )
            page = response.json()
        except (httpx.HTTPError, ValueError) as exc:
            raise ResumeUnavailable("Cannot read saved history. Retry the session.") from exc
        data = page.get("data") if isinstance(page, dict) else None
        if not isinstance(data, list) or not all(isinstance(item, dict) for item in data):
            raise ResumeUnavailable("Invalid session history. No new session was started.")
        items.extend(data)
        if not page.get("has_more"):
            return items
        cursor = page.get("last_id")
        if not data or not isinstance(cursor, str) or not cursor or cursor in cursors:
            raise ResumeUnavailable("Incomplete session history. Retry the session.")
        cursors.add(cursor)
        params["after"] = cursor
