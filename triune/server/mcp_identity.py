# Modified for Triune.
"""Resolve MCP policy attribution without changing credential ownership."""

from fastapi import Request

from triune.entities import Conversation
from triune.runner.identity import RUNNER_TUNNEL_TOKEN_HEADER, token_bound_runner_id
from triune.server.routes._sessions.common import _TURN_ACTOR_LABEL
from triune.server.routes._sessions.helpers import _build_actor


def mcp_policy_actor(
    request: Request, conversation: Conversation, caller: str | None
) -> dict[str, str] | None:
    """Use the recorded turn actor only for a server-authorized runner."""
    token = (request.headers.get(RUNNER_TUNNEL_TOKEN_HEADER) or "").strip()
    allowed = getattr(request.app.state, "runner_tunnel_tokens", None)
    if token and (
        token_bound_runner_id(token) == conversation.runner_id
        or (allowed is not None and token in allowed)
    ):
        return _build_actor(conversation.labels.get(_TURN_ACTOR_LABEL) or caller)
    return _build_actor(caller)
