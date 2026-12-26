"""Remember who holds each sent message until its agent reads it.

Only the agent's side proves that a message was read. This answers the rest, for every
harness: who has the message now, and whether it can still reach the agent.

SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""

from __future__ import annotations

from collections.abc import Callable, Iterable


class InputCustody:
    """Track every message ID from its arrival here until its agent has it.

    A harness with its own terminal gets a message handed over and later records it. The
    others read a session's history, which this runner keeps for them.

    :param live_process: Return the process that holds a session's unread input now.
    """

    def __init__(self, live_process: Callable[[str], object | None]) -> None:
        self._live_process = live_process
        # Session → message ID → the process that got it, or None while this runner has it.
        self._holders: dict[str, dict[str, object | None]] = {}
        # Session → message ID in its history → whether a model has it.
        self._histories: dict[str, dict[str, bool]] = {}
        self._reported_unread: dict[str, set[str]] = {}

    def receive(self, session_id: str, stable_id: str | None) -> bool:
        """Hold a message, unless the server was already told that nobody will read it."""
        if stable_id is None:
            return True
        if stable_id in self._reported_unread.get(session_id, ()):
            return False
        self._holders.setdefault(session_id, {})[stable_id] = None
        return True

    def hand_over(self, session_id: str, stable_id: str | None) -> None:
        """Note that the running agent process has the message now."""
        holders = self._holders.get(session_id, {})
        if stable_id not in holders:
            return
        process = self._live_process(session_id)
        del holders[stable_id]
        # Whatever an ended process still held is gone with it.
        kept = {
            message: holder
            for message, holder in holders.items()
            if holder is None or holder is process
        }
        self._holders[session_id] = kept if process is None else {**kept, stable_id: process}

    def drop(self, session_id: str, stable_ids: Iterable[str | None]) -> None:
        """Forget messages that were discarded before any agent process got them."""
        holders = self._holders.get(session_id, {})
        for stable_id in stable_ids:
            if stable_id is not None:
                holders.pop(stable_id, None)

    def add_to_history(self, session_id: str, stable_ids: Iterable[str | None]) -> None:
        """Note messages that every turn from now on shows its model."""
        history = self._histories.setdefault(session_id, {})
        named = [stable_id for stable_id in stable_ids if stable_id is not None]
        self.drop(session_id, named)
        for stable_id in named:
            history.setdefault(stable_id, False)

    def read_history(self, session_id: str) -> list[str]:
        """Settle the whole history once a model has it, and name what it read first now."""
        history = self._histories.get(session_id, {})
        read = [stable_id for stable_id, seen in history.items() if not seen]
        history.update(dict.fromkeys(read, True))
        return read

    def was_read(self, session_id: str, stable_id: str) -> bool:
        return self._histories.get(session_id, {}).get(stable_id, False)

    def never_arrived(self, session_id: str, stable_id: str) -> bool:
        """Whether a conversation message is neither held here nor in the history."""
        return stable_id not in self._holders.get(
            session_id, {}
        ) and stable_id not in self._histories.get(session_id, {})

    def follow_process(self, source: str, target: str) -> list[str]:
        """Take along the unread messages of a process that moved to another session."""
        process = self._live_process(target)
        holders = self._holders.get(source, {})
        moved = [message for message, holder in holders.items() if holder and holder is process]
        for message in moved:
            self._holders.setdefault(target, {})[message] = holders.pop(message)
        return moved

    def forget_session(self, session_id: str) -> None:
        self._holders.pop(session_id, None)
        self._histories.pop(session_id, None)
        self._reported_unread.pop(session_id, None)

    def unreachable(self, session_id: str, stable_ids: Iterable[str]) -> list[str]:
        """Name the messages that neither this runner nor the running agent process has."""
        holders = self._holders.get(session_id, {})
        process = self._live_process(session_id)
        return [
            stable_id
            for stable_id in stable_ids
            if stable_id not in holders
            or (holders[stable_id] is not None and holders[stable_id] is not process)
        ]

    def refuse(self, session_id: str, stable_ids: Iterable[str]) -> list[str]:
        """Report unreachable messages as unread, and never accept them after that."""
        unread = self.unreachable(session_id, stable_ids)
        self._reported_unread.setdefault(session_id, set()).update(unread)
        return unread
