# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Retain native child terminal observations until the Sessions API acknowledges them."""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
from dataclasses import dataclass
from pathlib import Path

import httpx
from websockets.exceptions import WebSocketException

from omnigent.harnesses.claude_native.bridge import url_component
from omnigent.harnesses.codex_native.app_server import CodexAppServerClient
from omnigent.harnesses.codex_native.bridge import _bridge_state_lock
from omnigent.install_ledger import atomic_write_json
from omnigent.util.json_types import JsonObject

_logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class ChildCompletion:
    path: Path
    observation: JsonObject
    pending_wait: bool


class ChildCompletionOutbox:
    def __init__(self, bridge_dir: Path):
        self.directory = bridge_dir / "child-completions"
        self.pending = set(self.directory.glob("*.json"))
        self.ready = asyncio.Event()
        if self.pending:
            self.ready.set()

    def capture(
        self,
        parent: str,
        child: str,
        thread: str,
        turn: str,
        status: str,
        parent_turn_id: str | None,
        parent_waited_for_child: bool,
        parent_thread: str,
        wait_calls: list[str],
        *,
        turn_outcome: str | None = None,
    ) -> ChildCompletion:
        identity = json.dumps([parent, thread, turn]).encode()
        path = self.directory / (hashlib.sha256(identity).hexdigest() + ".json")
        with _bridge_state_lock(self.directory.parent, "child-completions.lock"):
            try:
                saved = json.loads(path.read_bytes())
            except FileNotFoundError:
                pass
            else:
                return ChildCompletion(
                    path, saved["data"]["native_child_completion"], bool(saved.get("wait_calls"))
                )
            observation: JsonObject = {
                "thread_id": thread,
                "turn_id": turn,
                "parent_was_active": parent_turn_id is not None,
            }
            if parent_turn_id:
                observation.update(
                    parent_turn_id=parent_turn_id,
                    parent_waited_for_child=parent_waited_for_child,
                )
            atomic_write_json(
                path,
                {
                    "session_id": child,
                    "parent_thread": parent_thread,
                    "wait_calls": wait_calls,
                    "data": {
                        "status": status,
                        **({"turn_outcome": turn_outcome} if turn_outcome else {}),
                        "response_id": f"codex_{turn}",
                        "native_child_completion": observation,
                        "native_child_completion_replay": True,
                    },
                },
            )
        return ChildCompletion(path, observation, bool(wait_calls))

    def retry_unacknowledged(self, receipt: ChildCompletion) -> None:
        if receipt.path.exists():
            self.pending.add(receipt.path)
            self.ready.set()

    async def replay(
        self,
        client: httpx.AsyncClient,
        retryable: frozenset[int],
        native: CodexAppServerClient | None = None,
    ) -> None:
        while True:
            await self.ready.wait()
            self.ready.clear()
            for path in sorted(self.pending):
                self.pending.discard(path)
                try:
                    saved = json.loads(path.read_bytes())
                    child = url_component(saved["session_id"])
                    if saved.get("wait_calls"):
                        assert native is not None
                        observation = saved["data"]["native_child_completion"]
                        async with asyncio.timeout(5):
                            waited = await _multi_target_wait_returned_child(
                                native,
                                saved["parent_thread"],
                                observation["parent_turn_id"],
                                observation["thread_id"],
                                set(saved["wait_calls"]),
                            )
                        if waited is None:
                            self.pending.add(path)
                            continue
                        observation["parent_waited_for_child"] = waited
                    response = await client.post(
                        f"/v1/sessions/{child}/events",
                        json={"type": "external_session_status", "data": saved["data"]},
                        timeout=5.0,
                    )
                    if response.is_client_error and response.status_code not in retryable:
                        _logger.warning(
                            "Codex child completion %s rejected (HTTP %s); retained for reconnect",
                            path.name,
                            response.status_code,
                        )
                        continue
                    response.raise_for_status()
                    path.unlink(missing_ok=True)
                except FileNotFoundError:
                    continue  # The live post was acknowledged.
                except (ValueError, KeyError, TypeError):
                    _logger.error("Invalid Codex completion record %s", path.name, exc_info=True)
                except (OSError, httpx.HTTPError, RuntimeError, WebSocketException):
                    _logger.warning(
                        "Unacknowledged Codex child completion %s", path.name, exc_info=True
                    )
                    self.pending.add(path)
            if self.pending:
                await asyncio.sleep(10)
                self.ready.set()


async def _multi_target_wait_returned_child(
    native: CodexAppServerClient,
    parent_thread: str,
    parent_turn: str,
    child_thread: str,
    calls: set[str],
) -> bool | None:
    """A wait for multiple targets can finish after returning only one child's result."""
    cursor = None
    while True:
        params: JsonObject = {
            "threadId": parent_thread,
            "turnId": parent_turn,
            "sortDirection": "desc",
            "limit": 50,
        }
        if cursor is not None:
            params["cursor"] = cursor
        response = await native.request("thread/items/list", params)
        result = response.get("result")
        if not isinstance(result, dict) or not isinstance(result.get("data"), list):
            return None
        for entry in result["data"]:
            item = (
                entry.get("item")
                if isinstance(entry, dict) and entry.get("turnId") == parent_turn
                else None
            )
            if (
                not isinstance(item, dict)
                or item.get("id") not in calls
                or item.get("tool") != "wait"
            ):
                continue
            if item.get("status") not in {"completed", "failed", "interrupted"}:
                continue
            states = item.get("agentsStates")
            state = states.get(child_thread) if isinstance(states, dict) else None
            if isinstance(state, dict) and state.get("status") in {
                "completed",
                "errored",
                "interrupted",
                "notFound",
                "shutdown",
            }:
                return True
            calls.remove(item["id"])
        if not calls:
            return False
        following = result.get("nextCursor")
        if not isinstance(following, str) or following == cursor:
            return None
        cursor = following
