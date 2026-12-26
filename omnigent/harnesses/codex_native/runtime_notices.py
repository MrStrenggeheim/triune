# Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Observe Codex account quota without responding to native dialogs or account actions."""

from __future__ import annotations

import asyncio
import logging
import sys
import time
from typing import Any
from uuid import uuid4

import httpx
from websockets.exceptions import ConnectionClosed

_logger = logging.getLogger(__name__)

# Match the number of named limits retained for sparse updates by the server.
_MAX_NAMED_LIMITS = 16


def _limit_id(value: Any) -> str | None:
    if (
        isinstance(value, str)
        and 0 < len(value) <= 256
        and value.isprintable()
        and value.strip() == value
    ):
        return value
    return None


def _quota_windows(snapshot: Any) -> dict[str, dict[str, float]]:
    """Keep only usable observations so a malformed read cannot erase prior usage."""
    windows = {}
    if not isinstance(snapshot, dict):
        return windows
    for name in ("primary", "secondary"):
        window = snapshot.get(name)
        if not isinstance(window, dict):
            continue
        values = {
            key: value
            for key in ("usedPercent", "resetsAt", "windowDurationMins")
            if isinstance(value := window.get(key), (int, float))
            and not isinstance(value, bool)
            and 0 <= value <= (100 if key == "usedPercent" else sys.float_info.max)
        }
        if values:
            windows[name] = values
    return windows


class CodexRuntimeNotices:
    def __init__(
        self,
        server_client: httpx.AsyncClient,
        native_client: Any,
        session_id: str,
        source_instance: str,
    ):
        self.server_client = server_client
        self.native_client = native_client
        self.session_id = session_id
        self.source_instance = source_instance
        self.account: dict[str, Any] | None = None
        self.workspace_routing: dict[str, Any] | None = None
        self.scope_epoch = uuid4().hex
        self.sequence = time.time_ns()
        self._resets: dict[tuple[str | None, str], float] = {}
        self._reset_changed = asyncio.Event()
        self._reset_task: asyncio.Task[None] | None = None

    async def _publish(self, kind: str, state: dict[str, Any]) -> None:
        self.sequence += 1
        response = await self.server_client.post(
            f"/v1/sessions/{self.session_id}/events",
            json={
                "type": "external_runtime_notice",
                "data": {
                    "provider": "codex",
                    "source_instance": self.source_instance,
                    "source_kind": "native",
                    "scope_kind": "captured_parent",
                    "scope_epoch": self.scope_epoch,
                    "account": self.account,
                    "workspace_routing": self.workspace_routing,
                    "kind": kind,
                    "sequence": self.sequence,
                    "observed_at": time.time(),
                    "state": state,
                },
            },
            timeout=10.0,
        )
        response.raise_for_status()

    async def close(self) -> None:
        """Invalidate outstanding reads before releasing the native connection."""
        self.account = None
        self.workspace_routing = None
        self.scope_epoch = uuid4().hex
        self._resets.clear()
        task, self._reset_task = self._reset_task, None
        if task is not None:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    async def _clear(self) -> str:
        await self.close()
        epoch = self.scope_epoch
        await self._publish("account", {})
        return epoch

    async def snapshot(self) -> None:
        """Refresh documented auth and quota snapshots; GET never calls this."""
        epoch = await self._clear()
        try:
            response = await asyncio.wait_for(
                self.native_client.request("account/read", {"refreshToken": False}), timeout=10.0
            )
            if not isinstance(response, dict):
                return
            result = response.get("result", {})
            account = result.get("account") if isinstance(result, dict) else None
            if (
                epoch != self.scope_epoch
                or response.get("error")
                or not isinstance(account, dict)
                or account.get("type") != "chatgpt"
                or not (account.get("email") is None or isinstance(account.get("email"), str))
            ):
                return
            routing = result.get("workspaceRouting")
            self.account = {key: account.get(key) for key in ("type", "email", "planType")}
            self.workspace_routing = (
                {
                    key: routing.get(key)
                    for key in ("chatgptAccountId", "backendOrigin", "accountRoutingOverride")
                }
                if isinstance(routing, dict)
                else None
            )
        except (RuntimeError, OSError, ConnectionClosed) as error:
            # Older app-servers and API-key accounts may not expose these reads.
            _logger.debug("Codex account quota snapshot unavailable: %s", type(error).__name__)
            return
        # A verified login can use another linked chat's measurements even when
        # the initial quota read is slow or unavailable.
        if account.get("email") and self.workspace_routing:
            try:
                await self._publish("account", {})
            except httpx.HTTPError:
                _logger.warning("Could not post Codex login confirmation", exc_info=True)
            if epoch != self.scope_epoch:
                return
        await self._read_quota(epoch)

    async def _read_quota(self, epoch: str, *, retry_on_overlap: bool = True) -> None:
        sequence = self.sequence
        try:
            async with asyncio.timeout(10.0):
                quota = await self.native_client.request("account/rateLimits/read", {})
        except (RuntimeError, OSError, ConnectionClosed) as error:
            _logger.debug("Codex quota read unavailable: %s", type(error).__name__)
            return
        if epoch != self.scope_epoch or not isinstance(quota, dict) or quota.get("error"):
            return
        result = quota.get("result")
        if not isinstance(result, dict):
            return
        if sequence != self.sequence:
            # A sparse broadcast can supersede part of a read. Retry once in the same epoch.
            if retry_on_overlap:
                await self._read_quota(epoch, retry_on_overlap=False)
            return
        await self._observe_quota(result)

    async def _observe_quota(self, params: dict[str, Any]) -> None:
        """Keep sparse deadlines per window, bounded like the server's quota store."""
        state: dict[str, Any] = {}
        if isinstance(params.get("ordinaryUsageAllowed"), bool):
            state["ordinaryUsageAllowed"] = params["ordinaryUsageAllowed"]
        snapshots: dict[str | None, Any] = {None: params.get("rateLimits")}
        buckets = params.get("rateLimitsByLimitId")
        if isinstance(buckets, dict):
            snapshots.update(
                (key, value)
                for key, value in list(buckets.items())[-_MAX_NAMED_LIMITS:]
                if _limit_id(key) is not None
            )
        now = time.time()
        for bucket, snapshot in snapshots.items():
            windows = _quota_windows(snapshot)
            if not windows:
                continue
            limit = bucket or _limit_id(snapshot.get("limitId"))
            if bucket is None:
                state["rateLimits"] = {**windows, "limitId": limit} if limit else windows
            else:
                state.setdefault("rateLimitsByLimitId", {})[bucket] = windows
            for name, values in windows.items():
                reset = values.get("resetsAt")
                if reset is None:
                    continue
                key = (limit, name)
                if reset > now:
                    self._resets[key] = reset
                elif self._resets.get(key, 0) > now:
                    del self._resets[key]
        if not state:
            return
        named = dict.fromkeys(limit for limit, _ in self._resets if limit is not None)
        for limit in list(named)[:-_MAX_NAMED_LIMITS]:
            self._resets.pop((limit, "primary"), None)
            self._resets.pop((limit, "secondary"), None)
        self._reset_changed.set()
        if self._resets and (self._reset_task is None or self._reset_task.done()):
            self._reset_task = asyncio.create_task(
                self._refresh_at_resets(self.scope_epoch), name="codex-quota-reset"
            )
        await self._publish("rate_limit", state)

    async def _refresh_at_resets(self, epoch: str) -> None:
        while epoch == self.scope_epoch and self._resets:
            deadline = min(self._resets.values())
            now = time.time()
            if deadline > now:
                self._reset_changed.clear()
                try:
                    async with asyncio.timeout(deadline - now):
                        await self._reset_changed.wait()
                except TimeoutError:
                    pass
                continue
            # One read covers all due windows, even if it fails or repeats the old reset.
            self._resets = {key: reset for key, reset in self._resets.items() if reset > now}
            try:
                await self._read_quota(epoch)
            except httpx.HTTPError:
                _logger.warning("Could not persist Codex quota refresh", exc_info=True)

    async def handle(self, method: str, params: dict[str, Any]) -> bool:
        if method == "account/updated":
            if params.get("authMode") is None:
                await self._clear()
            else:
                await self.snapshot()
            return True
        if method == "account/rateLimits/updated":
            if self.account is not None:
                await self._observe_quota(params)
            return True
        return False
