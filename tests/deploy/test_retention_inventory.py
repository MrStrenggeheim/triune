# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Exercise deployment retention against disposable databases and release trees."""

import fcntl
import io
import json
import os
import sqlite3
import subprocess
import sys
from contextlib import closing
from datetime import datetime
from pathlib import Path

import pytest

from deploy.local import manage, retention_inventory
from deploy.local.deployment_retention import RECOVERY_SNAPSHOT
from deploy.local.retention_inventory import inspect_retention

AS_OF = datetime.fromisoformat("2027-01-04T12:00:00Z")
FIRST = "20270104T000000Z"
SUNDAY = "20270103T235959Z"
SATURDAY = "20270102T000000Z"
ROLLBACK = "20261001T000000Z"
OLD = "20261002T000000Z"
PARTIAL = "20270104T010000Z"


def _snapshot(root, snapshot_id, *, messages=(), conversations=(), legacy=False):
    directory = root / snapshot_id
    directory.mkdir()
    database = directory / "chat.db"
    with closing(sqlite3.connect(database)) as db, db:
        db.execute("CREATE TABLE conversations (workspace_id INTEGER, id BLOB)")
        db.execute(
            "CREATE TABLE conversation_items (workspace_id INTEGER, conversation_id BLOB, "
            "id BLOB, created_at INTEGER, type, data TEXT)"
        )
        db.executemany(
            "INSERT INTO conversations VALUES (0, ?)", [(cid,) for cid in conversations]
        )
        db.executemany(
            "INSERT INTO conversation_items VALUES (0, ?, ?, 1, ?, ?)",
            [
                (
                    cid,
                    item,
                    "message" if legacy else 1,
                    json.dumps(
                        {"role": "user", "content": [{"type": "input_text", "text": text}]}
                    ),
                )
                for cid, item, text in messages
            ],
        )
        if legacy:
            db.execute("ALTER TABLE conversations DROP COLUMN workspace_id")
            db.execute("ALTER TABLE conversation_items DROP COLUMN workspace_id")
    (directory / "complete").touch()
    return database


def _release(root, name, age):
    release = root / name
    (release / "wheels").mkdir(parents=True)
    runtime = release / "runtime.txt"
    runtime.write_text("triune==1.0\n")
    artifacts = {}
    for package in ("triune", "omnigent_client", "omnigent_ui_sdk"):
        wheel = release / "wheels" / f"{package}-1.0-py3-none-any.whl"
        wheel.write_bytes(package.encode())
        artifacts[str(wheel.relative_to(release))] = manage.digest(wheel)
    manifest = release / "release.json"
    manifest.write_text(
        json.dumps(
            {
                "release": name,
                "verified": True,
                "artifacts": artifacts,
                "runtime_sha256": manage.digest(runtime),
            }
        )
    )
    timestamp = AS_OF.timestamp() - age
    os.utime(manifest, (timestamp, timestamp))
    return release


@pytest.fixture
def inventory_inputs(tmp_path, monkeypatch):
    install = tmp_path / "install"
    releases = install / "releases"
    backups = install / "backups"
    backups.mkdir(parents=True)
    lock = tmp_path / "stable-updates.lock"
    lock.touch()
    for age, name in enumerate(
        ("latest", "second", "third", "current", "previous", "pending", "active", "pinned", "old"),
        start=1,
    ):
        _release(releases, name, age)
    (releases / "incomplete").mkdir()
    damaged = _release(releases, "damaged", 0)
    (damaged / "runtime.txt").write_text("changed")
    for name in ("current", "previous", "pending"):
        (install / name).symlink_to(Path("releases") / name)
    _snapshot(backups, FIRST, conversations=[b"first"], messages=[(b"first", b"one", "first")])
    _snapshot(backups, SUNDAY, conversations=[b"second"], messages=[(b"second", b"two", "second")])
    for snapshot_id in (SATURDAY, ROLLBACK, RECOVERY_SNAPSHOT):
        _snapshot(backups, snapshot_id)
    _snapshot(
        backups,
        OLD,
        conversations=[b"first", b"second"],
        messages=[(b"first", b"one", "first"), (b"second", b"two", "second")],
        legacy=True,
    )
    (backups / PARTIAL).mkdir()
    (backups / PARTIAL / "chat.db").write_bytes(b"partial database")
    monkeypatch.setattr(manage, "RELEASES", releases)
    return {
        "install": install,
        "lock_path": lock,
        "as_of": AS_OF,
        "activation_succeeded": True,
        "rollback_snapshot": ROLLBACK,
        "active_release_paths": lambda: (releases / "active/open-file",),
        "verify_build": manage.read_release,
        "pinned_builds": ("pinned",),
    }


def _contents(root):
    return {
        path.relative_to(root): path.readlink() if path.is_symlink() else path.read_bytes()
        for path in root.rglob("*")
        if path.is_symlink() or path.is_file()
    }


def test_inventory_uses_only_retained_history_and_preserves_fixture(inventory_inputs):
    install = inventory_inputs["install"]
    before = _contents(install)
    inventory = inspect_retention(**inventory_inputs)
    assert inventory == inspect_retention(**inventory_inputs)
    assert _contents(install) == before
    assert inventory.plan.blockers == ()
    snapshots = {item.id: item for item in inventory.plan.snapshots}
    builds = {item.id: item for item in inventory.plan.builds}
    assert {item.id for item in snapshots.values() if item.action == "remove-candidate"} == {OLD}
    assert snapshots[RECOVERY_SNAPSHOT].reasons == ("recovery source",)
    assert snapshots[ROLLBACK].reasons == ("rollback snapshot",)
    assert snapshots[SUNDAY].reasons[-1] == "newest complete snapshot in UTC week of 2026-12-28"
    assert snapshots[PARTIAL].reasons == ("incomplete snapshot", "history coverage unknown")
    assert {item.id for item in builds.values() if item.action == "remove-candidate"} == {"old"}
    assert builds["current"].reasons == ("current build",)
    assert builds["previous"].reasons == ("previous build",)
    assert builds["pending"].reasons == ("pending build",)
    assert builds["active"].reasons == ("active process",)
    assert builds["pinned"].reasons == ("pinned build",)
    assert builds["damaged"].reasons == ("unverified build", "newer than current build")
    assert "unverified build" in builds["incomplete"].reasons
    assert builds["third"].reasons == ("newer than current build",)


@pytest.mark.parametrize(
    ("change", "reason"),
    [
        ("INSERT INTO conversations VALUES ('empty chat')", "unique history"),
        ("UPDATE conversation_items SET id = 'another item'", "unique history"),
        ("UPDATE conversation_items SET created_at = 2", "unique history"),
        ("UPDATE conversation_items SET data = replace(data, 'first', 'edit')", "unique history"),
        ("UPDATE conversation_items SET data = '{}'", "history coverage unknown"),
        ("DROP TABLE conversation_items", "history coverage unknown"),
    ],
)
def test_history_requires_chat_item_and_saved_message_coverage(inventory_inputs, change, reason):
    database = inventory_inputs["install"] / "backups" / OLD / "chat.db"
    with closing(sqlite3.connect(database)) as db, db:
        db.execute(change)
    inventory = inspect_retention(**inventory_inputs)
    old = next(item for item in inventory.plan.snapshots if item.id == OLD)
    assert old.action == "keep"
    assert old.reasons == (reason,)


def test_unreadable_donor_cannot_contribute_partial_history(inventory_inputs):
    database = inventory_inputs["install"] / "backups" / FIRST / "chat.db"
    with closing(sqlite3.connect(database)) as db, db:
        db.execute(
            "INSERT INTO conversation_items VALUES (0, ?, ?, 1, 1, '{}')", (b"first", b"bad")
        )
    inventory = inspect_retention(**inventory_inputs)
    old = next(item for item in inventory.plan.snapshots if item.id == OLD)
    assert old.reasons == ("unique history",)


@pytest.mark.parametrize(
    ("damage", "blocker"),
    [
        ("corrupt", f"snapshot integrity failed: {FIRST}"),
        ("sidecars", f"retained snapshot integrity unknown: {FIRST}"),
        ("missing", f"retained snapshot integrity unknown: {FIRST}"),
        ("symlink", f"retained snapshot integrity unknown: {FIRST}"),
    ],
)
def test_unverifiable_retained_snapshot_holds_snapshot_candidates(
    inventory_inputs, damage, blocker
):
    backups = inventory_inputs["install"] / "backups"
    database = backups / FIRST / "chat.db"
    if damage == "corrupt":
        database.write_bytes(b"not SQLite")
    elif damage == "sidecars":
        database.with_name("chat.db-wal").touch()
    else:
        database.unlink()
        if damage == "symlink":
            database.symlink_to(backups / OLD / "chat.db")
    before = _contents(backups)
    inventory = inspect_retention(**inventory_inputs)
    assert blocker in inventory.plan.blockers
    assert all(item.action == "keep" for item in inventory.plan.snapshots)
    assert _contents(backups) == before


def test_failed_activation_and_missing_required_references_hold_candidates(inventory_inputs):
    options = [
        ({"activation_succeeded": False}, "activation did not succeed"),
        ({"rollback_snapshot": OLD[:-1]}, "unresolved rollback snapshot reference"),
        ({"pinned_snapshots": ("missing",)}, "unresolved pinned snapshot reference"),
        ({"acceptance_snapshots": ("missing",)}, "unresolved unresolved acceptance reference"),
        (
            {"active_release_paths": lambda: (inventory_inputs["install"] / "releases/gone/bin",)},
            "unresolved active process reference",
        ),
    ]
    for changes, reason in options:
        plan = inspect_retention(**(inventory_inputs | changes)).plan
        assert any(blocker.startswith(reason) for blocker in plan.blockers)
        assert all(item.action == "keep" for item in (*plan.snapshots, *plan.builds))


def test_pins_and_open_acceptance_protect_complete_snapshots(inventory_inputs):
    backups = inventory_inputs["install"] / "backups"
    acceptance = "20260901T000000Z"
    _snapshot(backups, acceptance)
    plan = inspect_retention(
        **inventory_inputs, pinned_snapshots=(OLD,), acceptance_snapshots=(acceptance,)
    ).plan
    snapshots = {item.id: item for item in plan.snapshots}
    assert snapshots[OLD].reasons == ("pinned snapshot",)
    assert snapshots[acceptance].reasons == ("unresolved acceptance",)


def test_process_evidence_protects_a_build_until_the_consumer_exits(inventory_inputs):
    release = inventory_inputs["install"] / "releases" / "active"
    with subprocess.Popen(["cat"], cwd=release, stdin=subprocess.PIPE) as process:
        cwd = Path("/proc") / str(process.pid) / "cwd"
        active = inspect_retention(
            **(inventory_inputs | {"active_release_paths": lambda: (cwd.readlink(),)})
        ).plan
        assert next(item for item in active.builds if item.id == "active").reasons == (
            "active process",
        )
    after_exit = inspect_retention(**(inventory_inputs | {"active_release_paths": tuple})).plan
    assert (
        next(item for item in after_exit.builds if item.id == "active").action
        == "remove-candidate"
    )


def test_unresolved_pairing_and_broken_link_abort_collection(inventory_inputs):
    with pytest.raises(ValueError, match="rollback snapshot pairing"):
        inspect_retention(**(inventory_inputs | {"rollback_snapshot": None}))
    pending = inventory_inputs["install"] / "pending"
    pending.unlink()
    pending.symlink_to("releases/missing")
    with pytest.raises(ValueError, match="unresolved deployment link: pending"):
        inspect_retention(**inventory_inputs)


def test_shared_lock_covers_inventory_and_can_be_inherited(inventory_inputs, tmp_path):
    lock = inventory_inputs["lock_path"]
    contender = ["flock", "--nonblock", str(lock), "true"]

    def assert_locked():
        assert subprocess.run(contender, check=False).returncode == 1

    def active_release_paths():
        assert_locked()
        return ()

    def verify_build(path):
        assert_locked()
        return manage.read_release(path)

    inputs = inventory_inputs | {
        "active_release_paths": active_release_paths,
        "verify_build": verify_build,
    }
    other = tmp_path / "other.lock"
    other.touch()
    with other.open("rb") as wrong:
        with pytest.raises(ValueError, match="must match the lock file"):
            inspect_retention(**inputs, inherited_lock_fd=wrong.fileno())
    with lock.open("rb") as held:
        fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with pytest.raises(BlockingIOError):
            inspect_retention(**inputs)
        assert inspect_retention(**inputs, inherited_lock_fd=held.fileno()).plan.blockers == ()
        assert_locked()
    assert inspect_retention(**inputs).plan.blockers == ()
    subprocess.run(contender, check=True)


def test_replaced_lock_invalidates_preview(inventory_inputs, tmp_path):
    replacement = tmp_path / "replacement"
    replacement.touch()

    def replace_lock():
        replacement.replace(inventory_inputs["lock_path"])
        return ()

    inputs = inventory_inputs | {"active_release_paths": replace_lock}
    with pytest.raises(ValueError, match="deployment lock file changed during inventory"):
        inspect_retention(**inputs)


@pytest.fixture
def prune_install(inventory_inputs, monkeypatch):
    class FixtureClock(datetime):
        @classmethod
        def now(cls, tz=None):
            return AS_OF.astimezone(tz)

    install = inventory_inputs["install"]
    pair = {"current": "current", "previous": "previous", "snapshot": ROLLBACK}
    for location in (install, install / "backups" / ROLLBACK):
        (location / "session-restart.json").write_text(json.dumps({"retention_rollback": pair}))
    (install / "retention-pins.json").write_text(
        json.dumps(
            {"pinned_snapshots": [], "acceptance_snapshots": [], "pinned_builds": ["pinned"]}
        )
    )
    (install / "releases/old/venv/nested").mkdir(parents=True)
    monkeypatch.setattr(retention_inventory, "datetime", FixtureClock)
    return install, inventory_inputs["lock_path"]


def _prune_install(install, lock, census):
    with lock.open("rb") as held:
        fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
        retention_inventory.run_activation_retention(
            install, lock, held.fileno(), census, prune=True
        )


@pytest.mark.parametrize(
    ("initial_reply", "reply", "error"),
    [
        (False, "", "unexpected EOF while waiting for a retention census"),
        (True, "", "unexpected EOF while waiting for a retention census"),
        (True, "{malformed}\n", "invalid retention census JSON:"),
        (True, "null", "invalid privileged process census"),
        (False, "null\n", "invalid privileged process census"),
        (True, "null\n", None),
    ],
)
def test_worker_census_protocol(prune_install, monkeypatch, capsys, initial_reply, reply, error):
    install, lock = prune_install
    before = _contents(install)
    if initial_reply:
        reply = json.dumps({"build": ["active"], "snapshot": []}) + "\n" + reply
    monkeypatch.setattr(sys, "stdin", io.StringIO(reply))
    with lock.open("rb") as held:
        monkeypatch.setattr(
            sys,
            "argv",
            [
                "retention_inventory",
                "--install",
                str(install),
                "--lock",
                str(lock),
                "--lock-fd",
                str(held.fileno()),
                "--prune",
            ],
        )
        with pytest.raises(SystemExit) as stopped:
            retention_inventory.main()
    assert stopped.value.code == 1
    captured = capsys.readouterr()
    if error is None:
        assert captured.err == ""
    else:
        assert captured.err.startswith(f"Retention preview blocked: {error}")
    assert captured.out.count("Retention census requested\n") == int(initial_reply)
    assert '"action": "quarantined"' not in captured.out
    assert _contents(install) == before
    assert not (install / retention_inventory.QUARANTINE).exists()


@pytest.mark.parametrize(
    ("change", "error"),
    [
        ("pending", "deployment references changed"),
        ("pins", "deployment references changed"),
        ("rollback", "rollback snapshot does not match"),
        ("child-directory", "deployment inventory changed"),
        ("retained-database", "deployment inventory changed"),
        ("competing-build", "deployment inventory changed"),
    ],
)
def test_fresh_census_revalidates_inventory_and_refs_before_detaching(
    prune_install, change, error
):
    install, lock = prune_install
    result = {"build": ["active"], "snapshot": []}
    calls = 0

    def census():
        nonlocal calls
        calls += 1
        if calls == 2:
            if change == "pending":
                pending = install / "pending"
                pending.unlink()
                pending.symlink_to("releases/old")
            elif change == "pins":
                pins = install / "retention-pins.json"
                pins.write_text(pins.read_text().replace('"pinned"', '"old"'))
            elif change == "rollback":
                saved = install / "backups" / ROLLBACK / "session-restart.json"
                saved.write_text("{}")
            elif change == "child-directory":
                directory = install / "releases/old/venv/nested"
                directory.rename(directory.with_name("displaced"))
                directory.mkdir()
            elif change == "retained-database":
                database = install / "backups" / FIRST / "chat.db"
                with closing(sqlite3.connect(database)) as db, db:
                    db.execute("INSERT INTO conversations VALUES (0, 'new chat')")
            else:
                (install / "releases/competing").mkdir()
        return result

    with pytest.raises(ValueError, match=error):
        _prune_install(install, lock, census)
    assert calls == 2
    assert (install / "backups" / OLD / "chat.db").is_file()
    assert (install / "releases/old").is_dir()
    assert not (install / retention_inventory.QUARANTINE).exists()


@pytest.mark.parametrize("attachment_phase", [2, 3])
def test_new_active_reference_aborts_and_restores_detached_trees(prune_install, attachment_phase):
    install, lock = prune_install
    before = _contents(install)
    calls = 0

    def census():
        nonlocal calls
        calls += 1
        quarantine = install / retention_inventory.QUARANTINE
        assert quarantine.exists() == (calls == 3)
        if calls == 3:
            assert (quarantine / "build/old").is_dir()
            assert (quarantine / "snapshot" / OLD).is_dir()
        return {
            "build": ["active", "old"] if calls == attachment_phase else ["active"],
            "snapshot": [],
        }

    with pytest.raises(ValueError, match="new active process references"):
        _prune_install(install, lock, census)
    assert calls == attachment_phase
    assert _contents(install) == before
    assert not (install / retention_inventory.QUARANTINE).exists()


def test_interrupted_removal_keeps_partial_tree_quarantined(prune_install, monkeypatch, capsys):
    install, lock = prune_install

    def fail(name, *, dir_fd):
        descriptor = os.open(name, os.O_RDONLY | os.O_DIRECTORY, dir_fd=dir_fd)
        try:
            os.unlink("chat.db", dir_fd=descriptor)
        finally:
            os.close(descriptor)
        raise OSError("fixture disk error")

    fail.avoids_symlink_attacks = True
    monkeypatch.setattr(retention_inventory.shutil, "rmtree", fail)

    def census():
        return {"build": ["active"], "snapshot": []}

    with pytest.raises(OSError, match="fixture disk error"):
        _prune_install(install, lock, census)
    quarantine = install / retention_inventory.QUARANTINE
    assert (quarantine / "snapshot" / OLD).is_dir()
    assert not (quarantine / "snapshot" / OLD / "chat.db").exists()
    assert (install / "releases/old").is_dir()
    assert '"action": "removal-failed"' in capsys.readouterr().out
    with pytest.raises(ValueError, match="quarantine requires operator review"):
        _prune_install(install, lock, census)


def test_repeat_prune_has_no_candidates_after_disposable_removal(prune_install, capsys):
    install, lock = prune_install
    calls = 0

    def census():
        nonlocal calls
        calls += 1
        return {"build": ["active"], "snapshot": []}

    _prune_install(install, lock, census)
    assert calls == 3
    assert not (install / "backups" / OLD).exists()
    assert not (install / "releases/old").exists()
    _prune_install(install, lock, census)
    assert calls == 4
    assert '"action": "complete", "removed": 0' in capsys.readouterr().out


def test_quarantine_restoration_preserves_a_replacement_path(prune_install, capsys):
    install, lock = prune_install
    replacement = install / "releases/old"
    calls = 0

    def census():
        nonlocal calls
        calls += 1
        if calls == 3:
            replacement.mkdir()
        return {"build": ["active"], "snapshot": []}

    with pytest.raises(ValueError, match="deployment inventory changed"):
        _prune_install(install, lock, census)
    assert list(replacement.iterdir()) == []
    assert (install / retention_inventory.QUARANTINE / "build/old/release.json").is_file()
    assert (install / "backups" / OLD / "chat.db").is_file()
    assert '"action": "restore-failed"' in capsys.readouterr().out
