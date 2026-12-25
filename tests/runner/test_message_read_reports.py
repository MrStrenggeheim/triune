"""A runner says what became of the messages it was sent.

SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""

from __future__ import annotations

import asyncio
import importlib
from collections.abc import AsyncIterator
from typing import Any
from uuid import uuid4

import httpx
import pytest
from fastapi import FastAPI, Response

from omnigent.runner import app as runner_app
from omnigent.runner import create_runner_app
from omnigent.runner.native.interrupt import NativeInterruptRunner
from omnigent.spec.types import AgentSpec, ExecutorSpec
from tests._helpers.polling import poll_until_async
from tests.runner.conftest import (
    NullServerClient,
    _FakeProcessManager,
    _runner_client,
    _ScriptedHarnessClient,
    _sse,
)

pytestmark = pytest.mark.asyncio

FIRST, SECOND, UNKNOWN = "1" * 32, "2" * 32, "3" * 32


class _Agent(_ScriptedHarnessClient):
    """Hold every turn open, and take messages into it when the harness can."""

    def __init__(self, *, steerable: bool) -> None:
        super().__init__([])
        self.steerable = steerable
        self.started = asyncio.Event()
        self.finish = asyncio.Event()
        self.injected: asyncio.Queue[str] = asyncio.Queue()

    def stream(self, method: str, url: str, *, json: dict[str, Any], timeout: Any) -> Any:
        self.posted_bodies.append(json)
        agent = self

        class _Turn:
            status_code = 200

            async def __aenter__(self) -> _Turn:
                return self

            async def __aexit__(self, *_: Any) -> None:
                return None

            async def aiter_text(self) -> AsyncIterator[str]:
                yield _sse({"type": "response.created", "response": {"id": "resp"}})
                await agent.started.wait()
                yield _sse({"type": "response.in_progress", "response": {"id": "resp"}})
                while not agent.finish.is_set():
                    if agent.injected.empty():
                        await asyncio.sleep(0.01)
                    else:
                        injection = agent.injected.get_nowait()
                        yield _sse({"type": "injection.consumed", "injection_id": injection})
                agent.finish.clear()
                yield _sse({"type": "response.completed", "response": {"id": "resp"}})

        return _Turn()

    async def post(self, url: str, *, json: dict[str, Any], timeout: Any = None) -> Any:
        self.patched_events.append(json)
        if self.steerable and json.get("injection_id"):
            self.injected.put_nowait(json["injection_id"])
        return httpx.Response(200, request=httpx.Request("POST", "http://harness" + url))


def _message(stable_id: str) -> dict[str, Any]:
    return {
        "type": "message",
        "role": "user",
        "model": "test-agent",
        "harness": "openai-agents",
        "content": [{"type": "input_text", "text": "Same words"}],
        "stable_id": stable_id,
        "persisted_item_id": stable_id,
        "human_item_id": stable_id,
    }


@pytest.mark.parametrize("steerable", [True, False])
async def test_message_is_named_once_the_model_has_it(steerable: bool) -> None:
    agent = _Agent(steerable=steerable)
    spec = AgentSpec(spec_version=1, name="t")

    async def resolve(agent_id: str, session_id: str | None = None) -> AgentSpec:
        return spec

    app = create_runner_app(
        process_manager=_FakeProcessManager(agent),  # type: ignore[arg-type]
        spec_resolver=resolve,
        server_client=NullServerClient(),  # type: ignore[arg-type]
    )
    sid = uuid4().hex
    read: list[str] = []

    async def reads(expected: list[str]) -> None:
        queue = app.state.session_event_queues.get(sid)

        def drained() -> bool:
            while queue is not None and not queue.empty():
                event = queue.get_nowait()
                if event and event["type"] == "session.input.read":
                    read.extend(event["input_stable_ids"])
            return read == expected

        await poll_until_async(drained)

    async with _runner_client(app) as client:
        await client.post("/v1/sessions", json={"session_id": sid, "agent_id": uuid4().hex})

        async def send(stable_id: str) -> dict[str, Any]:
            sent = await client.post(f"/v1/sessions/{sid}/events", json=_message(stable_id))
            assert sent.status_code == 202, sent.text
            return sent.json()

        async def ask() -> dict[str, Any]:
            answer = await client.post(
                f"/v1/sessions/{sid}/inputs/unread",
                json={"conversation_input_ids": [FIRST, SECOND, UNKNOWN]},
            )
            return answer.json()

        assert (await send(FIRST))["reports_read"] is True
        await poll_until_async(lambda: agent.posted_bodies)
        assert await ask() == {
            "input_stable_ids": [],
            "read_input_ids": [],
            "missing_input_ids": [SECOND, UNKNOWN],
        }
        agent.started.set()
        await reads([FIRST])

        assert (await send(SECOND))["reports_read"] is True
        # The sender lost the answer, so it asks once more.
        assert (await send(SECOND))["status"] == "received"
        assert (await ask())["missing_input_ids"] == [UNKNOWN]
        if not steerable:
            await asyncio.sleep(0.1)
            await reads([FIRST])
            assert (await ask())["read_input_ids"] == [FIRST]
            agent.finish.set()
        await reads([FIRST, SECOND])
        assert (await ask())["read_input_ids"] == [FIRST, SECOND]
        assert (await send(SECOND))["status"] == "received"
        await asyncio.sleep(0.1)
        assert len(agent.posted_bodies) == (1 if steerable else 2)
        agent.finish.set()


class _CompactedChat(NullServerClient):
    """A saved conversation that was compacted between its two messages."""

    async def get(self, url: str, **kwargs: Any) -> Any:
        response = await super().get(url, **kwargs)
        if url.endswith("/items"):
            summary = "This session is being continued from a previous conversation."
            marker = {"compaction_id": "c", "compacted_messages": [{"content": summary}]}
            items = [
                {**_message(FIRST), "id": FIRST},
                {"type": "compaction", "id": "marker", "summary": summary, **marker},
                {**_message(SECOND), "id": SECOND},
            ]
            response.json = lambda: {"data": items, "has_more": False}
        return response


async def test_restarted_runner_names_only_what_its_model_is_shown() -> None:
    agent = _Agent(steerable=False)
    agent.started.set()

    async def resolve(agent_id: str, session_id: str | None = None) -> AgentSpec:
        return AgentSpec(spec_version=1, name="t")

    app = create_runner_app(
        process_manager=_FakeProcessManager(agent),  # type: ignore[arg-type]
        spec_resolver=resolve,
        server_client=_CompactedChat(),  # type: ignore[arg-type]
    )
    sid = uuid4().hex
    async with _runner_client(app) as client:
        # The runner answers the message that nobody answered before it restarted.
        await client.post("/v1/sessions", json={"session_id": sid, "agent_id": uuid4().hex})
        await poll_until_async(lambda: app.state.input_custody.was_read(sid, SECOND))
        # The model starts from the summary, so nothing proves that it saw this one.
        assert not app.state.input_custody.was_read(sid, FIRST)
        agent.finish.set()


class _Typing(_ScriptedHarnessClient):
    """Keep handing the message over until told otherwise or the runner gives the turn up."""

    def __init__(self) -> None:
        super().__init__([])
        self.given_up = 0
        self.accepted = asyncio.Event()

    def stream(self, method: str, url: str, *, json: dict[str, Any], timeout: Any) -> Any:
        self.posted_bodies.append(json)
        harness = self

        class _Turn:
            status_code = 200

            async def __aenter__(self) -> _Turn:
                return self

            async def __aexit__(self, *_: Any) -> None:
                harness.given_up += 1

            async def aiter_text(self) -> AsyncIterator[str]:
                yield _sse({"type": "response.created", "response": {"id": "resp"}})
                await harness.accepted.wait()
                yield _sse({"type": "response.completed", "response": {"id": "resp"}})

        return _Turn()


def _native_app(harness: str, client: _Typing) -> FastAPI:
    executor = ExecutorSpec(type="omnigent", config={"harness": harness})

    async def resolve(agent_id: str, session_id: str | None = None) -> AgentSpec:
        return AgentSpec(spec_version=1, name="t", executor=executor)

    return create_runner_app(
        process_manager=_FakeProcessManager(client),  # type: ignore[arg-type]
        spec_resolver=resolve,
        server_client=NullServerClient(),  # type: ignore[arg-type]
    )


@pytest.mark.parametrize("harness", ["claude", "cursor"])
async def test_stop_gives_up_what_was_still_being_typed(
    harness: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def terminal_exists(*_: Any, **__: Any) -> bool:
        return True

    monkeypatch.setattr(runner_app, "_launch_native_terminal", terminal_exists)
    bridge = importlib.import_module(f"omnigent.harnesses.{harness}_native.bridge")
    monkeypatch.setattr(bridge, "kill_session", lambda *_, **__: None)
    typing = _Typing()
    app = _native_app(f"{harness}-native", typing)
    sid = uuid4().hex
    async with _runner_client(app) as client:
        await client.post("/v1/sessions", json={"session_id": sid, "agent_id": uuid4().hex})

        async def send(stable_id: str) -> int:
            message = {**_message(stable_id), "harness": f"{harness}-native"}
            return (await client.post(f"/v1/sessions/{sid}/events", json=message)).status_code

        async def unread() -> list[str]:
            answer = await client.post(
                f"/v1/sessions/{sid}/inputs/unread", json={"input_stable_ids": [FIRST, SECOND]}
            )
            return answer.json()["input_stable_ids"]

        assert await send(FIRST) == 202
        await poll_until_async(lambda: typing.posted_bodies)
        # The second one waits in the runner until the first one is typed.
        assert await send(SECOND) == 202
        assert await unread() == []

        stopped = await client.post(f"/v1/sessions/{sid}/events", json={"type": "stop_session"})
        assert stopped.status_code == 204
        assert await unread() == [FIRST, SECOND]
        assert typing.given_up == 1
        # A copy that is still on its way must not reach the next terminal.
        assert await send(FIRST) == 409
        assert len(typing.posted_bodies) == 1

        events = app.state.session_event_queues[sid]
        while not events.empty():
            assert (events.get_nowait() or {}).get("status") != "failed"
        assert "interrupted" not in str(runner_app._session_histories_ref.get(sid))


@pytest.mark.parametrize("stop", ["interrupt", "stop_session"])
@pytest.mark.parametrize("answers", [True, False], ids=["", "Codex does not answer"])
async def test_codex_takes_its_messages_before_the_turn_is_stopped(
    stop: str, answers: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Only a turn that got the message can say when it ends whether it was read."""

    async def terminal_exists(*_: Any, **__: Any) -> bool:
        return True

    accepted: list[int] = []

    async def interrupt(*_: Any, **__: Any) -> Response:
        accepted.append(len(handing_over.posted_bodies) if handing_over.accepted.is_set() else 0)
        return Response(status_code=204)

    monkeypatch.setattr(runner_app, "_launch_native_terminal", terminal_exists)
    monkeypatch.setattr(runner_app, "_HANDOVER_GRACE_S", 5.0 if answers else 0.05)
    monkeypatch.setattr(NativeInterruptRunner, "_codex_interrupt", interrupt)
    handing_over = _Typing()
    app = _native_app("codex-native", handing_over)
    sid = uuid4().hex
    async with _runner_client(app) as client:
        await client.post("/v1/sessions", json={"session_id": sid, "agent_id": uuid4().hex})
        for stable_id in (FIRST, SECOND):
            message = {**_message(stable_id), "harness": "codex-native"}
            await client.post(f"/v1/sessions/{sid}/events", json=message)
        await poll_until_async(lambda: handing_over.posted_bodies)
        stopping = asyncio.create_task(
            client.post(f"/v1/sessions/{sid}/events", json={"type": stop})
        )
        await asyncio.sleep(0.02)
        if answers:
            assert accepted == []
            handing_over.accepted.set()
        assert (await stopping).status_code == 204
        # Stop session gives up the message that Codex has not been offered yet.
        assert accepted == [0 if not answers else 1 if stop == "stop_session" else 2]
        handing_over.accepted.set()
