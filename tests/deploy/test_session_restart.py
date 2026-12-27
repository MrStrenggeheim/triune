# Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Session restart inventory, ownership grouping and acknowledged recovery."""

import importlib.util
import json
import os
import stat
from pathlib import Path
from unittest.mock import Mock

import pytest


@pytest.fixture
def restart():
    path = Path(__file__).resolve().parents[2] / "deploy/local/session_restart.py"
    spec = importlib.util.spec_from_file_location("session_restart", path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_capture_groups_active_children_and_preserves_waiting_state(
    restart, tmp_path, monkeypatch
):
    pages = [
        {"data": [{"id": "parent", "status": "idle"}], "has_more": True, "last_id": "parent"},
        {
            "data": [
                {
                    "id": "child",
                    "status": "running",
                    "parent_session_id": "parent",
                    "kind": "sub_agent",
                },
                {
                    "id": "independent",
                    "status": "running",
                    "parent_session_id": "parent",
                    "host_id": "other-host",
                },
                {"id": "question", "status": "waiting", "pending_elicitations_count": 1},
                {"id": "terminal", "status": "idle", "runner_online": True},
                {"id": "cold", "status": "idle"},
            ],
            "has_more": False,
        },
    ]
    calls = []

    def request(method, path, **kwargs):
        calls.append((method, path, kwargs))
        if path == "/v1/sessions/independent/items":
            return {"first_id": "interrupted-item"}
        return pages.pop(0)

    monkeypatch.setattr(restart, "request", request)
    path = tmp_path / "restart.json"
    restart.capture(path, "candidate")
    manifest = json.loads(path.read_text())
    assert manifest["candidate"] == "candidate"
    assert {entry["id"] for entry in manifest["sessions"]} == {
        "parent",
        "independent",
        "question",
        "terminal",
    }
    assert manifest["sessions"][0]["running"] is False
    assert manifest["sessions"][1]["expected_last_item_id"] == "interrupted-item"
    assert (
        next(entry for entry in manifest["sessions"] if entry["id"] == "question")["pending"]
        is True
    )
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    assert calls[1][2]["params"]["after"] == "parent"


def test_resume_rejects_another_releases_inventory(restart, tmp_path, monkeypatch):
    path = tmp_path / "restart.json"
    restart.save(path, {"version": 1, "candidate": "old", "sessions": [{"id": "a"}]})
    calls = []
    monkeypatch.setattr(restart, "_resume", lambda entry: calls.append(entry))
    with pytest.raises(ValueError, match="another release"):
        restart.resume(path, "new")
    assert not calls


def test_activation_keeps_live_pair_if_previous_link_cannot_be_rotated(restart, tmp_path):
    journal = tmp_path / "session-restart.json"
    backup = tmp_path / "backups" / "attempt"
    prior = {
        "version": 1,
        "candidate": "candidate",
        "sessions": [{"id": "fresh", "restored": False}],
        "retention_rollback": {
            "current": "running",
            "previous": "older",
            "snapshot": "prior",
        },
    }
    restart.save(journal, prior)
    pair = {"current": "candidate", "previous": "running", "snapshot": "attempt"}
    restart.save(backup / journal.name, {**prior, "retention_rollback": pair})
    (backup / "complete").touch()
    for name in ("candidate", "running"):
        (tmp_path / "releases" / name).mkdir(parents=True)
    (tmp_path / "current").symlink_to(tmp_path / "releases/candidate")
    restart.record_activation_attempt(tmp_path, backup, pair)
    (tmp_path / "previous").mkdir()

    with pytest.raises(OSError):
        restart.commit_activation(tmp_path, backup)

    assert json.loads(journal.read_text()) == prior
    assert (tmp_path / "previous").is_dir()
    assert not (tmp_path / "previous.new").is_symlink()
    assert restart.read_activation_attempt(tmp_path, tmp_path / "releases/candidate") == backup


def test_activation_retries_after_link_rotation_and_with_stale_temporary_link(
    restart, tmp_path, monkeypatch
):
    journal = tmp_path / "session-restart.json"
    backup = tmp_path / "backups/attempt"
    candidate, running = (tmp_path / "releases" / name for name in ("candidate", "running"))
    for release in (candidate, running):
        release.mkdir(parents=True)
    (tmp_path / "current").symlink_to(candidate)
    (tmp_path / "previous").symlink_to("releases/older")
    (tmp_path / "previous.new").symlink_to("releases/stale")
    prior = {
        "retention_rollback": {"current": "running", "previous": "older", "snapshot": "prior"}
    }
    pair = {"current": "candidate", "previous": "running", "snapshot": "attempt"}
    restart.save(journal, prior)
    restart.save(backup / journal.name, {"retention_rollback": pair})
    (backup / "complete").touch()
    restart.record_activation_attempt(tmp_path, backup, pair)

    def interrupt(*args):
        raise KeyboardInterrupt

    with monkeypatch.context() as interrupted:
        interrupted.setattr(restart, "save", interrupt)
        with pytest.raises(KeyboardInterrupt):
            restart.commit_activation(tmp_path, backup)

    assert (tmp_path / "previous").readlink() == running
    assert json.loads(journal.read_text()) == prior
    assert restart.read_activation_attempt(tmp_path, candidate) == backup
    restart.commit_activation(tmp_path, backup)
    assert json.loads(journal.read_text())["retention_rollback"] == pair
    assert restart.read_activation_attempt(tmp_path, candidate) is None


@pytest.mark.parametrize(
    "page",
    [
        {"data": [], "has_more": True},
        {"data": [], "has_more": "unknown"},
        {"data": [{"id": 42}], "has_more": False},
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b85c9d4bb03b42"
)
def test_bad_inventory_never_overwrites_a_saved_restart_plan(restart, tmp_path, monkeypatch, page):
    path = tmp_path / "restart.json"
    path.write_text("existing recovery inventory")
    monkeypatch.setattr(restart, "request", lambda *args, **kwargs: page)
    with pytest.raises(ValueError):
        restart.capture(path, "candidate")
    assert path.read_text() == "existing recovery inventory"


def test_resume_uses_control_events_without_replaying_inputs_or_approving(
    restart, tmp_path, monkeypatch
):
    path = tmp_path / "restart.json"
    entries = [
        {"id": "active/path", "running": True, "pending": False, "restored": False},
        {"id": "approval", "running": True, "pending": True, "restored": False},
        {"id": "idle", "running": False, "pending": False, "restored": False},
        {"id": "done", "running": True, "pending": False, "restored": True},
    ]
    restart.save(path, {"version": 1, "sessions": entries})
    calls = {}

    def request(method, route, **kwargs):
        assert method == "POST"
        calls[route] = kwargs["body"]
        return {"recovered": True, "recovery_turn": "continuation"}

    monkeypatch.setattr(restart, "request", request)
    assert restart.resume(path)
    assert calls == {
        "/v1/sessions/active%2Fpath/events": {
            "type": "retry_session",
            "data": {"resume_interrupted_turn": True},
        },
        "/v1/sessions/approval/events": {
            "type": "retry_session",
            "data": {"resume_interrupted_turn": False, "restore_only": True},
        },
        "/v1/sessions/idle/events": {
            "type": "retry_session",
            "data": {"resume_interrupted_turn": False, "restore_only": True},
        },
    }
    assert all(entry["restored"] for entry in json.loads(path.read_text())["sessions"])
    assert restart.resume(path)
    assert len(calls) == 3


@pytest.mark.parametrize("outcome", [None, "blocked", "none", "unknown", "superseded"])
def test_ready_runtime_does_not_prove_continuation(restart, tmp_path, monkeypatch, outcome):
    path = tmp_path / "restart.json"
    entry = {"id": "job", "running": True, "pending": False, "restored": False}
    restart.save(path, {"version": 1, "sessions": [entry]})
    calls = []

    def request(*args, **kwargs):
        calls.append(kwargs)
        return {"recovery": "already_connected", "recovery_turn": outcome}

    monkeypatch.setattr(restart, "request", request)
    for _ in range(2):
        assert restart.resume(path) is (outcome == "superseded")
    saved = json.loads(path.read_text())["sessions"][0]
    assert saved["ready"] and saved["continuation"] == (outcome or "unknown")
    assert saved["restored"] is (outcome == "superseded")
    assert len(calls) == 1


@pytest.mark.parametrize("first", ["scheduled", "blocked", "unknown", "lost", "refused", "none"])
def test_restart_reconciles_without_resending(restart, tmp_path, monkeypatch, first):
    path = tmp_path / "restart.json"
    entry = {
        "id": "job",
        "running": True,
        "pending": False,
        "restored": False,
        "expected_last_item_id": "tail",
    }
    restart.save(path, {"version": 1, "sessions": [entry]})
    calls = []

    def request(method, route, **kwargs):
        data = kwargs["body"]["data"]
        calls.append(data.copy())
        assert data["expected_last_item_id"] == "tail"
        if len(calls) == 1:
            if first == "lost":
                raise OSError("lost response")
            return {"recovered": first != "refused", "recovery_turn": first}
        assert not json.loads(path.read_text())["sessions"][0]["restored"]
        if first == "refused":
            return {"recovered": True, "recovery_turn": "continuation"}
        return {"recovery": "receipt", "recovery_turn": "continuation"}

    monkeypatch.setattr(restart, "request", request)
    monkeypatch.setattr(restart.time, "sleep", lambda _: None)
    if first in ("blocked", "unknown", "refused", "none"):
        assert not restart.resume(path)
    assert restart.resume(path)
    assert len(calls) == 2
    assert calls[0]["resume_interrupted_turn"]
    assert calls[1]["resume_interrupted_turn"] is (first == "refused")
    assert bool(calls[1].get("reconcile_only")) is (first != "refused")
    assert json.loads(path.read_text())["sessions"][0]["restored"]


@pytest.mark.parametrize("checkpoint", [None, "tail"])
def test_no_runner_retry_requires_checkpoint_and_time_remaining(restart, monkeypatch, checkpoint):
    entry = {"id": "job", "running": True, "pending": False}
    if checkpoint:
        entry["expected_last_item_id"] = checkpoint
    clock = Mock()
    clock.monotonic.return_value = 0
    clock.sleep.side_effect = lambda _: setattr(clock.monotonic, "return_value", 60)
    monkeypatch.setattr(restart, "time", clock)
    request = Mock(
        return_value={
            "queued": False,
            "recovered": False,
            "recovery_turn": "refused",
            "recovery": "no_runner",
        }
    )
    monkeypatch.setattr(restart, "request", request)

    assert restart._resume(entry)
    assert entry["continuation"] == "refused"
    request.assert_called_once()
    if checkpoint:
        clock.sleep.assert_called_once_with(2)
    else:
        clock.sleep.assert_not_called()


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-363c6a92c32e65"
)
def test_partial_recovery_keeps_failures_for_retry_and_does_not_repeat_success(
    restart, tmp_path, monkeypatch
):
    path = tmp_path / "restart.json"
    restart.save(path, {"version": 1, "sessions": [{"id": "a"}, {"id": "b"}]})
    calls = []

    def recover(entry):
        calls.append(entry["id"])
        return "Host unavailable" if entry["id"] == "b" else None

    monkeypatch.setattr(restart, "_resume", recover)
    assert not restart.resume(path)
    assert json.loads(path.read_text())["sessions"][0]["restored"]
    monkeypatch.setattr(restart, "_resume", lambda entry: calls.append(entry["id"]))
    assert restart.resume(path)
    assert calls.count("a") == 1
    assert calls.count("b") == 2
