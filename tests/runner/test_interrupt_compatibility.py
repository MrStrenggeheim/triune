"""Codex teardown must only settle the child dispatch it observed."""

from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from omnigent.harnesses.codex_native import app_server
from tests.runner.test_native_interrupt_runner import _make_runner


@pytest.mark.asyncio
@pytest.mark.parametrize("current_work", ["original", "replacement", None])
async def test_codex_teardown_defers_only_for_original_dispatch(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, current_work: str | None
) -> None:
    state = SimpleNamespace(thread_id="thread", socket_path="unused", active_turn_id="turn")
    runner, captured = _make_runner(
        codex_bridge_state_for_session=AsyncMock(return_value=(state, tmp_path))
    )
    captured["current_work_id"] = "original"
    native = AsyncMock()
    native.close.side_effect = lambda: captured.update(current_work_id=current_work)
    monkeypatch.setattr(app_server, "client_for_transport", lambda *args, **kwargs: native)

    response = await runner.stop("codex-native", "child")

    assert response is not None and response.status_code == 204
    native.request.assert_awaited_once_with(
        "turn/interrupt", {"threadId": "thread", "turnId": "turn"}
    )
    assert captured["wakes"] == []
    assert runner.take_pending_interrupt("child") == (
        (True, "original") if current_work == "original" else (False, None)
    )
