# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Bind a verified native history prefix to the corresponding committed context.

Only the adapter can establish equivalence when it writes a baseline or confirms
a completed turn. Recheck both sides at resume, including edits before the tail.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import tempfile
from itertools import islice
from pathlib import Path

from omnigent.util.json_types import JsonObject

_logger = logging.getLogger(__name__)


def _revision(items: list[JsonObject]) -> tuple[int, str]:
    # Hash the actual attachment reference on its message. Upload/terminal
    # registration on its own does not change model history.
    digest = hashlib.sha256()
    count = 0
    for item in items:
        if item.get("type") == "resource_event":
            continue
        digest.update(json.dumps(item, sort_keys=True, separators=(",", ":")).encode())
        digest.update(b"\n")
        count += 1
    return count, digest.hexdigest()


def _checkpoint(path: Path) -> Path:
    return path.with_name(path.name + ".triune-resume")


def has_checkpoint(path: Path) -> bool:
    """Distinguish a legacy recording from one whose known baseline changed."""
    return _checkpoint(path).exists()


def _fingerprint(path: Path, size: int) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        while size:
            block = stream.read(min(size, 1024 * 1024))
            if not block:
                raise ValueError("Native transcript ended before the checkpoint")
            digest.update(block)
            size -= len(block)
    return digest.hexdigest()


def _identity(stat: os.stat_result) -> tuple[int, ...]:
    return stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns


def save_checkpoint(
    path: Path,
    *,
    session_id: str,
    items: list[JsonObject],
    scope: str,
    expected_stat: os.stat_result | None = None,
) -> None:
    """Save only a prefix the caller has confirmed on both sides."""
    try:
        initial = expected_stat or path.stat()
        count, revision = _revision(items)
        if not count or not initial.st_size:
            return
        data = {
            "version": 1,
            "session": session_id,
            "scope": scope,
            "path": str(path.resolve()),
            "count": count,
            "revision": revision,
            "size": initial.st_size,
            "native": _fingerprint(path, initial.st_size),
        }
        with tempfile.NamedTemporaryFile(dir=path.parent, mode="w", delete=False) as stream:
            tmp = Path(stream.name)
            try:
                json.dump(data, stream)
                stream.flush()
                if _identity(path.stat()) == _identity(initial):
                    tmp.replace(_checkpoint(path))
            finally:
                tmp.unlink(missing_ok=True)
    except (OSError, ValueError):
        _logger.warning(
            "Could not save native resume checkpoint for %s", session_id, exc_info=True
        )


def previous_prefix(
    path: Path, *, session_id: str, items: list[JsonObject], scope: str
) -> tuple[int, int] | None:
    """Return matching raw server and native byte offsets for suffix validation."""
    try:
        data = json.loads(_checkpoint(path).read_text())
        if not isinstance(data, dict) or (
            data.get("version") != 1
            or data.get("session") != session_id
            or data.get("scope") != scope
            or data.get("path") != str(path.resolve())
        ):
            return None
        count, size = data["count"], data["size"]
        initial = path.stat()
        if (
            type(count) is not int
            or type(size) is not int
            or not (0 < count <= len(items) and 0 < size <= initial.st_size)
        ):
            return None
        positions = (i for i, item in enumerate(items) if item.get("type") != "resource_event")
        index = next(islice(positions, count, None), len(items))
        if _revision(items[:index]) != (count, data["revision"]):
            return None
        if _fingerprint(path, size) != data["native"] or _identity(path.stat()) != _identity(
            initial
        ):
            return None
        return index, size
    except FileNotFoundError:
        return None
    except (OSError, ValueError, KeyError):
        _logger.warning("Invalid native resume checkpoint for %s", session_id, exc_info=True)
        return None


def can_reuse(path: Path, *, session_id: str, items: list[JsonObject], scope: str) -> bool:
    """Require an exact, complete match before returning the existing file."""
    prefix = previous_prefix(path, session_id=session_id, items=items, scope=scope)
    if prefix is None:
        return False
    try:
        return prefix == (len(items), path.stat().st_size)
    except OSError:
        _logger.warning("Native history unavailable for %s", session_id, exc_info=True)
        return False
