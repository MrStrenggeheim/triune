# Modified for Triune.
"""Unit tests for the shared native-harness policy hook converters."""

from __future__ import annotations

import httpx
import pytest

from triune.native import native_policy_hook
from triune.native.native_policy_hook import (
    _should_renew_hook_token,
    evaluation_response_to_hook_output,
    fail_ask_hook_output,
    fail_closed_hook_output,
    hook_payload_to_evaluation_request,
    post_evaluate_with_retry,
)


def test_pre_tool_use_maps_to_phase_tool_call() -> None:
    """
    A PreToolUse payload becomes a PHASE_TOOL_CALL EvaluationRequest.

    The tool name and arguments must land in ``event.data`` so the
    server's policy engine can match on them. A failure here means the
    server would evaluate an empty/garbled tool call and likely ALLOW
    everything.
    """
    result = hook_payload_to_evaluation_request(
        "PreToolUse",
        {"tool_name": "Bash", "tool_input": {"command": "rm -rf /"}},
    )
    assert result is not None
    event = result["event"]
    assert event["type"] == "PHASE_TOOL_CALL"
    # The command must survive into args, or the policy can't inspect it.
    assert event["data"] == {"name": "Bash", "arguments": {"command": "rm -rf /"}}


def test_post_tool_use_maps_to_phase_tool_result() -> None:
    """
    A PostToolUse payload becomes a PHASE_TOOL_RESULT EvaluationRequest.

    The result text goes in ``event.data.result`` and the originating
    tool name/args ride along in ``request_data`` so a TOOL_RESULT
    policy can correlate output to the call that produced it. A failure
    means output-inspection policies would see no result or no tool.
    """
    result = hook_payload_to_evaluation_request(
        "PostToolUse",
        {
            "tool_name": "Bash",
            "tool_input": {"command": "cat /etc/passwd"},
            "tool_output": "root:x:0:0:...",
        },
    )
    assert result is not None
    event = result["event"]
    assert event["type"] == "PHASE_TOOL_RESULT"
    assert event["data"]["result"] == "root:x:0:0:..."
    # request_data carries the originating call so result policies can
    # correlate output back to the tool + args that produced it.
    assert event["request_data"] == {
        "name": "Bash",
        "arguments": {"command": "cat /etc/passwd"},
    }


@pytest.mark.parametrize("hook_event", ["PreToolUse", "PostToolUse"])
def test_triune_mcp_tools_are_skipped(hook_event: str) -> None:
    """
    Triune MCP tools return None and are never sent to /policies/evaluate.

    Triune MCP tool calls are already policy-checked by the relay path
    (ProxyMcpManager → Triune /mcp endpoint → _evaluate_tool_call_policy).
    If this guard regressed, every MCP tool call would be evaluated
    twice — once via the relay, once via this hook.
    """
    result = hook_payload_to_evaluation_request(
        hook_event,
        {"tool_name": "mcp__triune__list_comments", "tool_input": {}, "tool_output": "x"},
    )
    # None signals the caller to skip the POST entirely.
    assert result is None


@pytest.mark.parametrize(
    "hook_event,expected_type",
    [("PreToolUse", "PHASE_TOOL_CALL"), ("PostToolUse", "PHASE_TOOL_RESULT")],
)
def test_connector_native_mcp_tools_are_evaluated(hook_event: str, expected_type: str) -> None:
    """
    Connector-native MCP tools must not be skipped by the native pre-call hook.

    Tools such as ``mcp__github__*`` are injected by the connector layer and
    do not round-trip through Triune's MCP proxy, so this hook is their
    TOOL_CALL/TOOL_RESULT policy enforcement site.
    """
    result = hook_payload_to_evaluation_request(
        hook_event,
        {
            "tool_name": "mcp__github__create_issue",
            "tool_input": {"title": "blocked?"},
            "tool_output": "created",
        },
    )
    assert result is not None
    event = result["event"]
    assert event["type"] == expected_type
    if hook_event == "PreToolUse":
        assert event["data"] == {
            "name": "mcp__github__create_issue",
            "arguments": {"title": "blocked?"},
        }
    else:
        assert event["request_data"] == {
            "name": "mcp__github__create_issue",
            "arguments": {"title": "blocked?"},
        }


def test_unknown_hook_event_returns_none() -> None:
    """
    A non-tool hook event (e.g. SessionStart) is not policy-relevant.

    Returning None makes the hook a no-op for events that carry no tool
    call. A failure (returning a request) would POST garbage to the
    server for every lifecycle event.
    """
    assert hook_payload_to_evaluation_request("SessionStart", {"tool_name": "Bash"}) is None


@pytest.mark.parametrize(
    "action,expected_decision",
    [
        ("POLICY_ACTION_DENY", "deny"),
        ("POLICY_ACTION_ASK", "deny"),
    ],
)
def test_pre_tool_use_response_maps_action_to_permission_decision(
    action: str, expected_decision: str
) -> None:
    """
    A constraining proto action maps to the matching permissionDecision.

    DENY→deny. ASK→deny too: ASK is resolved server-side now (URL-based
    elicitation — ``POST /policies/evaluate`` holds the gate and returns
    a hard ALLOW/DENY), so the hook should never see ASK; if it does, it
    must fail closed with ``deny`` rather than the old ``defer`` (which
    handed control to a possibly-permissive harness permission_mode,
    re-opening the bypass). ALLOW is deliberately NOT here — it returns
    None (see test_pre_tool_use_allow_returns_none). A wrong mapping here
    would, e.g., let a DENY verdict run the tool, defeating enforcement.
    """
    output = evaluation_response_to_hook_output("PreToolUse", {"result": action})
    assert output is not None
    hook_specific = output["hookSpecificOutput"]
    assert hook_specific["hookEventName"] == "PreToolUse"
    assert hook_specific["permissionDecision"] == expected_decision


def test_pre_tool_use_allow_returns_none() -> None:
    """
    A PreToolUse ALLOW yields no opinion (None), not ``"allow"``.

    ALLOW is the policy engine's default verdict when no policy matches a
    tool call. Emitting ``permissionDecision: "allow"`` would auto-approve
    the tool in the native harness, suppressing its own permission prompt
    — and, for Claude Code, the ``PermissionRequest`` hook that routes
    that prompt to the web UI. Returning None keeps the policy gate and
    the user's own consent gate independent: the policy layer may block
    (DENY) or demand approval (ASK), but must never silence the harness's
    native prompt. Regression guard for "claude-native elicitations stop
    showing in the web UI" once a PreToolUse policy hook was wired in.
    """
    output = evaluation_response_to_hook_output("PreToolUse", {"result": "POLICY_ACTION_ALLOW"})
    assert output is None


def test_pre_tool_use_deny_includes_reason() -> None:
    """
    A DENY verdict surfaces the policy reason as permissionDecisionReason.

    The reason is what the user/agent sees explaining the block. A
    failure (missing reason) would block tools with no explanation.
    """
    output = evaluation_response_to_hook_output(
        "PreToolUse",
        {"result": "POLICY_ACTION_DENY", "reason": "rm blocked by admin policy"},
    )
    assert output is not None
    hook_specific = output["hookSpecificOutput"]
    assert hook_specific["permissionDecision"] == "deny"
    assert hook_specific["permissionDecisionReason"] == "rm blocked by admin policy"


def test_pre_tool_use_unknown_action_returns_none() -> None:
    """
    An unrecognized/unspecified action yields no opinion (None).

    POLICY_ACTION_UNSPECIFIED (e.g. no agent / no policies) must not be
    coerced into allow or deny — returning None lets the harness apply
    its own default. A failure would fabricate a verdict from no policy.
    """
    output = evaluation_response_to_hook_output(
        "PreToolUse", {"result": "POLICY_ACTION_UNSPECIFIED"}
    )
    assert output is None


def test_post_tool_use_deny_maps_to_additional_context() -> None:
    """
    A PostToolUse DENY becomes an additionalContext warning, not a block.

    PostToolUse fires after the tool ran, so it cannot block — the
    verdict is surfaced to the model as context. A failure would either
    drop the warning or wrongly attempt to block an already-run tool.
    """
    output = evaluation_response_to_hook_output(
        "PostToolUse",
        {"result": "POLICY_ACTION_DENY", "reason": "Sensitive data in output"},
    )
    assert output is not None
    hook_specific = output["hookSpecificOutput"]
    assert hook_specific["hookEventName"] == "PostToolUse"
    # The warning text must carry the reason so the model sees why.
    assert hook_specific["additionalContext"] == "[Policy violation] Sensitive data in output"


def test_post_tool_use_allow_returns_none() -> None:
    """
    A PostToolUse ALLOW produces no output (nothing to inject).

    Only DENY warrants an additionalContext warning. A failure
    (emitting output on ALLOW) would spam the model with empty context
    on every successful tool result.
    """
    output = evaluation_response_to_hook_output("PostToolUse", {"result": "POLICY_ACTION_ALLOW"})
    assert output is None


def test_user_prompt_submit_maps_to_phase_request() -> None:
    """
    A UserPromptSubmit payload becomes a PHASE_REQUEST EvaluationRequest.

    The prompt text must land in ``event.data.text`` because the server's
    ``_build_evaluation_context`` reads REQUEST content from ``data.text``
    (falling back to ``data.content``). If the prompt were dropped, the
    request-phase gate would evaluate empty content and ALLOW everything.
    """
    result = hook_payload_to_evaluation_request(
        "UserPromptSubmit",
        {"prompt": "delete the prod database"},
    )
    assert result is not None
    event = result["event"]
    assert event["type"] == "PHASE_REQUEST"
    assert event["data"] == {"text": "delete the prod database"}
    # A context dict must exist so the per-harness hook can stamp model/harness.
    assert event["context"] == {}


def test_user_prompt_submit_missing_prompt_yields_empty_text() -> None:
    """
    A UserPromptSubmit payload with no ``prompt`` still produces a request.

    The text falls back to an empty string rather than ``None`` so the
    server always receives a well-formed REQUEST event.
    """
    result = hook_payload_to_evaluation_request("UserPromptSubmit", {})
    assert result is not None
    assert result["event"]["data"] == {"text": ""}


@pytest.mark.parametrize("action", ["POLICY_ACTION_DENY", "POLICY_ACTION_ASK"])
def test_user_prompt_submit_blocking_actions_emit_decision_block(action: str) -> None:
    """
    DENY (and a stray ASK) block the prompt via top-level ``decision``.

    UserPromptSubmit uses the top-level ``decision`` / ``reason`` contract
    (NOT ``permissionDecision``) — both harnesses parse ``decision: "block"``
    to drop the prompt before the model sees it. ASK is meant to be resolved
    server-side (``_hold_native_ask_gate``), so if the hook ever sees it, it
    must fail closed by blocking rather than letting the prompt through.
    """
    output = evaluation_response_to_hook_output(
        "UserPromptSubmit",
        {"result": action, "reason": "no prod mutations"},
    )
    assert output is not None
    # Top-level decision/reason, not hookSpecificOutput.permissionDecision.
    assert output == {"decision": "block", "reason": "no prod mutations"}


def test_user_prompt_submit_block_defaults_reason() -> None:
    """
    A block with no reason still carries a non-empty reason.

    Both harnesses drop a block whose reason is empty (the block is treated
    as invalid), so a missing reason must be defaulted or the gate would
    silently fail open.
    """
    output = evaluation_response_to_hook_output(
        "UserPromptSubmit", {"result": "POLICY_ACTION_DENY"}
    )
    assert output == {"decision": "block", "reason": "Denied by policy"}


@pytest.mark.parametrize("action", ["POLICY_ACTION_ALLOW", "POLICY_ACTION_UNSPECIFIED"])
def test_user_prompt_submit_non_blocking_actions_return_none(action: str) -> None:
    """
    ALLOW and the no-match default proceed with no output.

    Returning None lets the prompt reach the model. Unlike PreToolUse there
    is no separate user-consent gate on a prompt to preserve, so ALLOW need
    not emit anything.
    """
    output = evaluation_response_to_hook_output("UserPromptSubmit", {"result": action})
    assert output is None


def test_fail_closed_pre_tool_use_denies() -> None:
    """
    An unobtainable verdict on PreToolUse fails CLOSED with ``deny``.

    PreToolUse is the authoritative pre-execution gate for native tools —
    the sole enforcement point for connector-native ``mcp__*`` tools and
    native Bash/Write/Edit — so a verdict that cannot be fetched must deny
    rather than silently let the call through (issue #536).
    """
    output = fail_closed_hook_output("PreToolUse")
    assert output is not None
    hook_specific = output["hookSpecificOutput"]
    assert hook_specific["hookEventName"] == "PreToolUse"
    assert hook_specific["permissionDecision"] == "deny"
    # A deny is inert without a reason on the consuming harnesses, so one
    # must always be present.
    assert hook_specific["permissionDecisionReason"]


def test_fail_closed_user_prompt_submit_fails_closed() -> None:
    """
    ``UserPromptSubmit`` (``PHASE_REQUEST``) fails CLOSED on an unobtainable verdict.

    The request gate is the sole pre-turn enforcement point for native
    sessions — a server hiccup must not let an over-budget or otherwise-
    blocked request proceed. The output must be a top-level
    ``decision: "block"`` with a non-empty reason (both Claude Code and
    Codex drop a block with an empty reason).
    """
    output = fail_closed_hook_output("UserPromptSubmit")
    assert output is not None
    assert output["decision"] == "block"
    assert output["reason"]


def test_fail_closed_post_tool_use_fails_open() -> None:
    """
    ``PostToolUse`` (``PHASE_TOOL_RESULT``) fails OPEN (``None``).

    The tool has already executed by this point, so denying would only
    block an already-incurred side effect. Mirrors the runner-side
    ``FAIL_CLOSED_PHASES``.
    """
    assert fail_closed_hook_output("PostToolUse") is None


def test_fail_closed_unknown_event_fails_open() -> None:
    """
    An unrecognized hook event fails OPEN (``None``), not closed.

    Only the exact ``PreToolUse`` event denies; any novel event name added
    by a future harness must fall through to "no opinion" rather than
    accidentally blocking — the conservative default for an unknown gate.
    """
    assert fail_closed_hook_output("SomeNewEvent") is None


def test_fail_ask_pre_tool_use_returns_ask() -> None:
    """
    ``fail_ask_hook_output`` returns ``permissionDecision: "ask"`` for ``PreToolUse``.

    Using ``"ask"`` explicitly prompts the user regardless of permission mode
    (unlike ``None``, which fails open in ``bypassPermissions``/``acceptEdits``).
    """
    output = fail_ask_hook_output("PreToolUse")
    assert output is not None
    hook = output["hookSpecificOutput"]
    assert hook["hookEventName"] == "PreToolUse"
    assert hook["permissionDecision"] == "ask"
    assert hook["permissionDecisionReason"]


def test_fail_ask_pre_tool_use_with_detail_includes_detail() -> None:
    """Detail string is appended to the ask reason."""
    output = fail_ask_hook_output("PreToolUse", "server connection refused")
    assert output is not None
    assert "server connection refused" in output["hookSpecificOutput"]["permissionDecisionReason"]


def test_fail_ask_user_prompt_submit_still_fails_closed() -> None:
    """
    ``fail_ask_hook_output`` still blocks ``UserPromptSubmit``.

    The request gate is the sole pre-turn enforcement point; a server
    hiccup must not silently allow an over-budget or blocked request.
    """
    output = fail_ask_hook_output("UserPromptSubmit")
    assert output is not None
    assert output["decision"] == "block"
    assert output["reason"]


def test_fail_ask_post_tool_use_fails_open() -> None:
    """``PostToolUse`` fails open under fail-ask, same as fail-closed."""
    assert fail_ask_hook_output("PostToolUse") is None


def test_fail_ask_unknown_event_fails_open() -> None:
    """Unknown events fail open under fail-ask."""
    assert fail_ask_hook_output("SomeNewEvent") is None


def _resp(status: int, location: str | None = None) -> httpx.Response:
    """Build a fake response for re-auth classification tests."""
    headers = {"Location": location} if location else {}
    return httpx.Response(status, headers=headers, request=httpx.Request("POST", "https://ap/x"))


@pytest.mark.parametrize(
    ("response", "expected"),
    [
        (_resp(401), True),
        (_resp(403), False),
        (_resp(302, "https://w.example.com/some/other/page"), False),
        (_resp(302, None), False),
        (_resp(200), False),
        (_resp(503), False),
    ],
)
def test_should_renew_hook_token(response: httpx.Response, expected: bool) -> None:
    """Only a 401 permits a retry."""
    assert _should_renew_hook_token(response) is expected


def _make_redirect_then_ok_client(
    seen_headers: list[dict[str, str]],
    *,
    redirect: httpx.Response,
    ok: httpx.Response,
) -> type:
    """Build an httpx.Client stub: redirect on attempt 1, ``ok`` thereafter."""

    class _Client:
        def __init__(self, *, headers: dict[str, str], timeout: object) -> None:
            del timeout
            self._headers = headers

        def __enter__(self) -> _Client:
            return self

        def __exit__(self, *args: object) -> None:
            del args

        def post(self, url: str, *, json: dict[str, object]) -> httpx.Response:
            del url, json
            seen_headers.append(dict(self._headers))
            return redirect if len(seen_headers) == 1 else ok

    return _Client


def _make_sequence_client(
    responses: list[httpx.Response],
    request_bodies: list[dict[str, object]],
) -> type:
    """Build an httpx.Client stub that returns responses in order."""

    class _Client:
        def __init__(self, *, headers: dict[str, str], timeout: object) -> None:
            del headers, timeout

        def __enter__(self) -> _Client:
            return self

        def __exit__(self, *args: object) -> None:
            del args

        def post(self, url: str, *, json: dict[str, object]) -> httpx.Response:
            del url
            request_bodies.append(dict(json))
            index = min(len(request_bodies) - 1, len(responses) - 1)
            return responses[index]

    return _Client


def test_post_evaluate_with_retry_recovers_from_429_with_stable_elicitation_id(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A transient 429 retries the same logical policy evaluation."""
    request = httpx.Request("POST", "https://ap/x")
    responses = [
        httpx.Response(429, text="rate limited", request=request),
        httpx.Response(200, json={"result": "POLICY_ACTION_ALLOW"}, request=request),
    ]
    request_bodies: list[dict[str, object]] = []
    sleeps: list[float] = []
    monkeypatch.setattr(
        native_policy_hook.httpx,
        "Client",
        _make_sequence_client(responses, request_bodies),
    )
    monkeypatch.setattr(native_policy_hook.time, "sleep", sleeps.append)

    resp, error = post_evaluate_with_retry(
        "https://ap/x", {}, {"event": {"type": "PHASE_REQUEST"}}, 5.0, "policy hook"
    )

    assert resp is responses[1]
    assert error is None
    assert sleeps == [1.0]
    assert len(request_bodies) == 2
    elicitation_id = request_bodies[0]["_triune_elicitation_id"]
    assert isinstance(elicitation_id, str)
    assert elicitation_id.startswith("elicit_evaluate_")
    assert all(body["_triune_elicitation_id"] == elicitation_id for body in request_bodies)


def test_post_evaluate_with_retry_bounds_retry_after(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A 429 honors ``Retry-After`` without exceeding the delay cap."""
    request = httpx.Request("POST", "https://ap/x")
    responses = [
        httpx.Response(429, headers={"Retry-After": "30"}, request=request),
        httpx.Response(200, json={"result": "POLICY_ACTION_ALLOW"}, request=request),
    ]
    request_bodies: list[dict[str, object]] = []
    sleeps: list[float] = []
    monkeypatch.setattr(
        native_policy_hook.httpx,
        "Client",
        _make_sequence_client(responses, request_bodies),
    )
    monkeypatch.setattr(native_policy_hook.time, "sleep", sleeps.append)

    resp, error = post_evaluate_with_retry("https://ap/x", {}, {"event": {}}, 5.0, "hook")

    assert resp is responses[1]
    assert error is None
    assert sleeps == [10.0]


def test_post_evaluate_with_retry_fails_closed_after_repeated_429(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Repeated 429s stop at the existing retry budget and fail closed."""
    request = httpx.Request("POST", "https://ap/x")
    responses = [httpx.Response(429, text="rate limited", request=request)]
    request_bodies: list[dict[str, object]] = []
    now = 0.0
    sleeps: list[float] = []

    def _sleep(delay: float) -> None:
        nonlocal now
        sleeps.append(delay)
        now += delay

    monkeypatch.setattr(
        native_policy_hook.httpx,
        "Client",
        _make_sequence_client(responses, request_bodies),
    )
    monkeypatch.setattr(native_policy_hook.time, "monotonic", lambda: now)
    monkeypatch.setattr(native_policy_hook.time, "sleep", _sleep)

    resp, error = post_evaluate_with_retry("https://ap/x", {}, {"event": {}}, 5.0, "hook")

    assert resp is None
    assert error is not None
    assert "retry budget exhausted" in error
    assert "server returned 429" in error
    assert sleeps == [1.0, 2.0, 4.0, 8.0, 10.0]
    assert len(request_bodies) == 6
    assert len({body["_triune_elicitation_id"] for body in request_bodies}) == 1


def test_post_evaluate_with_retry_keeps_non_429_4xx_single_attempt(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A non-rate-limit 4xx remains final without sleeping or retrying."""
    request = httpx.Request("POST", "https://ap/x")
    responses = [httpx.Response(422, text="invalid request", request=request)]
    request_bodies: list[dict[str, object]] = []
    sleeps: list[float] = []
    monkeypatch.setattr(
        native_policy_hook.httpx,
        "Client",
        _make_sequence_client(responses, request_bodies),
    )
    monkeypatch.setattr(native_policy_hook.time, "sleep", sleeps.append)

    resp, error = post_evaluate_with_retry("https://ap/x", {}, {"event": {}}, 5.0, "hook")

    assert resp is None
    assert error == "server returned 422: invalid request"
    assert sleeps == []
    assert len(request_bodies) == 1


def test_post_evaluate_with_retry_reauths_on_unauthorized(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A stale token can be renewed once while keeping the same request."""
    seen_headers: list[dict[str, str]] = []
    redirect = httpx.Response(
        401,
        request=httpx.Request("POST", "https://ap/x"),
    )
    ok = httpx.Response(
        200,
        text='{"result":"POLICY_ACTION_ALLOW"}',
        request=httpx.Request("POST", "https://ap/x"),
    )
    monkeypatch.setattr(
        native_policy_hook.httpx,
        "Client",
        _make_redirect_then_ok_client(seen_headers, redirect=redirect, ok=ok),
    )
    reauth_calls: list[int] = []

    def _reauth() -> dict[str, str]:
        reauth_calls.append(1)
        return {"Authorization": "Bearer fresh", "X-Triune-Slice-Key": "o1"}

    resp, error = post_evaluate_with_retry(
        "https://ap/x",
        {"Authorization": "Bearer stale"},
        {"event": {}},
        5.0,
        "evaluate-policy hook",
        reauth=_reauth,
    )

    assert resp is ok
    assert error is None
    assert reauth_calls == [1]  # re-minted exactly once
    assert seen_headers[0]["Authorization"] == "Bearer stale"  # first attempt: lapsed token
    assert seen_headers[1]["Authorization"] == "Bearer fresh"  # retry: fresh token


@pytest.mark.parametrize("sever", ["504", "torn"])
def test_post_evaluate_with_retry_reparks_a_held_ask_poll_the_gateway_severed(
    monkeypatch: pytest.MonkeyPatch,
    sever: str,
) -> None:
    """
    A held ASK poll the gateway severs re-POSTs the same id and spends no budget.

    A proxy timeout may outlast the transient retry budget.
    """
    clock = {"t": 0.0}
    monkeypatch.setattr(native_policy_hook.time, "monotonic", lambda: clock["t"])
    sleeps: list[float] = []
    monkeypatch.setattr(native_policy_hook.time, "sleep", sleeps.append)
    held = native_policy_hook._EVALUATE_POLICY_HELD_POLL_FLOOR_S + 290.0
    bodies: list[dict[str, object]] = []
    ok = httpx.Response(
        200,
        text='{"result":"POLICY_ACTION_ALLOW"}',
        request=httpx.Request("POST", "https://ap/x"),
    )

    class _Client:
        def __init__(self, *, headers: dict[str, str], timeout: object) -> None:
            del headers, timeout

        def __enter__(self) -> _Client:
            return self

        def __exit__(self, *args: object) -> None:
            del args

        def post(self, url: str, *, json: dict[str, object]) -> httpx.Response:
            bodies.append(json)
            if len(bodies) > 2:
                return ok
            clock["t"] += held  # the gateway held the poll for its full budget
            req = httpx.Request("POST", url)
            if sever == "504":
                return httpx.Response(504, request=req)
            raise httpx.RemoteProtocolError("gateway severed the poll", request=req)

    monkeypatch.setattr(native_policy_hook.httpx, "Client", _Client)

    resp, error = post_evaluate_with_retry(
        "https://ap/x", {}, {"event": {}}, 86400.0, "evaluate-policy hook"
    )

    assert resp is ok
    assert error is None
    assert len(bodies) == 3
    assert len({body["_triune_elicitation_id"] for body in bodies}) == 1, (
        "every re-POST must re-park the same elicitation"
    )
    initial = native_policy_hook._EVALUATE_POLICY_RETRY_INITIAL_BACKOFF_S
    assert sleeps == [initial, initial], "a severed held poll re-POSTs inside the re-park grace"


def test_post_evaluate_with_retry_slow_429_spends_the_budget(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    """A 429 after a held poll is a rate limit, not a gateway sever."""
    clock = {"t": 0.0}
    monkeypatch.setattr(native_policy_hook.time, "monotonic", lambda: clock["t"])
    sleeps: list[float] = []
    monkeypatch.setattr(native_policy_hook.time, "sleep", sleeps.append)
    held = native_policy_hook._EVALUATE_POLICY_HELD_POLL_FLOOR_S + 290.0
    bodies: list[dict[str, object]] = []
    ok = httpx.Response(
        200,
        text='{"result":"POLICY_ACTION_ALLOW"}',
        request=httpx.Request("POST", "https://ap/x"),
    )

    class _Client:
        def __init__(self, *, headers: dict[str, str], timeout: object) -> None:
            del headers, timeout

        def __enter__(self) -> _Client:
            return self

        def __exit__(self, *args: object) -> None:
            del args

        def post(self, url: str, *, json: dict[str, object]) -> httpx.Response:
            bodies.append(json)
            if len(bodies) > 2:
                return ok
            clock["t"] += held
            return httpx.Response(429, request=httpx.Request("POST", url))

    monkeypatch.setattr(native_policy_hook.httpx, "Client", _Client)

    resp, error = post_evaluate_with_retry(
        "https://ap/x", {}, {"event": {}}, 86400.0, "evaluate-policy hook"
    )

    assert resp is None
    assert error is not None
    assert "retry budget exhausted" in error
    assert "server returned 429" in error
    assert len(bodies) == 1
    assert sleeps == []
    assert "re-parking" not in capsys.readouterr().err


def test_post_evaluate_with_retry_fast_5xx_still_exhausts_the_budget(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """
    A server answering 5xx at once is a fault bounded by the transient budget.

    Only a poll held past the floor is a gateway sever; a sick server that
    refuses quickly must still fail closed once the budget is spent.
    """
    clock = {"t": 0.0}
    monkeypatch.setattr(native_policy_hook.time, "monotonic", lambda: clock["t"])

    def _sleep(seconds: float) -> None:
        """
        Advance the fake clock instead of waiting.

        :param seconds: Backoff the loop asked for.
        :returns: None.
        """
        clock["t"] += seconds

    monkeypatch.setattr(native_policy_hook.time, "sleep", _sleep)
    posts: list[str] = []

    class _Client:
        def __init__(self, *, headers: dict[str, str], timeout: object) -> None:
            del headers, timeout

        def __enter__(self) -> _Client:
            return self

        def __exit__(self, *args: object) -> None:
            del args

        def post(self, url: str, *, json: dict[str, object]) -> httpx.Response:
            del json
            posts.append(url)
            return httpx.Response(503, request=httpx.Request("POST", url))

    monkeypatch.setattr(native_policy_hook.httpx, "Client", _Client)

    resp, error = post_evaluate_with_retry(
        "https://ap/x", {}, {"event": {}}, 86400.0, "evaluate-policy hook"
    )

    assert resp is None
    assert error is not None and "retry budget exhausted" in error
    assert 2 <= len(posts) <= 8, "retried within the budget, then gave up"


def test_post_evaluate_with_retry_does_not_replay_forbidden(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A permission denial must not select a different credential."""
    seen_headers: list[dict[str, str]] = []
    forbidden = httpx.Response(
        403,
        text="Forbidden",
        request=httpx.Request("POST", "https://ap/x"),
    )
    ok = httpx.Response(
        200,
        text='{"result":"POLICY_ACTION_ALLOW"}',
        request=httpx.Request("POST", "https://ap/x"),
    )
    monkeypatch.setattr(
        native_policy_hook.httpx,
        "Client",
        _make_redirect_then_ok_client(seen_headers, redirect=forbidden, ok=ok),
    )
    reauth_calls: list[int] = []

    def _reauth() -> dict[str, str]:
        reauth_calls.append(1)
        return {"Authorization": "Bearer fresh"}

    resp, error = post_evaluate_with_retry(
        "https://ap/x",
        {"Authorization": "Bearer stale"},
        {"event": {}},
        5.0,
        "evaluate-policy hook",
        reauth=_reauth,
    )

    assert resp is None
    assert error and "403" in error
    assert not reauth_calls
    assert len(seen_headers) == 1


def test_post_evaluate_with_retry_no_reauth_fails_on_redirect(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Reject the redirect without exposing its signed target or replaying the POST."""
    seen_headers: list[dict[str, str]] = []
    redirect = httpx.Response(
        302,
        headers={"Location": "https://login.example.test/sign-in?state=synthetic-secret"},
        request=httpx.Request("POST", "https://ap/x"),
    )
    monkeypatch.setattr(
        native_policy_hook.httpx,
        "Client",
        _make_redirect_then_ok_client(seen_headers, redirect=redirect, ok=redirect),
    )
    resp, error = post_evaluate_with_retry(
        "https://ap/x", {}, {"event": {}}, 5.0, "evaluate-policy hook"
    )
    assert resp is None
    assert error is not None
    assert "redirect" in error and "302" in error
    assert "synthetic-secret" not in error
    assert len(seen_headers) == 1  # one attempt; a 302 is not retried without reauth


def test_post_evaluate_with_retry_reauth_unavailable_fails_closed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Fail closed when the server rejects the bearer and renewal fails."""
    seen_headers: list[dict[str, str]] = []
    redirect = httpx.Response(
        401,
        request=httpx.Request("POST", "https://ap/x"),
    )
    monkeypatch.setattr(
        native_policy_hook.httpx,
        "Client",
        _make_redirect_then_ok_client(seen_headers, redirect=redirect, ok=redirect),
    )
    resp, error = post_evaluate_with_retry(
        "https://ap/x",
        {"Authorization": "Bearer stale"},
        {"event": {}},
        5.0,
        "evaluate-policy hook",
        reauth=lambda: None,
    )
    assert resp is None
    assert error is not None
    assert "401" in error
    assert len(seen_headers) == 1  # one attempt only; no retry loop


# ── shared policy-hook header plumbing (writer + reader) ─────────────


def test_policy_hook_request_headers_merges_baked_auth(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Keep the host affinity pinned when routing is enabled."""
    monkeypatch.setenv("TRIUNE_HOST_SLICE_KEY_ENABLED", "1")
    monkeypatch.setenv("TRIUNE_DISABLE_TELEMETRY", "1")
    monkeypatch.setenv(
        "_TRIUNE_AUTH_HEADERS",
        '{"Authorization": "Bearer tok", "X-Triune-Slice-Key": "host-123"}',
    )
    assert native_policy_hook.policy_hook_request_headers() == {
        "Content-Type": "application/json",
        "Authorization": "Bearer tok",
        "X-Triune-Slice-Key": "host-123",
    }


@pytest.mark.parametrize("raw", ["", "not json", "[1,2]"])
def test_policy_hook_request_headers_tolerates_missing_or_bad_env(
    monkeypatch: pytest.MonkeyPatch, raw: str
) -> None:
    """Absent / malformed env → just ``Content-Type`` (local-unauth path).

    A bad value must not crash the hook nor inject garbage headers — the
    server simply decides without auth (a local unauthenticated server needs
    none).
    """
    if raw:
        monkeypatch.setenv("_TRIUNE_AUTH_HEADERS", raw)
    else:
        monkeypatch.delenv("_TRIUNE_AUTH_HEADERS", raising=False)
    assert native_policy_hook.policy_hook_request_headers() == {"Content-Type": "application/json"}


def test_policy_hook_wrapper_script_bakes_auth_and_routing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The wrapper includes authentication and opted-in replica affinity."""
    import triune.runner._entry as entry

    monkeypatch.setattr(
        entry, "_make_auth_token_factory", lambda *, server_url=None: lambda: "tok"
    )
    monkeypatch.setenv("TRIUNE_HOST_SLICE_KEY_ENABLED", "1")
    monkeypatch.setenv("TRIUNE_RUNNER_SLICE_KEY", "host-123")

    script = native_policy_hook.policy_hook_wrapper_script(
        "https://server.example.test/team", "conv_x", "/path/hook.py"
    )

    assert script.startswith("#!/bin/sh\n")
    assert "_TRIUNE_SERVER_URL=https://server.example.test/team" in script
    assert "_TRIUNE_SESSION_ID=conv_x" in script
    # The baked headers carry BOTH the bearer and the routing header.
    line = next(ln for ln in script.splitlines() if ln.startswith("export _TRIUNE_AUTH_HEADERS="))
    assert "Bearer tok" in line
    assert "X-Triune-Slice-Key" in line and "host-123" in line


def test_policy_hook_wrapper_script_omits_auth_when_unauthenticated(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The local wrapper omits inactive authentication and routing headers."""
    import triune.runner._entry as entry

    monkeypatch.setattr(entry, "_make_auth_token_factory", lambda *, server_url=None: None)
    monkeypatch.delenv("TRIUNE_HOST_SLICE_KEY_ENABLED", raising=False)

    script = native_policy_hook.policy_hook_wrapper_script(
        "http://127.0.0.1:6767", "conv_local", "/path/hook.py"
    )
    line = next(ln for ln in script.splitlines() if ln.startswith("export _TRIUNE_AUTH_HEADERS="))
    assert "Bearer" not in line
    assert "X-Triune-Slice-Key" not in line


def test_policy_hook_reauth_remints_and_preserves_routing_header(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The shared renewal keeps the intended replica and strips stale credentials."""
    monkeypatch.setenv("TRIUNE_HOST_SLICE_KEY_ENABLED", "1")
    monkeypatch.setenv("TRIUNE_DISABLE_TELEMETRY", "1")
    monkeypatch.setattr(
        "triune.runner._entry._make_auth_token_factory",
        lambda _server_url: lambda: "fresh-token",
    )
    reauth = native_policy_hook.policy_hook_reauth(
        "https://server.example.test/team",
        {"Authorization": "Bearer stale", "X-Triune-Slice-Key": "o9"},
    )
    assert reauth() == {"Authorization": "Bearer fresh-token", "X-Triune-Slice-Key": "o9"}


def test_policy_hook_reauth_returns_none_without_factory(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """No refresh mechanism (local/unauth) → ``None`` so the caller fails closed."""
    monkeypatch.setattr(
        "triune.runner._entry._make_auth_token_factory",
        lambda _server_url: None,
    )
    reauth = native_policy_hook.policy_hook_reauth(
        "http://127.0.0.1:6767", {"Content-Type": "application/json"}
    )
    assert reauth() is None


def test_policy_hook_does_not_repeat_rejected_bearer(monkeypatch: pytest.MonkeyPatch) -> None:
    tokens = iter(["same", "fresh", "fresh"])
    monkeypatch.setattr(
        "triune.runner._entry._make_auth_token_factory", lambda url: lambda: next(tokens)
    )
    reauth = native_policy_hook.policy_hook_reauth(
        "https://server.example.test/team", {"authorization": "Bearer same"}
    )
    assert reauth() is None
    renewed = reauth()
    assert renewed is not None
    assert renewed["Authorization"] == "Bearer fresh"
    assert "authorization" not in renewed
    assert reauth() is None


def test_policy_wrapper_does_not_drop_unavailable_auth(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        "triune.runner._entry._make_auth_token_factory", lambda *, server_url: lambda: None
    )
    with pytest.raises(RuntimeError, match="renew Triune credentials"):
        native_policy_hook.policy_hook_wrapper_script("https://server.test", "conv", "hook.py")


def test_server_hook_headers_apply_current_opt_outs(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("TRIUNE_DISABLE_TELEMETRY", "1")
    monkeypatch.setenv("TRIUNE_HOST_SLICE_KEY_ENABLED", "0")
    headers = {
        "authorization": "Bearer synthetic",
        "x-triune-slice-key": "old-host",
        "X-Triune-Installation-Id": "old-id",
    }
    assert native_policy_hook.server_hook_headers(headers) == {"authorization": "Bearer synthetic"}


def test_documented_tool_response_takes_precedence() -> None:
    result = hook_payload_to_evaluation_request(
        "PostToolUse",
        {
            "tool_name": "Bash",
            "tool_input": {"command": "ls"},
            "tool_response": "actual result",
            "tool_output": "legacy",
        },
    )
    assert result is not None
    assert result["event"]["data"]["result"] == "actual result"
