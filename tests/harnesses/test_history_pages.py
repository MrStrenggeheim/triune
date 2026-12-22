# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Restore page validation and whole-read retry boundaries."""

import httpx
import pytest

from omnigent.harnesses.resume_policy import HistoryPageGuard, ResumeUnavailable, fetch_history


def _page(position):
    item = {"id": str(position), "type": "message", "position": position}
    return {
        "data": [item],
        "last_id": item["id"],
        "has_more": position == 0,
        "history_revision": 5,
        "history_count": 2,
    }


@pytest.mark.parametrize(
    "change",
    [
        {"data": []},
        {"data": [None]},
        {"data": [{}]},
        {"data": [{"id": "1", "type": "message", "position": 0}]},
        {"has_more": "false"},
        {"has_more": True},
        {"first_id": "0"},
        {"last_id": "0"},
        {"history_revision": 6},
        {"history_revision": False},
        {"history_count": 1},
    ],
)
def test_invalid_continuation_rejects_the_read(change):
    guard = HistoryPageGuard()
    guard.accept(_page(0))
    with pytest.raises(ResumeUnavailable):
        guard.accept({**_page(1), **change})


def test_missing_completion_or_checkpoint_is_not_an_empty_history():
    guard = HistoryPageGuard()
    guard.accept(_page(0))
    with pytest.raises(ResumeUnavailable):
        guard.accept({"data": [], "has_more": False})
    page = _page(0)
    del page["has_more"]
    with pytest.raises(ResumeUnavailable):
        HistoryPageGuard().accept(page)


def test_legacy_cursor_cycle_is_rejected():
    guard = HistoryPageGuard()
    page = {"data": [{"type": "message"}], "has_more": True}
    guard.accept({**page, "last_id": "a"})
    guard.accept({**page, "last_id": "b"})
    with pytest.raises(ResumeUnavailable):
        guard.accept({**page, "last_id": "a"})


@pytest.mark.parametrize(
    "payload",
    [
        {"data": [], "last_id": "lost", "has_more": False},
        {"data": [{"type": "message"}] * 1000},
        {"data": [{"type": []}], "has_more": False},
    ],
)
def test_legacy_malformed_page_cannot_end_restore(payload):
    with pytest.raises(ResumeUnavailable):
        HistoryPageGuard().accept(payload)


@pytest.mark.parametrize("conflict_again", [False, True])
async def test_conflict_restarts_only_once_and_discards_the_old_prefix(conflict_again):
    calls = []

    def respond(request):
        calls.append(request.url.params)
        if len(calls) == 1:
            return httpx.Response(200, json=_page(0))
        if len(calls) == 2 or conflict_again:
            return httpx.Response(409)
        return httpx.Response(200, json={**_page(1), "history_revision": 6, "history_count": 1})

    async with httpx.AsyncClient(
        base_url="http://test", transport=httpx.MockTransport(respond)
    ) as client:
        if conflict_again:
            with pytest.raises(ResumeUnavailable, match="409"):
                await fetch_history(client, "test")
        else:
            assert await fetch_history(client, "test") == _page(1)["data"]
    assert [params["history_revision"] for params in calls] == ["-1", "5", "-1"]
    assert [params.get("after") for params in calls] == [None, "0", None]
