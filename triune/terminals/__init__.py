# Modified for Triune.
"""Per-AP-process tmux terminal subsystem.

Hosts the :class:`TerminalRegistry`, the conversation-scoped registry
of live ``inner.terminal.TerminalInstance`` objects backing the
``sys_terminal_*`` tool family.

See ``designs/TRIUNE_TERMINAL_BRIDGE.md`` for the design and the
:class:`TerminalInstance` documentation in
:mod:`triune.inner.terminal` for the underlying tmux machinery.
"""

from triune.terminals.registry import TerminalListEntry, TerminalRegistry

__all__ = [
    "TerminalListEntry",
    "TerminalRegistry",
]
