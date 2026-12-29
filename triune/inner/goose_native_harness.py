# Modified for Triune.
"""``harness: goose-native`` wrap (the native Goose TUI).

Thin module exposing :func:`create_app` — the entry point the shared
:mod:`triune.runtime.harnesses._runner` invokes after the parent process
resolves ``"goose-native"`` to this module via
:data:`triune.runtime.harnesses._HARNESS_MODULES`.

Wraps a :class:`triune.inner.goose_native_executor.GooseNativeExecutor`, which
injects web-UI messages into the running ``goose session`` TUI (launched by
``triune goose`` in the session terminal) via tmux. The bridge dir is read from
:data:`~triune.harnesses.goose_native.bridge.BRIDGE_DIR_ENV_VAR` in the spawn env.

Tool policies: Triune's PreToolUse/PostToolUse policy gates (which claude- and
codex-native enforce via hooks) do NOT apply to goose-native — ``goose`` runs its
tools inside its own TUI and gates them with its own approval mode
(``GOOSE_MODE`` / in-terminal prompts), which Triune does not intercept. Treat
the Goose TUI's own approval as the sole tool gate.
"""

from __future__ import annotations

from fastapi import FastAPI

from triune.inner.executor import Executor
from triune.inner.goose_native_executor import GooseNativeExecutor
from triune.runtime.harnesses._executor_adapter import ExecutorAdapter


def _build_goose_native_executor() -> Executor:
    """Construct a :class:`GooseNativeExecutor` (reads the bridge dir from env)."""
    return GooseNativeExecutor()


def create_app() -> FastAPI:
    """Build the goose-native harness's FastAPI app (required entry point)."""
    adapter = ExecutorAdapter(executor_factory=_build_goose_native_executor)
    return adapter.build()
