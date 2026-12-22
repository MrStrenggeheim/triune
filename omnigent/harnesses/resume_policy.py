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


class HistoryPageGuard:
    """Validate one ascending read, pinning the revision when the server supports it."""

    def __init__(self) -> None:
        self._after: str | None = None
        self._revision: int | None = None
        self._count: int | None = None
        self._ids: set[str] = set()
        self._position = -1

    def params(self) -> dict[str, int | str]:
        params: dict[str, int | str] = {"limit": 1000, "order": "asc"}
        if self._after is None:
            params["history_revision"] = -1
        else:
            params["after"] = self._after
            if self._revision is not None:
                params["history_revision"] = self._revision
        return params

    def _check_checkpoint(self, payload: JsonObject) -> None:
        if "history_revision" in payload or "history_count" in payload:
            revision = payload.get("history_revision")
            count = payload.get("history_count")
            if type(revision) is not int or revision < 0 or type(count) is not int or count < 0:
                raise ResumeUnavailable("Invalid history checkpoint. Retry the session.")
            if self._after is not None and (revision, count) != (self._revision, self._count):
                raise ResumeUnavailable("History changed during restore. Retry the session.")
            self._revision, self._count = revision, count
        elif self._revision is not None:
            raise ResumeUnavailable("Missing history checkpoint. Retry the session.")

    def accept(self, payload: object) -> tuple[list[JsonObject], bool]:
        """Return rows and has_more, or invalidate the entire read on a bad page."""
        if not isinstance(payload, dict) or not isinstance(data := payload.get("data"), list):
            raise ResumeUnavailable("History returned an invalid item list. Retry the session.")
        self._check_checkpoint(payload)
        # Older servers may omit pagination metadata on a short final page.
        more = payload.get("has_more")
        if payload.keys() == {"data"} and len(data) < 1000:
            more = False
        if not isinstance(more, bool) or len(data) > 1000 or (not data and (more or self._after)):
            raise ResumeUnavailable("Incomplete session history. Retry the session.")
        for index, item in enumerate(data):
            if not isinstance(item, dict):
                raise ResumeUnavailable(f"History returned a non-object item at index {index}.")
            item_id = item.get("id")
            if self._revision is not None or "id" in item:
                if not isinstance(item_id, str) or not item_id.strip() or item_id in self._ids:
                    raise ResumeUnavailable("Invalid or repeated history item. Retry the session.")
                self._ids.add(item_id)
            if self._revision is not None or "position" in item:
                position = item.get("position")
                if type(position) is not int or position <= self._position:
                    raise ResumeUnavailable("History is out of order. Retry the session.")
                self._position = position
            if self._revision is not None or item_id is None or "type" in item:
                if not isinstance(item.get("type"), str) or not item["type"].strip():
                    raise ResumeUnavailable("Invalid history item. Retry the session.")

        cursor = payload.get("last_id")
        if not data and (payload.get("first_id") is not None or cursor is not None):
            raise ResumeUnavailable("Invalid empty history page. Retry the session.")
        if data and "first_id" in payload and payload["first_id"] != data[0].get("id"):
            raise ResumeUnavailable("Invalid first history item. Retry the session.")
        if more and (not isinstance(cursor, str) or not cursor.strip()):
            raise ResumeUnavailable("History set has_more without last_id. Retry the session.")
        if data and "id" in data[-1]:
            if ("last_id" in payload or self._revision is not None) and cursor != data[-1]["id"]:
                raise ResumeUnavailable("Invalid history cursor. Retry the session.")
        elif cursor is not None:
            if not isinstance(cursor, str) or not cursor.strip():
                raise ResumeUnavailable("Invalid history cursor. Retry the session.")
            if cursor in self._ids:
                raise ResumeUnavailable("Repeated history cursor. Retry the session.")
            self._ids.add(cursor)
        if self._count is not None and (
            len(self._ids) > self._count or more != (len(self._ids) < self._count)
        ):
            raise ResumeUnavailable("Incomplete session history. Retry the session.")
        self._after = cursor
        return data, more


async def fetch_history(client: httpx.AsyncClient | None, session_id: str) -> list[JsonObject]:
    """Require a complete authorized history before deciding to start empty."""
    if client is None:
        raise ResumeUnavailable("Cannot check saved history without a session server.")
    items: list[JsonObject] = []
    guard = HistoryPageGuard()
    restarted = False
    while True:
        try:
            response = await client.get(
                f"/v1/sessions/{quote(session_id, safe='')}/items", params=guard.params()
            )
            if response.status_code == 409 and not restarted:
                items.clear()
                guard = HistoryPageGuard()
                restarted = True
                continue
            if response.status_code != 200:
                raise ResumeUnavailable(
                    f"History request returned HTTP {response.status_code}. Retry the session."
                )
            page = response.json()
        except (httpx.HTTPError, ValueError) as exc:
            raise ResumeUnavailable("Cannot read saved history. Retry the session.") from exc
        data, has_more = guard.accept(page)
        items.extend(data)
        if not has_more:
            return items
