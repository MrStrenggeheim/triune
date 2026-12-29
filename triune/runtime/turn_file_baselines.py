# Modified for Triune.
"""Bounded, prospective baselines for observed file tools, independent of Git.

Use the resolved registry's ``turn_history`` for both lifecycle and lookup.
``last_turn=True`` selects the latest completed turn unless an ID is supplied;
``False`` compares the retained recent turns, optionally through a retained cutoff.
Neither view is a complete filesystem snapshot, and neither survives a restart.
"""

from __future__ import annotations

import os
import stat
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any


@dataclass(frozen=True)
class _Baseline:
    before: str | None
    known: bool
    size: int = 0
    reason: str | None = None


@dataclass
class _File:
    baseline: _Baseline
    turn_id: str
    operation: str | None = None
    after: _Baseline = field(default_factory=lambda: _Baseline(None, False))
    bytes: int | None = None
    modified_at: float | None = None
    partial: bool = False
    pending_gap: bool | None = None


@dataclass
class _Turn:
    turn_id: str
    initiating_item_id: str | None = None
    finished: bool = False
    files: dict[str, _File] = field(default_factory=dict)
    created_at: float = field(default_factory=time.time)
    omitted_paths: bool = False
    aliases: set[str] = field(default_factory=set)
    provisional: bool = False

    @property
    def canonical_id(self) -> str:
        return self.initiating_item_id or self.turn_id


@dataclass
class _Session:
    turns: list[_Turn] = field(default_factory=list)

    def content_bytes(self) -> int:
        baselines = {}
        for turn in self.turns:
            baselines.update((id(f.baseline), f.baseline) for f in turn.files.values())
            baselines.update((id(f.after), f.after) for f in turn.files.values())
        return sum(b.size for b in baselines.values())


class TurnFileBaselines:
    """Thread-safe history bound to one resolved workspace root.

    Call ``begin`` before execution and ``finish`` at execution completion.
    Capture preimages before writes (or from native original-file payloads),
    then call ``record`` only for successful mutations.
    Captures without a successful record are invisible and discarded on finish.
    """

    def __init__(
        self,
        workspace_root: Path,
        *,
        max_file_bytes: int = 10 * 1024 * 1024,
        max_session_bytes: int = 32 * 1024 * 1024,
        max_sessions: int = 100,
        max_paths: int = 1024,
        max_turns: int = 20,
    ) -> None:
        if min(max_file_bytes, max_session_bytes, max_sessions, max_paths, max_turns) <= 0:
            raise ValueError("Baseline limits must be positive")
        self.workspace_root = workspace_root.resolve()
        self._max_file_bytes = max_file_bytes
        self._max_session_bytes = max_session_bytes
        self._max_sessions = max_sessions
        self._max_paths = max_paths
        self._max_turns = max_turns
        self._sessions: OrderedDict[str, _Session] = OrderedDict()
        self._lock = threading.Lock()

    def _path(self, path: str) -> str | None:
        # Reuse the registry's symlink and workspace-boundary normalization.
        from triune.runtime.filesystem_registry import _normalize_path

        return _normalize_path(path, self.workspace_root)

    def _read_after(self, path: str, norm: str) -> _Baseline:
        """Read bounded UTF-8 through directory descriptors without following symlinks."""
        if not hasattr(os, "O_NOFOLLOW") or os.open not in os.supports_dir_fd:
            return _Baseline(None, False, reason="after_read_unsupported")
        absolute = Path(os.path.abspath(self.workspace_root / path))
        if absolute != self.workspace_root / norm:
            return _Baseline(None, False, reason="after_symlink")
        descriptor: int | None = None
        try:
            descriptor = os.open(self.workspace_root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            parts = Path(norm).parts
            if not parts:
                return _Baseline(None, False, reason="after_not_regular")
            for part in parts[:-1]:
                child = os.open(
                    part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=descriptor
                )
                os.close(descriptor)
                descriptor = child
            child = os.open(
                parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=descriptor
            )
            os.close(descriptor)
            descriptor = child
            metadata = os.fstat(descriptor)
            if not stat.S_ISREG(metadata.st_mode):
                return _Baseline(None, False, reason="after_not_regular")
            if metadata.st_size > self._max_file_bytes:
                return _Baseline(None, False, reason="after_file_limit")
            with os.fdopen(descriptor, "rb") as stream:
                descriptor = None
                raw = stream.read(self._max_file_bytes + 1)
                after_metadata = os.fstat(stream.fileno())
            if len(raw) > self._max_file_bytes:
                return _Baseline(None, False, reason="after_file_limit")
            if (metadata.st_size, metadata.st_mtime_ns, metadata.st_ctime_ns) != (
                after_metadata.st_size,
                after_metadata.st_mtime_ns,
                after_metadata.st_ctime_ns,
            ):
                return _Baseline(None, False, reason="after_changed_during_read")
            return _Baseline(raw.decode("utf-8"), True, len(raw))
        except FileNotFoundError:
            return _Baseline(None, True)
        except UnicodeError:
            return _Baseline(None, False, reason="after_not_utf8")
        except OSError:
            return _Baseline(None, False, reason="after_unavailable")
        finally:
            if descriptor is not None:
                os.close(descriptor)

    @staticmethod
    def _finish(session: _Session) -> None:
        if session.turns:
            turn = session.turns[-1]
            turn.files = {p: f for p, f in turn.files.items() if f.operation is not None}
            for entry in turn.files.values():
                entry.pending_gap = None
            turn.finished = True

    def begin(
        self,
        session_id: str,
        turn_id: str,
        *,
        initiating_item_id: str | None = None,
        provisional: bool = False,
    ) -> bool:
        """Start a group once; return whether it is the current group."""
        if not session_id or not turn_id:
            raise ValueError("Session and turn IDs must be nonempty")
        with self._lock:
            session = self._sessions.setdefault(session_id, _Session())
            self._sessions.move_to_end(session_id)
            existing = next(
                (
                    turn
                    for turn in session.turns
                    if turn.turn_id == turn_id
                    or turn_id in turn.aliases
                    or (initiating_item_id is not None and turn.canonical_id == initiating_item_id)
                ),
                None,
            )
            if existing is not None:
                if (
                    initiating_item_id == existing.initiating_item_id
                    and turn_id != existing.turn_id
                ):
                    existing.aliases.add(turn_id)
                return session.turns[-1] is existing
            if initiating_item_id is None and any(t.initiating_item_id for t in session.turns):
                self._finish(session)
                return False
            if initiating_item_id is not None:
                session.turns = [t for t in session.turns if t.initiating_item_id is not None]
            self._finish(session)
            session.turns.append(
                _Turn(turn_id, initiating_item_id=initiating_item_id, provisional=provisional)
            )
            del session.turns[: -self._max_turns]
            while len(self._sessions) > self._max_sessions:
                self._sessions.popitem(last=False)
            return True

    def resume(self, session_id: str, turn_id: str) -> None:
        """Reopen only the current human group for a continuation."""
        with self._lock:
            session = self._sessions.get(session_id)
            if (
                session
                and session.turns
                and (
                    turn_id in (session.turns[-1].turn_id, session.turns[-1].canonical_id)
                    or turn_id in session.turns[-1].aliases
                )
            ):
                session.turns[-1].finished = False

    def finish(self, session_id: str) -> None:
        """Close the active turn without discarding its recorded preimages."""
        with self._lock:
            if session := self._sessions.get(session_id):
                self._finish(session)

    def capture(self, session_id: str, path: str, before: str | None, known: bool) -> None:
        """Capture a candidate preimage; known None explicitly means absent.

        Until success is recorded, a retry may replace a failed attempt's candidate.
        After the first successful mutation, even an unknown baseline is immutable.
        """
        norm = self._path(path)
        if norm is None:
            return
        with self._lock:
            session = self._sessions.get(session_id)
            if session is None or not session.turns or session.turns[-1].finished:
                return
            turn = session.turns[-1]
            previous = turn.files.get(norm)
            if previous is not None and previous.operation is not None:
                previous.pending_gap = not (
                    previous.after.known and known and previous.after.before == before
                )
                return
            if previous is None and len(turn.files) >= self._max_paths:
                return
            size = len(before.encode("utf-8", errors="surrogatepass")) if known and before else 0
            reason = None if known else "preimage_unavailable"
            if size > self._max_file_bytes:
                known, reason = False, "file_limit"
            elif (
                session.content_bytes() - (previous.baseline.size if previous else 0) + size
                > self._max_session_bytes
            ):
                known, reason = False, "session_limit"
            baseline = _Baseline(before if known else None, known, size if known else 0, reason)
            turn.files[norm] = _File(baseline, turn.turn_id)

    def record(self, session_id: str, path: str, operation: str) -> None:
        """Record success and capture its after-image; uncaptured creates prove prior absence."""
        if operation not in {"created", "modified", "deleted"}:
            raise ValueError(f"Unsupported file operation: {operation!r}")
        norm = self._path(path)
        if norm is None:
            return
        with self._lock:
            session = self._sessions.get(session_id)
            if session is None or not session.turns or session.turns[-1].finished:
                return
            turn = session.turns[-1]
            entry = turn.files.get(norm)
            if entry is None:
                if len(turn.files) >= self._max_paths:
                    turn.omitted_paths = True
                    return
                known = operation == "created"
                baseline = _Baseline(None, known, reason=None if known else "preimage_unavailable")
                entry = turn.files[norm] = _File(baseline, turn.turn_id)
            if entry.operation is not None and entry.pending_gap is None:
                # A successful create proves absence even when the read failed.
                entry.pending_gap = not (
                    operation == "created" and entry.after.known and entry.after.before is None
                )
            entry.partial = entry.partial or bool(entry.pending_gap) or not entry.baseline.known
            entry.pending_gap = None
            entry.operation = operation
            entry.after = _Baseline(None, False)
            after = self._read_after(path, norm)
            if session.content_bytes() + after.size > self._max_session_bytes:
                after = _Baseline(None, False, reason="after_session_limit")
            entry.after = after
            entry.partial = entry.partial or not after.known
            entry.bytes = after.size if after.known and after.before is not None else None
            entry.modified_at = time.time()

    def known_human_item_ids(self, session_id: str) -> list[str]:
        """Return only groups with an explicit human-input identity."""
        with self._lock:
            session = self._sessions.get(session_id)
            return (
                [
                    turn.canonical_id
                    for turn in session.turns
                    if turn.initiating_item_id is not None and not turn.provisional
                ]
                if session
                else []
            )

    @staticmethod
    def _window(
        session: _Session,
        human_item_ids: list[str] | None,
        human_turn_aliases: dict[str, str] | None = None,
    ) -> list[_Turn]:
        if human_item_ids is None:
            return [turn for turn in session.turns if not turn.provisional]
        aliases = human_turn_aliases or {}
        by_id = {}
        for turn in session.turns:
            if turn.initiating_item_id is None and turn.turn_id not in aliases:
                continue
            canonical_id = aliases.get(turn.canonical_id, turn.canonical_id)
            mapped = (
                replace(
                    turn,
                    initiating_item_id=canonical_id,
                    aliases=turn.aliases | {turn.canonical_id},
                )
                if canonical_id != turn.canonical_id or turn.initiating_item_id is None
                else turn
            )
            if canonical_id not in by_id or canonical_id == turn.canonical_id:
                by_id[canonical_id] = mapped
        return [by_id[item_id] for item_id in human_item_ids if item_id in by_id]

    def _comparison_turns(
        self,
        session: _Session,
        baseline: str,
        turn_id: str | None,
        human_item_ids: list[str] | None,
        human_turn_aliases: dict[str, str] | None = None,
    ) -> list[_Turn]:
        window = self._window(session, human_item_ids, human_turn_aliases)
        if turn_id == "current":
            turn_id = (
                (human_item_ids[-1] if human_item_ids else None)
                if human_item_ids is not None
                else (window[-1].canonical_id if window else None)
            )
            if turn_id is None:
                return []
        if turn_id is not None:
            turn_id = next(
                (
                    turn.canonical_id
                    for turn in window
                    if turn.turn_id == turn_id or turn_id in turn.aliases
                ),
                turn_id,
            )
        if baseline == "session":
            if turn_id is None:
                return window
            if human_item_ids is not None:
                if turn_id not in human_item_ids:
                    return []
                return self._window(
                    session,
                    human_item_ids[: human_item_ids.index(turn_id) + 1],
                    human_turn_aliases,
                )
            for index, turn in enumerate(window):
                if turn.canonical_id == turn_id:
                    return window[: index + 1]
            return []
        for turn in reversed(window):
            if turn_id is not None:
                if turn.canonical_id == turn_id:
                    return [turn]
            elif turn.finished and (turn.files or turn.omitted_paths):
                return [turn]
        return []

    @staticmethod
    def _entries(turns: list[_Turn]) -> dict[str, _File]:
        entries: dict[str, _File] = {}
        for turn in turns:
            for path, entry in turn.files.items():
                if entry.operation is None:
                    continue
                previous = entries.get(path)
                if previous is None:
                    entries[path] = entry
                    continue
                gap = not (
                    previous.after.known
                    and entry.baseline.known
                    and previous.after.before == entry.baseline.before
                )
                entries[path] = replace(
                    entry,
                    baseline=previous.baseline,
                    turn_id=previous.turn_id,
                    partial=previous.partial or entry.partial or gap,
                )
        return entries

    def comparison_metadata(
        self,
        session_id: str,
        baseline: str = "session",
        turn_id: str | None = None,
        human_item_ids: list[str] | None = None,
        human_turn_aliases: dict[str, str] | None = None,
    ) -> dict[str, Any]:
        """Describe bounded captures without claiming complete attribution."""
        with self._lock:
            session = self._sessions.get(session_id)
            turns = (
                [
                    turn
                    for turn in self._window(session, human_item_ids, human_turn_aliases)
                    if not turn.finished
                    or turn.omitted_paths
                    or any(f.operation is not None for f in turn.files.values())
                ]
                if session
                else []
            )
            selected_turns = (
                self._comparison_turns(
                    session, baseline, turn_id, human_item_ids, human_turn_aliases
                )
                if session
                else []
            )
            selected = selected_turns[-1] if selected_turns else None
            entries = self._entries(selected_turns)
            omitted = any(turn.omitted_paths for turn in selected_turns)
            partial = omitted or any(f.partial for f in entries.values())
            available = bool(selected_turns)
            return {
                "source": "agent",
                "turns": [
                    {
                        "id": t.canonical_id,
                        "label": "User turn",
                        "has_changes": any(
                            entry.operation is not None for entry in t.files.values()
                        ),
                        **(
                            {"aliases": sorted((t.aliases | {t.turn_id}) - {t.canonical_id})}
                            if t.aliases or t.turn_id != t.canonical_id
                            else {}
                        ),
                        "finished": t.finished,
                        "created_at": t.created_at,
                        **(
                            {"initiating_item_id": t.initiating_item_id}
                            if t.initiating_item_id
                            else {}
                        ),
                    }
                    for t in reversed(turns)
                ],
                "turn_id": (
                    turn_id
                    if baseline == "session"
                    and human_item_ids is not None
                    and turn_id in human_item_ids
                    else selected.canonical_id
                    if selected
                    else None
                ),
                "coverage": "partial"
                if partial
                else "observed_tools"
                if available
                else "unavailable",
                "warning": (
                    "Capture path limit omitted files."
                    if omitted
                    else "Incomplete capture or interleaved edits."
                    if partial
                    else None
                    if available
                    else "No captured agent history is available for this comparison."
                ),
            }

    def list_files(
        self,
        session_id: str,
        baseline: str = "session",
        turn_id: str | None = None,
        scope: str = "",
        human_item_ids: list[str] | None = None,
        human_turn_aliases: dict[str, str] | None = None,
    ) -> list[dict[str, Any]]:
        """List recorded agent mutations, independent of Git or current disk status."""
        with self._lock:
            session = self._sessions.get(session_id)
            if session is None:
                return []
            records = []
            entries = self._entries(
                self._comparison_turns(
                    session, baseline, turn_id, human_item_ids, human_turn_aliases
                )
            )
            scope_path = Path(scope) if Path(scope).is_absolute() else self.workspace_root / scope
            scope_path = Path(os.path.abspath(scope_path))
            for path, entry in entries.items():
                if not (self.workspace_root / path).is_relative_to(scope_path):
                    continue
                status = entry.operation
                if status is None:
                    continue
                if (
                    not entry.partial
                    and entry.baseline.known
                    and entry.after.known
                    and entry.baseline.before == entry.after.before
                ):
                    continue
                if entry.baseline.known:
                    if entry.baseline.before is None:
                        if status == "deleted":
                            continue
                        status = "created"
                    else:
                        status = "deleted" if status == "deleted" else "modified"
                records.append(
                    {
                        "path": path,
                        "name": Path(path).name,
                        "status": status,
                        "bytes": entry.bytes,
                        "modified_at": entry.modified_at,
                        "lines_added": None,
                        "lines_removed": None,
                        "coverage": "partial" if entry.partial else "observed_tools",
                        "before_known": entry.baseline.known,
                        "after_known": entry.after.known,
                    }
                )
            return sorted(
                records, key=lambda row: (row["modified_at"] or 0, row["path"]), reverse=True
            )

    def lookup(
        self,
        session_id: str,
        path: str,
        last_turn: bool,
        turn_id: str | None = None,
        human_item_ids: list[str] | None = None,
        human_turn_aliases: dict[str, str] | None = None,
    ) -> dict[str, Any] | None:
        """Return a baseline only for recorded mutations, never a Git fallback.

        ``turn_id`` identifies the turn that supplied this baseline.
        Last-turn after-images are captured on record, never read during lookup.
        Session comparisons use the latest captured postimage as well.
        """
        norm = self._path(path)
        if norm is None:
            return None
        with self._lock:
            session = self._sessions.get(session_id)
            if session is None or not session.turns:
                return None
            turns = self._comparison_turns(
                session,
                "last_turn" if last_turn else "session",
                turn_id,
                human_item_ids,
                human_turn_aliases,
            )
            turn = turns[-1] if turns else None
            entries = self._entries(turns)
            entry = entries.get(norm)
            if entry is None or entry.operation is None:
                return None
            return {
                "workspace_root": str(self.workspace_root),
                "path": norm,
                "before": entry.baseline.before,
                "known": entry.baseline.known,
                "reason": entry.baseline.reason,
                "after": entry.after.before,
                "after_known": entry.after.known,
                "after_reason": entry.after.reason,
                "turn_id": next(
                    (group.canonical_id for group in turns if group.turn_id == entry.turn_id),
                    entry.turn_id,
                ),
                "coverage": "partial" if entry.partial else "observed_tools",
                "warning": ("Incomplete capture or interleaved edits." if entry.partial else None),
                "baseline": "last_turn" if last_turn else "session",
                "finished": turn.finished if turn else False,
                "operation": entry.operation,
            }

    def forget(self, session_id: str) -> None:
        """Release session baselines on registry teardown."""
        with self._lock:
            self._sessions.pop(session_id, None)
