# Modified for Triune.
"""Mapping of native PostToolUse hook payloads to filesystem change records."""

from __future__ import annotations

import os

import pytest

from triune.runner.native_file_observer import NativeFileChange, native_file_changes


def _payload(**overrides: object) -> dict[str, object]:
    base: dict[str, object] = {
        "hook_event_name": "PostToolUse",
        "session_id": "provider-session",
        "tool_name": "Write",
        "tool_input": {"file_path": "/ws/report.md", "content": "hello\n"},
        "tool_response": {"type": "create", "filePath": "/ws/report.md"},
    }
    base.update(overrides)
    return base


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-be207091193a22"
)
def test_write_create_maps_to_created() -> None:
    assert native_file_changes(_payload()) == [
        NativeFileChange(path="/ws/report.md", operation="created", baseline=None)
    ]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-0e2d728c193778"
)
def test_write_update_maps_to_modified() -> None:
    changes = native_file_changes(
        _payload(tool_response={"type": "update", "filePath": "/ws/report.md"})
    )
    assert changes == [NativeFileChange(path="/ws/report.md", operation="modified", baseline=None)]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-ba3d86c636c0d3"
)
def test_write_without_response_defaults_to_modified() -> None:
    changes = native_file_changes(_payload(tool_response=None))
    assert changes == [NativeFileChange(path="/ws/report.md", operation="modified", baseline=None)]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-08baff2effaf9b"
)
def test_edit_carries_original_file_as_baseline() -> None:
    changes = native_file_changes(
        _payload(
            tool_name="Edit",
            tool_input={"file_path": "src/app.py", "old_string": "a", "new_string": "b"},
            tool_response={"filePath": "src/app.py", "originalFile": "a = 1\n"},
        )
    )
    assert changes == [
        NativeFileChange(path="src/app.py", operation="modified", baseline="a = 1\n")
    ]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b13f15e20ccba3"
)
def test_multi_edit_uses_file_path() -> None:
    changes = native_file_changes(
        _payload(
            tool_name="MultiEdit",
            tool_input={"file_path": "src/app.py", "edits": [{"old_string": "a"}]},
            tool_response={"originalFile": "a\n"},
        )
    )
    assert changes == [NativeFileChange(path="src/app.py", operation="modified", baseline="a\n")]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-5a214124a890bb"
)
def test_notebook_edit_uses_notebook_path() -> None:
    changes = native_file_changes(
        _payload(
            tool_name="NotebookEdit",
            tool_input={"notebook_path": "analysis.ipynb", "new_source": "x"},
            tool_response={},
        )
    )
    assert changes == [
        NativeFileChange(path="analysis.ipynb", operation="modified", baseline=None)
    ]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-e9dc748178eaad"
)
def test_codex_apply_patch_maps_each_file_change() -> None:
    changes = native_file_changes(
        _payload(
            tool_name="apply_patch",
            tool_input={
                "changes": [
                    {"path": "/ws/new.py", "kind": {"type": "add"}},
                    {"path": "/ws/app.py", "kind": {"type": "update"}},
                    {"path": "/ws/old.py", "kind": {"type": "delete"}},
                ]
            },
            tool_response={},
        )
    )
    assert changes == [
        NativeFileChange(path="/ws/new.py", operation="created", baseline=None),
        NativeFileChange(path="/ws/app.py", operation="modified", baseline=None),
        NativeFileChange(path="/ws/old.py", operation="deleted", baseline=None),
    ]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-f22b004ebfc29b"
)
def test_missing_input_path_falls_back_to_response_file_path() -> None:
    changes = native_file_changes(
        _payload(
            tool_input={"content": "hello\n"},
            tool_response={"type": "create", "filePath": "/ws/report.md"},
        )
    )
    assert changes == [NativeFileChange(path="/ws/report.md", operation="created", baseline=None)]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-7513681148e5a7"
)
def test_non_file_tools_and_malformed_payloads_yield_nothing() -> None:
    assert native_file_changes(_payload(tool_name="Bash")) == []
    assert native_file_changes(_payload(hook_event_name="PreToolUse")) == []
    assert native_file_changes(_payload(tool_name=None)) == []
    assert native_file_changes(_payload(tool_input="not-a-dict")) == []
    assert native_file_changes(_payload(tool_input={}, tool_response={})) == []
    assert native_file_changes(_payload(tool_input={"file_path": ""}, tool_response={})) == []
    assert native_file_changes({}) == []


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-e2ba33f292734a"
)
def test_non_string_baseline_is_dropped() -> None:
    changes = native_file_changes(
        _payload(
            tool_name="Edit",
            tool_input={"file_path": "src/app.py"},
            tool_response={"originalFile": {"not": "a string"}},
        )
    )
    assert changes == [NativeFileChange(path="src/app.py", operation="modified", baseline=None)]
