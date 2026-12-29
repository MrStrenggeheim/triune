# Modified for Triune.
"""Prospective baselines preserve uncertainty and turn boundaries."""

import os
from pathlib import Path

import pytest

from triune.runtime.turn_file_baselines import TurnFileBaselines


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-0292700a2ec51b"
)
def test_capture_keeps_its_initiating_item_when_the_same_turn_begins_again(tmp_path: Path):
    history = TurnFileBaselines(tmp_path)
    history.begin("session", "capture", initiating_item_id="initial")
    history.begin("session", "capture", initiating_item_id="steering")
    row = history.comparison_metadata("session")["turns"][0]
    assert row["id"] == "initial"
    assert row["aliases"] == ["capture"]
    assert row["initiating_item_id"] == "initial"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-8b03352b532361"
)
def test_successive_turns_keep_distinct_turn_and_session_preimages(tmp_path: Path) -> None:
    history = TurnFileBaselines(tmp_path)
    history.begin("session", "one")
    history.capture("session", "file", "A", known=True)
    assert history.lookup("session", "file", last_turn=True, turn_id="current") is None
    history.record("session", "file", "modified")
    history.capture("session", "file", "B", known=True)
    history.record("session", "file", "modified")
    history.finish("session")
    history.begin("session", "two")
    history.capture("session", "file", "B", known=True)
    history.record("session", "file", "modified")
    current = history.lookup("session", "file", last_turn=True, turn_id="current")
    session = history.lookup("session", "file", last_turn=False)
    assert current is not None and session is not None
    assert (current["before"], current["turn_id"], current["finished"]) == ("B", "two", False)
    assert (session["before"], session["turn_id"]) == ("A", "one")
    assert current["coverage"] == "observed_tools"
    history.finish("session")
    assert history.lookup("session", "file", True, "current")["finished"] is True


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-03fd583fd84c68"
)
def test_no_implicit_turn_and_empty_turn_does_not_inherit_changes(tmp_path: Path) -> None:
    history = TurnFileBaselines(tmp_path)
    history.capture("session", "file", "old", True)
    history.record("session", "file", "modified")
    assert history.lookup("session", "file", True, "current") is None
    history.begin("session", "one")
    history.record("session", "file", "created")
    history.begin("session", "two")
    assert history.lookup("session", "file", True, "current") is None
    assert history.lookup("session", "file", False)["known"] is True


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-62f7bcc1fff097"
)
def test_begin_replays_and_late_capture_do_not_reset_completed_turn(tmp_path: Path) -> None:
    history = TurnFileBaselines(tmp_path)
    history.begin("session", "one")
    history.capture("session", "file", "before", True)
    history.record("session", "file", "modified")
    history.begin("session", "one")
    history.finish("session")
    history.begin("session", "one")
    history.capture("session", "file", "after", True)
    history.record("session", "other", "created")
    result = history.lookup("session", "file", True, "current")
    assert result is not None and result["before"] == "before" and result["finished"]
    assert history.lookup("session", "other", True, "current") is None


@pytest.mark.parametrize("operation", ["modified", "deleted"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-dd6f17c8e80ff7"
)
def test_missing_preimage_stays_unknown_after_later_capture(
    tmp_path: Path, operation: str
) -> None:
    history = TurnFileBaselines(tmp_path)
    history.begin("session", "one")
    history.record("session", "file", operation)
    history.capture("session", "file", "too late", True)
    result = history.lookup("session", "file", True, "current")
    assert result is not None
    assert (result["known"], result["before"], result["reason"]) == (
        False,
        None,
        "preimage_unavailable",
    )
    history.begin("session", "two")
    history.capture("session", "file", "new preimage", True)
    history.record("session", "file", "modified")
    assert history.lookup("session", "file", True, "current")["known"] is True
    assert history.lookup("session", "file", False)["known"] is False


@pytest.mark.parametrize("explicit_unknown", [False, True])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-5d90bc0b3972cf"
)
def test_creation_proves_absence_only_without_explicit_capture(
    tmp_path: Path, explicit_unknown: bool
) -> None:
    history = TurnFileBaselines(tmp_path)
    history.begin("session", "one")
    if explicit_unknown:
        history.capture("session", "file", None, False)
    history.record("session", "file", "created")
    history.capture("session", "file", "new file", True)
    history.record("session", "file", "deleted")
    result = history.lookup("session", "file", True, "current")
    assert result is not None
    assert result["before"] is None and result["known"] is not explicit_unknown
    assert result["operation"] == "deleted"


def test_failed_attempt_is_invisible_and_retry_captures_fresh_content(tmp_path: Path) -> None:
    history = TurnFileBaselines(tmp_path)
    history.begin("session", "one")
    history.capture("session", "file", "failed attempt", True)
    history.capture("session", "file", "fresh retry", True)
    history.record("session", "file", "modified")
    history.capture("session", "failed", "not changed", True)
    history.finish("session")
    assert history.lookup("session", "file", True, "current")["before"] == "fresh retry"
    assert history.lookup("session", "failed", True, "current") is None
    assert history.lookup("session", "failed", False) is None


def test_normalization_workspace_and_session_isolation(tmp_path: Path) -> None:
    left = TurnFileBaselines(tmp_path / "left")
    right = TurnFileBaselines(tmp_path / "right")
    for history, text in [(left, "left"), (right, "right")]:
        history.begin("same-session", "turn")
        history.capture("same-session", "dir/../file", text, True)
        history.record("same-session", str(history.workspace_root / "file"), "modified")
        assert history.lookup("same-session", "file", True, "current")["before"] == text
        assert history.lookup("different-session", "file", True, "current") is None
        assert history.lookup("same-session", "../file", True, "current") is None
    left.forget("same-session")
    assert left.lookup("same-session", "file", True, "current") is None
    assert right.lookup("same-session", "file", True, "current")["before"] == "right"


def test_byte_limits_preserve_unknown_without_truncation(tmp_path: Path) -> None:
    history = TurnFileBaselines(tmp_path, max_file_bytes=4, max_session_bytes=6)
    history.begin("session", "one")
    for path, text in [("first", "1234"), ("large", "ééé"), ("total", "123")]:
        history.capture("session", path, text, True)
        history.record("session", path, "modified")
    assert history.lookup("session", "first", True, "current")["before"] == "1234"
    for path, reason in [("large", "file_limit"), ("total", "session_limit")]:
        result = history.lookup("session", path, True, "current")
        assert result is not None
        assert (result["known"], result["before"], result["reason"]) == (False, None, reason)


def test_two_turn_retention_releases_unreferenced_contents(tmp_path: Path) -> None:
    history = TurnFileBaselines(tmp_path, max_file_bytes=4, max_session_bytes=12, max_turns=2)
    for number, text in enumerate(["AAAA", "BBBB", "CCCC", "DDDD"], 1):
        history.begin("session", str(number))
        history.capture("session", "file", text, True)
        history.record("session", "file", "modified")
        assert history.lookup("session", "file", True, "current")["before"] == text
    assert history.lookup("session", "file", False)["before"] == "CCCC"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-c19c13133af185"
)
def test_session_and_path_caps_bound_metadata(tmp_path: Path) -> None:
    history = TurnFileBaselines(tmp_path, max_sessions=1, max_paths=1)
    history.begin("old", "one")
    history.record("old", "file", "created")
    history.begin("new", "one")
    history.record("new", "file", "created")
    history.record("new", "overflow", "created")
    assert history.lookup("old", "file", True, "current") is None
    assert history.lookup("new", "file", True, "current") is not None
    assert history.lookup("new", "overflow", True, "current") is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-10ea775f6843cd"
)
def test_invalid_operation_does_not_record_a_mutation(tmp_path: Path) -> None:
    history = TurnFileBaselines(tmp_path)
    history.begin("session", "one")
    with pytest.raises(ValueError, match="Unsupported file operation"):
        history.record("session", "file", "renamed")
    assert history.lookup("session", "file", True, "current") is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-df24c869876269"
)
def test_last_turn_after_image_is_frozen_across_external_edits_and_later_turns(
    tmp_path: Path,
) -> None:
    history = TurnFileBaselines(tmp_path)
    file = tmp_path / "file"
    history.begin("session", "one")
    history.capture("session", "file", "A", True)
    file.write_text("B")
    history.record("session", "file", "modified")
    history.finish("session")
    file.write_text("external")
    first = history.lookup("session", "file", True, "current")
    assert first is not None
    assert (first["before"], first["after"], first["after_known"]) == ("A", "B", True)
    history.begin("session", "two")
    history.capture("session", "file", "external", True)
    file.write_text("C")
    history.record("session", "file", "modified")
    history.finish("session")
    file.write_text("later")
    second = history.lookup("session", "file", True, "current")
    assert second is not None
    assert (second["before"], second["after"], second["after_known"]) == ("external", "C", True)
    assert first["after"] == "B"
    session = history.lookup("session", "file", False)
    assert session is not None and session["before"] == "A" and session["after_known"] is True


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-ae946e63d4550a"
)
def test_repeated_success_updates_after_until_finish_and_deletion_is_known_absent(
    tmp_path: Path,
) -> None:
    history = TurnFileBaselines(tmp_path)
    history.begin("session", "one")
    file = tmp_path / "file"
    file.write_text("created")
    history.record("session", "file", "created")
    file.write_text("edited")
    history.record("session", "file", "modified")
    assert history.lookup("session", "file", True, "current")["after"] == "edited"
    file.unlink()
    history.record("session", "file", "deleted")
    history.finish("session")
    result = history.lookup("session", "file", True, "current")
    assert result is not None
    assert (result["known"], result["before"], result["after_known"], result["after"]) == (
        True,
        None,
        True,
        None,
    )


@pytest.mark.parametrize("kind", ["symlink", "directory", "binary", "large"])
def test_unsafe_or_unrepresentable_after_image_is_explicitly_unknown(
    tmp_path: Path, kind: str
) -> None:
    history = TurnFileBaselines(tmp_path, max_file_bytes=4)
    file = tmp_path / "file"
    if kind == "symlink":
        (tmp_path / "target").write_text("safe")
        file.symlink_to("target")
    elif kind == "directory":
        file.mkdir()
    elif kind == "binary":
        file.write_bytes(b"\xff")
    else:
        file.write_text("12345")
    history.begin("session", "one")
    history.capture("session", "file", "old", True)
    history.record("session", "file", "modified")
    result = history.lookup("session", "file", True, "current")
    assert result is not None
    assert result["after_known"] is False and result["after"] is None
    assert result["after_reason"] is not None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-187a6cba71a5c3"
)
def test_after_image_counts_toward_session_budget_and_is_replaced_not_accumulated(
    tmp_path: Path,
) -> None:
    history = TurnFileBaselines(tmp_path, max_file_bytes=4, max_session_bytes=6)
    history.begin("session", "one")
    file = tmp_path / "file"
    history.capture("session", "file", "1234", True)
    file.write_text("123")
    history.record("session", "file", "modified")
    assert (
        history.lookup("session", "file", True, "current")["after_reason"] == "after_session_limit"
    )
    file.write_text("12")
    history.record("session", "file", "modified")
    assert history.lookup("session", "file", True, "current")["after"] == "12"
    file.write_text("34")
    history.record("session", "file", "modified")
    assert history.lookup("session", "file", True, "current")["after"] == "34"


@pytest.mark.parametrize(
    ("known", "before", "operations", "expected"),
    [
        (True, None, ["created", "modified"], "created"),
        (True, None, ["created", "deleted"], None),
        (True, "old", ["deleted"], "deleted"),
        (True, "", ["deleted", "created"], "modified"),
        (False, None, ["modified", "created"], "created"),
        (False, None, ["created", "deleted"], "deleted"),
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-4fd3b74ede6e19"
)
def test_agent_listing_uses_first_session_baseline_and_last_operation(
    tmp_path: Path, known: bool, before: str | None, operations: list[str], expected: str | None
) -> None:
    history = TurnFileBaselines(tmp_path)
    for index, operation in enumerate(operations):
        history.begin("session", str(index))
        if index == 0:
            history.capture("session", "dir/file", before, known)
        history.record("session", "dir/file", operation)
        history.finish("session")
    rows = history.list_files("session")
    assert [row["status"] for row in rows] == ([] if expected is None else [expected])
    if rows:
        assert rows[0]["path"] == "dir/file" and rows[0]["name"] == "file"
        assert rows[0]["lines_added"] is None and rows[0]["lines_removed"] is None
    assert history.list_files("other-session") == []


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-501680a516b57a"
)
def test_agent_listing_metadata_is_recorded_and_sorted_without_rechecking_disk(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from triune.runtime import turn_file_baselines

    history = TurnFileBaselines(tmp_path)
    history.begin("session", "one")
    history.capture("session", "pending", "failed attempt", True)
    for timestamp, path, text in [
        (10, "first", "one"),
        (20, "second", "two"),
        (30, "first", "new"),
    ]:
        (tmp_path / path).write_text(text)
        monkeypatch.setattr(
            turn_file_baselines.time, "time", lambda timestamp=timestamp: timestamp
        )
        history.record("session", path, "modified")
    history.finish("session")
    (tmp_path / "first").write_text("unattributed external edit")
    rows = history.list_files("session")
    assert [(row["path"], row["modified_at"], row["bytes"]) for row in rows] == [
        ("first", 30, 3),
        ("second", 20, 3),
    ]
    rows[0]["status"] = "deleted"
    assert history.list_files("session")[0]["status"] == "modified"


def test_default_last_turn_is_completed_and_current_is_explicit(tmp_path: Path) -> None:
    history = TurnFileBaselines(tmp_path)
    file = tmp_path / "file"
    history.begin("session", "one")
    history.capture("session", "file", "A", True)
    file.write_text("B")
    history.record("session", "file", "modified")
    assert history.lookup("session", "file", True) is None
    assert history.list_files("session", "last_turn") == []
    assert history.comparison_metadata("session")["turns"][0]["finished"] is False
    history.finish("session")
    history.begin("session", "two")
    history.capture("session", "file", "B", True)
    file.write_text("C")
    history.record("session", "file", "modified")
    assert history.lookup("session", "file", True)["turn_id"] == "one"
    assert history.lookup("session", "file", True, "current")["turn_id"] == "two"
    assert history.lookup("session", "file", True, "one")["after"] == "B"
    assert history.lookup("session", "file", True, "missing") is None
    assert history.list_files("session", "last_turn", "missing") == []
    history.finish("session")
    assert history.lookup("session", "file", True)["turn_id"] == "two"
    assert all(t["created_at"] > 0 for t in history.comparison_metadata("session")["turns"])


def test_twenty_selectable_turns_scopes_and_frozen_session_postimage(tmp_path: Path) -> None:
    history = TurnFileBaselines(tmp_path)
    for index in range(24):
        history.begin("session", str(index))
        path = f"inside/{index}"
        (tmp_path / "inside").mkdir(exist_ok=True)
        (tmp_path / path).write_text(str(index))
        history.record("session", path, "created")
        history.finish("session")
    metadata = history.comparison_metadata("session")
    assert len(metadata["turns"]) == 20
    assert history.lookup("session", "inside/0", True, "0") is None
    assert history.lookup("session", "inside/4", True, "4")["after"] == "4"
    assert history.lookup("session", "inside/0", False) is None
    (tmp_path / "inside/4").write_text("manual change")
    assert history.lookup("session", "inside/4", False)["after"] == "4"
    assert len(history.list_files("session", scope=str(tmp_path / "inside"))) == 20
    assert history.list_files("session", scope="insid") == []
    assert history.list_files("session", "last_turn", "4", "inside/5") == []


@pytest.mark.parametrize("same_turn", [False, True])
def test_interleaved_external_preimage_marks_session_partial(
    tmp_path: Path, same_turn: bool
) -> None:
    history = TurnFileBaselines(tmp_path)
    file = tmp_path / "file"
    history.begin("session", "one")
    history.capture("session", "file", "A", True)
    file.write_text("B")
    history.record("session", "file", "modified")
    if not same_turn:
        history.finish("session")
        history.begin("session", "two")
    file.write_text("manual C")
    history.capture("session", "file", "manual C", True)
    file.write_text("agent D")
    history.record("session", "file", "modified")
    history.finish("session")
    session = history.lookup("session", "file", False)
    assert (session["before"], session["after"], session["coverage"]) == (
        "A",
        "agent D",
        "partial",
    )
    assert session["warning"] == "Incomplete capture or interleaved edits."
    assert "interleaved" in history.comparison_metadata("session")["warning"]
    latest = history.lookup("session", "file", True)
    if not same_turn:
        assert (latest["before"], latest["after"], latest["coverage"]) == (
            "manual C",
            "agent D",
            "observed_tools",
        )
    file.write_text("later external E")
    assert history.lookup("session", "file", False)["after"] == "agent D"


def test_chat_rebases_to_retained_window_and_respects_cutoff(tmp_path: Path) -> None:
    history = TurnFileBaselines(tmp_path)
    file = tmp_path / "file"
    for index, before, after in [(0, "original", "first"), (1, "first", "second")]:
        history.begin("session", str(index))
        history.capture("session", "file", before, True)
        file.write_text(after)
        history.record("session", "file", "modified")
        history.finish("session")
    for index in range(2, 20):
        history.begin("session", str(index))
        history.finish("session")
    assert history.lookup("session", "file", False)["before"] == "original"
    history.begin("session", "20")
    history.capture("session", "file", "second", True)
    file.write_text("original")
    history.record("session", "file", "modified")
    history.finish("session")
    historical = history.lookup("session", "file", False, "1")
    assert (historical["before"], historical["after"]) == ("first", "second")
    latest = history.lookup("session", "file", False, "20")
    assert (latest["before"], latest["after"], latest["coverage"]) == (
        "first",
        "original",
        "observed_tools",
    )
    assert history.list_files("session")[0]["status"] == "modified"
    assert history.lookup("session", "file", False, "0") is None


def test_net_revert_and_delete_recreate_use_captured_images(tmp_path: Path) -> None:
    history = TurnFileBaselines(tmp_path)
    file = tmp_path / "file"
    file.write_text("original")
    history.begin("session", "one")
    history.capture("session", "file", "original", True)
    file.unlink()
    history.record("session", "file", "deleted")
    file.write_text("replacement")
    history.record("session", "file", "created")
    assert history.list_files("session", "last_turn", "current")[0]["status"] == "modified"
    assert history.lookup("session", "file", True, "current")["coverage"] == "observed_tools"
    history.finish("session")
    history.begin("session", "two")
    history.capture("session", "file", "replacement", True)
    file.write_text("original")
    history.record("session", "file", "modified")
    history.finish("session")
    assert history.list_files("session") == []
    assert history.list_files("session", "session", "two") == []
    assert history.list_files("session", "session", "one")[0]["status"] == "modified"
    assert history.list_files("session", "last_turn", "two")[0]["status"] == "modified"


def test_chat_coverage_after_empty_turns_evict_the_last_edit(tmp_path: Path) -> None:
    history = TurnFileBaselines(tmp_path, max_turns=2, max_paths=1)
    history.begin("session", "edit")
    (tmp_path / "first").write_text("first")
    history.record("session", "first", "created")
    history.record("session", "omitted", "created")
    assert history.comparison_metadata("session")["coverage"] == "partial"
    for turn in ("empty1", "empty2"):
        history.begin("session", turn)
        history.finish("session")
    meta = history.comparison_metadata("session")
    assert meta["turns"] == [] and meta["coverage"] == "observed_tools"
    assert meta["warning"] is None
    assert history.list_files("session") == []
    history.begin("session", "next")
    (tmp_path / "second").write_text("second")
    history.record("session", "second", "created")
    assert history.comparison_metadata("session")["coverage"] == "observed_tools"
    assert [row["path"] for row in history.list_files("session")] == ["second"]


def test_human_group_continuation_and_authoritative_window(tmp_path: Path) -> None:
    history = TurnFileBaselines(tmp_path)
    file = tmp_path / "file"
    history.begin("session", "legacy", initiating_item_id="human1")
    history.capture("session", "file", "A", True)
    file.write_text("B")
    history.record("session", "file", "modified")
    history.finish("session")
    assert history.begin("session", "legacy-cont", initiating_item_id="human1")
    history.resume("session", "legacy-cont")
    history.capture("session", "file", "B", True)
    file.write_text("C")
    history.record("session", "file", "modified")
    history.finish("session")
    window = ["human1", "human2"]
    meta = history.comparison_metadata("session", human_item_ids=window)
    assert [row["id"] for row in meta["turns"]] == ["human1"]
    assert meta["turns"][0]["initiating_item_id"] == "human1"
    assert meta["turns"][0]["aliases"] == ["legacy", "legacy-cont"]
    record = history.lookup("session", "file", False, "human2", window)
    assert (record["before"], record["after"]) == ("A", "C")
    assert history.lookup("session", "file", True, "human2", window) is None
    assert history.lookup("session", "file", True, "legacy", window)["after"] == "C"
    assert history.lookup("session", "file", True, "legacy-cont", window)["after"] == "C"
    assert history.list_files("session", human_item_ids=["human2"]) == []
    assert history.lookup("session", "file", False, human_item_ids=[]) is None
