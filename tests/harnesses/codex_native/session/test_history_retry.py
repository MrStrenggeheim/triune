# Modified for Triune.
"""Codex resume retries temporary session API failures without losing history."""

from __future__ import annotations

import asyncio
from pathlib import Path

import click
import httpx
import pytest

from omnigent.harnesses.codex_native import main as codex_native
from omnigent.util import http_retry
from tests.harnesses.codex_native.session._support import _write_source_rollout

_THREAD_ID = "019e96aa-0be2-7343-8d3b-6f914d60936b"


@pytest.fixture
def retry_sleeps(monkeypatch: pytest.MonkeyPatch) -> list[float]:
    slept: list[float] = []

    async def sleep(delay: float) -> None:
        slept.append(delay)

    monkeypatch.setattr(codex_native, "_codex_history_retry_sleep", sleep)
    monkeypatch.setattr(http_retry.random, "uniform", lambda low, high: high / 2)
    return slept


@pytest.mark.parametrize("failure", ["throttle", "connect"])
async def test_history_retries_only_the_failed_page(
    retry_sleeps: list[float], failure: str
) -> None:
    requests: list[httpx.Request] = []

    def handle(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        if len(requests) == 1:
            return httpx.Response(
                200, json={"data": [{"id": "first"}], "has_more": True, "last_id": "first"}
            )
        if len(requests) == 2:
            if failure == "connect":
                raise httpx.ConnectTimeout("timed out", request=request)
            return httpx.Response(429, headers={"Retry-After": "2"})
        return httpx.Response(200, json={"data": [{"id": "last"}], "has_more": False})

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(handle), base_url="http://test"
    ) as client:
        items = await codex_native._fetch_all_session_items_for_codex_resume(client, "conv_codex")

    assert items == [{"id": "first"}, {"id": "last"}]
    assert [r.url.params.get("after") for r in requests] == [None, "first", "first"]
    assert all(r.url.path == "/v1/sessions/conv_codex/items" for r in requests)
    assert requests[1].url == requests[2].url
    assert retry_sleeps == ([2.25] if failure == "throttle" else [0.1])


@pytest.mark.parametrize("outcome", ["disconnect", "denied", "stalled", "throttled"])
async def test_reconnect_cannot_bypass_authorization_or_block_resume(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, retry_sleeps: list[float], outcome: str
) -> None:
    calls = 0

    async def handle(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        if calls == 1:
            raise httpx.ConnectTimeout("timed out", request=request)
        if outcome == "disconnect":
            raise httpx.ConnectError("unavailable", request=request)
        if outcome == "stalled":
            await asyncio.Event().wait()
        if outcome == "throttled":
            return httpx.Response(429, headers={"Retry-After": "3"})
        return httpx.Response(403)

    monkeypatch.setattr(codex_native, "_CODEX_HISTORY_RECONNECT_TIMEOUT_S", 0.05)
    async with (
        asyncio.timeout(2),
        httpx.AsyncClient(transport=httpx.MockTransport(handle), base_url="http://test") as client,
    ):
        with pytest.raises(click.ClickException) as error:
            await codex_native._ensure_local_codex_resume_rollout(
                client,
                session_id="conv_codex",
                external_session_id=_THREAD_ID,
                codex_home=tmp_path,
                workspace=tmp_path,
                model_provider="test",
                codex_path=None,
                require_committed_history=True,
            )
    if outcome == "denied":
        assert "403" in str(error.value)
        assert not isinstance(error.value, codex_native._CodexResumeHistoryUnavailableError)
    else:
        assert isinstance(error.value, codex_native._CodexResumeHistoryUnavailableError)
        if outcome == "throttled":
            assert "429" in str(error.value)
    assert calls == 2
    assert retry_sleeps == [0.1]
    assert not list(tmp_path.rglob("*.jsonl"))


async def test_validation_cannot_restart_expired_runner_retry_budget(
    retry_sleeps: list[float],
) -> None:
    revisions = []

    def handle(request: httpx.Request) -> httpx.Response:
        revisions.append(request.url.params["history_revision"])
        if len(revisions) == 1:
            return httpx.Response(
                200,
                json={"data": [], "has_more": False, "history_revision": 5, "history_count": 0},
            )
        raise httpx.ConnectTimeout("timed out", request=request)

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(handle), base_url="http://test"
    ) as client:
        items = await codex_native._fetch_all_session_items_for_codex_resume(
            client, "conv_codex", retry_deadline=asyncio.get_running_loop().time()
        )
        with pytest.raises(codex_native._CodexResumeHistoryUnavailableError):
            await codex_native._codex_history_current(client, "conv_codex", items)

    assert revisions == ["-1", "5"]
    assert retry_sleeps == []


@pytest.mark.parametrize("local_state", ["valid", "missing", "invalid"])
@pytest.mark.parametrize(
    ("retry_after", "attempts", "delays"),
    [(None, 3, [0.75, 1.5]), ("3600", 1, [])],
)
async def test_persistent_throttling_requires_retry_without_altering_history(
    tmp_path: Path,
    retry_sleeps: list[float],
    local_state: str,
    retry_after: str | None,
    attempts: int,
    delays: list[float],
) -> None:
    codex_home = tmp_path / "codex-home"
    existing = None
    before = None
    if local_state != "missing":
        existing = _write_source_rollout(
            codex_home=codex_home, thread_id=_THREAD_ID, source_cwd="/local/fallback"
        )
        if local_state == "invalid":
            existing.write_text("not json\n")
        before = existing.read_bytes()
    calls = 0

    def handle(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return httpx.Response(
            429,
            headers={} if retry_after is None else {"Retry-After": retry_after},
            json={"error": "Too many requests"},
        )

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(handle), base_url="http://test"
    ) as client:
        resume = codex_native._ensure_local_codex_resume_rollout(
            client,
            session_id="conv_codex",
            external_session_id=_THREAD_ID,
            codex_home=codex_home,
            workspace=tmp_path / "workspace",
            model_provider="test_provider",
            codex_path=None,
        )
        with pytest.raises(codex_native._CodexResumeHistoryUnavailableError, match=r"429.*Retry"):
            await resume

    assert calls == attempts
    assert retry_sleeps == delays
    if existing is not None:
        assert existing.read_bytes() == before
    else:
        assert not list(codex_home.glob("sessions/**/*.jsonl"))


@pytest.mark.parametrize("status", [401, 403, 404])
async def test_permanent_rejection_does_not_retry_or_fall_back(
    tmp_path: Path, retry_sleeps: list[float], status: int
) -> None:
    codex_home = tmp_path / "codex-home"
    existing = _write_source_rollout(
        codex_home=codex_home, thread_id=_THREAD_ID, source_cwd="/local/fallback"
    )
    before = existing.read_bytes()
    calls = 0

    def handle(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return httpx.Response(status, headers={"Retry-After": "2"})

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(handle), base_url="http://test"
    ) as client:
        with pytest.raises(click.ClickException, match=str(status)) as error:
            await codex_native._ensure_local_codex_resume_rollout(
                client,
                session_id="conv_codex",
                external_session_id=_THREAD_ID,
                codex_home=codex_home,
                workspace=tmp_path / "workspace",
                model_provider="test_provider",
                codex_path=None,
            )

    assert not isinstance(error.value, codex_native._CodexResumeHistoryUnavailableError)
    assert calls == 1
    assert retry_sleeps == []
    assert existing.read_bytes() == before


async def test_cancellation_during_backoff_stops_retrying(monkeypatch: pytest.MonkeyPatch) -> None:
    calls = 0

    def handle(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return httpx.Response(429)

    async def cancel(delay: float) -> None:
        raise asyncio.CancelledError

    monkeypatch.setattr(codex_native, "_codex_history_retry_sleep", cancel)
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(handle), base_url="http://test"
    ) as client:
        with pytest.raises(asyncio.CancelledError):
            await codex_native._fetch_all_session_items_for_codex_resume(client, "conv_codex")

    assert calls == 1
