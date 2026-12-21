# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
from pathlib import Path

import pytest

from omnigent.harnesses.resume_checkpoint import can_reuse, previous_prefix, save_checkpoint


def test_native_checkpoint_requires_both_histories(tmp_path: Path) -> None:
    native = tmp_path / "session.jsonl"
    native.write_bytes(b"native\n")
    first = {"type": "message", "id": "a", "content": "question"}
    last = {"type": "message", "id": "b", "content": "answer"}
    rows = [first, last]
    scope = {"session_id": "chat", "scope": "provider"}
    assert not can_reuse(native, items=rows, **scope)
    save_checkpoint(native, items=rows, **scope)
    assert can_reuse(native, items=rows, **scope)
    assert can_reuse(native, items=[*rows, {"type": "resource_event"}], **scope)
    assert not can_reuse(native, items=[{**first, "content": "edited"}, last], **scope)
    assert not can_reuse(native, items=[last], **scope)
    assert not can_reuse(native, items=[], **scope)
    assert not can_reuse(native, items=rows, session_id="other", scope="provider")
    assert not can_reuse(native, items=rows, session_id="chat", scope="other")
    updated = [*rows, {"type": "compaction", "summary": "new"}]
    assert not can_reuse(native, items=updated, **scope)
    before = native.stat()
    native.write_bytes(b"native\nnext\n")
    save_checkpoint(native, items=updated, expected_stat=before, **scope)
    assert previous_prefix(native, items=updated, **scope) == (2, 7)
    assert not can_reuse(native, items=updated, **scope)
    native.write_bytes(b"edited\n")
    assert previous_prefix(native, items=rows, **scope) is None


@pytest.mark.parametrize("data", ["{", "null", '{"version": 1}'])
def test_unreadable_checkpoint_cannot_authorize_resume(tmp_path: Path, data: str) -> None:
    native = tmp_path / "session.jsonl"
    native.write_bytes(b"native")
    native.with_suffix(".jsonl.triune-resume").write_text(data)
    assert not can_reuse(native, session_id="chat", scope="local", items=[{"type": "message"}])
