# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Validate the committed revision at rollout publication and reuse."""

from copy import deepcopy
from pathlib import Path

import click
import httpx
import pytest

from omnigent.harnesses.codex_native import main as codex


@pytest.mark.parametrize("mode", ["rebuild", "prefetch", "reuse"])
async def test_edit_during_attachment_restore(tmp_path: Path, mode: str) -> None:
    revision = 0
    edit = False
    requests = []
    home = tmp_path / "home"
    home.mkdir()

    def serve(request: httpx.Request) -> httpx.Response:
        nonlocal revision, edit
        if request.url.path.endswith("/content"):
            requests.append("attachment")
            if edit:
                revision += 1
                edit = False
            return httpx.Response(200, content=b"document")
        if "/resources/files/" in request.url.path:
            return httpx.Response(200, json={"name": "doc.txt", "content_type": "text/plain"})
        assert request.url.path == "/v1/sessions/conv/items"
        params = request.url.params
        requested = int(params["history_revision"])
        requests.append(requested)
        if requested != -1:
            assert params["limit"] == "1" and params["after"] == "tail"
            if requested != revision:
                staged = list(home.rglob("*.tmp"))
                assert len(staged) == (0 if mode == "reuse" else 1)
                if staged:
                    assert "decision-0" in staged[0].read_text()
                if mode != "prefetch":
                    return httpx.Response(409)
        elif len(requests) > 1:
            assert not list(home.rglob("*.tmp"))
            assert bool(list(home.rglob("*.jsonl"))) == (mode == "reuse")
        rows = [
            {
                "type": "message",
                "role": "user",
                "id": "first",
                "position": 1,
                "content": [
                    {"type": "input_text", "text": f"decision-{revision}"},
                    {"type": "input_file", "file_id": "doc"},
                ],
            },
            {
                "type": "message",
                "role": "assistant",
                "id": "tail",
                "position": 2,
                "content": [{"type": "output_text", "text": "unchanged"}],
            },
        ]
        return httpx.Response(
            200,
            json={
                "data": rows if requested == -1 else [],
                "last_id": "tail" if requested == -1 else None,
                "history_revision": revision,
                "history_count": len(rows),
                "has_more": False,
            },
        )

    async with httpx.AsyncClient(
        base_url="http://test", transport=httpx.MockTransport(serve)
    ) as client:

        async def restore() -> Path:
            items = None
            if mode == "prefetch":
                items = await codex._fetch_all_session_items_for_codex_resume(client, "conv")
            before = deepcopy(items)
            path = await codex._ensure_local_codex_resume_rollout(
                client,
                session_id="conv",
                external_session_id="aaaa-1111",
                workspace=tmp_path,
                codex_home=home,
                model_provider="test",
                codex_path=None,
                committed_items=items,
                require_committed_history=mode == "prefetch",
            )
            assert items == before
            return path

        if mode == "reuse":
            await restore()
            requests.clear()
        edit = True
        path = await restore()
        assert requests == [-1, "attachment", 0, -1, "attachment", 1]
        assert "decision-1" in path.read_text() and "decision-0" not in path.read_text()
        requests.clear()
        prior = path.stat()
        assert await restore() == path
        assert requests == [-1, "attachment", 1]
        if mode != "prefetch":
            assert path.stat().st_ino == prior.st_ino


@pytest.mark.parametrize(
    ("status", "error"), [(200, "checkpoint"), (403, "403"), (409, "changed")]
)
async def test_failed_validation_preserves_existing_rollout(
    tmp_path: Path, status: int, error: str
) -> None:
    target = tmp_path / "sessions" / "rollout-old-aaaa-1111.jsonl"
    target.parent.mkdir()
    target.write_text("original")
    revisions = []

    def serve(request: httpx.Request) -> httpx.Response:
        revision = int(request.url.params["history_revision"])
        revisions.append(revision)
        if revision != -1:
            assert "after" not in request.url.params
            return httpx.Response(status, json={"data": [], "has_more": False})
        return httpx.Response(
            200, json={"data": [], "history_revision": 0, "history_count": 0, "has_more": False}
        )

    async with httpx.AsyncClient(
        base_url="http://test", transport=httpx.MockTransport(serve)
    ) as client:
        with pytest.raises(click.ClickException, match=error):
            await codex._ensure_local_codex_resume_rollout(
                client,
                session_id="conv",
                external_session_id="aaaa-1111",
                workspace=tmp_path,
                codex_home=tmp_path,
                model_provider="test",
                codex_path=None,
            )
    assert revisions == [-1, 0] * (2 if status == 409 else 1)
    assert target.read_text() == "original"
    assert list(tmp_path.rglob("*.jsonl")) == [target]
    assert not list(tmp_path.rglob("*.tmp"))
    assert not list(tmp_path.rglob("*.triune-resume"))
