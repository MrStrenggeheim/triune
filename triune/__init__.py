"""Triune: A declarative agent authoring and runtime framework."""

# Modified for Triune.

# Some libraries we transitively depend on call ``hashlib.md5()``
# without ``usedforsecurity=False`` for non-security content hashes.
# On FIPS-enabled OpenSSL builds the bare md5 constructor raises
# ``ValueError: digital envelope routines: EVP_DigestInit_ex disabled
# for FIPS``, which crashes the entire framework boot. Patch md5 here,
# at the package import boundary, so every consumer — including
# subprocesses spawned via ``-m triune`` in e2e tests — picks up
# the fix before any dependency import touches it. The flag is the
# standard Python 3.9+ opt-out for non-security md5 calls and is a
# harmless no-op on non-FIPS hosts.
import hashlib as _fips_safe_hashlib

_fips_safe_orig_md5 = _fips_safe_hashlib.md5


def _fips_safe_md5(*args, **kwargs):  # type: ignore[no-untyped-def]
    kwargs.setdefault("usedforsecurity", False)
    return _fips_safe_orig_md5(*args, **kwargs)


_fips_safe_hashlib.md5 = _fips_safe_md5

# The public names below re-export lazily (PEP 562). This package init is on
# the hot path of every ``python -m triune.<hook>`` subprocess Claude Code
# spawns — once per streamed text chunk (the TUI blocks on the MessageDisplay
# hook), per statusline refresh, and per tool call — and eagerly importing the
# datamodel/executor graph here cost those spawns ~250 ms each. Names resolve
# on first attribute access and are cached in module globals; the import-graph
# guards live in tests/harnesses/claude_native/test_claude_native_message_display_hook.py and the
# wall-clock trend in the ``native_hook_spawn`` benchmark journey.
import importlib  # noqa: E402
from typing import TYPE_CHECKING, Any  # noqa: E402

if TYPE_CHECKING:
    from triune.inner.claude_sdk_executor import ClaudeSDKExecutor as ClaudeSDKExecutor
    from triune.inner.codex_executor import CodexExecutor as CodexExecutor
    from triune.inner.databricks_executor import DatabricksExecutor as DatabricksExecutor
    from triune.inner.datamodel import (
        AgentDef as AgentDef,
    )
    from triune.inner.datamodel import (
        Connection as Connection,
    )
    from triune.inner.datamodel import (
        Credentials as Credentials,
    )
    from triune.inner.datamodel import (
        History as History,
    )
    from triune.inner.datamodel import (
        Memory as Memory,
    )
    from triune.inner.datamodel import (
        MemoryConfig as MemoryConfig,
    )
    from triune.inner.datamodel import (
        Message as Message,
    )
    from triune.inner.datamodel import (
        ParamDef as ParamDef,
    )
    from triune.inner.datamodel import (
        SessionState as SessionState,
    )
    from triune.inner.executor import (
        Executor as Executor,
    )
    from triune.inner.executor import (
        ExecutorConfig as ExecutorConfig,
    )
    from triune.inner.executor import (
        ExecutorError as ExecutorError,
    )
    from triune.inner.executor import (
        ExecutorEvent as ExecutorEvent,
    )
    from triune.inner.executor import (
        TextChunk as TextChunk,
    )
    from triune.inner.executor import (
        ToolCallComplete as ToolCallComplete,
    )
    from triune.inner.executor import (
        ToolCallRequest as ToolCallRequest,
    )
    from triune.inner.executor import (
        TurnCancelled as TurnCancelled,
    )
    from triune.inner.executor import (
        TurnComplete as TurnComplete,
    )
    from triune.inner.loader import load_agent_def as load_agent_def
    from triune.inner.open_responses_sdk import OpenResponsesExecutor as OpenResponsesExecutor
    from triune.inner.openai_agents_sdk_executor import (
        OpenAIAgentsSDKExecutor as OpenAIAgentsSDKExecutor,
    )
    from triune.inner.policies import (
        FunctionPolicy as FunctionPolicy,
    )
    from triune.inner.policies import (
        Policy as Policy,
    )
    from triune.inner.policies import (
        PolicyAction as PolicyAction,
    )
    from triune.inner.policies import (
        PolicyResult as PolicyResult,
    )
    from triune.inner.policies import (
        PromptPolicy as PromptPolicy,
    )
    from triune.inner.tools import (
        AgentTool as AgentTool,
    )
    from triune.inner.tools import (
        CancellableFunctionTool as CancellableFunctionTool,
    )
    from triune.inner.tools import (
        FunctionTool as FunctionTool,
    )
    from triune.inner.tools import (
        HandoffTool as HandoffTool,
    )
    from triune.inner.tools import (
        InheritedTool as InheritedTool,
    )
    from triune.inner.tools import (
        MCPTool as MCPTool,
    )
    from triune.inner.tools import (
        SkillTool as SkillTool,
    )
    from triune.inner.tools import (
        Tool as Tool,
    )
    from triune.inner.tracing import (
        disable_tracing as disable_tracing,
    )
    from triune.inner.tracing import (
        enable_tracing as enable_tracing,
    )
    from triune.inner.tracing import (
        is_tracing_enabled as is_tracing_enabled,
    )

# Public name → defining module for the always-present re-exports.
_LAZY_EXPORTS = {
    "AgentDef": "triune.inner.datamodel",
    "Connection": "triune.inner.datamodel",
    "Credentials": "triune.inner.datamodel",
    "History": "triune.inner.datamodel",
    "Memory": "triune.inner.datamodel",
    "MemoryConfig": "triune.inner.datamodel",
    "Message": "triune.inner.datamodel",
    "ParamDef": "triune.inner.datamodel",
    "SessionState": "triune.inner.datamodel",
    "Executor": "triune.inner.executor",
    "ExecutorConfig": "triune.inner.executor",
    "ExecutorError": "triune.inner.executor",
    "ExecutorEvent": "triune.inner.executor",
    "TextChunk": "triune.inner.executor",
    "ToolCallComplete": "triune.inner.executor",
    "ToolCallRequest": "triune.inner.executor",
    "TurnCancelled": "triune.inner.executor",
    "TurnComplete": "triune.inner.executor",
    "FunctionPolicy": "triune.inner.policies",
    "Policy": "triune.inner.policies",
    "PolicyAction": "triune.inner.policies",
    "PolicyResult": "triune.inner.policies",
    "PromptPolicy": "triune.inner.policies",
    "AgentTool": "triune.inner.tools",
    "CancellableFunctionTool": "triune.inner.tools",
    "FunctionTool": "triune.inner.tools",
    "HandoffTool": "triune.inner.tools",
    "InheritedTool": "triune.inner.tools",
    "MCPTool": "triune.inner.tools",
    "SkillTool": "triune.inner.tools",
    "Tool": "triune.inner.tools",
    "load_agent_def": "triune.inner.loader",
    "disable_tracing": "triune.inner.tracing",
    "enable_tracing": "triune.inner.tracing",
    "is_tracing_enabled": "triune.inner.tracing",
}

# Optional executors resolve to ``None`` when their extra's dependencies are
# absent, matching the former eager try/except imports. Databricks also
# tolerates ``OSError``: its SDK can raise one probing credentials at import.
_OPTIONAL_EXPORTS = {
    "DatabricksExecutor": ("triune.inner.databricks_executor", (OSError, ImportError)),
    "ClaudeSDKExecutor": ("triune.inner.claude_sdk_executor", (ImportError,)),
    "OpenResponsesExecutor": ("triune.inner.open_responses_sdk", (ImportError,)),
    "OpenAIAgentsSDKExecutor": ("triune.inner.openai_agents_sdk_executor", (ImportError,)),
    "CodexExecutor": ("triune.inner.codex_executor", (ImportError,)),
}


def __getattr__(name: str) -> Any:
    """Resolve a lazy re-export (or submodule) on first attribute access."""
    target = _LAZY_EXPORTS.get(name)
    if target is not None:
        value = getattr(importlib.import_module(target), name)
        globals()[name] = value
        return value
    optional = _OPTIONAL_EXPORTS.get(name)
    if optional is not None:
        target, absent_exceptions = optional
        try:
            value = getattr(importlib.import_module(target), name)
        except absent_exceptions:
            value = None
        globals()[name] = value
        return value
    # The eager imports used to bind ``inner`` (and other submodules touched
    # by them) as package attributes; keep ``triune.<submodule>`` access
    # working for consumers that only ran ``import triune``.
    try:
        return importlib.import_module(f"{__name__}.{name}")
    except ModuleNotFoundError as exc:
        if exc.name != f"{__name__}.{name}":
            raise
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}") from None


def __dir__() -> list[str]:
    """Include the lazy re-exports in ``dir(triune)``."""
    return sorted(set(globals()) | set(__all__))


__all__ = [
    "AgentDef",
    "AgentTool",
    "CancellableFunctionTool",
    "ClaudeSDKExecutor",
    "CodexExecutor",
    "Connection",
    "Credentials",
    "DatabricksExecutor",
    "Executor",
    "ExecutorConfig",
    "ExecutorError",
    "ExecutorEvent",
    "FunctionPolicy",
    "FunctionTool",
    "HandoffTool",
    "History",
    "InheritedTool",
    "MCPTool",
    "Memory",
    "MemoryConfig",
    "Message",
    "OpenAIAgentsSDKExecutor",
    "OpenResponsesExecutor",
    "ParamDef",
    "Policy",
    "PolicyAction",
    "PolicyResult",
    "PromptPolicy",
    "SessionState",
    "SkillTool",
    "TextChunk",
    "Tool",
    "ToolCallComplete",
    "ToolCallRequest",
    "TurnCancelled",
    "TurnComplete",
    "disable_tracing",
    "enable_tracing",
    "is_tracing_enabled",
    "load_agent_def",
]
