# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Exercise the published JSONL and its checkpoint with synthetic committed history."""

import json
from copy import deepcopy
from pathlib import Path
from typing import Any

import click
import httpx
import pytest

from omnigent.harnesses.codex_native import main as codex

Item = dict[str, Any]


def message(text: str, role: str = "user") -> Item:
    block = "input_text" if role == "user" else "output_text"
    return {"type": "message", "role": role, "content": [{"type": block, "text": text}]}


def call(key: str, arguments: str = "{}") -> Item:
    return {"type": "function_call", "call_id": key, "name": "shell", "arguments": arguments}


def output(key: str, body: str = "ok") -> Item:
    return {"type": "function_call_output", "call_id": key, "output": body}


async def restore(
    root: Path, items: list[Item], *, require: bool = False, window: int = 10000
) -> list[Item]:
    home = root / "home"
    home.mkdir(exist_ok=True)
    (home / "config.toml").write_text(f"model_context_window = {window}")
    before = deepcopy(items)

    def serve(request: httpx.Request) -> httpx.Response:
        assert "/resources/files/user_file" in request.url.path
        if request.url.path.endswith("/content"):
            return httpx.Response(200, content=b"document")
        return httpx.Response(200, json={"name": "doc.txt", "content_type": "text/plain"})

    async with httpx.AsyncClient(
        base_url="http://test", transport=httpx.MockTransport(serve)
    ) as client:
        path = await codex._ensure_local_codex_resume_rollout(
            client,
            session_id="conv",
            external_session_id="aaaa-1111",
            workspace=root,
            codex_home=home,
            model_provider="test",
            codex_path=None,
            committed_items=items,
            require_committed_history=require,
        )
    assert items == before
    return [json.loads(line) for line in path.read_text().splitlines()]


def payloads(records: list[Item]) -> list[Item]:
    return [row["payload"] for row in records if row["type"] == "response_item"]


async def test_exact_dialogue_and_user_files_survive_checkpoint_reuse(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    dialogue = [message("first"), message("working", "assistant"), message("next")]
    assistant = {**message("done", "assistant"), "phase": "final_answer"}
    items = [*dialogue, deepcopy(assistant), message("read")]
    items[3]["content"].extend({"type": "input_file", "file_id": f"output_{i}"} for i in range(26))
    items[4]["content"].append({"type": "input_file", "file_id": "user_file"})
    records = await restore(tmp_path, items)
    restored = payloads(records)
    assert restored[:-1] == [*dialogue, assistant]
    assert "[Attached:" in restored[-1]["content"][-1]["text"]

    def unexpected(*args: object, **kwargs: object) -> None:
        pytest.fail("Identical committed items should reuse the verified rollout")

    monkeypatch.setattr(codex, "_codex_rollout_records_from_session_items", unexpected)
    assert await restore(tmp_path, items) == records


async def test_delayed_snapshot_keeps_intervening_commits_and_normalizes_calls(
    tmp_path: Path,
) -> None:
    items = [
        {**message("superseded"), "id": "start"},
        {**call("late"), "id": "boundary"},
        message("intervening"),
        output("late"),
        {
            "id": "snapshot",
            "type": "compaction",
            "last_item_id": "boundary",
            "compacted_messages": [
                message("baseline"),
                call("a", "x" * 1060009),
                call("b"),
                output("b"),
                output("a"),
            ],
        },
        *[{"type": "compaction", "summary": "status" * 100} for _ in range(200)],
        message("after"),
    ]
    records = await restore(tmp_path, items)
    snapshot = records[1]["payload"]["replacement_history"]
    assert snapshot[0] == message("baseline")
    assert [row["call_id"] for row in snapshot[1:]] == ["a", "b", "a", "b", "late"]
    assert "too large" in json.loads(snapshot[1]["arguments"])["omitted"]
    assert payloads(records) == [message("intervening"), output("late"), message("after")]
    assert "superseded" not in json.dumps(records)


async def test_cancelled_snapshot_calls_and_incomplete_branch(tmp_path: Path) -> None:
    items = [
        {**call("cancelled"), "response_id": "abort"},
        {"type": "compaction", "compacted_messages": [message("prior"), call("cancelled")]},
        {**message("partial", "assistant"), "response_id": "abort", "interrupted": True},
        {**output("cancelled"), "response_id": "different"},
        call("pending", "do not execute"),
    ]
    records = await restore(tmp_path, items)
    assert records[1]["payload"]["replacement_history"] == [message("prior")]
    assert "cancelled" not in json.dumps(payloads(records))
    assert "do not execute" not in json.dumps(records)
    assert "outcome unknown" in json.dumps(payloads(records))


@pytest.mark.parametrize("require", [True, False])
async def test_interrupted_only_is_inert(tmp_path: Path, require: bool) -> None:
    rows = await restore(
        tmp_path,
        [
            {**message("danger"), "response_id": "abort"},
            {**message("partial", "assistant"), "response_id": "abort", "interrupted": True},
        ],
        require=require,
    )
    assert "omitted" in json.dumps(payloads(rows))
    assert "danger" not in json.dumps(rows)


async def test_reduction_cannot_recover_discarded_provider_data(tmp_path: Path) -> None:
    items = [
        call("late", "A" * 60000),
        {"type": "compaction", "compacted_messages": [call("late", "B" * 60000)]},
        {
            "type": "compaction",
            "compacted_messages": [
                {"type": "compaction", "encrypted_content": "C" * 60000},
            ],
        },
        output("late"),
        message("latest"),
    ]
    records = await restore(tmp_path, items)
    serialized = json.dumps(records)
    assert all(char * 100 not in serialized for char in "ABC")
    assert "omitted" in serialized and "latest" in serialized
    baseline = [
        item
        for record in records
        if record["type"] == "compacted"
        for item in record["payload"]["replacement_history"]
    ]
    tools = [row for row in baseline + payloads(records) if "call_id" in row]
    assert [row["type"] for row in tools] == [
        "function_call",
        "function_call_output",
    ]


async def test_many_small_pairs_and_oversized_turn(tmp_path: Path) -> None:
    items = [row for i in range(3000) for row in (call(str(i)), output(str(i)))]
    rows = payloads(await restore(tmp_path, [*items, message("latest")], window=128000))
    calls = [row["call_id"] for row in rows if row["type"] == "function_call"]
    outputs = [row["call_id"] for row in rows if row["type"] == "function_call_output"]
    assert calls == outputs and len(calls) < 3000
    assert rows[-1] == message("latest")
    records = await restore(tmp_path, [message("start" + "z" * 30000 + "end")])
    assert "omitted" in json.dumps(records)
    assert "z" * 2000 not in json.dumps(records)


async def test_branch_instructions_and_omission_references(tmp_path: Path) -> None:
    boundary = {
        **message("Use the branch cutoff"),
        "id": "boundary",
        "response_id": "branch_reference_boundary",
        "is_meta": True,
    }
    rows = payloads(
        await restore(
            tmp_path,
            [
                boundary,
                {**call("id", "x" * 10000), "id": "local_call"},
                output("id"),
                message("latest"),
            ],
            window=1000,
        )
    )
    assert rows[0] == {**message("Use the branch cutoff"), "id": "boundary"}
    assert "around_item_id=local_call" in rows[1]["arguments"]
    assert rows[1]["id"] == "local_call" and "item_id" not in rows[1]
    assert rows[-1] == message("latest")


async def test_order_late_results_only_within_their_own_boundary(tmp_path: Path) -> None:
    snapshot = [call("a"), call("b"), call("c"), output("c")]
    rows = await restore(
        tmp_path,
        [
            {"type": "compaction", "compacted_messages": snapshot},
            output("b"),
            output("a"),
        ],
    )
    assert rows[1]["payload"]["replacement_history"] == snapshot
    assert payloads(rows) == [output("a"), output("b")]


async def test_repeated_history_cursor_fails_closed() -> None:
    requests = 0

    def serve(request: httpx.Request) -> httpx.Response:
        nonlocal requests
        requests += 1
        assert requests <= 2
        return httpx.Response(
            200, json={"data": [{"id": "first"}], "last_id": "first", "has_more": True}
        )

    async with httpx.AsyncClient(
        base_url="http://test", transport=httpx.MockTransport(serve)
    ) as client:
        with pytest.raises(click.ClickException, match="repeated"):
            await codex._fetch_all_session_items_for_codex_resume(client, "conv")


async def test_stale_page_restarts_from_the_new_revision() -> None:
    stale = {**message("old"), "position": 1, "id": "first"}
    fresh = {**message("new"), "position": 1, "id": "first"}
    revisions = []

    def serve(request: httpx.Request) -> httpx.Response:
        revisions.append(request.url.params["history_revision"])
        if len(revisions) == 2:
            assert request.url.params["after"] == "first"
            return httpx.Response(409)
        assert "after" not in request.url.params
        initial = len(revisions) == 1
        return httpx.Response(
            200,
            json={
                "data": [stale if initial else fresh],
                "history_revision": 5 if initial else 6,
                "history_count": 2 if initial else 1,
                "has_more": initial,
                "last_id": "first",
            },
        )

    async with httpx.AsyncClient(
        base_url="http://test", transport=httpx.MockTransport(serve)
    ) as client:
        rows = await codex._fetch_all_session_items_for_codex_resume(client, "conv")
    assert revisions == ["-1", "5", "-1"]
    assert rows == [fresh]
