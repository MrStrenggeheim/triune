"""Shared conversion between native-harness hooks and Triune policy events.

Both Claude Code and Codex expose a command-hook system whose
``PreToolUse`` / ``PostToolUse`` payloads use the same field names
(``hook_event_name``, ``tool_name``, ``tool_input``, ``tool_response``)
and whose ``UserPromptSubmit`` payload carries the user prompt under
``prompt``. This module owns the harness-neutral translation between
that hook shape and the server's proto-compatible ``EvaluationRequest``
/ ``EvaluationResponse`` schema served by
``POST /v1/sessions/{id}/policies/evaluate``, so the per-harness hook
entrypoints (:mod:`triune.harnesses.claude_native.hook`,
:mod:`triune.harnesses.codex_native.hook`) share one implementation.

The output contract differs by hook event: ``PreToolUse`` enforces via
``hookSpecificOutput.permissionDecision``, while ``UserPromptSubmit``
enforces via the top-level ``decision`` / ``reason`` fields (both
harnesses parse ``decision: "block"`` to drop the prompt before the
model sees it).
"""

# Modified for Triune.

from __future__ import annotations

import json
import os
import secrets
import shlex
import sys
import time
from collections.abc import Callable, Mapping
from typing import NotRequired, TypedDict

import httpx

from triune.util.http_retry import bounded_retry_after_seconds

# How long to keep retrying transient 429 / 5xx / connect errors on the
# policy evaluate POST before failing closed. Keeps the pre-execution
# gate from blocking long on a sick server while still absorbing brief
# hosted-deployment failures. A gateway-severed held poll resets
# it — see :func:`post_evaluate_with_retry`.
_EVALUATE_POLICY_RETRY_BUDGET_S = 30.0
_EVALUATE_POLICY_RETRY_INITIAL_BACKOFF_S = 1.0
_EVALUATE_POLICY_RETRY_MAX_BACKOFF_S = 10.0
_EVALUATE_POLICY_MAX_RETRY_AFTER_S = 10.0
# Fast connect budget so an unreachable server fails into the retry
# loop quickly rather than blocking on the day-long read timeout.
_EVALUATE_POLICY_CONNECT_TIMEOUT_S = 5.0
# A severed long poll reuses the same approval ID without spending the
# transient error budget.
_EVALUATE_POLICY_HELD_POLL_FLOOR_S = 10.0
# Transport errors that mean an established connection was torn down
# mid-poll. A timeout is deliberately absent: a ReadTimeout fires only
# after the server held the poll for the whole read budget.
_HELD_POLL_SEVER_ERRORS = (httpx.RemoteProtocolError, httpx.ReadError)

# Hook event names that gate tool execution and therefore carry policy
# meaning. ``PreToolUse`` fires before the tool runs (can block);
# ``PostToolUse`` fires after (observational — can only warn).
_PRE_TOOL_USE = "PreToolUse"
_POST_TOOL_USE = "PostToolUse"
# ``UserPromptSubmit`` fires when a new user prompt reaches the harness —
# for native sessions this is the request-phase gate (the server-level
# ``_evaluate_input_policy`` is bypassed for native message events, so
# this hook is the sole REQUEST gate and covers both web-UI-injected and
# direct-terminal prompts). It can block the prompt before the model runs.
_USER_PROMPT_SUBMIT = "UserPromptSubmit"

# Reason surfaced when a tool call is denied because its policy verdict
# could not be obtained (server unreachable / non-2xx / empty or malformed
# body). Mirrors the runner-side fail-closed default in
# ``triune.runner.policy_proxy._evaluate_policy_via_triune``.
_EVAL_UNAVAILABLE_REASON = (
    "Triune policy evaluation unavailable (could not reach or authenticate to the "
    "Triune server); failing closed for this tool call."
)
_EVAL_UNAVAILABLE_REQUEST_REASON = (
    "Triune policy evaluation unavailable (could not reach or authenticate to the "
    "Triune server); failing closed for this request."
)


# Env var carrying the one-shot auth and replica routing headers from the
# executor (which writes the hook wrapper) to the hook subprocess. The hook
# is import-free of the runner, so the headers are passed in rather than
# resolved in-process — the same reason ``ap_auth_headers`` is baked for the
# claude/codex/kimi hooks.
_AUTH_HEADERS_ENV = "_TRIUNE_AUTH_HEADERS"

# Relay env vars for harnesses that deliver auth via env (hermes, cursor).
_RELAY_URL_ENV = "_TRIUNE_RELAY_URL"
_RELAY_TOKEN_ENV = "_TRIUNE_RELAY_TOKEN"

_TOOL_RELAY_FILE = "tool_relay.json"


class _EvaluationEvent(TypedDict):
    type: str
    target: str
    data: dict[str, object]
    context: dict[str, object]
    request_data: NotRequired[dict[str, object]]


class PolicyHookEvaluationRequest(TypedDict):
    event: _EvaluationEvent


def read_relay_policy_config(
    bridge_dir: os.PathLike[str],
) -> tuple[str, str, str] | None:
    """Return ``(relay_url, relay_token, session_id)`` from ``tool_relay.json``.

    Returns ``None`` when the relay file is absent or incomplete so callers
    can fall back to the direct-server path.
    """
    from pathlib import Path

    path = Path(bridge_dir) / _TOOL_RELAY_FILE
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    url = data.get("url")
    token = data.get("token")
    sid = data.get("session_id")
    if not isinstance(url, str) or not isinstance(token, str) or not isinstance(sid, str):
        return None
    return url, token, sid


def relay_policy_evaluate_url(relay_url: str) -> str:
    """Return the relay's ``/policies/evaluate`` endpoint URL."""
    return f"{relay_url.rstrip('/')}/policies/evaluate"


def policy_hook_request_headers() -> dict[str, str]:
    """Build the headers for a policy-hook subprocess's POST to the server.

    Merge the wrapper's bearer with the current replica and telemetry settings.

    :returns: Request headers for ``post_evaluate_with_retry``.
    """
    headers = {"Content-Type": "application/json"}
    raw = os.environ.get(_AUTH_HEADERS_ENV, "")
    if raw:
        try:
            extra = json.loads(raw)
        except (json.JSONDecodeError, ValueError):
            extra = None
        if isinstance(extra, dict):
            headers.update({str(k): str(v) for k, v in extra.items()})
    return server_hook_headers(headers)


def server_hook_headers(headers: Mapping[str, str]) -> dict[str, str]:
    """Apply current telemetry and affinity settings to a bridge snapshot."""
    from triune.cli_auth import TRIUNE_SLICE_KEY_HEADER, server_request_headers
    from triune.telemetry.request_headers import INSTALLATION_ID_HEADER

    result = {}
    host_id = None
    for name, value in headers.items():
        if name.lower() == TRIUNE_SLICE_KEY_HEADER.lower():
            host_id = value
        elif name.lower() != INSTALLATION_ID_HEADER.lower():
            result[name] = value
    result.update(server_request_headers(host_id=host_id))
    return result


def policy_hook_wrapper_script(server_url: str, session_id: str, hook_script_path: str) -> str:
    """Build the ``/bin/sh`` wrapper a native policy hook is launched as.

    Snapshot the server bearer and optional routing headers. The wrapper
    contains credentials and must be owner-only (mode 0700).

    :param server_url: Triune server base URL the hook posts to.
    :param session_id: Session / conversation id for policy evaluation.
    :param hook_script_path: Absolute path to the hook's Python entrypoint.
    :returns: Shell-script text for the wrapper (write it ``0o700``).
    """
    from triune.cli_auth import server_request_headers
    from triune.runner._entry import _call_factory_with_declined, _make_auth_token_factory
    from triune.util.server_url import ServerUrl

    server_url = ServerUrl(api_base=server_url).api_base
    factory = _make_auth_token_factory(server_url=server_url)
    token = None
    if factory is not None:
        token, declined = _call_factory_with_declined(factory)
        if not token and not declined:
            raise RuntimeError("Could not renew Triune credentials for the policy hook.")
    auth_headers = server_request_headers(bearer_token=token)
    return (
        "#!/bin/sh\n"
        f"export _TRIUNE_SERVER_URL={shlex.quote(server_url)}\n"
        f"export _TRIUNE_SESSION_ID={shlex.quote(session_id)}\n"
        f"export {_AUTH_HEADERS_ENV}={shlex.quote(json.dumps(auth_headers))}\n"
        f"exec {shlex.quote(sys.executable)} {shlex.quote(hook_script_path)}\n"
    )


class PolicyHookReauth:
    """Callable that re-mints the Triune bearer for a policy hook subprocess.

    On a 401, renew once through the runner's URL-scoped token factory
    and preserve the original request's routing headers.

    The ``failure_reason`` attribute is set to a short diagnostic string when
    the re-mint fails so callers can surface it in the fail-closed message shown
    to the user — stderr from hook subprocesses is discarded by the harness, so
    this is the only channel that reaches the UI.
    """

    failure_reason: str | None

    def __init__(self, server_url: str, headers: dict[str, str]) -> None:
        self._server_url = server_url
        self._headers = headers
        self.failure_reason = None

    def __call__(self) -> dict[str, str] | None:
        # Lazy import: paid only on the rare re-auth path, off the hot path.
        try:
            from triune.runner._entry import _make_auth_token_factory
        except Exception as exc:  # noqa: BLE001 — best-effort; fail closed if unavailable
            self.failure_reason = f"auth factory unavailable: {exc}"
            return None
        try:
            factory = _make_auth_token_factory(self._server_url)
            if factory is None:
                self.failure_reason = "no credential resolved for this Triune server"
                return None
            token = factory()
        except Exception as exc:  # noqa: BLE001 — transient mint failure; fail closed
            self.failure_reason = f"token mint failed: {type(exc).__name__}"
            return None
        if not token:
            self.failure_reason = "auth factory returned empty token"
            return None
        headers = server_hook_headers(self._headers)
        for key in list(headers):
            if key.lower() == "authorization":
                if headers[key] == f"Bearer {token}":
                    self.failure_reason = "server rejected the current credential"
                    return None
                del headers[key]
        self.failure_reason = None
        self._headers = {**headers, "Authorization": f"Bearer {token}"}
        return self._headers


def policy_hook_reauth(server_url: str, headers: dict[str, str]) -> PolicyHookReauth:
    """Build a :class:`PolicyHookReauth` callable for *server_url*.

    :param server_url: Triune server base URL the hook POSTs to.
    :param headers: Current (lapsed) headers; the fresh bearer is merged over
        a copy so routing headers survive.
    :returns: A :class:`PolicyHookReauth` instance. Call it to attempt a
        re-mint; check ``.failure_reason`` afterwards when it returns ``None``.
    """
    return PolicyHookReauth(server_url, headers)


def _should_renew_hook_token(response: httpx.Response) -> bool:
    """Only an explicit authentication challenge warrants replaying a hook."""
    return response.status_code == 401


def hook_payload_to_evaluation_request(
    hook_event: str,
    payload: dict[str, object],
) -> PolicyHookEvaluationRequest | None:
    """
    Convert a native-harness tool-hook payload into a proto ``EvaluationRequest``.

    Maps ``PreToolUse`` to a ``PHASE_TOOL_CALL`` event, ``PostToolUse``
    to a ``PHASE_TOOL_RESULT`` event, and ``UserPromptSubmit`` to a
    ``PHASE_REQUEST`` event (the prompt text from the payload's
    ``prompt`` field becomes the request content). Triune MCP tools
    (``mcp__triune__*``) are skipped because they are already
    policy-checked by the relay path (``ProxyMcpManager`` → Triune
    ``/mcp`` endpoint → ``_evaluate_tool_call_policy``); evaluating
    them here would double-count. Connector-native MCP tools
    (for example ``mcp__github__*``) still need this pre-call gate.

    :param hook_event: Hook event name from the payload's
        ``hook_event_name`` field, e.g. ``"PreToolUse"``,
        ``"PostToolUse"``, or ``"UserPromptSubmit"``.
    :param payload: Raw hook JSON from the harness, e.g.
        ``{"hook_event_name": "PreToolUse", "tool_name": "Bash",
        "tool_input": {"command": "rm -rf /"}}``.
    :returns: An ``EvaluationRequest`` dict suitable for POSTing to
        ``/policies/evaluate``, or ``None`` when the event is not
        policy-relevant (unknown event or an ``mcp__triune__*`` tool).
    """
    if hook_event == _USER_PROMPT_SUBMIT:
        # Request-phase gate for native sessions. The server reads REQUEST
        # content from ``data.text`` (see ``_build_evaluation_context``).
        prompt = payload.get("prompt", "")
        return {
            "event": {
                "type": "PHASE_REQUEST",
                "target": "",
                "data": {
                    "text": prompt if isinstance(prompt, str) else json.dumps(prompt),
                },
                "context": {},
            },
        }
    tool_name = payload.get("tool_name", "")
    # Triune MCP tools are already policy-checked by the relay path
    # (ProxyMcpManager → Triune /mcp endpoint → _evaluate_tool_call_policy).
    # Skip only those here to avoid double evaluation; connector-native MCP
    # tools such as mcp__github__* must still go through this hook.
    if isinstance(tool_name, str) and tool_name.startswith("mcp__triune__"):
        return None
    tool_input = payload.get("tool_input") or {}
    if hook_event == _PRE_TOOL_USE:
        return {
            "event": {
                "type": "PHASE_TOOL_CALL",
                "target": "",
                "data": {
                    "name": tool_name,
                    "arguments": tool_input,
                },
                "context": {},
            },
        }
    if hook_event == _POST_TOOL_USE:
        tool_output = payload.get("tool_response", payload.get("tool_output", ""))
        return {
            "event": {
                "type": "PHASE_TOOL_RESULT",
                "target": "",
                "data": {
                    "result": tool_output,
                },
                "context": {},
                "request_data": {
                    "name": tool_name,
                    "arguments": tool_input,
                },
            },
        }
    return None


def evaluation_response_to_hook_output(
    hook_event: str,
    eval_response: dict[str, object],
) -> dict[str, object] | None:
    """
    Convert an ``EvaluationResponse`` into native-harness hook output JSON.

    For ``PreToolUse`` the policy layer only *enforces* — it emits a
    ``hookSpecificOutput.permissionDecision`` solely for verdicts that
    constrain the tool: ``POLICY_ACTION_DENY`` → ``"deny"`` (with
    ``permissionDecisionReason``). ``POLICY_ACTION_ASK`` is resolved
    server-side now (URL-based elicitation: ``POST /policies/evaluate``
    holds the gate and returns a hard ALLOW/DENY), so the hook should
    never see ASK; if it does, it fails closed with ``"deny"`` rather
    than the old ``"defer"`` — ``defer`` handed control back to the
    harness's ``permission_mode``, which ``acceptEdits`` /
    ``bypassPermissions`` would auto-approve, bypassing the human.
    ``POLICY_ACTION_ALLOW`` — which is the engine's default verdict when
    no policy matches a tool call, not just an explicit author allow —
    returns ``None`` ("no opinion") so the harness's *own* permission
    system still runs. Emitting ``"allow"`` here would auto-approve the
    tool and suppress the harness's native permission prompt (and, for
    Claude Code, the ``PermissionRequest`` hook that routes that prompt
    to the web UI), collapsing two independent gates — the deployment's
    policy gate and the user's own consent gate — into one. The policy
    layer may block (DENY) or demand approval (ASK); it must not silence
    the user's consent. For ``PostToolUse`` a ``DENY`` is surfaced as
    ``additionalContext`` because the tool result is already committed
    — PostToolUse hooks cannot block.

    For ``UserPromptSubmit`` the output uses the top-level ``decision`` /
    ``reason`` contract (not ``permissionDecision``): ``DENY`` → ``{"decision":
    "block", "reason": ...}``, which drops the prompt before the model sees
    it. ASK is resolved server-side (``_hold_native_ask_gate`` collapses it
    to a hard ALLOW/DENY before the response reaches the hook), so the hook
    should never see ASK; if it somehow does, it fails closed by blocking.
    ALLOW (and the engine's no-match default) returns ``None`` so the prompt
    proceeds. Unlike ``PreToolUse``, there is no separate user-consent gate
    on a prompt, so ALLOW need not preserve one.

    Both Claude Code and Codex consume these exact output shapes, so the
    ``hookEventName`` echoed back is the harness-supplied ``hook_event``.

    :param hook_event: Hook event name, e.g. ``"PreToolUse"``,
        ``"PostToolUse"``, or ``"UserPromptSubmit"``.
    :param eval_response: Parsed ``EvaluationResponse`` from AP, e.g.
        ``{"result": "POLICY_ACTION_DENY", "reason": "blocked by policy"}``.
    :returns: Hook output dict for the harness to read on stdout, or
        ``None`` when there is no verdict to express (allow with no
        rewrite on PostToolUse, or an unknown action).
    """
    action = eval_response.get("result", "POLICY_ACTION_UNSPECIFIED")
    reason = eval_response.get("reason")

    if hook_event == _USER_PROMPT_SUBMIT:
        # DENY blocks the prompt; a stray ASK fails closed (also block) since
        # ASK is meant to be resolved server-side before reaching the hook.
        # ALLOW / no-match → None so the prompt proceeds. A non-empty reason
        # is required for the block to take effect (both harnesses drop a
        # block with an empty reason), so default one in.
        if action in ("POLICY_ACTION_DENY", "POLICY_ACTION_ASK"):
            return {
                "decision": "block",
                "reason": reason or "Denied by policy",
            }
        return None

    if hook_event == _PRE_TOOL_USE:
        # ALLOW (the engine default when no policy matches) is omitted → None,
        # so the harness's own permission prompt still fires; see docstring.
        decision_map = {
            "POLICY_ACTION_DENY": "deny",
            # ASK is resolved server-side now (URL-based elicitation:
            # POST /policies/evaluate holds the gate and returns a hard
            # ALLOW/DENY), so the hook should never see ASK here. If it
            # somehow does, fail closed with ``deny`` rather than the old
            # ``defer`` — ``defer`` returns control to the harness's
            # permission_mode, which acceptEdits / bypassPermissions would
            # auto-approve, re-opening the very bypass this closes.
            "POLICY_ACTION_ASK": "deny",
        }
        decision = decision_map.get(str(action))
        if decision is None:
            return None
        output: dict[str, object] = {
            "hookEventName": _PRE_TOOL_USE,
            "permissionDecision": decision,
        }
        if decision == "deny" and reason:
            output["permissionDecisionReason"] = reason
        return {"hookSpecificOutput": output}

    if hook_event == _POST_TOOL_USE:
        if action == "POLICY_ACTION_DENY" and reason:
            return {
                "hookSpecificOutput": {
                    "hookEventName": _POST_TOOL_USE,
                    "additionalContext": f"[Policy violation] {reason}",
                },
            }
        return None

    return None


def fail_closed_hook_output(
    hook_event: str, detail: str | None = None
) -> dict[str, object] | None:
    """
    Build the fail-closed hook output for an unobtainable policy verdict.

    Called by the per-harness hooks when the ``/policies/evaluate``
    round-trip cannot produce a usable verdict for an *already-governed*
    session — the server is unreachable, returns a non-2xx status, or
    returns an empty / malformed body. Without this the hooks emitted "no
    opinion" on those paths, silently letting the gated tool run: for
    native harnesses this hook is the sole enforcement point (it gates
    Bash / Write / Edit / the native Skill tool / connector-native
    ``mcp__*`` tools), so a transient outage disabled all DENY/ASK
    enforcement.

    The default is phase-aware, matching
    :data:`triune.policies.types.FAIL_CLOSED_PHASES` (the runner-side
    precedent from PR #163) — but expressed in hook-event terms so the
    lightweight hook subprocess need not import the policy package:

    - ``PreToolUse`` (``PHASE_TOOL_CALL``) fails CLOSED → ``deny``. This is
      the authoritative pre-execution gate; an unevaluable policy must not
      let the call through.
    - ``UserPromptSubmit`` (``PHASE_REQUEST``) fails CLOSED →
      ``{"decision": "block", ...}``. This is the sole pre-turn enforcement
      point for native sessions; a server hiccup must not let an over-budget
      or otherwise-blocked request proceed.
    - ``PostToolUse`` (``PHASE_TOOL_RESULT``) fails OPEN → ``None``. By the
      result phase the tool has already executed, so denying would only block
      an already-incurred side effect.

    :param hook_event: Hook event name, e.g. ``"PreToolUse"``.
    :param detail: Optional short diagnostic string appended to the reason
        shown in the UI, e.g. a reauth failure message from
        :attr:`PolicyHookReauth.failure_reason`. Omit when no detail is
        available.
    :returns: A ``permissionDecision: "deny"`` hook output for
        ``PreToolUse``; a ``decision: "block"`` output for
        ``UserPromptSubmit``; ``None`` for every other event (fail open).
    """
    tool_reason = (
        f"{_EVAL_UNAVAILABLE_REASON} Detail: {detail}" if detail else _EVAL_UNAVAILABLE_REASON
    )
    request_reason = (
        f"{_EVAL_UNAVAILABLE_REQUEST_REASON} Detail: {detail}"
        if detail
        else _EVAL_UNAVAILABLE_REQUEST_REASON
    )
    if hook_event == _PRE_TOOL_USE:
        return {
            "hookSpecificOutput": {
                "hookEventName": _PRE_TOOL_USE,
                "permissionDecision": "deny",
                "permissionDecisionReason": tool_reason,
            },
        }
    if hook_event == _USER_PROMPT_SUBMIT:
        return {
            "decision": "block",
            "reason": request_reason,
        }
    return None


_EVAL_UNAVAILABLE_ASK_REASON = (
    "Triune policy evaluation unavailable (could not reach or authenticate to the "
    "Triune server); please approve or deny this tool call manually."
)


def fail_ask_hook_output(hook_event: str, detail: str | None = None) -> dict[str, object] | None:
    """
    Build the fail-ask hook output for an unobtainable policy verdict.

    Like :func:`fail_closed_hook_output` but for ``PreToolUse``: instead of
    auto-denying the tool call, returns ``permissionDecision: "ask"`` so the
    harness explicitly prompts the user for approval. This preserves human
    oversight when the policy server is transiently unreachable — the user
    still decides — rather than blocking all tool calls until the server
    recovers. Unlike returning ``None`` (which fails open in
    ``bypassPermissions`` / ``acceptEdits`` modes), ``"ask"`` forces the
    approval dialog regardless of the current permission mode.

    ``UserPromptSubmit`` still blocks (fail-closed) because it is the sole
    pre-turn enforcement gate for native sessions; a server hiccup must not
    let an over-budget or otherwise-blocked request proceed silently.

    Use this for harnesses whose native TUI has an interactive approval UI
    (claude-native, codex-native). For headless harnesses where no approval
    UI is available, prefer :func:`fail_closed_hook_output`.

    :param hook_event: Hook event name, e.g. ``"PreToolUse"``.
    :param detail: Optional diagnostic string appended to the ask reason
        shown in the UI. Forwarded to :func:`fail_closed_hook_output` for
        non-PreToolUse events.
    :returns: ``permissionDecision: "ask"`` hook output for ``PreToolUse``;
        delegates to :func:`fail_closed_hook_output` for all other events.
    """
    if hook_event == _PRE_TOOL_USE:
        ask_reason = (
            f"{_EVAL_UNAVAILABLE_ASK_REASON} Detail: {detail}"
            if detail
            else _EVAL_UNAVAILABLE_ASK_REASON
        )
        return {
            "hookSpecificOutput": {
                "hookEventName": _PRE_TOOL_USE,
                "permissionDecision": "ask",
                "permissionDecisionReason": ask_reason,
            },
        }
    return fail_closed_hook_output(hook_event, detail)


def post_evaluate_with_retry(
    url: str,
    headers: dict[str, str],
    eval_request: Mapping[str, object],
    read_timeout: float,
    hook_label: str,
    reauth: Callable[[], dict[str, str] | None] | None = None,
) -> tuple[httpx.Response, None] | tuple[None, str]:
    """
    POST to the Triune policy evaluate endpoint, retrying on transient errors.

    Retries on explicit 429 and 5xx HTTP responses and connection-level errors
    (:class:`httpx.ConnectError`, :class:`httpx.ConnectTimeout`) within
    :data:`_EVALUATE_POLICY_RETRY_BUDGET_S`. Returns the successful response,
    or ``None`` if the budget is exhausted or a non-retryable error occurs.
    A 429 ``Retry-After`` hint takes precedence over exponential backoff but
    is capped by :data:`_EVALUATE_POLICY_MAX_RETRY_AFTER_S`.

    A 5xx or torn connection that arrives only after the POST was held at
    least :data:`_EVALUATE_POLICY_HELD_POLL_FLOOR_S` indicates a parked
    ASK long-poll was severed. Re-POST the same id after the
    initial backoff — inside the server's re-park grace, so the approval card
    survives — and spends none of the transient budget, so a slow human is
    never failed closed by the proxy.

    A stable ``_triune_elicitation_id`` is minted once and stamped on
    every attempt. When the server parks an ASK gate and the connection
    drops or rejects the request (429, 5xx, or :class:`httpx.ConnectError`),
    each retry re-POSTs the same id so the server re-attaches to the existing
    elicitation rather than minting a new one — mirroring the
    ``_post_hook_with_reattach``
    idiom used by the ``PermissionRequest`` hook. This prevents a
    second approval card from appearing when the first was already
    published before the error.

    Other 4xx responses are final — a bad request won't succeed on retry. A
    :class:`httpx.ReadTimeout` is final too: it fires only after the server
    held the poll for the whole read budget, i.e. the ask itself timed out.
    The caller is responsible for fail-closed handling on ``None``.

    :param url: Absolute URL of the evaluate endpoint.
    :param headers: Auth headers for the Triune server.
    :param eval_request: ``EvaluationRequest`` JSON body to POST.
    :param read_timeout: Per-attempt read timeout in seconds. Should be
        large (e.g. one day) to accommodate long-polling ASK gates.
    :param hook_label: Diagnostic label used in stderr messages,
        e.g. ``"evaluate-policy hook"`` or ``"codex evaluate-policy hook"``.
    :param reauth: Optional callable that re-mints fresh auth headers when
        the server returns a 401. Retry the original request once with
        fresh headers, matching the runner's authentication policy.
        ``None`` (the default) keeps the legacy behavior for callers that have
        no token source. Returning ``None`` from it falls through to the
        normal failure handling (the caller fails closed). A poll the server
        held past the floor re-arms the one-shot, so a wait longer than the
        token lifetime survives every lapse.
    :returns: ``(response, error)`` — on success, ``(response, None)``; on
        failure, ``(None, short_error_string)`` describing the last error so
        callers can surface it in the deny/block reason shown to the user.
    """
    # Mint one stable id for the whole retry sequence. Each retry re-sends
    # it so the server can re-park the SAME elicitation rather than opening
    # a second approval card. The ``elicit_evaluate_`` namespace is validated
    # server-side by ``_EVALUATE_HOOK_ELICITATION_ID_RE``.
    elicitation_id = f"elicit_evaluate_{secrets.token_hex(16)}"
    request_body = {**eval_request, "_triune_elicitation_id": elicitation_id}
    deadline = time.monotonic() + _EVALUATE_POLICY_RETRY_BUDGET_S
    backoff_s = _EVALUATE_POLICY_RETRY_INITIAL_BACKOFF_S
    timeout = httpx.Timeout(read_timeout, connect=_EVALUATE_POLICY_CONNECT_TIMEOUT_S)
    reauthed = False
    last_error: str = "unknown error"
    while True:
        retry_delay_s = backoff_s
        attempt_started = time.monotonic()
        held_poll_severed = False
        try:
            with httpx.Client(headers=headers, timeout=timeout) as client:
                resp = client.post(url, json=request_body)
                if reauth is not None and not reauthed and _should_renew_hook_token(resp):
                    # Reuse the elicitation ID when renewing a lapsed token.
                    refreshed = reauth()
                    if refreshed:
                        headers = refreshed
                        reauthed = True
                        print(
                            f"triune {hook_label}: Triune auth expired "
                            "(401); re-minted token and retrying",
                            file=sys.stderr,
                        )
                        continue
                # Never follow redirects or expose their potentially signed targets.
                if resp.is_redirect:
                    last_error = f"Unexpected Triune redirect: HTTP {resp.status_code}"
                    print(
                        f"triune {hook_label}: {last_error}; failing closed",
                        file=sys.stderr,
                    )
                    return None, last_error
                resp.raise_for_status()
                return resp, None
        except httpx.HTTPStatusError as exc:
            status = exc.response.status_code
            body_preview = exc.response.text[:200] if exc.response.content else ""
            last_error = f"server returned {status}" + (
                f": {body_preview}" if body_preview else ""
            )
            if status == 429:
                retry_delay_s = bounded_retry_after_seconds(
                    exc.response,
                    fallback=backoff_s,
                    max_delay=_EVALUATE_POLICY_MAX_RETRY_AFTER_S,
                )
                print(
                    f"triune {hook_label}: Triune returned 429; retrying",
                    file=sys.stderr,
                )
            elif status < 500:
                print(
                    f"triune {hook_label}: Triune returned {status}"
                    + (f": {body_preview}" if body_preview else ""),
                    file=sys.stderr,
                )
                return None, last_error
            else:
                held_poll_severed = (
                    time.monotonic() - attempt_started >= _EVALUATE_POLICY_HELD_POLL_FLOOR_S
                )
                print(
                    f"triune {hook_label}: Triune returned {status}"
                    + (
                        " after a held poll (gateway sever); re-parking"
                        if held_poll_severed
                        else "; retrying"
                    ),
                    file=sys.stderr,
                )
        except (httpx.ConnectError, httpx.ConnectTimeout) as exc:
            last_error = f"connection error: {exc}"
            print(
                f"triune {hook_label}: Triune request failed; retrying: {exc}",
                file=sys.stderr,
            )
        except httpx.HTTPError as exc:
            last_error = f"request error: {exc}"
            # A connection the gateway tore down after holding the poll is a
            # sever: the same id re-parks the elicitation. Anything else
            # mid-stream (a ReadTimeout means the ask itself timed out) is final.
            held_poll_severed = (
                isinstance(exc, _HELD_POLL_SEVER_ERRORS)
                and time.monotonic() - attempt_started >= _EVALUATE_POLICY_HELD_POLL_FLOOR_S
            )
            if not held_poll_severed:
                print(
                    f"triune {hook_label}: Triune request failed: {exc}",
                    file=sys.stderr,
                )
                return None, last_error
            print(
                f"triune {hook_label}: held poll severed by the gateway; re-parking: {exc}",
                file=sys.stderr,
            )
        if held_poll_severed:
            # The re-park mechanism working as intended, not a transient fault:
            # the budget and backoff are for fast failures, and the accepted
            # poll re-arms the one-shot re-mint for the next token lapse.
            deadline = time.monotonic() + _EVALUATE_POLICY_RETRY_BUDGET_S
            backoff_s = _EVALUATE_POLICY_RETRY_INITIAL_BACKOFF_S
            reauthed = False
            time.sleep(backoff_s)
            continue
        if time.monotonic() + retry_delay_s >= deadline:
            print(
                f"triune {hook_label}: retry budget exhausted",
                file=sys.stderr,
            )
            return None, f"retry budget exhausted (last error: {last_error})"
        # Two-step backoff; not worth a retry library in this dependency-light hook.
        time.sleep(retry_delay_s)
        backoff_s = min(backoff_s * 2, _EVALUATE_POLICY_RETRY_MAX_BACKOFF_S)
