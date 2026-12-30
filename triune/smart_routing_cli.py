"""CLI-side Smart Routing: arm a session so its harness routes what you type.

``triune claude --smart-routing`` and ``triune codex --smart-routing`` are
the only CLI entry points. Neither routes anything before the TUI starts: the
CLI creates the session through the standard JSON ``POST /v1/sessions`` with
``cost_control_mode_override="on"`` and no ``smart_routing_message``, then
attaches the native wrapper to it. The harness's own first-message hook picks
the model once the user types. Routing a prompt at create time is the web UI's
job — it is the surface that can show and change the pick before the session
runs.

Because the session is created here rather than bundled by the wrapper, the row
already carries the agent binding, the wrapper's presentation labels, and the
Smart Routing mode the hook's server-side gate reads.

The server advertises its configured routers through ``/v1/info``.
The CLI checks availability before creating a session and leaves source
selection to the server. An ordinary creation failure produces a notice
and a fresh wrapper session. Authentication errors stop the launch.
"""

# Modified for Triune.

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any

import click
import httpx

from triune.cli_invocation import cli_invocation
from triune.db.utils import builtin_agent_id
from triune.native.native_coding_agents import native_coding_agent_for_harness

#: Provenance label on a CLI-routed session. The server merges the wrapper's
#: own presentation labels (``triune.ui`` / ``triune.wrapper``) over it.
ROUTING_SESSION_LABELS = {"triune.smart_routing": "cli-route"}

#: Budget for the armed ``POST /v1/sessions``. Generous on the read because
#: this is a session CREATE, not a routing call: it validates the workspace on
#: the host, may cut a worktree, and resolves a pre-launch model catalog. A
#: short budget here would abandon creates that were merely slow and drop the
#: user into an unrouted session for no good reason.
_TIMEOUT = httpx.Timeout(10.0, read=60.0)

#: Keep the availability and host registration checks shorter than session creation.
_PREFLIGHT_TIMEOUT = httpx.Timeout(5.0)


@dataclass(frozen=True)
class ArmedSession:
    """
    The session the CLI armed for Smart Routing, and what to say about it.

    :param session_id: The created session, e.g. ``"conv_abc123"``. The wrapper
        attaches to this instead of bundling its own. ``None`` when the create
        failed — the caller then launches a fresh wrapper session.
    :param notice: One user-facing line explaining why the session was not
        armed, e.g. ``"triune: Smart Routing was unavailable (...)"``.
        ``None`` when the create succeeded.
    """

    session_id: str | None
    notice: str | None


def check_smart_routing_available(*, base_url: str) -> None:
    """Require an external router or the server's built-in policy judge."""
    info = _get_json(base_url=base_url, path="/v1/info")
    if "smart_routing_sources" in info:
        sources = info["smart_routing_sources"]
        available = isinstance(sources, dict) and (
            sources.get("external") is True or sources.get("oss") is True
        )
    else:
        # Older servers explicitly report aggregate availability only.
        available = info.get("smart_routing_enabled") is True
    if not available:
        raise click.ClickException(
            f"Smart Routing is not enabled on {base_url}: the server has no routing "
            "model configured. Re-run without --smart-routing, or pass --model to "
            "pick a model yourself."
        )


def arm_smart_routing_session(
    *,
    base_url: str,
    harness: str,
    host_id: str | None = None,
    workspace: str | None = None,
) -> ArmedSession:
    """
    Create the session with Smart Routing on, and nothing routed yet.

    Sends ``cost_control_mode_override="on"`` — the mode the harness hook's
    server-side gate reads — bound to *harness*'s own wrapper agent. No
    ``smart_routing_message``, so the create routes nothing: the model is picked
    in-session when the user types their first message. This is the session the
    wrapper attaches to; nothing is deleted.

    A failed create yields a notice unless the server denied access.

    :param base_url: Triune server base URL.
    :param harness: Canonical native harness to bind, e.g. ``"claude-native"``.
    :param host_id: Host this session will run on, e.g. ``"host_abc123"``.
        Binding it lets the server resolve the pane's model catalog for the
        in-session route. ``None`` (the server does not know this host yet)
        still creates the session.
    :param workspace: Absolute workspace path on *host_id* — the launch cwd.
        Required by the server whenever ``host_id`` is set (it is validated
        against the agent's cwd boundary), so it is sent only with *host_id*.
    :returns: The :class:`ArmedSession` to launch on.
    """
    from triune.cli import _api_client

    body: dict[str, Any] = {
        "agent_id": _routing_agent_id(harness),
        "host_type": "external",
        "labels": dict(ROUTING_SESSION_LABELS),
        "cost_control_mode_override": "on",
    }
    if host_id is not None:
        body["host_id"] = host_id
        # host_id without workspace is a 400 — the server stats the path on the
        # host to validate the agent's cwd boundary.
        body["workspace"] = workspace
    try:
        with _api_client(base_url, host_id=host_id, timeout=_TIMEOUT) as client:
            resp = client.post("/v1/sessions", json=body)
            _check_auth_response(resp, base_url)
            if not resp.is_success:
                return _unavailable(f"the server rejected the routed session ({resp.status_code})")
            payload = _json_object(resp)
            raw_id = payload.get("id") or payload.get("session_id")
            session_id = raw_id if isinstance(raw_id, str) and raw_id else None
    except httpx.HTTPError as exc:
        return _unavailable(f"could not reach {base_url}: {exc}")
    if session_id is None:
        return _unavailable("the create returned no session id")
    return ArmedSession(session_id=session_id, notice=None)


def _unavailable(reason: str) -> ArmedSession:
    """
    Build the fail-open result for *reason*.

    :param reason: Short cause, e.g. ``"the create returned no session id"``.
    :returns: A result with no session and one user-facing notice line.
    """
    return ArmedSession(
        session_id=None,
        notice=(
            f"triune: Smart Routing was unavailable ({reason}); launching on the default model."
        ),
    )


def _routing_agent_id(harness: str) -> str:
    """
    Built-in agent to bind the armed session to.

    The bound agent only has to exist and carry the right wrapper — Smart
    Routing rides on the session row, not the agent.

    :param harness: Canonical harness id, e.g. ``"codex-native"``.
    :returns: A deterministic built-in agent id.
    :raises ValueError: When *harness* has no native wrapper agent.
    """
    native = native_coding_agent_for_harness(harness)
    if native is None:
        raise ValueError(f"{harness!r} has no native wrapper agent to bind")
    return builtin_agent_id(native.agent_name)


def known_host_id(*, base_url: str, host_id: str | None) -> str | None:
    """
    Return *host_id* only when the server already knows that host.

    Binding a routing session to a host the server has never seen would 4xx
    the create and cost us the verdict, so an unregistered host degrades to a
    hostless route instead.

    :param base_url: Triune server base URL.
    :param host_id: This machine's host id, or ``None``.
    :returns: *host_id* when it appears in ``GET /v1/hosts``, else ``None``.
    """
    if host_id is None:
        return None
    payload = _get_json(base_url=base_url, path="/v1/hosts", host_id=host_id)
    hosts = payload.get("hosts") if isinstance(payload, dict) else None
    if not isinstance(hosts, list):
        return None
    for host in hosts:
        if isinstance(host, dict) and host.get("host_id") == host_id:
            return host_id
    return None


def _check_auth_response(resp: httpx.Response, base_url: str) -> None:
    """Stop a rejected request before attempting a different launch."""
    if resp.is_redirect or resp.status_code in (401, 403):
        raise click.ClickException(
            f"Smart Routing request denied (HTTP {resp.status_code}). "
            f"Check access or run `{cli_invocation()} login {base_url}`."
        )


def _get_json(*, base_url: str, path: str, host_id: str | None = None) -> dict[str, Any]:
    """Read routing availability or the list of registered hosts."""
    from triune.cli import _api_client

    try:
        with _api_client(base_url, host_id=host_id, timeout=_PREFLIGHT_TIMEOUT) as client:
            resp = client.get(path)
            _check_auth_response(resp, base_url)
            resp.raise_for_status()
            return _json_object(resp)
    except httpx.HTTPError as exc:
        if path == "/v1/hosts":
            # An unreachable host registry still permits a hostless session.
            return {}
        raise click.ClickException(
            f"Could not check Smart Routing on {base_url} ({type(exc).__name__})."
        ) from exc


def _json_object(resp: httpx.Response) -> dict[str, Any]:
    """
    Decode *resp* as a JSON object.

    :param resp: The HTTP response.
    :returns: The decoded object, or ``{}`` when the body is not one.
    """
    try:
        payload = resp.json()
    except (json.JSONDecodeError, ValueError):
        return {}
    return payload if isinstance(payload, dict) else {}
