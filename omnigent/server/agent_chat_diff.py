"""Compose bounded, persisted patches without consulting a workspace."""

from __future__ import annotations

import difflib
import re
from dataclasses import dataclass, field
from typing import Any

_MAX_BYTES = 4 * 1024 * 1024
_MAX_LINES = 20_000
_MAX_PATCHES = 64
_RANGE = re.compile(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@.*$")
_INDEX = re.compile(r"^index ([0-9a-f]+)\.\.([0-9a-f]+)(?: .*|)$")


class _CompositionLimit(ValueError):
    """A bounded composition cannot retain or reconstruct more evidence."""


@dataclass
class _Patch:
    absent_before: bool = False
    absent_after: bool = False
    old_hash: str | None = None
    new_hash: str | None = None
    old_mode: str | None = None
    new_mode: str | None = None
    hunks: list[tuple[int, int, list[str], list[str]]] = field(default_factory=list)
    supported: bool = True
    valid: bool = True


def _parse(patch: str) -> _Patch:
    result = _Patch()
    lines = patch.split("\n")
    lines = [line + "\n" for line in lines[:-1]] + ([lines[-1]] if lines[-1] else [])
    if len(lines) > _MAX_LINES * 3:
        raise _CompositionLimit("Patch exceeds line limit")
    if "\0" in patch:
        raise ValueError("Invalid text patch")
    index = 0
    while index < len(lines):
        line = lines[index].rstrip("\n")
        index += 1
        if line.startswith("@@"):
            match = _RANGE.fullmatch(line)
            if not match:
                raise ValueError("Invalid hunk header")
            old, old_count, new, new_count = (
                int(value) if value is not None else 1 for value in match.groups()
            )
            if (old_count and not old) or (new_count and not new):
                raise ValueError("Invalid hunk coordinates")
            if max(old, old_count, new, new_count) > _MAX_LINES:
                raise _CompositionLimit("Hunk exceeds composition limit")
            old_lines: list[str] = []
            new_lines: list[str] = []
            while len(old_lines) < old_count or len(new_lines) < new_count:
                if index == len(lines):
                    raise ValueError("Incomplete hunk")
                content = lines[index]
                index += 1
                if not content.startswith((" ", "+", "-")):
                    raise ValueError("Invalid hunk line")
                prefix, value = content[0], content[1:]
                if (
                    index < len(lines)
                    and lines[index].rstrip("\n") == "\\ No newline at end of file"
                ):
                    value = value.removesuffix("\n")
                    index += 1
                if prefix != "+":
                    old_lines.append(value)
                if prefix != "-":
                    new_lines.append(value)
            if len(old_lines) != old_count or len(new_lines) != new_count:
                raise ValueError("Invalid hunk length")
            result.hunks.append(
                (old - bool(old_count), new - bool(new_count), old_lines, new_lines)
            )
        elif line.startswith("index "):
            match = _INDEX.fullmatch(line)
            if match:
                result.old_hash, result.new_hash = match.groups()
        elif line == "--- /dev/null" or line.startswith("new file mode "):
            result.absent_before = True
            if line.startswith("new file mode "):
                result.new_mode = line.removeprefix("new file mode ")
        elif line == "+++ /dev/null" or line.startswith("deleted file mode "):
            result.absent_after = True
            if line.startswith("deleted file mode "):
                result.old_mode = line.removeprefix("deleted file mode ")
        elif not line.startswith(("diff --git ", "--- ", "+++ ")) and line:
            result.supported = False
    if result.old_hash and len(result.old_hash) in (40, 64) and not result.old_hash.strip("0"):
        result.absent_before = True
    if result.new_hash and len(result.new_hash) in (40, 64) and not result.new_hash.strip("0"):
        result.absent_after = True
    if not patch.strip():
        result.valid = False
    if not result.hunks and not (result.old_mode or result.new_mode):
        result.supported = False
    if result.absent_before and result.absent_after:
        raise ValueError("Conflicting file identities")
    return result


def _matches_hash(left: str | None, right: str | None) -> bool:
    """Only full SHA-1/SHA-256 identities prove continuity of unknown lines."""
    return bool(left and len(left) in (40, 64) and left == right and left.strip("0"))


def _conflicting_hash(left: str | None, right: str | None) -> bool:
    """Different prefixes disprove identity; equal prefixes do not prove it."""
    return bool(left and right and not (left.startswith(right) or right.startswith(left)))


def _apply(image: list[str], patch: _Patch, *, reverse: bool = False) -> list[str]:
    output: list[str] = []
    cursor = 0
    for old, new, before, after in patch.hunks:
        if reverse:
            old, new, before, after = new, old, after, before
        if old < cursor or old > len(image) or image[old : old + len(before)] != before:
            raise ValueError("Patch does not match captured image")
        output.extend(image[cursor:old])
        if len(output) != new:
            raise ValueError("Inconsistent hunk coordinates")
        output.extend(after)
        cursor = old + len(before)
    output.extend(image[cursor:])
    if len(output) > _MAX_LINES or sum(map(len, output)) > _MAX_BYTES:
        raise _CompositionLimit("Image exceeds composition limit")
    return output


def _compose_partial(patches: list[_Patch]) -> tuple[list[str], list[str]]:
    """Track unknown original lines by position, never by invented content."""
    original: list[str] = []
    current: list[str] = []
    for patch in patches:
        for old, _, before, _ in patch.hunks:
            missing = old + len(before) - len(current)
            if missing > 0:
                if len(original) + missing > _MAX_LINES:
                    raise _CompositionLimit("Sparse image exceeds composition limit")
                placeholders = [f"\0{i}" for i in range(len(original), len(original) + missing)]
                original.extend(placeholders)
                current.extend(placeholders)
            for pos, value in enumerate(before, old):
                existing = current[pos]
                if existing.startswith("\0"):
                    original[int(existing[1:])] = value
                    current[pos] = value
        current = _apply(current, patch)
    return original, current


def _diff(path: str, before: list[str], after: list[str], *, created: bool, deleted: bool) -> str:
    # Zero context avoids implying unchanged lines that were never captured.
    lines = difflib.unified_diff(
        before,
        after,
        "/dev/null" if created else f"a/{path}",
        "/dev/null" if deleted else f"b/{path}",
        n=0,
    )
    lines = list(lines)
    if any("\0" in line for line in lines):
        raise ValueError("Aggregate would expose uncaptured lines")
    if not lines and (created or deleted):
        old_path = "/dev/null" if created else f"a/{path}"
        new_path = "/dev/null" if deleted else f"b/{path}"
        return f"--- {old_path}\n+++ {new_path}\n"
    return "".join(
        line if line.endswith("\n") else line + "\n\\ No newline at end of file\n"
        for line in lines
    )


def _complete_side(patch: _Patch, *, reverse: bool) -> list[str] | None:
    """Read a complete image only from an explicit absent-side anchor."""
    if not patch.supported or not (patch.absent_after if reverse else patch.absent_before):
        return None
    return _apply([], patch, reverse=reverse)


def _linked(previous: _Patch, following: _Patch) -> bool:
    if previous.absent_after != following.absent_before:
        return False
    if previous.absent_after:
        return True
    if _conflicting_hash(previous.new_hash, following.old_hash):
        return False
    if _matches_hash(previous.new_hash, following.old_hash):
        return True
    # The adjacent complete images can prove continuity without blob identities.
    after = _complete_side(previous, reverse=False)
    before = _complete_side(following, reverse=True)
    return after is not None and before is not None and after == before


def _reconstruct(patches: list[_Patch]) -> tuple[list[str] | None, list[str] | None]:
    """Use the first absent side as an anchor, holding only endpoints and a rolling image."""
    for i, patch in enumerate(patches):
        if patch.absent_before or patch.absent_after:
            anchor = i if patch.absent_before else i + 1
            break
    else:
        return None, None

    before: list[str] = []
    for patch in reversed(patches[:anchor]):
        if patch.absent_after and before:
            raise ValueError("Expected an absent postimage")
        before = _apply(before, patch, reverse=True)
        if patch.absent_before and before:
            raise ValueError("Expected an absent preimage")

    after: list[str] = []
    for patch in patches[anchor:]:
        if patch.absent_before and after:
            raise ValueError("Expected an absent preimage")
        after = _apply(after, patch)
        if patch.absent_after and after:
            raise ValueError("Expected an absent postimage")
    return before, after


def _limit_result() -> dict[str, Any]:
    # The final endpoint and net status are unknown after dropping evidence.
    return {
        "before_known": False,
        "after_known": False,
        "coverage": "partial",
        "warning": "Chat composition limit reached; aggregate and endpoints unavailable.",
    }


class RecordedChatFile:
    """Chronological evidence for one normalized path, not a live file snapshot."""

    def __init__(self) -> None:
        self._patches: list[_Patch] = []
        self._single: str | None = None
        self._size = 0
        self._limited = False

    @property
    def retained_bytes(self) -> int:
        """Conservative byte budget for persisted text retained by this instance."""
        return self._size

    def append(self, patch: str) -> None:
        if self._limited:
            return
        if len(patch) > _MAX_BYTES - self._size or len(self._patches) >= _MAX_PATCHES:
            self._discard_limited()
            return
        size = len(patch.encode("utf-8", errors="surrogatepass"))
        if self._size + size > _MAX_BYTES:
            self._discard_limited()
            return
        self._size += size
        try:
            parsed = _parse(patch)
        except _CompositionLimit:
            self._discard_limited()
            return
        except ValueError:
            parsed = _Patch(supported=False, valid=False)
        self._single = patch if not self._patches else None
        self._patches.append(parsed)

    def _discard_limited(self) -> None:
        self._limited = True
        self._patches.clear()
        self._single = None
        self._size = 0

    def result(self, path: str) -> dict[str, Any] | None:
        if self._limited:
            return _limit_result()
        try:
            return self._result(path)
        except _CompositionLimit:
            return _limit_result()

    def _result(self, path: str) -> dict[str, Any] | None:
        if not self._patches:
            return None
        first, last = self._patches[0], self._patches[-1]
        created, deleted = first.absent_before, last.absent_after
        before: list[str] | None = [] if created else None
        after: list[str] | None = [] if deleted else None
        # Keep independently proven complete endpoints even if the middle is unknown.
        if not created:
            try:
                before = _complete_side(first, reverse=True)
            except _CompositionLimit:
                raise
            except ValueError:
                pass
        if not deleted:
            try:
                after = _complete_side(last, reverse=False)
            except _CompositionLimit:
                raise
            except ValueError:
                pass
        continuous = all(p.supported for p in self._patches)
        warning = "Persisted patches only; unobserved edits and attribution are unknown."
        aggregate: str | None = None
        if continuous:
            try:
                continuous = all(
                    _linked(previous, following)
                    for previous, following in zip(self._patches, self._patches[1:], strict=False)
                )
                if continuous:
                    before, after = _reconstruct(self._patches)
            except _CompositionLimit:
                raise
            except ValueError:
                continuous = False
        mode_change = (
            first.old_mode is not None
            and last.new_mode is not None
            and first.old_mode != last.new_mode
        )
        if continuous and not mode_change and all(p.supported for p in self._patches):
            if created and deleted:
                return None
            if (
                not created
                and not deleted
                and before is not None
                and before == after
                and not _conflicting_hash(first.old_hash, last.new_hash)
            ):
                return None
            if before is not None and after is not None:
                aggregate = _diff(path, before, after, created=created, deleted=deleted) or None
            elif not any(p.absent_before or p.absent_after for p in self._patches):
                try:
                    original, current = _compose_partial(self._patches)
                    if _matches_hash(first.old_hash, last.new_hash):
                        if original == current:
                            return None
                        raise ValueError("Conflicting endpoint hashes")
                    aggregate = (
                        _diff(path, original, current, created=False, deleted=False) or None
                    )
                except _CompositionLimit:
                    raise
                except ValueError:
                    continuous = False
        if self._single and first.valid:
            continuous = True
            aggregate = self._single
        if not continuous:
            warning = (
                "Persisted patch continuity is incomplete or external changes may have "
                "intervened; "
                "aggregate unavailable."
            )
        elif aggregate is not None and (before is None or after is None):
            warning = (
                "Persisted patch only; full historical file images and attribution "
                "are unavailable."
            )
        elif aggregate is None:
            warning = (
                "Persisted patches do not establish a complete aggregate or full historical "
                "images."
            )
        return {
            "status": "created"
            if created and not deleted
            else "deleted"
            if deleted and not created
            else "modified",
            **({"before": None if created else "".join(before)} if before is not None else {}),
            **({"after": None if deleted else "".join(after)} if after is not None else {}),
            "before_known": before is not None,
            "after_known": after is not None,
            "coverage": "recorded-chat-diff" if aggregate is not None else "partial",
            "warning": warning,
            **({"patch": aggregate} if aggregate is not None else {}),
        }
