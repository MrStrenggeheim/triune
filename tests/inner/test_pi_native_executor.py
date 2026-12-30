# Modified for Triune.
"""Unit tests for PiNativeExecutor — the harness-side Pi inbox enqueuer.

These cover the pi-native happy path WITHOUT a real LLM or a live Pi TUI.
The pi-native executor never drives a model: a native Pi process is already
running in the session terminal with the Triune extension loaded, and each
turn merely queues the latest user message into the bridge inbox for that
extension to consume. The "LLM" is the out-of-process Pi TUI, so the happy
path is verified by mocking the bridge sink (``enqueue_user_message``) and
asserting the executor queues the right text and yields ``TurnComplete`` —
the same shape the peer native ``test_goose_native_executor.py`` uses.
"""

from __future__ import annotations

import asyncio
import os
import threading
from pathlib import Path

import pytest

from triune.inner import pi_native_executor as pne
from triune.inner.executor import ExecutorError, TurnComplete


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-393d92140811c7"
)
def test_supports_flags(tmp_path: Path) -> None:
    ex = pne.PiNativeExecutor(bridge_dir=tmp_path)
    # Output is emitted by the resident Pi extension, not streamed by the
    # executor, so streaming is off but live message queueing is on.
    assert ex.supports_streaming() is False
    assert ex.supports_live_message_queue() is True


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-0ad04b66713695"
)
def test_content_to_text_plain_and_parts(tmp_path: Path) -> None:
    assert pne._content_to_text("hello", tmp_path) == "hello"
    blocks = [
        {"type": "input_text", "text": "a"},
        {"type": "input_text", "text": "b"},
    ]
    assert pne._content_to_text(blocks, tmp_path) == "a\n\nb"


def test_latest_user_text_picks_last_user(tmp_path: Path) -> None:
    messages = [
        {"role": "user", "content": "first"},
        {"role": "assistant", "content": "reply"},
        {"role": "user", "content": "second"},
    ]
    assert pne._latest_user_text(messages, tmp_path) == "second"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-37e71f4a61aec7"
)
def test_bridge_dir_from_env_requires_var(monkeypatch) -> None:
    monkeypatch.delenv(pne.PI_NATIVE_BRIDGE_DIR_ENV_VAR, raising=False)
    with pytest.raises(RuntimeError):
        pne._bridge_dir_from_env()


async def test_run_turn_enqueues_latest_user_message(tmp_path: Path, monkeypatch) -> None:
    # Happy path: the latest user message is queued for the resident Pi
    # extension and the turn completes. No real LLM/Pi process is involved —
    # the bridge sink is the only boundary that needs mocking.
    enqueued: list[tuple[Path, str]] = []

    def _fake_enqueue(bridge_dir: Path, content: str) -> str:
        enqueued.append((bridge_dir, content))
        return "msg_test"

    monkeypatch.setattr(pne, "enqueue_user_message", _fake_enqueue)
    ex = pne.PiNativeExecutor(bridge_dir=tmp_path)
    messages = [
        {"role": "user", "content": "first"},
        {"role": "assistant", "content": "reply"},
        {"role": "user", "content": "do it"},
    ]
    events = [e async for e in ex.run_turn(messages, [], "system prompt")]

    # The latest user turn (not the earlier one) is what reaches Pi.
    assert enqueued == [(tmp_path, "do it")]
    assert len(events) == 1 and isinstance(events[0], TurnComplete)
    # pi-native does not synthesize an assistant response — the extension
    # mirrors Pi's output back over HTTP, so the executor returns no response.
    assert events[0].response is None


async def test_run_turn_errors_with_no_user_text(tmp_path: Path, monkeypatch) -> None:
    enqueued: list[str] = []
    monkeypatch.setattr(
        pne, "enqueue_user_message", lambda bridge_dir, content: enqueued.append(content)
    )
    ex = pne.PiNativeExecutor(bridge_dir=tmp_path)
    events = [e async for e in ex.run_turn([{"role": "assistant", "content": "x"}], [], "")]

    # Nothing to send to Pi → surface an error, queue nothing.
    assert enqueued == []
    assert len(events) == 1 and isinstance(events[0], ExecutorError)


async def test_enqueue_session_message_queues_steering(tmp_path: Path, monkeypatch) -> None:
    seen: list[str] = []
    monkeypatch.setattr(
        pne, "enqueue_user_message", lambda bridge_dir, content: seen.append(content)
    )
    ex = pne.PiNativeExecutor(bridge_dir=tmp_path)

    assert await ex.enqueue_session_message("main", "steer") is True
    assert seen == ["steer"]
    # Empty content is a no-op (nothing queued, returns False).
    assert await ex.enqueue_session_message("main", "") is False
    assert seen == ["steer"]


@pytest.mark.parametrize("affinity", ["0", "1"])
async def test_turn_refreshes_baked_bearer(tmp_path: Path, monkeypatch, affinity: str) -> None:
    """Each turn re-mints the bearer into the config the extension re-reads.

    A long session can outlive the token written at launch.
    Both turn paths (``run_turn`` and live steering) must refresh, and both
    must mint off the event loop: minting is synchronous and can run CLI auth.
    """
    import triune.runner._entry as entry
    from triune.runner.identity import RUNNER_SLICE_KEY_ENV_VAR

    monkeypatch.setenv("TRIUNE_DISABLE_TELEMETRY", "1")
    monkeypatch.setenv("TRIUNE_HOST_SLICE_KEY_ENABLED", affinity)
    monkeypatch.setenv(RUNNER_SLICE_KEY_ENV_VAR, "synthetic-host")
    mint_threads: list[int] = []

    def _mint() -> str:
        mint_threads.append(threading.get_ident())
        return f"token-{len(mint_threads)}"

    monkeypatch.setattr(entry, "_make_auth_token_factory", lambda *a, **k: _mint)
    monkeypatch.setattr(pne, "enqueue_user_message", lambda *a: "msg")
    refreshed: list[dict[str, str]] = []
    monkeypatch.setattr(
        pne,
        "refresh_config_auth_headers",
        lambda bridge_dir, headers: bool(refreshed.append(headers)),
    )
    ex = pne.PiNativeExecutor(bridge_dir=tmp_path)

    [_ async for _ in ex.run_turn([{"role": "user", "content": "hi"}], [], "")]
    assert await ex.enqueue_session_message("main", "steer") is True
    route = {"X-Triune-Slice-Key": "synthetic-host"} if affinity == "1" else {}
    assert refreshed == [{"Authorization": f"Bearer token-{i}", **route} for i in (1, 2)]
    assert len(mint_threads) == 2
    assert threading.get_ident() not in mint_threads


def test_bridge_refresh_uses_the_stored_account_at_the_configured_base_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from unittest.mock import patch

    import triune.cli_auth as auth
    import triune.runner._entry as entry

    server = "https://triune.example.test/tools/assistant"
    refreshed: list[str] = []
    written: list[dict[str, str]] = []

    def load(server_url: str, *, min_remaining_seconds: float = 0.0) -> str | None:
        assert server_url == server
        assert min_remaining_seconds == auth.REFRESH_MIN_REMAINING_SECONDS
        return "renewed" if refreshed else None

    def refresh(server_url: str) -> str:
        refreshed.append(server_url)
        return "renewed"

    monkeypatch.setattr(entry, "_runner_auth_factory", None)
    monkeypatch.setattr(auth, "load_token", load)
    monkeypatch.setattr(auth, "refresh_stored_token", refresh)
    monkeypatch.setattr(
        pne, "refresh_config_auth_headers", lambda _path, headers: written.append(headers)
    )
    env = {"RUNNER_SERVER_URL": server + "/", "TRIUNE_DISABLE_TELEMETRY": "1"}
    with patch.dict(os.environ, env, clear=True):
        pne.PiNativeExecutor(bridge_dir=tmp_path)._refresh_auth_headers()
    assert refreshed == [server]
    assert written == [{"Authorization": "Bearer renewed"}]


async def test_slow_mint_keeps_overlapping_messages_in_arrival_order(
    tmp_path: Path, monkeypatch
) -> None:
    """A steering message sent during a turn's slow mint must queue after that turn."""
    import triune.runner._entry as entry

    first_mint_started = threading.Event()
    release_first_mint = threading.Event()
    mint_calls: list[int] = []

    def _mint() -> str:
        mint_calls.append(len(mint_calls))
        if len(mint_calls) == 1:
            first_mint_started.set()
            release_first_mint.wait(timeout=5)
        return "tok"

    monkeypatch.setattr(entry, "_make_auth_token_factory", lambda *a, **k: _mint)
    monkeypatch.setattr(pne, "refresh_config_auth_headers", lambda *a: True)
    queued: list[str] = []
    monkeypatch.setattr(pne, "enqueue_user_message", lambda bridge_dir, text: queued.append(text))
    ex = pne.PiNativeExecutor(bridge_dir=tmp_path)

    async def _run_turn() -> None:
        [_ async for _ in ex.run_turn([{"role": "user", "content": "turn"}], [], "")]

    turn = asyncio.create_task(_run_turn())
    assert await asyncio.to_thread(first_mint_started.wait, 5)
    steer = asyncio.create_task(ex.enqueue_session_message("main", "steer"))
    # Give an unserialized steer time to mint and queue ahead of the stalled turn.
    await asyncio.wait({steer}, timeout=0.2)
    release_first_mint.set()
    await asyncio.gather(turn, steer)

    assert queued == ["turn", "steer"]


async def test_turn_refresh_is_best_effort(tmp_path: Path, monkeypatch) -> None:
    """A mint failure never blocks the turn (best-effort refresh)."""
    import triune.runner._entry as entry

    def _boom(*_a, **_k):
        raise RuntimeError("sdk down")

    monkeypatch.setattr(entry, "_make_auth_token_factory", _boom)
    monkeypatch.setattr(pne, "enqueue_user_message", lambda *a: "msg")
    called: list[object] = []
    monkeypatch.setattr(pne, "refresh_config_auth_headers", lambda *a: called.append(a))
    ex = pne.PiNativeExecutor(bridge_dir=tmp_path)

    events = [e async for e in ex.run_turn([{"role": "user", "content": "hi"}], [], "")]
    # Turn still completes; the swallowed mint error means no rewrite was tried.
    assert len(events) == 1 and isinstance(events[0], TurnComplete)
    assert called == []


async def test_run_turn_queues_routed_model_before_message(tmp_path: Path) -> None:
    """A Smart Routing pick (``config.model``) switches Pi before the turn runs.

    The composer path routes a web message server-side and forwards the pick
    as ``model_override`` → ``ExecutorConfig.model``. The executor must queue a
    ``model_change`` that the extension's sorted inbox scan reads BEFORE the
    message, or the routed turn would silently run on the old model.
    """
    import json

    from triune.inner.executor import ExecutorConfig

    ex = pne.PiNativeExecutor(bridge_dir=tmp_path)
    config = ExecutorConfig(model="triune/claude-haiku-4-5")
    [_ async for _ in ex.run_turn([{"role": "user", "content": "hi"}], [], "", config=config)]

    queued = [json.loads(p.read_text()) for p in sorted((tmp_path / "inbox").glob("*.json"))]
    assert [(q["type"], q.get("model") or q.get("content")) for q in queued] == [
        ("model_change", "triune/claude-haiku-4-5"),
        ("user_message", "hi"),
    ]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-4caf5251425c58"
)
async def test_run_turn_without_model_queues_only_message(tmp_path: Path) -> None:
    import json

    from triune.inner.executor import ExecutorConfig

    ex = pne.PiNativeExecutor(bridge_dir=tmp_path)
    [_ async for _ in ex.run_turn([{"role": "user", "content": "hi"}], [], "", ExecutorConfig())]

    queued = [json.loads(p.read_text()) for p in (tmp_path / "inbox").glob("*.json")]
    assert [q["type"] for q in queued] == ["user_message"]
