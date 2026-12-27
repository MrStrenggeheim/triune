# Modified for Triune.
from __future__ import annotations

import asyncio
import json
import os
import threading
import time
import uuid
from collections.abc import AsyncIterator
from dataclasses import dataclass
from typing import cast
from unittest.mock import AsyncMock

import httpx
import pytest

from omnigent.db.db_models import current_workspace_id, workspace_scope
from omnigent.runner.background_titles.service import FOLLOW_USER_LANGUAGE_TITLE_INSTRUCTION
from omnigent.runner.routing import BoundRunnerOffline, RunnerRouter
from omnigent.runner.transports.ws_tunnel.frames import HelloFrame
from omnigent.runner.transports.ws_tunnel.registry import (
    RunnerSession,
    TunnelRegistry,
    WebSocketLike,
)
from omnigent.server.accounts_store import SqlAlchemyAccountStore
from omnigent.server.background_session_titles import (
    BACKGROUND_SESSION_TITLES_HEADER,
    BACKGROUND_TITLE_MAX_CHARS,
    CUSTOM_BACKGROUND_TITLE_MAX_CHARS,
    BackgroundSessionTitleCoordinator,
    BackgroundTitleRequest,
    RunnerBackgroundTitleGenerator,
    background_session_titles_enabled,
    normalize_background_title,
    prepare_background_session_title,
)
from omnigent.server.schemas import SessionEventInput
from omnigent.stores.conversation_store.sqlalchemy_store import SqlAlchemyConversationStore
from omnigent.stores.permission_store.sqlalchemy_store import SqlAlchemyPermissionStore

pytestmark = pytest.mark.asyncio


def _seed_session(store: SqlAlchemyConversationStore, title: str) -> str:
    conversation = store.create_conversation(kind="default", title=title)
    return conversation.id


async def test_prepare_background_title_for_eligible_session(db_uri: str) -> None:
    store = SqlAlchemyConversationStore(db_uri)
    conversation = store.create_conversation(kind="default")

    async def generator(_request: BackgroundTitleRequest) -> str:
        return "Unused title"

    pending = prepare_background_session_title(
        coordinator=BackgroundSessionTitleCoordinator(store, generator),
        conversation=conversation,
        event=SessionEventInput(
            type="message",
            data={
                "role": "user",
                "content": [{"type": "input_text", "text": "hello"}],
            },
        ),
    )

    assert pending is not None


async def test_prepare_background_title_skips_when_user_setting_is_disabled(db_uri: str) -> None:
    store = SqlAlchemyConversationStore(db_uri)
    conversation = store.create_conversation(kind="default")

    async def generator(_request: BackgroundTitleRequest) -> str:
        return "Unused title"

    pending = prepare_background_session_title(
        coordinator=BackgroundSessionTitleCoordinator(store, generator),
        conversation=conversation,
        event=SessionEventInput(
            type="message",
            data={
                "role": "user",
                "content": [{"type": "input_text", "text": "hello"}],
            },
        ),
        enabled=False,
    )

    assert pending is None


@pytest.mark.parametrize(
    ("headers", "expected"),
    [
        ({}, True),
        ({BACKGROUND_SESSION_TITLES_HEADER: "on"}, True),
        ({BACKGROUND_SESSION_TITLES_HEADER: "off"}, False),
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-0e883f178bf9df"
)
async def test_background_session_titles_enabled_defaults_on(
    headers: dict[str, str],
    expected: bool,
) -> None:
    assert background_session_titles_enabled(headers) is expected


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-1d1461f2b4f033"
)
async def test_prepare_background_title_from_message(db_uri: str) -> None:
    store = SqlAlchemyConversationStore(db_uri)
    agent_id = uuid.uuid4().hex
    conversation = store.create_conversation(kind="default", agent_id=agent_id)

    async def generator(_request: BackgroundTitleRequest) -> str:
        return "Debug authentication timeout"

    coordinator = BackgroundSessionTitleCoordinator(store, generator)
    pending = prepare_background_session_title(
        coordinator=coordinator,
        conversation=conversation,
        event=SessionEventInput(
            type="message",
            data={
                "role": "user",
                "content": [
                    {"type": "input_text", "text": "please investigate"},
                    {"type": "input_text", "text": "the authentication timeout"},
                ],
            },
        ),
    )

    assert pending is not None
    assert pending.request == BackgroundTitleRequest(
        session_id=conversation.id,
        prompt="please investigate the authentication timeout",
        agent_id=agent_id,
    )


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-ab3d3fa2bdef8d"
)
async def test_slash_command_background_title_uses_persisted_seed(db_uri: str) -> None:
    store = SqlAlchemyConversationStore(db_uri)
    conversation = store.create_conversation(kind="default")

    async def generator(_request: BackgroundTitleRequest) -> str:
        return "Review migration plan"

    pending = prepare_background_session_title(
        coordinator=BackgroundSessionTitleCoordinator(store, generator),
        conversation=conversation,
        event=SessionEventInput(
            type="slash_command",
            data={"kind": "skill", "name": "grill-me", "arguments": "review this plan"},
        ),
    )

    assert pending is not None
    assert pending.request.prompt == "/grill-me review this plan"
    persisted = store.update_conversation(conversation.id, title="grill-me review this plan")
    assert persisted is not None
    pending.schedule(expected_seed_title=persisted.title)
    await pending.coordinator.wait_for_idle()

    assert store.get_conversation(conversation.id).title == "Review migration plan"


@pytest.mark.parametrize("excluded_session", ["titled", "child"])
async def test_prepare_background_title_skips_non_initial_sessions(
    db_uri: str,
    excluded_session: str,
) -> None:
    store = SqlAlchemyConversationStore(db_uri)
    parent = store.create_conversation(kind="default")
    conversation = (
        store.create_conversation(kind="default", title="Existing title")
        if excluded_session == "titled"
        else store.create_conversation(
            kind="sub_agent",
            title="researcher:auth",
            parent_conversation_id=parent.id,
        )
    )

    async def generator(_request: BackgroundTitleRequest) -> str:
        return "Unused title"

    pending = prepare_background_session_title(
        coordinator=BackgroundSessionTitleCoordinator(store, generator),
        conversation=conversation,
        event=SessionEventInput(
            type="message",
            data={
                "role": "user",
                "content": [{"type": "input_text", "text": "hello"}],
            },
        ),
    )

    assert pending is None


@pytest.mark.parametrize("harness_override", ["pi"])
async def test_prepare_background_title_skips_unsupported_explicit_harnesses(
    db_uri: str,
    harness_override: str,
) -> None:
    store = SqlAlchemyConversationStore(db_uri)
    conversation = store.create_conversation(
        title=None,
        agent_id=uuid.uuid4().hex,
    )
    conversation.harness_override = harness_override

    async def generator(_request: BackgroundTitleRequest) -> str:
        return "Unused title"

    pending = prepare_background_session_title(
        coordinator=BackgroundSessionTitleCoordinator(store, generator),
        conversation=conversation,
        event=SessionEventInput(
            type="message",
            data={
                "role": "user",
                "content": [{"type": "input_text", "text": "hello"}],
            },
        ),
    )

    assert pending is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-f18a4a075a837a"
)
async def test_prepare_background_title_supports_codex_native(db_uri: str) -> None:
    store = SqlAlchemyConversationStore(db_uri)
    conversation = store.create_conversation(
        title=None,
        agent_id=uuid.uuid4().hex,
    )
    conversation.harness_override = "codex-native"

    async def generator(_request: BackgroundTitleRequest) -> str:
        return "Debug authentication timeout"

    pending = prepare_background_session_title(
        coordinator=BackgroundSessionTitleCoordinator(store, generator),
        conversation=conversation,
        event=SessionEventInput(
            type="message",
            data={
                "role": "user",
                "content": [{"type": "input_text", "text": "hello"}],
            },
        ),
    )

    assert pending is not None
    assert pending.request.harness_override == "codex-native"


async def test_default_seed_wait_allows_slow_native_session_startup(db_uri: str) -> None:
    store = SqlAlchemyConversationStore(db_uri)

    async def generator(_request: BackgroundTitleRequest) -> str:
        return "Debug authentication timeout"

    coordinator = BackgroundSessionTitleCoordinator(store, generator)

    assert coordinator._seed_wait_seconds == 15.0


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-8a92c643dafece"
)
async def test_schedule_returns_before_delayed_generator_finishes(db_uri: str) -> None:
    store = SqlAlchemyConversationStore(db_uri)
    session_id = _seed_session(store, "Investigate authentication timeout")
    release = asyncio.Event()

    async def generator(request: BackgroundTitleRequest) -> str:
        assert request.prompt == "please investigate the authentication timeout"
        assert request.harness_override == "claude-sdk"
        assert request.model_override == "claude-sonnet-4-6"
        assert request.additional_instructions == "Prefix titles with the current date."
        await release.wait()
        return "Debug authentication timeout"

    coordinator = BackgroundSessionTitleCoordinator(
        store,
        generator,
        additional_instructions="Prefix titles with the current date.",
    )
    started = time.perf_counter()
    coordinator.schedule(
        session_id=session_id,
        prompt="please investigate the authentication timeout",
        expected_seed_title="Investigate authentication timeout",
        harness_override="claude-sdk",
        model_override="claude-sonnet-4-6",
    )
    schedule_elapsed = time.perf_counter() - started

    assert schedule_elapsed < 0.05
    assert store.get_conversation(session_id).title == "Investigate authentication timeout"

    release.set()
    await coordinator.wait_for_idle()

    assert store.get_conversation(session_id).title == "Debug authentication timeout"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-cf58b3d01a04d6"
)
async def test_unsupported_harness_preserves_deterministic_seed(
    db_uri: str,
) -> None:
    store = SqlAlchemyConversationStore(db_uri)
    session_id = _seed_session(store, "Investigate authentication timeout")

    async def unsupported(_request: BackgroundTitleRequest) -> None:
        return None

    coordinator = BackgroundSessionTitleCoordinator(store, unsupported)
    coordinator.schedule(
        session_id=session_id,
        prompt="please investigate the authentication timeout",
        expected_seed_title="Investigate authentication timeout",
        harness_override="pi",
    )
    await coordinator.wait_for_idle()

    assert store.get_conversation(session_id).title == "Investigate authentication timeout"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-5271417d56c3f1"
)
async def test_generated_title_is_normalized_before_rename(db_uri: str) -> None:
    store = SqlAlchemyConversationStore(db_uri)
    session_id = _seed_session(store, "Investigate authentication timeout")

    async def generator(_request: BackgroundTitleRequest) -> str:
        return '  "Debug   authentication timeout."  \nIgnored explanation'

    coordinator = BackgroundSessionTitleCoordinator(store, generator)
    coordinator.schedule(
        session_id=session_id,
        prompt="please investigate the authentication timeout",
        expected_seed_title="Investigate authentication timeout",
    )
    await coordinator.wait_for_idle()

    assert store.get_conversation(session_id).title == "Debug authentication timeout"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-f981047cef4556"
)
async def test_title_normalizer_rejects_empty_and_oversized_output() -> None:
    assert normalize_background_title(None) is None
    assert normalize_background_title("   \n  ") is None
    assert normalize_background_title("x" * (BACKGROUND_TITLE_MAX_CHARS + 1)) is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-a259e2a94d80c1"
)
async def test_custom_title_instructions_allow_longer_output(db_uri: str) -> None:
    store = SqlAlchemyConversationStore(db_uri)
    session_id = _seed_session(store, "Review configurable title limits")
    generated = "x" * CUSTOM_BACKGROUND_TITLE_MAX_CHARS

    async def generator(_request: BackgroundTitleRequest) -> str:
        return generated

    coordinator = BackgroundSessionTitleCoordinator(
        store,
        generator,
        additional_instructions="Use a detailed structured title.",
    )
    coordinator.schedule(
        session_id=session_id,
        prompt="review configurable title limits",
        expected_seed_title="Review configurable title limits",
    )
    await coordinator.wait_for_idle()

    assert store.get_conversation(session_id).title == generated
    assert (
        normalize_background_title(
            "x" * (CUSTOM_BACKGROUND_TITLE_MAX_CHARS + 1),
            max_chars=CUSTOM_BACKGROUND_TITLE_MAX_CHARS,
        )
        is None
    )


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-3780c3cc19dd57"
)
async def test_custom_title_instructions_truncate_oversized_output(db_uri: str) -> None:
    store = SqlAlchemyConversationStore(db_uri)
    session_id = _seed_session(store, "Review configurable title limits")

    async def generator(_request: BackgroundTitleRequest) -> str:
        return "x" * (CUSTOM_BACKGROUND_TITLE_MAX_CHARS + 1)

    coordinator = BackgroundSessionTitleCoordinator(
        store,
        generator,
        additional_instructions="Use a detailed structured title.",
    )
    coordinator.schedule(
        session_id=session_id,
        prompt="review configurable title limits",
        expected_seed_title="Review configurable title limits",
    )
    await coordinator.wait_for_idle()

    expected = "x" * (CUSTOM_BACKGROUND_TITLE_MAX_CHARS - 1) + "…"
    assert store.get_conversation(session_id).title == expected
    assert len(expected) == CUSTOM_BACKGROUND_TITLE_MAX_CHARS


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-8f6c06c1501ee6"
)
async def test_manual_rename_wins_background_title_race(db_uri: str) -> None:
    store = SqlAlchemyConversationStore(db_uri)
    session_id = _seed_session(store, "Investigate authentication timeout")
    release = asyncio.Event()

    async def generator(_request: BackgroundTitleRequest) -> str:
        await release.wait()
        return "Debug authentication timeout"

    coordinator = BackgroundSessionTitleCoordinator(store, generator)
    coordinator.schedule(
        session_id=session_id,
        prompt="please investigate the authentication timeout",
        expected_seed_title="Investigate authentication timeout",
    )
    store.update_conversation(session_id, title="My manual title")
    release.set()
    await coordinator.wait_for_idle()

    assert store.get_conversation(session_id).title == "My manual title"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d946da87071b35"
)
async def test_generator_waits_for_deterministic_seed(db_uri: str) -> None:
    store = SqlAlchemyConversationStore(db_uri)
    conversation = store.create_conversation(kind="default")
    generator_started = asyncio.Event()

    async def generator(_request: BackgroundTitleRequest) -> str:
        generator_started.set()
        return "Debug authentication timeout"

    coordinator = BackgroundSessionTitleCoordinator(store, generator)
    coordinator.schedule(
        session_id=conversation.id,
        prompt="please investigate the authentication timeout",
        expected_seed_title="Investigate authentication timeout",
    )
    await asyncio.sleep(0.1)
    assert not generator_started.is_set()

    store.update_conversation(
        conversation.id,
        title="Investigate authentication timeout",
    )
    await coordinator.wait_for_idle()

    assert generator_started.is_set()
    assert store.get_conversation(conversation.id).title == "Debug authentication timeout"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-e35c3b81c1996c"
)
async def test_timeout_preserves_deterministic_title(db_uri: str) -> None:
    store = SqlAlchemyConversationStore(db_uri)
    session_id = _seed_session(store, "Investigate authentication timeout")

    async def generator(_request: BackgroundTitleRequest) -> str:
        await asyncio.sleep(1)
        return "Debug authentication timeout"

    coordinator = BackgroundSessionTitleCoordinator(
        store,
        generator,
        timeout_seconds=0.01,
    )
    coordinator.schedule(
        session_id=session_id,
        prompt="please investigate the authentication timeout",
        expected_seed_title="Investigate authentication timeout",
    )
    await coordinator.wait_for_idle()

    assert store.get_conversation(session_id).title == "Investigate authentication timeout"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-72b298cf8b1df4"
)
async def test_generator_failure_preserves_deterministic_title(db_uri: str) -> None:
    store = SqlAlchemyConversationStore(db_uri)
    session_id = _seed_session(store, "Investigate authentication timeout")
    started = asyncio.Event()

    async def generator(_request: BackgroundTitleRequest) -> str:
        started.set()
        raise RuntimeError("fake generator failed")

    coordinator = BackgroundSessionTitleCoordinator(store, generator)
    coordinator.schedule(
        session_id=session_id,
        prompt="please investigate the authentication timeout",
        expected_seed_title="Investigate authentication timeout",
    )
    # The job has finished but its removal callback is still queued.
    await started.wait()
    await coordinator.wait_for_idle()

    assert store.get_conversation(session_id).title == "Investigate authentication timeout"


class _FakeRunnerResponse:
    def __init__(self, payload: dict[str, object]) -> None:
        self._payload = payload

    def raise_for_status(self) -> None:
        return None

    def json(self) -> dict[str, object]:
        return self._payload


class _FakeRunnerClient:
    def __init__(self) -> None:
        self.requests: list[tuple[str, dict[str, object]]] = []
        self.post_contexts: list[tuple[int, int]] = []

    async def post(
        self,
        url: str,
        *,
        json: dict[str, object],
        timeout: float,
    ) -> _FakeRunnerResponse:
        assert timeout == 65.0
        await asyncio.sleep(0)
        self.post_contexts.append((threading.get_ident(), current_workspace_id()))
        self.requests.append((url, json))
        return _FakeRunnerResponse(
            {"status": "generated", "title": "Debug authentication timeout"}
        )


class _FakeRoutedRunner:
    def __init__(self, client: _FakeRunnerClient) -> None:
        self.client = client


class _FakeRunnerRouter:
    def __init__(self, client: _FakeRunnerClient) -> None:
        self.client = client
        self.session_ids: list[str] = []
        self.lookup_contexts: list[tuple[int, int]] = []

    def client_for_existing_conversation(self, session_id: str) -> _FakeRoutedRunner:
        self.lookup_contexts.append((threading.get_ident(), current_workspace_id()))
        self.session_ids.append(session_id)
        return _FakeRoutedRunner(self.client)


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-f785ac0a1778e2"
)
async def test_runner_generator_posts_session_configuration() -> None:
    loop_thread_id = threading.get_ident()
    client = _FakeRunnerClient()
    router = _FakeRunnerRouter(client)
    generator = RunnerBackgroundTitleGenerator(router)  # type: ignore[arg-type]

    with workspace_scope(11):
        task = asyncio.create_task(
            generator(
                BackgroundTitleRequest(
                    session_id="conv_test",
                    prompt="please investigate the authentication timeout",
                    agent_id="agent_test",
                    harness_override="claude-sdk",
                    model_override="claude-sonnet-4-6",
                    additional_instructions="Use the requested slug format.",
                )
            )
        )
    with workspace_scope(22):
        title = await task
        assert current_workspace_id() == 22

    assert title == "Debug authentication timeout"
    assert router.session_ids == ["conv_test"]
    [(lookup_thread_id, lookup_workspace_id)] = router.lookup_contexts
    assert lookup_thread_id != loop_thread_id
    assert lookup_workspace_id == 11
    assert client.post_contexts == [(loop_thread_id, 11)]
    assert client.requests == [
        (
            "/v1/sessions/conv_test/background-title",
            {
                "prompt": "please investigate the authentication timeout",
                "agent_id": "agent_test",
                "harness_override": "claude-sdk",
                "model_override": "claude-sonnet-4-6",
                "sub_agent_name": None,
                "additional_instructions": (
                    "Use the requested slug format.\n"
                    "Unless another language is explicitly requested, write the title "
                    "in the same primary language as the user's message."
                ),
            },
        )
    ]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-9c0a4bf5cd40c0"
)
async def test_runner_generator_posts_language_rule_without_operator_customization() -> None:
    client = _FakeRunnerClient()
    generator = RunnerBackgroundTitleGenerator(_FakeRunnerRouter(client))  # type: ignore[arg-type]

    await generator(BackgroundTitleRequest(session_id="conv_test", prompt="请修复登录超时"))

    assert client.requests[0][1]["additional_instructions"] == (
        FOLLOW_USER_LANGUAGE_TITLE_INSTRUCTION
    )


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-c46338165c10c5"
)
async def test_schedule_is_one_shot_per_session(db_uri: str) -> None:
    store = SqlAlchemyConversationStore(db_uri)
    session_id = _seed_session(store, "Investigate authentication timeout")
    calls = 0

    async def generator(_request: BackgroundTitleRequest) -> str:
        nonlocal calls
        calls += 1
        await asyncio.sleep(0)
        return "Debug authentication timeout"

    coordinator = BackgroundSessionTitleCoordinator(store, generator)
    for _ in range(2):
        coordinator.schedule(
            session_id=session_id,
            prompt="please investigate the authentication timeout",
            expected_seed_title="Investigate authentication timeout",
        )
    await coordinator.wait_for_idle()

    assert calls == 1
    assert store.get_conversation(session_id).title == "Debug authentication timeout"


@pytest.mark.parametrize(
    "outcome",
    [RuntimeError("failed"), TimeoutError("timed out"), None, " ", "x", "x" * 200],
    ids=["failure", "timeout", "none", "blank", "short", "oversized"],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-ce6bedce843fbf"
)
async def test_task_summary_does_not_retry_failed_or_invalid_output(
    db_uri: str, outcome: Exception | str | None
) -> None:
    store = SqlAlchemyConversationStore(db_uri)
    session_id = _seed_session(store, "Child")
    store.set_task_summary(session_id, "Delegated task")
    calls = 0

    async def generator(_request: BackgroundTitleRequest) -> str | None:
        nonlocal calls
        calls += 1
        if isinstance(outcome, Exception):
            raise outcome
        return outcome

    coordinator = BackgroundSessionTitleCoordinator(store, generator)
    for _ in range(3):
        for _ in range(2):
            coordinator.schedule_task_summary(session_id=session_id, prompt="Original task")
        await coordinator.wait_for_idle()

    assert calls == 1
    assert store.get_conversation(session_id).task_summary == "Delegated task"


@pytest.mark.parametrize(
    "field",
    ["prompt", "session_id", "agent_id", "harness_override", "model_override", "sub_agent_name"],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-69aeedf9c0b65d"
)
async def test_task_summary_retries_changed_input(db_uri: str, field: str) -> None:
    store = SqlAlchemyConversationStore(db_uri)
    calls: list[BackgroundTitleRequest] = []

    async def generator(request: BackgroundTitleRequest) -> None:
        calls.append(request)

    coordinator = BackgroundSessionTitleCoordinator(store, generator)
    original = {"session_id": "child", "prompt": "Original task"}
    changed = {**original, field: "changed"}
    for inputs in (original, changed, original, changed):
        coordinator.schedule_task_summary(**inputs)
        await coordinator.wait_for_idle()

    assert calls == [BackgroundTitleRequest(**original), BackgroundTitleRequest(**changed)]


async def test_task_summary_attempts_and_inflight_work_are_workspace_scoped(db_uri: str) -> None:
    store = SqlAlchemyConversationStore(db_uri)
    release = asyncio.Event()
    calls: list[tuple[int, BackgroundTitleRequest]] = []

    async def generator(request: BackgroundTitleRequest) -> None:
        calls.append((current_workspace_id(), request))
        await release.wait()

    coordinator = BackgroundSessionTitleCoordinator(store, generator)
    for workspace_id in (11, 22):
        with workspace_scope(workspace_id):
            coordinator.schedule_task_summary(session_id="same-child", prompt="Same original task")
            coordinator.schedule_task_summary(session_id="same-child", prompt="Same original task")
    assert len(coordinator._pending) == 2
    assert calls == []

    release.set()
    await coordinator.wait_for_idle()
    for workspace_id in (11, 22):
        with workspace_scope(workspace_id):
            coordinator.schedule_task_summary(session_id="same-child", prompt="Same original task")
            await coordinator.wait_for_idle()

    request = BackgroundTitleRequest(session_id="same-child", prompt="Same original task")
    assert sorted(calls, key=lambda call: call[0]) == [(11, request), (22, request)]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-1c1b78973d6a14"
)
async def test_task_summary_attempt_cache_is_bounded(
    db_uri: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(
        "omnigent.server.background_session_titles._TASK_SUMMARY_ATTEMPT_CACHE_SIZE", 2
    )
    store = SqlAlchemyConversationStore(db_uri)
    calls: list[str] = []

    async def generator(request: BackgroundTitleRequest) -> None:
        calls.append(request.prompt)

    coordinator = BackgroundSessionTitleCoordinator(store, generator)
    for prompt in ("first", "second", "first", "third", "first", "second"):
        coordinator.schedule_task_summary(session_id="child", prompt=prompt)
        await coordinator.wait_for_idle()
        assert len(coordinator._attempts) <= 2

    assert calls == ["first", "second", "third", "second"]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-169066e4d4d576"
)
async def test_task_summary_success_remains_nonblocking(db_uri: str) -> None:
    store = SqlAlchemyConversationStore(db_uri)
    session_id = _seed_session(store, "Child")
    store.set_task_summary(session_id, "Delegated task")
    started = asyncio.Event()
    release = asyncio.Event()

    async def generator(_request: BackgroundTitleRequest) -> str:
        started.set()
        await release.wait()
        return '  "Review authentication."  '

    coordinator = BackgroundSessionTitleCoordinator(store, generator)
    coordinator.schedule_task_summary(session_id=session_id, prompt="Original task")
    await asyncio.wait_for(started.wait(), timeout=1)
    assert store.get_conversation(session_id).task_summary == "Delegated task"

    release.set()
    await coordinator.wait_for_idle()
    assert store.get_conversation(session_id).task_summary == "Review authentication"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-06dbe07b6df900"
)
async def test_generation_concurrency_is_bounded(db_uri: str) -> None:
    store = SqlAlchemyConversationStore(db_uri)
    session_ids = [
        _seed_session(store, f"Investigate authentication timeout {index}") for index in range(3)
    ]
    release = asyncio.Event()
    running = 0
    peak_running = 0
    two_generators_started = asyncio.Event()

    async def generator(_request: BackgroundTitleRequest) -> str:
        nonlocal peak_running, running
        running += 1
        peak_running = max(peak_running, running)
        if running == 2:
            two_generators_started.set()
        await release.wait()
        running -= 1
        return "Debug authentication timeout"

    coordinator = BackgroundSessionTitleCoordinator(store, generator, max_concurrency=2)
    for index, session_id in enumerate(session_ids):
        coordinator.schedule(
            session_id=session_id,
            prompt="please investigate the authentication timeout",
            expected_seed_title=f"Investigate authentication timeout {index}",
        )
    await asyncio.wait_for(two_generators_started.wait(), timeout=1.0)
    assert peak_running == 2

    release.set()
    await coordinator.wait_for_idle()

    assert all(
        store.get_conversation(session_id).title == "Debug authentication timeout"
        for session_id in session_ids
    )


async def test_seed_polling_is_bounded_by_generation_slots(db_uri: str) -> None:
    store = SqlAlchemyConversationStore(db_uri)
    session_ids = [store.create_conversation(kind="default").id for _ in range(3)]
    release = asyncio.Event()
    two_waiters_started = asyncio.Event()
    running = 0
    peak_running = 0

    async def generator(_request: BackgroundTitleRequest) -> str:
        return "Unused title"

    coordinator = BackgroundSessionTitleCoordinator(store, generator, max_concurrency=2)

    async def wait_for_seed(*, session_id: str, expected_seed_title: str) -> bool:
        del session_id, expected_seed_title
        nonlocal peak_running, running
        running += 1
        peak_running = max(peak_running, running)
        if running == 2:
            two_waiters_started.set()
        await release.wait()
        running -= 1
        return False

    coordinator._wait_for_seed = wait_for_seed  # type: ignore[method-assign]
    for session_id in session_ids:
        coordinator.schedule(
            session_id=session_id,
            prompt="hello",
            expected_seed_title="hello",
        )

    await asyncio.wait_for(two_waiters_started.wait(), timeout=1.0)
    await asyncio.sleep(0.05)
    assert peak_running == 2

    release.set()
    await coordinator.wait_for_idle()


@dataclass
class _TitleRetryCase:
    store: SqlAlchemyConversationStore
    registry: TunnelRegistry
    router: RunnerRouter
    coordinator: BackgroundSessionTitleCoordinator
    session_id: str
    posts: list[httpx.Request]

    def schedule(self, kind: str = "title", *, prompt: str = "Original task") -> None:
        if kind == "summary":
            self.coordinator.schedule_task_summary(session_id=self.session_id, prompt=prompt)
        else:
            self.coordinator.schedule(
                session_id=self.session_id, prompt=prompt, expected_seed_title="Seed"
            )

    def connect(self, owner: str | None = None) -> RunnerSession:
        return self.registry.register(
            "title-retry-runner",
            cast(WebSocketLike, AsyncMock()),
            HelloFrame(runner_version="test", frame_protocol_version=1),
            owner=owner,
        )


@pytest.fixture
async def title_retry(db_uri: str) -> AsyncIterator[_TitleRetryCase]:
    store = SqlAlchemyConversationStore(db_uri)
    conv = store.create_conversation(title="Seed", runner_id="title-retry-runner")
    registry = TunnelRegistry()
    router = RunnerRouter(registry=registry, conversation_store=store)
    posts: list[httpx.Request] = []

    async def respond(request: httpx.Request) -> httpx.Response:
        posts.append(request)
        return httpx.Response(200, json={"status": "generated", "title": "Recovered title"})

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(respond), base_url="http://runner"
    ) as client:
        router._clients["title-retry-runner"] = client
        coordinator = BackgroundSessionTitleCoordinator(
            store,
            RunnerBackgroundTitleGenerator(router),
            runner_router=router,
        )
        yield _TitleRetryCase(store, registry, router, coordinator, conv.id, posts)
        await coordinator.shutdown()


@pytest.mark.parametrize("kind", ["title", "summary"])
async def test_offline_title_gets_one_attempt_only_after_confirmed_connect(
    title_retry: _TitleRetryCase,
    kind: str,
) -> None:
    case = title_retry
    for _ in range(3):
        case.schedule(kind)
        await case.coordinator.wait_for_idle()
    assert case.posts == []
    connection = case.connect()
    # Registry/presence alone cannot release the optional inference.
    case.schedule(kind)
    await case.coordinator.wait_for_idle()
    assert case.posts == []
    for _ in range(3):
        case.coordinator.runner_connected(connection)
        case.schedule(kind)
    await case.coordinator.wait_for_idle()
    assert len(case.posts) == 1
    conv = case.store.get_conversation(case.session_id)
    assert (conv.title if kind == "title" else conv.task_summary) == "Recovered title"
    for _ in range(3):
        case.coordinator.runner_connected(case.connect())
        case.schedule(kind)
        await case.coordinator.wait_for_idle()
    assert len(case.posts) == 1


@pytest.mark.parametrize(
    "outcome", ["success", "model_error", "timeout", "invalid", "offline_text"]
)
async def test_online_title_outcomes_never_arm_reconnect_retry(
    title_retry: _TitleRetryCase,
    monkeypatch: pytest.MonkeyPatch,
    outcome: str,
) -> None:
    case = title_retry
    case.coordinator.runner_connected(case.connect())
    client = case.router._clients["title-retry-runner"]
    if outcome == "success":
        post = AsyncMock(wraps=client.post)
    elif outcome == "invalid":
        post = AsyncMock(
            return_value=httpx.Response(
                200,
                json={"status": "generated", "title": "x"},
                request=httpx.Request("POST", "http://runner"),
            )
        )
    else:
        error = (
            TimeoutError()
            if outcome == "timeout"
            else RuntimeError(
                "bound runner is offline" if outcome == "offline_text" else "model error"
            )
        )
        post = AsyncMock(side_effect=error)
    monkeypatch.setattr(client, "post", post)
    case.schedule()
    await case.coordinator.wait_for_idle()
    for _ in range(3):
        case.coordinator.runner_connected(case.connect())
        case.schedule()
        await case.coordinator.wait_for_idle()
    assert post.await_count == 1


@pytest.mark.parametrize(
    "change",
    [
        "binding",
        "title",
        "summary",
        "deleted",
        "owner",
        "access",
        "account",
        "inherited_access",
        "request",
        "model",
    ],
)
@pytest.mark.parametrize("kind", ["title", "summary"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-f4d868dcc0357a"
)
async def test_offline_title_refuses_changed_identity(
    title_retry: _TitleRetryCase,
    db_uri: str,
    change: str,
    kind: str,
) -> None:
    case = title_retry
    permissions = SqlAlchemyPermissionStore(db_uri)
    permissions.ensure_user("owner")
    permission_session_id = case.session_id
    if change == "inherited_access":
        parent = case.store.create_conversation(title="Parent")
        child = case.store.create_conversation(
            title="Seed", runner_id="title-retry-runner", parent_conversation_id=parent.id
        )
        case.session_id = child.id
        permission_session_id = parent.id
    permissions.grant("owner", permission_session_id, 3)
    case.coordinator._permission_store = permissions
    case.schedule(kind)
    await case.coordinator.wait_for_idle()
    if change == "binding":
        case.store.replace_runner_id(case.session_id, "another-runner")
    elif change == "title":
        case.store.rename_conversation_if_title_matches(case.session_id, "Seed", "Manual title")
    elif change == "summary":
        case.store.set_task_summary(case.session_id, "New task")
    elif change == "deleted":
        await case.store.delete_conversation(case.session_id)
    elif change == "owner":
        permissions.revoke("owner", case.session_id)
    elif change in {"access", "inherited_access"}:
        permissions.grant("owner", permission_session_id, 1)
    elif change == "account":
        accounts = SqlAlchemyAccountStore(db_uri)
        assert accounts.delete_user("owner")
        accounts.create_user_with_password("owner", "replacement-test-password-hash")
        permissions.grant("owner", case.session_id, 3)
    elif change == "request":
        case.schedule(kind, prompt="New task")
        await case.coordinator.wait_for_idle()
    else:
        case.store.update_conversation(case.session_id, model_override="changed")
    case.coordinator.runner_connected(case.connect(owner="owner"))
    await case.coordinator.wait_for_idle()
    if change == "request":
        assert [json.loads(post.content)["prompt"] for post in case.posts] == ["New task"]
    else:
        assert case.posts == []


async def test_replaced_connection_callback_cannot_release_offline_title(
    title_retry: _TitleRetryCase,
) -> None:
    case = title_retry
    case.schedule()
    await case.coordinator.wait_for_idle()
    stale = case.connect()
    current = case.connect()
    case.coordinator.runner_connected(stale)
    await case.coordinator.wait_for_idle()
    assert case.posts == []
    case.coordinator.runner_connected(current)
    await case.coordinator.wait_for_idle()
    assert len(case.posts) == 1


async def test_failed_reconnect_attempt_does_not_refresh_retry_budget(
    title_retry: _TitleRetryCase,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    case = title_retry
    case.schedule("summary")
    await case.coordinator.wait_for_idle()
    client = case.router._clients["title-retry-runner"]
    post = AsyncMock(side_effect=TimeoutError("ambiguous handoff"))
    monkeypatch.setattr(client, "post", post)
    for _ in range(3):
        case.coordinator.runner_connected(case.connect())
        case.schedule("summary")
        await case.coordinator.wait_for_idle()
    assert post.await_count == 1


async def test_confirmed_connect_racing_offline_exception_delivery_still_retries_once(
    title_retry: _TitleRetryCase,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    case = title_retry
    lookup = case.router.client_for_existing_conversation
    seen = asyncio.Event()
    release = threading.Event()
    loop = asyncio.get_running_loop()

    def delayed_lookup(session_id: str):
        try:
            return lookup(session_id)
        except BoundRunnerOffline:
            loop.call_soon_threadsafe(seen.set)
            assert release.wait(5)
            raise

    monkeypatch.setattr(case.router, "client_for_existing_conversation", delayed_lookup)
    case.schedule()
    try:
        await asyncio.wait_for(seen.wait(), 5)
        case.coordinator.runner_connected(case.connect())
    finally:
        release.set()
    await case.coordinator.wait_for_idle()
    assert len(case.posts) == 1


@pytest.mark.parametrize("change", ["binding", "title", "owner", "generation"])
async def test_retry_revalidates_after_routing_before_post(
    title_retry: _TitleRetryCase,
    monkeypatch: pytest.MonkeyPatch,
    change: str,
) -> None:
    case = title_retry
    if change == "owner":
        permissions = SqlAlchemyPermissionStore(case.store.storage_location)
        permissions.ensure_user("owner")
        permissions.grant("owner", case.session_id, 3)
        case.coordinator._permission_store = permissions
    case.schedule()
    await case.coordinator.wait_for_idle()
    lookup = case.router.client_for_existing_conversation
    loop = asyncio.get_running_loop()
    replaced = threading.Event()

    def change_generation() -> None:
        case.connect()
        replaced.set()

    def changed_lookup(session_id: str):
        routed = lookup(session_id)
        if change == "binding":
            case.store.replace_runner_id(session_id, "another-runner")
        elif change == "title":
            case.store.rename_conversation_if_title_matches(session_id, "Seed", "Manual title")
        elif change == "owner":
            assert case.coordinator._permission_store is not None
            case.coordinator._permission_store.revoke("owner", session_id)
        else:
            loop.call_soon_threadsafe(change_generation)
            assert replaced.wait(5)
        return routed

    monkeypatch.setattr(case.router, "client_for_existing_conversation", changed_lookup)
    case.coordinator.runner_connected(case.connect(owner="owner"))
    await case.coordinator.wait_for_idle()
    assert case.posts == []


@pytest.mark.parametrize("queued", [False, True])
async def test_observed_optout_cancels_offline_title_retry(
    title_retry: _TitleRetryCase, queued: bool
) -> None:
    case = title_retry
    case.schedule()
    await case.coordinator.wait_for_idle()
    case.coordinator._generation_slots = asyncio.Semaphore(1)
    connection = case.connect()
    async with case.coordinator._generation_slots:
        if queued:
            case.coordinator.runner_connected(connection)
            await asyncio.sleep(0)
        assert (
            prepare_background_session_title(
                coordinator=case.coordinator,
                conversation=case.store.get_conversation(case.session_id),
                event=SessionEventInput(type="message", data={"role": "user", "content": []}),
                enabled=False,
            )
            is None
        )
    case.coordinator.runner_connected(connection)
    await case.coordinator.wait_for_idle()
    assert case.posts == []


@pytest.mark.parametrize("kind", ["title", "summary"])
async def test_queued_retry_rejects_replaced_generation_without_rearming(
    title_retry: _TitleRetryCase, kind: str
) -> None:
    case = title_retry
    case.schedule(kind)
    await case.coordinator.wait_for_idle()
    case.coordinator._generation_slots = asyncio.Semaphore(1)
    async with case.coordinator._generation_slots:
        case.coordinator.runner_connected(case.connect())
        await asyncio.sleep(0)
        current = case.connect()
    await case.coordinator.wait_for_idle()
    for _ in range(3):
        case.coordinator.runner_connected(current)
        case.schedule(kind)
        await case.coordinator.wait_for_idle()
    assert case.posts == []


async def test_offline_retry_is_workspace_scoped(title_retry: _TitleRetryCase) -> None:
    case = title_retry
    for workspace in (0, 11):
        with workspace_scope(workspace):
            if workspace:
                case.store.create_conversation(
                    conversation_id=case.session_id, title="Seed", runner_id="title-retry-runner"
                )
            case.schedule()
            await case.coordinator.wait_for_idle()
    connection = case.connect()
    with workspace_scope(22):
        case.coordinator.runner_connected(connection)
        await case.coordinator.wait_for_idle()
    assert case.posts == []
    for workspace in (0, 11):
        with workspace_scope(workspace):
            assert case.store.get_conversation(case.session_id).title == "Seed"
            case.coordinator.runner_connected(connection)
            await case.coordinator.wait_for_idle()
            assert case.store.get_conversation(case.session_id).title == "Recovered title"
    assert len(case.posts) == 2


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-8cee653c7810fe"
)
async def test_offline_retry_cache_stays_bounded(
    title_retry: _TitleRetryCase,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    case = title_retry
    monkeypatch.setattr(
        "omnigent.server.background_session_titles._TASK_SUMMARY_ATTEMPT_CACHE_SIZE", 2
    )
    case.coordinator = BackgroundSessionTitleCoordinator(
        case.store,
        RunnerBackgroundTitleGenerator(case.router),
        runner_router=case.router,
    )
    for prompt in ("first", "second", "third"):
        case.schedule("summary", prompt=prompt)
        await case.coordinator.wait_for_idle()
        assert len(case.coordinator._attempts) <= 2
    case.coordinator.runner_connected(case.connect())
    await case.coordinator.wait_for_idle()
    assert [json.loads(post.content)["prompt"] for post in case.posts] == ["third"]
