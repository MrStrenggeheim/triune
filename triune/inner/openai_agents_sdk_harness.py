# Modified for Triune.
"""
``harness: openai-agents`` wrap.

Thin module exposing :func:`create_app` — the entrypoint the
shared :mod:`triune.runtime.harnesses._runner` invokes after
the parent process resolves ``"openai-agents"`` to this module
via :data:`triune.runtime.harnesses._HARNESS_MODULES`.

The registry key is ``"openai-agents"`` (matching the Triune
YAML ``executor.harness`` spelling and ``TriuneExecutor``'s
existing harness allowlist); the Python module retains the ``_sdk``
suffix because the underlying SDK package is ``openai-agents`` and
the executor class is :class:`OpenAIAgentsSDKExecutor`.

Internally, instantiates :class:`triune.runtime.harnesses._executor_adapter.ExecutorAdapter`
around a :class:`triune.inner.openai_agents_sdk_executor.OpenAIAgentsSDKExecutor`
configured from env vars the parent process sets before spawning.
Mirrors the claude-sdk wrap (``claude_sdk_harness.py``), codex
wrap (``codex_harness.py``), and pi wrap (``pi_harness.py``); see
the claude-sdk module's docstring for the v1 config-flow rationale
(env vars vs per-request).

OpenAI Agents SDK is the **simplest** of the four wrapped
harnesses because:

- No CLI binary — pure-Python ``openai-agents`` package, so no
  PATH check / no ``cli_binary`` field on the harness probe.
- No sandbox — the Python SDK runs in-process; there's no
  CLI subprocess to wrap with bwrap.
- No ``os_env`` field — the SDK doesn't host file/shell tools
  the way claude-sdk / codex / pi do; ``sys_os_*`` builtins
  travel through AP's tool surface as usual.
- The launch environment sets the model and wire protocol independently.

Env vars read at startup:

- ``HARNESS_OPENAI_AGENTS_MODEL``: default model for this executor.
- ``HARNESS_OPENAI_AGENTS_GATEWAY_BASE_URL``: explicit OpenAI-compatible endpoint.
- ``HARNESS_OPENAI_AGENTS_API_KEY``: API key for the endpoint.
- ``HARNESS_OPENAI_AGENTS_GATEWAY_AUTH_COMMAND``: command supplying a bearer token.
- ``HARNESS_OPENAI_AGENTS_USE_RESPONSES``: use Responses (default) or Chat Completions.
- ``HARNESS_OPENAI_AGENTS_REASONING_ITEM_ID_POLICY``: optional Responses
  replay policy, either ``"preserve"`` or ``"omit"``. Unset uses the
  OpenAI Agents SDK default.
"""

from __future__ import annotations

import functools
import importlib
import logging
import os
import platform
import threading
from typing import cast

from fastapi import FastAPI

from triune.inner.agent_env import reject_obsolete_provider_settings
from triune.inner.executor import Executor
from triune.inner.openai_agents_sdk_executor import (
    OpenAIAgentsSDKExecutor,
    ReasoningItemIdPolicy,
)
from triune.runtime.harnesses._executor_adapter import ExecutorAdapter

_logger = logging.getLogger(__name__)

# Env-var keys the wrap reads at executor construction time. See
# the module docstring for semantics. Centralizing as constants
# so misconfigurations surface as a single grep target.
_ENV_MODEL = "HARNESS_OPENAI_AGENTS_MODEL"
_ENV_USE_RESPONSES = "HARNESS_OPENAI_AGENTS_USE_RESPONSES"
_ENV_GATEWAY_BASE_URL = "HARNESS_OPENAI_AGENTS_GATEWAY_BASE_URL"
_ENV_GATEWAY_AUTH_COMMAND = "HARNESS_OPENAI_AGENTS_GATEWAY_AUTH_COMMAND"
_ENV_REASONING_ITEM_ID_POLICY = "HARNESS_OPENAI_AGENTS_REASONING_ITEM_ID_POLICY"
# Direct OpenAI-compatible API key set when the agent spec declares
# executor.auth: {type: api_key, api_key: …}. Takes precedence over
# ambient OPENAI_API_KEY in the caller's environment.
_ENV_API_KEY = "HARNESS_OPENAI_AGENTS_API_KEY"

# Truthy strings the wrap accepts for boolean env vars. Must
# match the claude-sdk / codex / pi wraps' parsers for
# consistency — operators learn one set of conventions, not five.
_TRUTHY_STRINGS = ("1", "true", "yes")


# Prewarm SDK imports and platform metadata while the harness waits for its
# first message. ``AsyncOpenAI.responses`` loads the openai resources lazily.
_PREWARM_MODULES = ("agents", "openai.resources", "openai.resources.responses")
# The first turn waits at most this long for the prewarm before importing itself.
_PREWARM_JOIN_TIMEOUT_S = 60.0


def _prewarm_first_turn() -> None:
    """Pay the first turn's one-time costs early, leaving any failure to that turn.

    A failed import is removed from ``sys.modules``, so the first turn retries
    it and reports the error exactly as it would without the prewarm.
    """
    try:
        for module in _PREWARM_MODULES:
            importlib.import_module(module)
        # Cached by the stdlib; openai reads it for its request headers.
        platform.platform()
    except Exception:  # the first turn reports it instead
        _logger.debug("openai-agents first-turn prewarm failed", exc_info=True)


@functools.cache
def _sdk_prewarm() -> threading.Thread:
    """Start the SDK prewarm once per process and return its thread."""
    thread = threading.Thread(
        target=_prewarm_first_turn, name="openai-agents-sdk-prewarm", daemon=True
    )
    thread.start()
    return thread


def _parse_truthy(env_var: str, default: bool) -> bool:
    """
    Parse a boolean-style env var the same way the claude-sdk /
    codex / pi wraps do.

    :param env_var: The env-var name (e.g.
        ``HARNESS_OPENAI_AGENTS_USE_RESPONSES``).
    :param default: The fallback when the env var is unset or
        empty.
    :returns: ``True`` if the value is in :data:`_TRUTHY_STRINGS`
        (case-insensitive); ``False`` for any other non-empty
        value; *default* when unset or empty.
    """
    raw = os.environ.get(env_var, "").strip().lower()
    if not raw:
        return default
    return raw in _TRUTHY_STRINGS


def _build_openai_agents_sdk_executor() -> Executor:
    """
    Construct an :class:`OpenAIAgentsSDKExecutor` from env-var
    config.

    Called lazily by the :class:`ExecutorAdapter` on the first
    turn.

    :returns: A configured :class:`OpenAIAgentsSDKExecutor`
        instance.
    :raises ImportError: If the ``openai-agents`` package isn't
        installed — the inner executor's ``_ensure_agents_sdk``
        surfaces this as a clear ImportError on first
        :meth:`run_turn` call.
    """
    reject_obsolete_provider_settings("OPENAI_AGENTS")
    # Never import the SDK concurrently with the prewarm thread: concurrent
    # imports of one package's submodules can see it partially initialized.
    prewarm = _sdk_prewarm()
    prewarm.join(timeout=_PREWARM_JOIN_TIMEOUT_S)
    if prewarm.is_alive():
        # Don't wait on a stalled prewarm forever. The turn can still block on
        # the module lock of an import the prewarm is stuck in.
        _logger.warning(
            "openai-agents SDK prewarm still running after %.0fs; building the executor anyway",
            _PREWARM_JOIN_TIMEOUT_S,
        )
    api_key = os.environ.get(_ENV_API_KEY)
    model = os.environ.get(_ENV_MODEL) or None
    use_responses = _parse_truthy(_ENV_USE_RESPONSES, default=True)
    reasoning_item_id_policy = cast(
        ReasoningItemIdPolicy | None,
        os.environ.get(_ENV_REASONING_ITEM_ID_POLICY) or None,
    )
    return OpenAIAgentsSDKExecutor(
        api_key=api_key,
        use_responses=use_responses,
        model=model,
        base_url_override=os.environ.get(_ENV_GATEWAY_BASE_URL),
        gateway_auth_command=os.environ.get(_ENV_GATEWAY_AUTH_COMMAND),
        reasoning_item_id_policy=reasoning_item_id_policy,
    )


def create_app() -> FastAPI:
    """
    Build the openai-agents-sdk harness's FastAPI app.

    Required entry point per the harness contract — the runner
    imports this module (resolved from
    :data:`triune.runtime.harnesses._HARNESS_MODULES`) and
    invokes ``create_app()`` to get the app it serves.

    :returns: The FastAPI app from :class:`ExecutorAdapter`'s
        :meth:`build` method, with all routes from the harness
        API subset wired up. The wrapped
        :class:`OpenAIAgentsSDKExecutor` is constructed lazily
        on the first turn (so an absent ``openai-agents``
        package surfaces as a request-time error, not a FastAPI
        app-boot crash).
    """
    adapter = ExecutorAdapter(executor_factory=_build_openai_agents_sdk_executor)
    app = adapter.build()
    # Overlap the first turn's one-time costs with the wait for its message.
    _sdk_prewarm()
    return app
