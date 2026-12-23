"""Unit tests for Codex ``/side`` ephemeral side-chat support.

Each test verifies one piece of the mechanism against the real forwarder code
and the real ``side_chat`` helpers, with the app-server and Omnigent HTTP calls
faked. No live Codex is needed.
"""

from __future__ import annotations

import asyncio
import os
from contextlib import AsyncExitStack, asynccontextmanager
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import httpx
import pytest

from omnigent.harnesses.codex_native import app_server as codex_app_server
from omnigent.harnesses.codex_native import forwarder as fwd
from omnigent.harnesses.codex_native import side_chat, tui_relay
from omnigent.harnesses.codex_native.app_server import CodexAppServerResponseError
from omnigent.harnesses.codex_native.bridge import (
    CodexNativeBridgeState,
    codex_home_for_bridge_dir,
    write_bridge_state,
    write_unmirrored_codex_settings,
)

_JsonObject = dict[str, Any]


class _FakeCodexClient:
    """Records app-server ``request`` calls and returns canned envelopes."""

    def __init__(self, responses: dict[str, _JsonObject]) -> None:
        self.responses = responses
        self.calls: list[tuple[str, _JsonObject]] = []

    async def request(self, method: str, params: _JsonObject) -> _JsonObject:
        self.calls.append((method, params))
        return self.responses.get(method, {"result": {}})


_CATALOG: _JsonObject = {
    "result": {
        "data": [
            {
                "id": model,
                "supportedReasoningEfforts": [{"reasoningEffort": effort} for effort in efforts],
            }
            for model, efforts in (
                ("gpt-5.5", ["low", "medium", "high", "xhigh"]),
                ("gpt-6-sol", ["low", "medium", "high", "xhigh", "max", "ultra"]),
                ("gpt-6.3-astra", ["high", "persistent", "Mode+β@2"]),
            )
        ],
        "nextCursor": None,
    }
}


def _write_parent_settings(bridge_dir: Path, model: str | None, effort: str | None) -> None:
    codex_home = codex_home_for_bridge_dir(bridge_dir)
    codex_home.mkdir(parents=True, exist_ok=True)
    lines = [
        f'{key} = "{value}"\n'
        for key, value in (("model", model), ("model_reasoning_effort", effort))
        if value
    ]
    (codex_home / "config.toml").write_text("".join(lines), encoding="utf-8")


def _text_items(text: str) -> list[_JsonObject]:
    return [{"type": "text", "text": text}]


def _fork_started(
    *, thread_id: str, forked_from: str | None, ephemeral: bool = True
) -> _JsonObject:
    thread: _JsonObject = {"id": thread_id, "ephemeral": ephemeral}
    if forked_from is not None:
        thread["forkedFromId"] = forked_from
    return {"method": "thread/started", "params": {"thread": thread}}


@pytest.mark.asyncio
async def test_mirror_loss_retains_reply_with_completed_item_identity(monkeypatch) -> None:
    post = AsyncMock(
        side_effect=[None, httpx.Response(200), None, httpx.Response(200), httpx.Response(200)]
    )
    monkeypatch.setattr(fwd, "_post_session_event", post)
    backing_off = asyncio.Event()
    server_recovered = asyncio.Event()

    async def wait_for_recovery(_delay):
        backing_off.set()
        await server_recovered.wait()

    monkeypatch.setattr(fwd, "_sleep", wait_for_recovery)
    state = fwd._CodexForwarderState()
    aside = fwd._MirroredAside("aside", "child", "parent-thread", "parent")
    pending = {"aside": aside}
    async with httpx.AsyncClient() as client:
        stream = state.child_stream(client, "aside", "child")
        stream.state.record_partial_text_delta(
            turn_id="question", item_type="agentMessage", item_id="reply", delta="Captured "
        )
        stream.state.record_partial_text_delta(
            turn_id="question", item_type="agentMessage", item_id="reply", delta="text"
        )
        async with asyncio.timeout(2):
            async with asyncio.TaskGroup() as group:
                group.create_task(
                    fwd._retry_aside_observation_losses(client, pending, state.child_streams)
                )
                await backing_off.wait()
                assert pending == {"aside": aside}
                assert [call.kwargs["event_type"] for call in post.await_args_list] == [
                    "external_conversation_item"
                ]
                server_recovered.set()
        assert not pending
        assert await fwd._post_agent_message(
            client,
            "child",
            {"threadId": "aside", "turnId": "question"},
            {"id": "reply", "text": "Captured text and more"},
        )

    assert [call.kwargs["event_type"] for call in post.await_args_list] == [
        "external_conversation_item",
        "external_conversation_item",
        "external_codex_side_chat_observation_lost",
        "external_codex_side_chat_observation_lost",
        "external_conversation_item",
    ]
    partial, retry, lost, lost_retry, completed = [
        call.kwargs["data"] for call in post.await_args_list
    ]
    assert lost == lost_retry == {"thread_id": "aside", "parent_thread_id": "parent-thread"}
    assert partial == retry
    assert partial["item_data"]["native_aside_partial"] is True
    assert partial["item_data"]["content"] == [{"type": "output_text", "text": "Captured text"}]
    assert "native_aside_partial" not in completed["item_data"]
    for key in ("source_id", "response_id", "message_id"):
        assert partial[key] == completed[key]


@pytest.mark.asyncio
async def test_mirror_loss_keeps_unsaved_text_and_withholds_notice(monkeypatch) -> None:
    post = AsyncMock(return_value=httpx.Response(403))
    monkeypatch.setattr(fwd, "_post_session_event", post)
    monkeypatch.setattr(fwd, "_sleep", AsyncMock())
    state = fwd._CodexForwarderState()
    aside = fwd._MirroredAside("aside", "child", "parent-thread", "parent")
    pending = {"aside": aside}
    async with httpx.AsyncClient() as client:
        stream = state.child_stream(client, "aside", "child")
        stream.state.record_partial_text_delta(
            turn_id="question", item_type="agentMessage", item_id="reply", delta="Keep this"
        )
        await fwd._retry_aside_observation_losses(client, pending, state.child_streams)
        assert pending == {"aside": aside}
        assert post.await_count > 1
        assert {call.kwargs["event_type"] for call in post.await_args_list} == {
            "external_conversation_item"
        }
        [buffer] = stream.state.partial_text_by_turn["question"]
        assert buffer.text() == "Keep this"


# --------------------------------------------------------------------------- #
# side_chat_question — /side detection on normalized turn input
# --------------------------------------------------------------------------- #
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-c3b36e9ff31553"
)
def test_side_chat_question_extracts_question() -> None:
    assert side_chat.side_chat_question(_text_items("/side why is the sky blue?")) == (
        "why is the sky blue?"
    )


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-aa6f83ec67a3b3"
)
def test_side_chat_question_preserves_first_line_indentation() -> None:
    assert side_chat.side_chat_question(_text_items("/side   - First\n  - Second")) == (
        "  - First\n  - Second"
    )


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-4d7e2fe529447f"
)
def test_side_chat_question_ignores_non_side_and_empty() -> None:
    assert side_chat.side_chat_question(_text_items("hello")) is None
    assert side_chat.side_chat_question(_text_items("/sidebar thing")) is None  # needs the space
    assert side_chat.side_chat_question(_text_items("/side   ")) is None  # empty question
    assert side_chat.side_chat_question([]) is None
    assert side_chat.side_chat_question(_text_items("a") + _text_items("b")) is None  # multi-item


# --------------------------------------------------------------------------- #
# fork_ephemeral_side_thread / submit_side_turn / open_side_chat_on_client
# --------------------------------------------------------------------------- #
@pytest.mark.asyncio
async def test_fork_sends_ephemeral_fork_rpc_and_returns_child_id() -> None:
    client = _FakeCodexClient({"thread/fork": {"result": {"thread": {"id": "thread_side"}}}})

    child = await side_chat.fork_ephemeral_side_thread(client, "thread_parent")

    assert child == "thread_side"
    method, params = client.calls[0]
    assert method == "thread/fork"
    assert params["threadId"] == "thread_parent"
    assert params["ephemeral"] is True
    # Required by codex >= 0.154.0 for an ephemeral fork.
    assert params["excludeTurns"] is True
    assert "side conversation" in params["developerInstructions"]
    assert "model" not in params
    assert "config" not in params


@pytest.mark.parametrize(
    ("config", "unmirrored", "expected"),
    [
        # A web switch mirrored into config.toml.
        (("gpt-6-sol", "max"), {}, {"model": "gpt-6-sol", "effort": "max"}),
        (
            ("gpt-6.3-astra", "persistent"),
            {},
            {"model": "gpt-6.3-astra", "effort": "persistent"},
        ),
        # A switch whose config.toml mirror failed.
        (
            ("gpt-5.5", "high"),
            {"model": "gpt-6-sol", "effort": "max"},
            {"model": "gpt-6-sol", "effort": "max"},
        ),
        # An effort the model does not advertise is clamped.
        (("gpt-5.5", "max"), {}, {"model": "gpt-5.5", "effort": "xhigh"}),
        (("gpt-6-sol", None), {}, {"model": "gpt-6-sol"}),
        ((None, "high"), {}, {"effort": "high"}),
        (None, {}, {}),
    ],
)
@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-ac2d310a3d7b0c"
)
async def test_parent_side_chat_settings_follow_the_parent_thread(
    tmp_path: Path,
    config: tuple[str | None, str | None] | None,
    unmirrored: dict[str, str],
    expected: dict[str, str],
) -> None:
    if config is not None:
        _write_parent_settings(tmp_path, *config)
    write_unmirrored_codex_settings(tmp_path, unmirrored)
    client = _FakeCodexClient({"model/list": _CATALOG})

    assert await side_chat.parent_side_chat_settings(client, tmp_path) == expected


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-a069d1ea1c2e9d"
)
async def test_parent_side_chat_settings_keep_the_effort_when_the_catalog_fails(
    tmp_path: Path,
) -> None:
    _write_parent_settings(tmp_path, "gpt-6-sol", "max")
    client = SimpleNamespace(request=AsyncMock(side_effect=RuntimeError("app-server unavailable")))

    settings = await side_chat.parent_side_chat_settings(client, tmp_path)

    assert settings == {"model": "gpt-6-sol", "effort": "max"}
    client.request.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-776ca7bbb9e3d7"
)
async def test_parent_side_chat_settings_reuse_the_parent_turns_catalog(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(codex_app_server, "_effort_catalog_cache", {})
    monkeypatch.setattr(codex_app_server, "_effort_catalog_misses", {})
    socket_path = str(tmp_path / "app-server.sock")
    write_bridge_state(
        tmp_path,
        CodexNativeBridgeState(
            session_id="conv_parent",
            socket_path=socket_path,
            thread_id="thread_parent",
            codex_home=str(codex_home_for_bridge_dir(tmp_path)),
        ),
    )
    _write_parent_settings(tmp_path, "gpt-6-sol", "max")
    await codex_app_server.resolve_codex_effort_for_model(
        _FakeCodexClient({"model/list": _CATALOG}), "max", "gpt-6-sol", transport=socket_path
    )
    side_client = _FakeCodexClient({})

    settings = await side_chat.parent_side_chat_settings(side_client, tmp_path)

    assert settings == {"model": "gpt-6-sol", "effort": "max"}
    assert side_client.calls == []


@pytest.mark.asyncio
async def test_fork_returns_none_when_response_has_no_thread_id() -> None:
    client = _FakeCodexClient({"thread/fork": {"result": {}}})
    assert await side_chat.fork_ephemeral_side_thread(client, "thread_parent") is None


@pytest.mark.asyncio
async def test_submit_side_turn_targets_child_thread() -> None:
    client = _FakeCodexClient({"turn/start": {"result": {"turn": {"id": "turn_1"}}}})

    turn_id = await side_chat.submit_side_turn(client, "thread_side", "why is the sky blue?")

    assert turn_id == "turn_1"
    method, params = client.calls[0]
    assert method == "turn/start"
    assert params["threadId"] == "thread_side"
    assert params["input"] == [{"type": "text", "text": "why is the sky blue?"}]
    assert "collaborationMode" not in params


@pytest.mark.parametrize(
    "error",
    [
        CodexAppServerResponseError({"code": -32600, "message": "thread not found"}),
        CodexAppServerResponseError({"code": -32603, "message": "no active turn to interrupt"}),
        RuntimeError("request timed out"),
    ],
)
async def test_interrupt_side_turn_propagates_unrelated_errors(error: Exception) -> None:
    client = AsyncMock()
    client.request.side_effect = error

    with pytest.raises(type(error)) as caught:
        await side_chat.interrupt_side_turn(client, "thread_side", "turn_side")

    assert caught.value is error
    client.request.assert_awaited_once_with(
        "turn/interrupt", {"threadId": "thread_side", "turnId": "turn_side"}
    )


@pytest.mark.asyncio
async def test_open_side_chat_forks_then_submits_first_turn() -> None:
    client = _FakeCodexClient(
        {
            "thread/fork": {"result": {"thread": {"id": "thread_side"}}},
            "turn/start": {"result": {"turn": {"id": "turn_1"}}},
        }
    )

    child = await side_chat.open_side_chat_on_client(
        client, parent_thread_id="thread_parent", question="what does this repo do?"
    )

    assert child == "thread_side"
    # order: fork first, then the first turn on the CHILD (not the main thread)
    assert [m for m, _ in client.calls] == ["thread/fork", "turn/start"]
    assert client.calls[1][1]["threadId"] == "thread_side"


@pytest.mark.asyncio
async def test_open_side_chat_aborts_when_fork_fails() -> None:
    client = _FakeCodexClient({"thread/fork": {"result": {}}})  # no thread id
    child = await side_chat.open_side_chat_on_client(
        client, parent_thread_id="thread_parent", question="q"
    )
    assert child is None
    assert [m for m, _ in client.calls] == ["thread/fork"]  # no turn submitted


# --------------------------------------------------------------------------- #
# is_omnigent_side_fork — discriminator
# --------------------------------------------------------------------------- #
def test_is_omnigent_side_fork_discriminates_fork_from_system_ephemeral() -> None:
    assert side_chat.is_omnigent_side_fork(
        _fork_started(thread_id="s", forked_from="thread_parent")
    )
    # system/housekeeping ephemeral (no forkedFromId) must NOT match
    assert not side_chat.is_omnigent_side_fork(_fork_started(thread_id="sys", forked_from=None))
    # non-thread/started
    assert not side_chat.is_omnigent_side_fork({"method": "turn/started", "params": {}})


# --------------------------------------------------------------------------- #
# register_side_fork_child — forwarder auto-surface
# --------------------------------------------------------------------------- #
def _ensure_stub(child_session_id: str | None) -> AsyncMock:
    """Stand in for ``_ensure_child_session``, mapping the child like the real one."""

    async def _ensure(_client, **kwargs: Any) -> None:
        if child_session_id is not None:
            kwargs["forwarder_state"].note_child_thread(
                kwargs["child_thread_id"], child_session_id
            )

    return AsyncMock(side_effect=_ensure)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("source", "thread_source", "terminal_only"),
    [("vscode", "user", True), ("vscode", None, False), (None, "user", False)],
)
async def test_register_side_fork_child_registers_matching_fork(
    monkeypatch: pytest.MonkeyPatch,
    source: str | None,
    thread_source: str | None,
    terminal_only: bool,
) -> None:
    ensure = _ensure_stub("conv_side")
    monkeypatch.setattr(fwd, "_ensure_child_session", ensure)
    state = fwd._CodexForwarderState()

    event = _fork_started(thread_id="thread_side", forked_from="thread_parent")
    event["params"]["thread"].update(source=source, threadSource=thread_source)
    child_session = await side_chat.register_side_fork_child(
        object(),  # ap_client unused: the pipeline is stubbed
        forwarder_state=state,
        parent_session_id="conv_parent",
        parent_thread_id="thread_parent",
        event=event,
    )

    assert child_session == "conv_side"
    assert state.session_for_child_thread("thread_side") == "conv_side"
    kwargs = ensure.await_args.kwargs
    assert kwargs["parent_session_id"] == "conv_parent"
    assert kwargs["child_thread_id"] == "thread_side"
    # a display name, so the rail/composer tray never shows the raw thread id
    assert kwargs["item"]["agent_nickname"] == side_chat.SIDE_CHAT_DISPLAY_NAME
    assert (kwargs["item"].get("terminal_only_side_chat") is True) == terminal_only


@pytest.mark.asyncio
async def test_register_side_fork_child_backfills_via_the_full_pipeline(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The side fork must go through ``_ensure_child_session``.

    Registering the child alone leaves the side chat an empty session: only the
    pipeline's backfill replays the forked thread, so a bare
    ``_register_child_session`` call is the bug this guards.
    """
    ensure = _ensure_stub("conv_side")
    register = AsyncMock(return_value="conv_side")
    monkeypatch.setattr(fwd, "_ensure_child_session", ensure)
    monkeypatch.setattr(fwd, "_register_child_session", register)

    await side_chat.register_side_fork_child(
        object(),
        forwarder_state=fwd._CodexForwarderState(),
        parent_session_id="conv_parent",
        parent_thread_id="thread_parent",
        event=_fork_started(thread_id="thread_side", forked_from="thread_parent"),
    )

    ensure.assert_awaited_once()
    register.assert_not_awaited()  # never bypass the pipeline


@pytest.mark.asyncio
async def test_register_side_fork_child_ignores_system_ephemeral_and_wrong_parent(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ensure = _ensure_stub("conv_side")
    monkeypatch.setattr(fwd, "_ensure_child_session", ensure)
    state = fwd._CodexForwarderState()

    # system ephemeral (no forkedFromId) -> ignored
    assert (
        await side_chat.register_side_fork_child(
            object(),
            forwarder_state=state,
            parent_session_id="conv_parent",
            parent_thread_id="thread_parent",
            event=_fork_started(thread_id="sys", forked_from=None),
        )
        is None
    )
    # a fork of a DIFFERENT thread (not our parent) -> ignored
    assert (
        await side_chat.register_side_fork_child(
            object(),
            forwarder_state=state,
            parent_session_id="conv_parent",
            parent_thread_id="thread_parent",
            event=_fork_started(thread_id="other", forked_from="thread_elsewhere"),
        )
        is None
    )
    ensure.assert_not_awaited()


@pytest.mark.asyncio
async def test_register_side_fork_child_is_idempotent(monkeypatch: pytest.MonkeyPatch) -> None:
    ensure = _ensure_stub("conv_side")
    monkeypatch.setattr(fwd, "_ensure_child_session", ensure)
    state = fwd._CodexForwarderState()
    state.note_child_thread("thread_side", "conv_side")  # already known

    result = await side_chat.register_side_fork_child(
        object(),
        forwarder_state=state,
        parent_session_id="conv_parent",
        parent_thread_id="thread_parent",
        event=_fork_started(thread_id="thread_side", forked_from="thread_parent"),
    )

    assert result == "conv_side"
    ensure.assert_not_awaited()  # no duplicate registration


@pytest.mark.asyncio
async def test_register_relayed_side_fork_updates_terminal_only_fallback(monkeypatch) -> None:
    ensure = _ensure_stub("conv_side")
    monkeypatch.setattr(fwd, "_ensure_child_session", ensure)
    state = fwd._CodexForwarderState()
    state.note_child_thread("thread_side", "conv_side")
    event = _fork_started(thread_id="thread_side", forked_from="thread_parent")
    event["params"]["thread"].update(source="vscode", threadSource="user")
    registered = await side_chat.register_side_fork_child(
        object(),
        forwarder_state=state,
        parent_session_id="conv_parent",
        parent_thread_id="thread_parent",
        event=event,
        mirrored_origin=True,
    )
    assert registered == "conv_side"
    assert ensure.await_args.kwargs["item"]["terminal_only_side_chat"] is False
    assert not state.needs_child_thread_backfill("thread_side")


@pytest.mark.asyncio
async def test_forwarder_events_routes_the_two_sources_and_stops_with_app_server() -> None:
    parent_event = {"method": "turn/started", "params": {"threadId": "parent"}}
    aside_event = {"method": "turn/started", "params": {"threadId": "child"}}
    asides: asyncio.Queue[tui_relay.CodexTuiRelayEvent] = asyncio.Queue()
    connection = tui_relay.CodexTuiRelayConnection(1)
    connection._enqueue(asides, aside_event)

    async def app_events():
        yield parent_event

    events = [
        (event, origin) async for event, origin in fwd._forwarder_events(app_events(), asides)
    ]
    assert events == [(aside_event, connection), (parent_event, None)]


@pytest.mark.asyncio
async def test_forwarder_settles_loss_after_draining_its_exact_connection_prefix() -> None:
    asides: asyncio.Queue[tui_relay.CodexTuiRelayEvent] = asyncio.Queue()
    first = tui_relay.CodexTuiRelayConnection(1)
    second = tui_relay.CodexTuiRelayConnection(2)
    starter = {"method": "thread/started"}
    completion = {"method": "item/completed"}
    parent_ready = asyncio.Event()

    async def app_events():
        await parent_ready.wait()
        yield {"method": "turn/started"}

    events = fwd._forwarder_events(app_events(), asides)
    try:
        first._enqueue(asides, starter)
        assert await anext(events) == (starter, first)
        first._enqueue(asides, completion)
        first._mark_observation_lost()
        second._enqueue(asides, starter)
        assert await anext(events) == (completion, first)
        assert await anext(events) == (None, first)
        assert await anext(events) == (starter, second)
        second._mark_disconnected()
        assert await anext(events) == (None, second)
    finally:
        await events.aclose()


@pytest.mark.asyncio
async def test_forwarder_drains_accepted_aside_entries_when_app_server_ends() -> None:
    asides: asyncio.Queue[tui_relay.CodexTuiRelayEvent] = asyncio.Queue()
    connection = tui_relay.CodexTuiRelayConnection(1)
    accepted = [
        {"method": method} for method in ("thread/started", "turn/started", "item/completed")
    ]
    for event in accepted:
        connection._enqueue(asides, event)

    async def app_events():
        yield {"method": "thread/started"}

    events = [entry async for entry in fwd._forwarder_events(app_events(), asides)]
    assert [event for event, origin in events if origin is connection] == accepted


@pytest.mark.asyncio
async def test_managed_tui_relay_uses_terminal_cleanup_and_shared_forwarder_queue(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    opened = []
    closed = []

    @asynccontextmanager
    async def open_relay(upstream, *, parent_thread_id, event_queue, socket_root):
        opened.append((upstream, parent_thread_id, event_queue, socket_root))
        try:
            yield SimpleNamespace(remote_url=f"unix://{tmp_path / parent_thread_id}")
        finally:
            closed.append(parent_thread_id)

    monkeypatch.setattr(tui_relay, "open_codex_tui_relay", open_relay)
    server = codex_app_server.CodexNativeAppServer(
        codex_path="codex",
        socket_path=tmp_path / "app-server.sock",
        codex_home=tmp_path,
        env={},
        config_overrides=[],
        cwd=tmp_path,
        bridge_dir=tmp_path,
        listen_url="ws://127.0.0.1:8123",
        codex_cli_version=(0, 169, 1),
    )
    async with AsyncExitStack() as first, AsyncExitStack() as second:
        first_relay = await server.open_tui_relay("first", socket_root=tmp_path, cleanup=first)
        second_relay = await server.open_tui_relay("second", socket_root=tmp_path, cleanup=second)
        assert first_relay is not None
        assert second_relay is not None
        assert first_relay.remote_url == f"unix://{tmp_path / 'first'}"
        assert second_relay.remote_url == f"unix://{tmp_path / 'second'}"
        await first.aclose()
        assert closed == ["first"]
    assert opened == [
        (("127.0.0.1", 8123), parent, server.tui_aside_events, tmp_path)
        for parent in ("first", "second")
    ]
    assert closed == ["first", "second"]
    server.codex_cli_version = (0, 169, 0)
    async with AsyncExitStack() as cleanup:
        assert await server.open_tui_relay("legacy", socket_root=tmp_path, cleanup=cleanup) is None


@pytest.mark.asyncio
async def test_register_child_session_forwards_the_display_nickname(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """``agent_nickname`` must reach the server, else the child keeps a UUID title."""
    posted: dict[str, Any] = {}

    async def _post(_client, session_id: str, *, event_type: str, data: _JsonObject):
        posted.update({"session_id": session_id, "event_type": event_type, "data": data})

        class _R:
            status_code = 200

            @staticmethod
            def json() -> dict[str, str]:
                return {"child_session_id": "conv_side"}

        return _R()

    monkeypatch.setattr(fwd, "_post_session_event", _post)

    child = await fwd._register_child_session(
        object(),
        parent_session_id="conv_parent",
        parent_thread_id="thread_parent",
        child_thread_id="thread_side",
        item={"agent_nickname": "Side chat"},
    )

    assert child == "conv_side"
    assert posted["data"]["agent_nickname"] == "Side chat"
    assert posted["data"]["thread_id"] == "thread_side"


# --------------------------------------------------------------------------- #
# forwarder routing / isolation (real forwarder code) — once the child is mapped
# --------------------------------------------------------------------------- #
def _item_event(thread_id: str) -> _JsonObject:
    return {"threadId": thread_id, "item": {"id": "item_1", "type": "agentMessage"}}


def test_registered_side_fork_routes_to_child_and_parent_stays_isolated() -> None:
    state = fwd._CodexForwarderState()
    state.note_child_thread("thread_side", "conv_side")

    def resolve(thread_id: str) -> tuple[str | None, bool]:
        return fwd._resolve_event_session(
            _item_event(thread_id),
            "item/completed",
            "thread_parent",
            state,
            fallback_session_id="conv_parent",
        )

    assert resolve("thread_side") == ("conv_side", True)  # side -> child
    assert resolve("thread_parent") == ("conv_parent", False)  # main untouched
    assert resolve("thread_rando") == (None, False)  # unknown thread dropped, no leak


def test_side_fork_thread_started_is_rotation_ignored() -> None:
    # the fork is ephemeral, so the rotation path skips it -> can't hijack main
    event = _fork_started(thread_id="thread_side", forked_from="thread_parent")
    assert fwd._thread_started_is_ephemeral(event) is True


# --------------------------------------------------------------------------- #
# bridge-dir handoff: the executor records, the forwarder forks
# --------------------------------------------------------------------------- #
def test_side_chat_requests_peek_does_not_consume_until_discarded(tmp_path: Path) -> None:
    assert side_chat.peek_side_chat_requests(tmp_path) == []  # nothing pending

    side_chat.request_side_chat(tmp_path, "why is the sky blue?")
    side_chat.request_side_chat(tmp_path, "and the sea?")

    pending = side_chat.peek_side_chat_requests(tmp_path)
    assert sorted(r.question for r in pending) == ["and the sea?", "why is the sky blue?"]
    # Peek does NOT consume — a re-peek still sees them, so a fork failure or a
    # not-yet-ready parent thread can retry instead of losing the question.
    assert len(side_chat.peek_side_chat_requests(tmp_path)) == 2

    for request in pending:
        side_chat.discard_side_chat_request(request.path)
    # Discarded, so a later drain never re-forks them.
    assert side_chat.peek_side_chat_requests(tmp_path) == []


def test_peek_side_chat_requests_discards_corrupt_payloads(tmp_path: Path) -> None:
    (tmp_path / "side_chat_requests").mkdir()
    (tmp_path / "side_chat_requests" / "bad.json").write_text("{not json", encoding="utf-8")
    side_chat.request_side_chat(tmp_path, "good one")

    pending = side_chat.peek_side_chat_requests(tmp_path)
    assert [r.question for r in pending] == ["good one"]
    # A corrupt request can never fork, so it is removed rather than retried forever.
    assert not (tmp_path / "side_chat_requests" / "bad.json").exists()


@pytest.mark.asyncio
async def test_drive_side_chat_requests_forks_on_the_forwarder_client(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The drain loop must fork on the connection it was handed.

    A fork made on the executor's client streams its answer into a connection
    that closes immediately, which is why this runs on the forwarder's client.
    """
    client = _FakeCodexClient(
        {
            "thread/fork": {"result": {"thread": {"id": "thread_side"}}},
            "turn/start": {"result": {"turn": {"id": "turn_1"}}},
        }
    )
    side_chat.request_side_chat(tmp_path, "what does this repo do?")

    async def _stop(_seconds: float) -> None:
        raise asyncio.CancelledError

    monkeypatch.setattr(fwd, "_sleep", _stop)
    with pytest.raises(asyncio.CancelledError):
        await fwd._drive_side_chat_requests(
            client,
            ap_client=AsyncMock(),
            bridge_dir=tmp_path,
            target=SimpleNamespace(thread_id="thread_parent", session_id="conv_parent"),
        )

    assert [m for m, _ in client.calls] == ["thread/fork", "turn/start"]
    assert client.calls[0][1]["threadId"] == "thread_parent"
    assert client.calls[0][1]["ephemeral"] is True
    assert client.calls[1][1]["threadId"] == "thread_side"  # first turn on the fork
    assert side_chat.peek_side_chat_requests(tmp_path) == []  # request consumed after forking


@pytest.mark.asyncio
async def test_drive_side_chat_requests_forks_with_the_parents_switched_settings(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The app-server's launch -c model would otherwise pair the old model with the new effort.
    _write_parent_settings(tmp_path, "gpt-6-sol", "max")
    client = _FakeCodexClient(
        {
            "model/list": _CATALOG,
            "thread/fork": {"result": {"thread": {"id": "thread_side"}}},
            "turn/start": {"result": {"turn": {"id": "turn_1"}}},
        }
    )
    side_chat.request_side_chat(tmp_path, "q")

    async def _stop(_seconds: float) -> None:
        raise asyncio.CancelledError

    monkeypatch.setattr(fwd, "_sleep", _stop)
    with pytest.raises(asyncio.CancelledError):
        await fwd._drive_side_chat_requests(
            client,
            ap_client=AsyncMock(),
            bridge_dir=tmp_path,
            target=SimpleNamespace(thread_id="thread_parent", session_id="conv_parent"),
        )

    forks = [params for method, params in client.calls if method == "thread/fork"]
    assert len(forks) == 1
    assert forks[0]["model"] == "gpt-6-sol"
    assert forks[0]["config"] == {"model_reasoning_effort": "max"}
    assert "side conversation" in forks[0]["developerInstructions"]
    assert [method for method, _ in client.calls][-1] == "turn/start"


@pytest.mark.asyncio
async def test_drive_side_chat_requests_keeps_the_request_until_the_parent_thread_is_ready(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Regression for the "dropped when the thread isn't ready yet" bug: the
    # request must SURVIVE (not be consumed) so a later cycle forks it.
    client = _FakeCodexClient({})
    side_chat.request_side_chat(tmp_path, "q")

    async def _stop(_seconds: float) -> None:
        raise asyncio.CancelledError

    monkeypatch.setattr(fwd, "_sleep", _stop)
    with pytest.raises(asyncio.CancelledError):
        await fwd._drive_side_chat_requests(
            client,
            ap_client=AsyncMock(),
            bridge_dir=tmp_path,
            target=SimpleNamespace(thread_id=None, session_id="conv_parent"),
        )

    assert client.calls == []  # no thread to fork from yet
    # The question is NOT lost — it waits for a cycle where the thread is ready.
    assert [r.question for r in side_chat.peek_side_chat_requests(tmp_path)] == ["q"]


@pytest.mark.asyncio
async def test_drive_side_chat_requests_surfaces_a_notice_and_discards_on_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A fork that fails must not vanish silently: surface a visible notice, then
    # discard the request so the same failure isn't retried forever.
    client = _FakeCodexClient({"thread/fork": {"result": {}}})  # no thread id -> failure
    side_chat.request_side_chat(tmp_path, "doomed")

    notices: list[tuple[str, str]] = []

    async def _fake_notice(_ap: object, session_id: str, key: str) -> None:
        notices.append((session_id, key))

    async def _stop(_seconds: float) -> None:
        raise asyncio.CancelledError

    monkeypatch.setattr(fwd, "_post_side_chat_failed_notice", _fake_notice)
    monkeypatch.setattr(fwd, "_sleep", _stop)
    with pytest.raises(asyncio.CancelledError):
        await fwd._drive_side_chat_requests(
            client,
            ap_client=AsyncMock(),
            bridge_dir=tmp_path,
            target=SimpleNamespace(thread_id="thread_parent", session_id="conv_parent"),
        )

    assert notices and notices[0][0] == "conv_parent"  # user-visible failure notice
    assert side_chat.peek_side_chat_requests(tmp_path) == []  # discarded, not retried forever


# --------------------------------------------------------------------------- #
# parent-wake suppression for codex sub-agents
# --------------------------------------------------------------------------- #
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-fc433d8ad1d995"
)
def test_codex_native_subagent_wrapper_is_recognized() -> None:
    """A codex sub-agent must not wake the parent with an inbox notice.

    Its result is consumed inside the parent's own app-server thread tree, so a
    wake would inject "[System: sub-agent … finished …]" into the chat the user
    is reading.
    """
    from omnigent.runner.subagent_work import (
        is_codex_native_subagent_wrapper,
    )

    assert is_codex_native_subagent_wrapper("codex-native-ui-subagent") is True
    # other harnesses' sub-agents still deliver through the inbox
    assert is_codex_native_subagent_wrapper("claude-code-native-ui-subagent") is False
    assert is_codex_native_subagent_wrapper("something-else") is False
    assert is_codex_native_subagent_wrapper(None) is False
