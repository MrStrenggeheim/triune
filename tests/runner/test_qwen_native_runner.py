# Modified for Triune.
"""Unit tests for qwen-native runner-side helpers."""

from __future__ import annotations

import json
import os
from pathlib import Path

import httpx
import pytest

from omnigent.harnesses.qwen_native import bridge as qnb
from omnigent.harnesses.qwen_native.resume import ensure_local_qwen_resume_session
from omnigent.harnesses.replay_budget import budget_text
from omnigent.harnesses.resume_policy import ResumeUnavailable
from omnigent.runner.app import _build_qwen_fork_recording, _persist_qwen_external_session_id


class _RecordingClient:
    """Async httpx-client stub recording PATCHes; returns a chosen status."""

    def __init__(self, status: int = 200) -> None:
        self.patches: list[tuple[str, dict]] = []
        self.params: list[dict[str, str] | None] = []
        self._status = status

    async def patch(
        self,
        url: str,
        *,
        json: dict,
        timeout: float | None = None,
        params: dict[str, str] | None = None,
    ) -> httpx.Response:
        self.patches.append((url, json))
        self.params.append(params)
        return httpx.Response(self._status, request=httpx.Request("PATCH", url))


async def test_persist_external_session_id_patches_session() -> None:
    client = _RecordingClient()
    await _persist_qwen_external_session_id(client, "conv_abc", "qsid-1")  # type: ignore[arg-type]
    assert client.patches == [("/v1/sessions/conv_abc", {"external_session_id": "qsid-1"})]
    assert client.params == [{"include_usage": "false"}]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-4dac67e87c41a0"
)
async def test_persist_external_session_id_noop_without_client() -> None:
    # No server client (e.g. embedded/test runner) → silent no-op, no raise.
    await _persist_qwen_external_session_id(None, "conv_abc", "qsid-1")


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-0028a9dd139b34"
)
async def test_persist_external_session_id_swallows_errors() -> None:
    # Best-effort: a rejected PATCH or transport error must not raise (only
    # resume/fork carry-over degrades, never the live turn).
    rejected = _RecordingClient(status=500)
    await _persist_qwen_external_session_id(rejected, "conv_abc", "qsid-1")  # type: ignore[arg-type]

    class _Boom:
        async def patch(self, *_a: object, **_k: object) -> httpx.Response:
            raise httpx.ConnectError("down")

    await _persist_qwen_external_session_id(_Boom(), "conv_abc", "qsid-1")  # type: ignore[arg-type]


class _ItemsClient:
    """Async httpx-client stub serving one page of session items from GET /items."""

    def __init__(self, items: list[dict]) -> None:
        self._items = items

    async def get(self, url: str, *, params: dict | None = None, **_k: object) -> httpx.Response:
        body = {"data": self._items, "has_more": False}
        return httpx.Response(
            200,
            request=httpx.Request("GET", url),
            json=body,
        )


async def test_build_qwen_fork_recording_writes_recording(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Isolate ~/.qwen at a temp HOME so the synthesized recording lands there.
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: tmp_path))
    workspace = tmp_path / "ws"
    workspace.mkdir()
    items = [
        {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "hi"}]},
        {
            "type": "message",
            "role": "assistant",
            "content": [{"type": "output_text", "text": "hello"}],
        },
    ]
    client = _ItemsClient(items)

    qsid = await _build_qwen_fork_recording(
        client,  # type: ignore[arg-type]
        session_id="conv_fork",
        workspace=str(workspace),
    )

    # Returns the clone's deterministic id, and a resumable recording now exists.
    assert qsid == qnb.qwen_session_id_for_conversation("conv_fork")
    assert qnb.qwen_session_recording_exists(qsid, workspace)
    recording = qnb.qwen_session_recording_path(qsid, workspace)
    types = [json.loads(line)["type"] for line in recording.read_text().splitlines()]
    assert types == ["user", "assistant"]


async def test_build_qwen_fork_recording_returns_none_when_no_items(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Nothing carryable → None so the caller launches fresh (no recording written).
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: tmp_path))
    workspace = tmp_path / "ws"
    workspace.mkdir()
    qsid = await _build_qwen_fork_recording(
        _ItemsClient([]),  # type: ignore[arg-type]
        session_id="conv_empty",
        workspace=str(workspace),
    )
    assert qsid is None
    assert not qnb.qwen_session_recording_exists(
        qnb.qwen_session_id_for_conversation("conv_empty"), workspace
    )


async def test_build_qwen_fork_recording_replaces_stale_recording(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A local recording alone cannot prove continuity with the clone.
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: tmp_path))
    workspace = tmp_path / "ws"
    workspace.mkdir()
    qsid = qnb.qwen_session_id_for_conversation("conv_fork")
    # Simulate qwen's live recording already on disk (a richer transcript than a
    # text-only rebuild would produce).
    recording = qnb.qwen_session_recording_path(qsid, workspace)
    recording.parent.mkdir(parents=True, exist_ok=True)
    sentinel = '{"type":"assistant","message":{"role":"model","parts":[{"text":"LIVE"}]}}\n'
    recording.write_text(sentinel)

    returned = await _build_qwen_fork_recording(
        _ItemsClient(
            [
                {
                    "type": "message",
                    "role": "user",
                    "content": [{"type": "input_text", "text": "rebuilt"}],
                },
                {
                    "type": "message",
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": "ok"}],
                },
            ]
        ),  # type: ignore[arg-type]
        session_id="conv_fork",
        workspace=str(workspace),
    )

    assert returned == qsid
    assert "rebuilt" in recording.read_text()
    assert "LIVE" not in recording.read_text()


async def test_qwen_verifies_appends_and_preserves_recording_on_failed_rebuild(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: tmp_path))
    session_id = "conv_qwen"
    qsid = qnb.qwen_session_id_for_conversation(session_id)
    recording = qnb.qwen_session_recording_path(qsid, tmp_path)
    items = [
        {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "hi"}]},
        {
            "type": "message",
            "role": "assistant",
            "content": [{"type": "output_text", "text": "hello"}],
        },
    ]

    async def restore() -> None:
        identity = await _build_qwen_fork_recording(
            _ItemsClient(items),  # type: ignore[arg-type]
            session_id=session_id,
            workspace=str(tmp_path),
        )
        assert identity == qsid

    await restore()
    before = recording.stat().st_ino
    await restore()
    assert recording.stat().st_ino == before
    items.extend(items.copy())
    records = qnb.qwen_session_records_from_session_items(
        items, qwen_session_id=qsid, cwd=tmp_path
    )
    with recording.open("a") as stream:
        for row in records[2:]:
            stream.write(json.dumps({**row, "native": True}) + "\n")
    await restore()
    assert recording.stat().st_ino == before
    recording.write_text(recording.read_text().replace("hello", "stale", 1))
    await restore()
    assert "stale" not in recording.read_text()
    original = recording.read_bytes()
    items[:] = [dict(items[0], content=[{"type": "input_file"}])]
    with pytest.raises(ResumeUnavailable):
        await restore()
    assert recording.read_bytes() == original


async def test_qwen_budget_rebuilds_linked_dialogue_for_target_window(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: tmp_path))
    session_id = "conv_budget"
    qsid = qnb.qwen_session_id_for_conversation(session_id)
    huge = 'start"' + "x" * 8000 + '"end'
    items = [
        {"type": "message", "id": "large", "role": "user", "content": huge},
        {"type": "message", "role": "assistant", "content": "latest answer"},
        {
            "type": "message",
            "response_id": "branch_reference_boundary",
            "role": "user",
            "content": [
                {"type": "input_text", "text": "keep this boundary"},
                {"type": "input_file", "file_id": "file_123"},
            ],
        },
    ]
    for window in (16000, 1024):
        monkeypatch.setenv("AP_CONTEXT_WINDOW_OVERRIDE", str(window))
        path = await ensure_local_qwen_resume_session(
            _ItemsClient(items),  # type: ignore[arg-type]
            session_id=session_id,
            external_session_id=qsid,
            workspace=tmp_path,
            model="test-model",
        )
        assert path is not None
        rows = [json.loads(line) for line in path.read_text().splitlines()]
        assert [row["type"] for row in rows] == ["user", "assistant", "user"]
        assert [row["parentUuid"] for row in rows] == [None, rows[0]["uuid"], rows[1]["uuid"]]
        texts = [row["message"]["parts"][0]["text"] for row in rows]
        budget_text("\n".join(texts), context_window=window)
        if window == 16000:
            assert texts[0] == huge
        else:
            assert "around_item_id=large" in texts[0]
            assert texts[0].startswith('start"') and texts[0].endswith('"end')
        assert texts[1] == "latest answer"
        assert "keep this boundary" in texts[2] and "file_123" in texts[2]
    assert items[0]["content"] == huge


async def test_qwen_excludes_only_pending_id_after_delayed_snapshot(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: tmp_path))
    committed = {"type": "message", "role": "user", "content": "same text"}
    items = [
        dict(committed, id="covered"),
        dict(committed, id="committed"),
        {
            "type": "compaction",
            "id": "snapshot",
            "last_item_id": "covered",
            "compacted_messages": [{"role": "assistant", "content": "earlier decision"}],
        },
        dict(committed, id="pending"),
    ]
    path = await ensure_local_qwen_resume_session(
        _ItemsClient(items),  # type: ignore[arg-type]
        session_id="conv_pending",
        external_session_id=qnb.qwen_session_id_for_conversation("conv_pending"),
        workspace=tmp_path,
        pending_item_id="pending",
    )
    assert path is not None
    rows = [json.loads(line) for line in path.read_text().splitlines()]
    assert [row["message"] for row in rows] == [
        {"role": "model", "parts": [{"text": "earlier decision"}]},
        {"role": "user", "parts": [{"text": "same text"}]},
    ]
