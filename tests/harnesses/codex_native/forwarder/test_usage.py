# Modified for Triune; inherited notices remain applicable.
"""Usage tests for Codex forwarder."""

from __future__ import annotations

import asyncio
import os
from unittest.mock import AsyncMock, call

import httpx
import pytest

from omnigent.harnesses.codex_native import forwarder as fwd
from omnigent.harnesses.codex_native import runtime_notices
from omnigent.harnesses.codex_native.runtime_notices import CodexRuntimeNotices
from tests.harnesses.codex_native.forwarder._support import (
    _RecordingClient,
)

# ── sub-agent usage pricing: seed the child coalescer's model ──────────


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-a529c9a5a50fa2"
)
async def test_usage_coalescer_seeded_model_rides_along_so_child_usage_prices() -> None:
    """A coalescer seeded with a model attaches it to its token post.

    Codex sub-agent (child-thread) usage is recorded on a coalescer created on
    the child-event path, where ``forwarder_state`` (the usual model source) is
    intentionally ``None`` — so ``record()`` receives no model. Without the
    constructor seed the token post carries no ``model``, the server leaves the
    child's ``total_cost_usd`` unpriced (``None``), and the sub-agent's spend
    drops out of the parent's subtree cost — letting it run past the budget.
    The seeded model must ride along on every token post so the server can
    price the cumulative tokens.
    """
    client = _RecordingClient()
    coalescer = fwd._SessionUsageCoalescer(client, "conv_child", model="gpt-5.5")
    # Mirror the child path exactly: a usage frame with NO model in record().
    coalescer.record({"tokenUsage": {"total": {"inputTokens": 46003, "outputTokens": 4141}}})
    await coalescer.flush()

    assert len(client.posts) == 1  # one external_session_usage post
    url, body = client.posts[0]
    assert url == "/v1/sessions/conv_child/events"
    assert body["type"] == "external_session_usage"
    data = body["data"]
    # The seeded model rides along — this is what lets the server price the
    # tokens into the child's total_cost_usd (the whole point of the fix).
    assert data["model"] == "gpt-5.5"
    # The cumulative token counts the server prices from are present.
    assert data["cumulative_input_tokens"] == 46003
    assert data["cumulative_output_tokens"] == 4141


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d5042c67e39cc5"
)
async def test_usage_coalescer_unseeded_omits_model() -> None:
    """Without a seed (and no model via record), the post carries no model.

    This is the pre-fix behavior that left a sub-agent's cost unpriced; the
    test pins the contrast so a regression dropping the seed is caught (the
    post would silently go back to model-less and the budget gap would return).
    """
    client = _RecordingClient()
    coalescer = fwd._SessionUsageCoalescer(client, "conv_child")  # no model seed
    coalescer.record({"tokenUsage": {"total": {"inputTokens": 100, "outputTokens": 5}}})
    await coalescer.flush()

    assert len(client.posts) == 1
    _url, body = client.posts[0]
    assert "model" not in body["data"]


@pytest.mark.asyncio
@pytest.mark.parametrize("email", [None, "owner@example.test"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-8002f970dcd970"
)
async def test_account_snapshot_and_sparse_broadcast_do_not_route_to_thread(tmp_path, email):
    class Native:
        def __init__(self):
            self.calls = []
            self.account = {"type": "chatgpt", "email": email, "planType": "plus"}

        async def request(self, method, params):
            self.calls.append((method, params))
            if method == "account/read":
                return {
                    "result": {
                        "account": self.account,
                        "requiresOpenaiAuth": True,
                        "workspaceRouting": {
                            "chatgptAccountId": "workspace-account",
                            "backendOrigin": "https://chatgpt.com",
                            "accountRoutingOverride": "NO_CONSTRAINT",
                        },
                    }
                }
            assert method == "account/rateLimits/read"
            return {
                "result": {
                    "rateLimits": {"primary": {"usedPercent": 95, "resetsAt": 100}},
                    "ordinaryUsageAllowed": None,
                    "rateLimitsByLimitId": None,
                    "rateLimitResetCredits": None,
                    "accountId": None,
                    "rateLimitUpsell": None,
                }
            }

    client = _RecordingClient()
    native = Native()
    observer = CodexRuntimeNotices(client, native, "bound-session", "server-a")
    await observer.snapshot()
    state = fwd._CodexForwarderState(parent_session_id="bound-session", runtime_notices=observer)
    tracker = fwd._CodexElicitationTaskTracker()
    try:
        await fwd._handle_event(
            client,
            session_id="unrelated-active-chat",
            bridge_dir=tmp_path,
            event={
                "method": "account/rateLimits/updated",
                "params": {"rateLimits": {"primary": {"usedPercent": 100}}},
            },
            usage_coalescer=fwd._SessionUsageCoalescer(client, "unrelated-active-chat"),
            elicitation_tracker=tracker,
            forwarder_state=state,
        )
        assert all(path == "/v1/sessions/bound-session/events" for path, _ in client.posts)
        if email:
            confirmation = client.posts[1][1]["data"]
            assert confirmation["kind"] == "account"
            assert confirmation["account"] == native.account and confirmation["state"] == {}
            assert confirmation["workspace_routing"]["chatgptAccountId"] == "workspace-account"
            assert client.posts[2][1]["data"]["kind"] == "rate_limit"
        data = client.posts[-1][1]["data"]
        assert "account_id" not in data and data["scope_kind"] == "captured_parent"
        assert data["account"] == native.account
        assert data["workspace_routing"]["chatgptAccountId"] == "workspace-account"
        assert native.calls == [
            ("account/read", {"refreshToken": False}),
            ("account/rateLimits/read", {}),
        ]
        epoch = data["scope_epoch"]
        native.account = {"type": "chatgpt", "email": None, "planType": "pro"}
        await observer.handle("account/updated", {"authMode": "chatgpt", "planType": "pro"})
        assert client.posts[-2][1]["data"]["kind"] == "account"
        assert client.posts[-2][1]["data"]["account"] is None
        assert client.posts[-1][1]["data"]["scope_epoch"] != epoch
        assert native.calls[-2:] == [
            ("account/read", {"refreshToken": False}),
            ("account/rateLimits/read", {}),
        ]
        await observer.handle("account/updated", {"authMode": None, "planType": None})
        count = len(client.posts)
        await observer.handle(
            "account/rateLimits/updated", {"rateLimits": {"primary": {"usedPercent": 100}}}
        )
        assert len(client.posts) == count and client.posts[-1][1]["data"]["account"] is None
        native.account = {"type": "apiKey"}
        await observer.snapshot()
        assert (
            native.calls[-1][0] == "account/read"
            and client.posts[-1][1]["data"]["account"] is None
        )
        native.account = None
        await observer.snapshot()
        assert observer.account is None
    finally:
        await observer.close()
        await tracker.close()


@pytest.fixture
async def quota_clock(monkeypatch):
    """Advance the provider clock and asyncio deadlines together from second 100."""
    loop = asyncio.get_running_loop()
    start = loop.time()
    now = 100
    monkeypatch.setattr(loop, "time", lambda: start + (now - 100))
    monkeypatch.setattr(runtime_notices.time, "time", lambda: now)

    async def advance(timestamp):
        nonlocal now
        now = timestamp
        # Run due timer callbacks and the task they wake.
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        await asyncio.sleep(0)

    return advance


_ACCOUNT = {"result": {"account": {"type": "chatgpt", "email": None}}}
_READ = call("account/rateLimits/read", {})


async def test_quota_reset_reads_once_per_reported_boundary(quota_clock):
    client = _RecordingClient()
    native = AsyncMock()
    first = {
        "rateLimits": {
            "limitId": "codex",
            "primary": {"usedPercent": 100, "resetsAt": 110},
            "secondary": {"usedPercent": 12, "resetsAt": 150},
        },
        "rateLimitsByLimitId": {
            "codex": {"primary": {"resetsAt": 110}},
            "other": {"secondary": {"resetsAt": 110}},
        },
    }
    fresh = {"rateLimits": {"limitId": "codex", "primary": {"usedPercent": 93, "resetsAt": 140}}}
    native.request.side_effect = [
        _ACCOUNT,
        {"result": first},
        {"result": fresh},
        {"result": fresh},
        {"result": {"ordinaryUsageAllowed": False}},
    ]
    observer = CodexRuntimeNotices(client, native, "parent", "server-a")
    try:
        await observer.snapshot()
        epoch = observer.scope_epoch
        await observer.handle("account/rateLimits/updated", first)
        await quota_clock(109)
        assert native.request.await_args_list == [
            call("account/read", {"refreshToken": False}),
            _READ,
        ]
        await quota_clock(110)
        assert native.request.await_count == 3
        data = client.posts[-1][1]["data"]
        assert data["kind"] == "rate_limit" and data["scope_epoch"] == epoch
        assert data["state"] == fresh and data["observed_at"] == 110
        sparse = {"rateLimits": {"limitId": "codex", "primary": {"usedPercent": 94}}}
        await observer.handle("account/rateLimits/updated", sparse)
        assert client.posts[-1][1]["data"]["state"] == sparse
        state = fwd._CodexForwarderState(parent_session_id="parent", runtime_notices=observer)
        state.note_parent_rotation("replacement")
        await quota_clock(140)
        assert client.posts[-1][0] == "/v1/sessions/replacement/events"
        await quota_clock(149)
        assert native.request.await_count == 4
        await quota_clock(150)
        await quota_clock(1000)
        assert native.request.await_args_list[1:] == [_READ] * 4
        assert client.posts[-1][1]["data"]["state"] == {"ordinaryUsageAllowed": False}
    finally:
        await observer.close()


@pytest.mark.parametrize(
    "failure",
    [
        TimeoutError(),
        RuntimeError(),
        {"error": {"code": -32601}},
        {"result": {}},
        {"result": {"rateLimits": {"primary": {"usedPercent": "invalid"}}}},
    ],
)
async def test_quota_reset_failure_retains_usage_and_later_boundaries(quota_clock, failure):
    client = _RecordingClient()
    native = AsyncMock()
    limits = {"primary": {"resetsAt": 120, "usedPercent": 96}, "secondary": {"resetsAt": 180}}
    native.request.side_effect = [
        _ACCOUNT,
        {"result": {"rateLimits": limits}},
        failure,
        {"result": {"ordinaryUsageAllowed": True}},
    ]
    observer = CodexRuntimeNotices(client, native, "parent", "server-a")
    try:
        await observer.snapshot()
        await quota_clock(105)
        await observer.handle(
            "account/rateLimits/updated",
            {"rateLimits": {"primary": {"resetsAt": 110}, "secondary": {"resetsAt": None}}},
        )
        await quota_clock(110)
        assert native.request.await_count == 3
        await quota_clock(120)
        assert len(client.posts) == 3 and native.request.await_count == 3
        await quota_clock(180)
        assert native.request.await_args_list[1:] == [_READ] * 3
        assert client.posts[-1][1]["data"]["state"] == {"ordinaryUsageAllowed": True}
    finally:
        await observer.close()


@pytest.mark.parametrize("change", ["logout", "switch", "close"])
async def test_late_quota_reset_cannot_overwrite_newer_state(quota_clock, change):
    client = _RecordingClient()
    native = AsyncMock()
    limits = {"rateLimits": {"primary": {"resetsAt": 110, "usedPercent": 99}}}
    blocked = asyncio.Event()
    cancelled = asyncio.Event()

    async def read(method, params):
        if method == "account/read":
            return _ACCOUNT
        if native.request.await_count == 3:
            try:
                await blocked.wait()
            except asyncio.CancelledError:
                cancelled.set()
            return {"result": {"ordinaryUsageAllowed": True}}
        return {"result": limits}

    native.request.side_effect = read
    observer = CodexRuntimeNotices(client, native, "parent", "server-a")
    try:
        await observer.snapshot()
        await quota_clock(110)
        assert native.request.await_count == 3
        if change == "close":
            await observer.close()
        else:
            await observer.handle(
                "account/updated", {"authMode": "chatgpt" if change == "switch" else None}
            )
        blocked.set()
        await quota_clock(130)
        assert cancelled.is_set()
        assert all(
            post["data"]["state"].get("ordinaryUsageAllowed") is not True
            for _, post in client.posts
        )
    finally:
        await observer.close()


@pytest.mark.parametrize("second_overlap", [False, True])
async def test_named_reset_then_sparse_root_and_overlapping_broadcast(quota_clock, second_overlap):
    client = _RecordingClient()
    native = AsyncMock()
    observer = CodexRuntimeNotices(client, native, "parent", "server-a")
    reset = {"rateLimitsByLimitId": {"codex": {"primary": {"resetsAt": 120}}}}
    fresh = {"rateLimits": {"limitId": "codex", "primary": {"usedPercent": 9}}}
    broadcast = {"rateLimits": {"limitId": "other", "secondary": {"usedPercent": 41}}}

    async def read(method, params):
        if method == "account/read":
            return _ACCOUNT
        if native.request.await_count == 2:
            return {"result": reset}
        if native.request.await_count == 3 or second_overlap:
            await observer.handle("account/rateLimits/updated", broadcast)
            return {"result": {"ordinaryUsageAllowed": True}}
        return {"result": fresh}

    native.request.side_effect = read
    try:
        await observer.snapshot()
        assert client.posts[-1][1]["data"]["state"] == reset
        root = {"rateLimits": {"limitId": "codex", "primary": {"usedPercent": 96}}}
        await observer.handle("account/rateLimits/updated", root)
        assert client.posts[-1][1]["data"]["state"] == root
        await quota_clock(120)
        await quota_clock(1000)
        assert native.request.await_args_list[1:] == [_READ] * 3
        assert client.posts[-2][1]["data"]["state"] == broadcast
        assert client.posts[-1][1]["data"]["state"] == (broadcast if second_overlap else fresh)
    finally:
        await observer.close()


async def test_quota_does_not_infer_bucket_or_schedule_expired_and_invalid_resets(quota_clock):
    client = _RecordingClient()
    native = AsyncMock()
    root = {"primary": {"usedPercent": 96, "resetsAt": 99}}
    native.request.side_effect = [_ACCOUNT, {"result": {"rateLimits": root}}]
    observer = CodexRuntimeNotices(client, native, "parent", "server-a")
    try:
        await observer.snapshot()
        for invalid in [None, " ", "codex\nother", "x" * 257, 12]:
            await observer.handle(
                "account/rateLimits/updated",
                {
                    "rateLimits": {**root, "limitId": invalid, "secondary": {"resetsAt": True}},
                    "rateLimitsByLimitId": {"codex": {"primary": {"resetsAt": float("inf")}}},
                },
            )
            assert client.posts[-1][1]["data"]["state"] == {"rateLimits": root}
        await quota_clock(1000)
        assert native.request.await_args_list[1:] == [_READ]
    finally:
        await observer.close()


async def test_forwarder_drains_quota_read_before_closing_client(tmp_path, quota_clock):
    native = AsyncMock()
    reads = []

    async def request(method, params):
        if method == "account/read":
            return _ACCOUNT
        if method == "account/rateLimits/read":
            reads.append(params)
            if len(reads) == 2:
                try:
                    await asyncio.Event().wait()
                finally:
                    native.close.assert_not_awaited()
                    reads.append("cancelled")
            return {"result": {"rateLimits": {"primary": {"resetsAt": 110}}}}
        return {"result": {"thread": {"id": "thread"}}}

    async def events():
        yield {"method": "account/rateLimits/updated", "params": {"ordinaryUsageAllowed": True}}
        await quota_clock(110)

    native.request.side_effect = request
    native.iter_events = events
    await fwd.supervise_forwarder(
        base_url="http://test",
        headers={},
        session_id="parent",
        bridge_dir=tmp_path,
        app_server_url=str(tmp_path / "fake.sock"),
        thread_id="thread",
        client=native,
        ap_transport=httpx.MockTransport(lambda request: httpx.Response(200)),
    )
    native.close.assert_awaited_once()
    assert reads == [{}, {}, "cancelled"]


@pytest.mark.asyncio
async def test_completed_codex_message_transports_provider_phase():
    client = _RecordingClient()
    for phase in ("commentary", "final_answer", None):
        assert await fwd._post_agent_message(
            client,
            "child",
            {"turnId": "turn-a"},
            {"type": "agentMessage", "id": f"item-{phase}", "text": "Observed", "phase": phase},
        )
        assert client.posts[-1][1]["data"]["item_data"]["phase"] == phase
