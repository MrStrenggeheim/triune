# Modified for Triune.
"""Tests for the host daemon lifecycle guard (flock + record self-monitor)."""

from __future__ import annotations

import asyncio
import dataclasses
import json
import os
import sys
from pathlib import Path
from unittest.mock import Mock

import pytest

from triune.host import connect
from triune.host.connect import HostProcess
from triune.host.daemon_lifecycle import (
    DaemonLifecycleLock,
    HostDaemonRecord,
    daemon_record_path,
    daemon_target_server_url,
    normalize_daemon_target,
    record_flock_is_held,
)
from triune.host.identity import HostIdentity


def _write_record(path: Path, pid: int) -> None:
    """Write a minimal daemon record naming *pid* as the owner."""
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"pid": pid, "target": "local", "mode": "local"}))


@pytest.mark.parametrize(
    ("server_url", "expected"),
    [
        (None, "local"),
        ("", "local"),
        ("https://x.example.com/", "https://x.example.com"),
        ("HTTPS://X.Example.COM:443/api/", "https://x.example.com/api"),
        ("http://X.Example.COM:80/", "http://x.example.com"),
        ("http://X.Example.COM:8080/Path/", "http://x.example.com:8080/Path"),
        (
            "https://X.Example.COM/api/?next=/",
            "https://x.example.com/api",
        ),
        ("https://X.Example.COM/api/#/", "https://x.example.com/api"),
        ("https://[2001:DB8::1]:443/", "https://[2001:db8::1]"),
    ],
)
def test_normalize_daemon_target(server_url: str | None, expected: str) -> None:
    assert normalize_daemon_target(server_url) == expected


def test_equivalent_server_urls_share_record_path(tmp_path: Path) -> None:
    canonical = normalize_daemon_target("https://x.example.com/api")
    equivalent = normalize_daemon_target("HTTPS://X.EXAMPLE.COM:443/api/")

    assert canonical == equivalent
    assert daemon_record_path(canonical, base_dir=tmp_path) == daemon_record_path(
        equivalent, base_dir=tmp_path
    )


def test_daemon_targets_differ_per_server_mount(tmp_path: Path) -> None:
    first = normalize_daemon_target("https://server.example/team-a/")
    second = normalize_daemon_target("https://server.example/team-b")
    assert daemon_target_server_url(first) == "https://server.example/team-a"
    assert daemon_record_path(first, base_dir=tmp_path) != daemon_record_path(
        second, base_dir=tmp_path
    )


@pytest.mark.parametrize("target", ["https://user:token@server.example", "unix:///tmp/test.sock"])
def test_daemon_target_rejects_invalid_server_urls(target: str) -> None:
    with pytest.raises(ValueError):
        normalize_daemon_target(target)
    with pytest.raises(ValueError):
        daemon_target_server_url(target)


def test_find_daemon_record_reuses_legacy_url_spelling(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from triune import cli

    monkeypatch.setattr(cli, "_HOST_PID_PATH", tmp_path / "host.pid")
    legacy_target = "https://X.Example.COM:443/api"
    legacy_record = cli._HostDaemonRecord(
        pid=4242,
        target=legacy_target,
        mode="server",
        server_url=legacy_target,
        log_path="daemon.log",
        started_at=100,
    )
    cli._write_daemon_record(legacy_record)

    canonical_target = normalize_daemon_target("https://x.example.com/api")
    found = cli._find_daemon_record(canonical_target)

    assert found == legacy_record


def test_reuse_legacy_record_probes_its_original_lock_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from triune import cli

    monkeypatch.setattr(cli, "_HOST_PID_PATH", tmp_path / "host.pid")
    legacy_target = "https://X.Example.COM:443/api"
    cli._write_daemon_record(
        cli._HostDaemonRecord(
            pid=4242,
            target=legacy_target,
            mode="server",
            server_url=legacy_target,
            log_path="daemon.log",
            started_at=100,
        )
    )
    probed_paths: list[Path] = []
    monkeypatch.setattr(
        cli,
        "_record_flock_is_held",
        lambda path: probed_paths.append(path) or True,
    )
    monkeypatch.setattr(cli, "_daemon_host_identity_changed", lambda record: False)

    decision = cli._reuse_existing_daemon_record(
        normalize_daemon_target("https://x.example.com/api")
    )

    assert decision.reuse is True
    assert probed_paths == [cli._daemon_record_path(legacy_target)]


def test_record_path_uses_digest(tmp_path: Path) -> None:
    record = daemon_record_path("local", base_dir=tmp_path)
    assert record.parent == tmp_path / "daemons"
    assert record.suffix == ".json"
    # Same target → same path (stable digest); different target → different.
    assert daemon_record_path("local", base_dir=tmp_path) == record
    assert daemon_record_path("https://x.example.com", base_dir=tmp_path) != record


def test_acquire_flocks_the_record_and_preserves_content(tmp_path: Path) -> None:
    record = daemon_record_path("local", base_dir=tmp_path)
    _write_record(record, 4242)
    lock = DaemonLifecycleLock.for_target("local", base_dir=tmp_path, pid=4242)
    assert lock.acquire() is True
    # Acquiring must not clobber the CLI-owned record content.
    assert json.loads(record.read_text())["pid"] == 4242

    # A second holder cannot take the record's exclusive lock while held.
    import fcntl

    fd = os.open(record, os.O_RDWR)
    try:
        with pytest.raises(BlockingIOError):
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    finally:
        os.close(fd)

    # After release the lock is free and the record still exists.
    lock.release()
    assert record.exists()
    fd = os.open(record, os.O_RDWR)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        fcntl.flock(fd, fcntl.LOCK_UN)
    finally:
        os.close(fd)


def test_acquire_creates_record_when_absent(tmp_path: Path) -> None:
    # The elected child locks before writing its metadata, so acquire() must
    # create + flock the record file rather than fail when it is absent.
    lock = DaemonLifecycleLock.for_target("local", base_dir=tmp_path, pid=7)
    assert lock.acquire() is True
    assert daemon_record_path("local", base_dir=tmp_path).exists()
    lock.release()


def test_different_targets_can_be_claimed_concurrently(tmp_path: Path) -> None:
    first = DaemonLifecycleLock.for_target("https://one.example.com", base_dir=tmp_path)
    second = DaemonLifecycleLock.for_target("https://two.example.com", base_dir=tmp_path)
    assert first.acquire() is True
    try:
        assert second.acquire() is True
    finally:
        first.release()
        second.release()


def test_still_owner_delete_and_mismatch(tmp_path: Path) -> None:
    lock = DaemonLifecycleLock.for_target("local", base_dir=tmp_path, pid=100)
    record = daemon_record_path("local", base_dir=tmp_path)

    # Missing record: not owner.
    assert lock.still_owner() is False

    # Matching pid: owner.
    _write_record(record, 100)
    assert lock.still_owner() is True

    # Reassigned pid: not owner.
    _write_record(record, 200)
    assert lock.still_owner() is False

    # Malformed record: treated as still-owner (transient), never a false kill.
    record.write_text("{ not json")
    assert lock.still_owner() is True


def test_record_flock_is_held_states(tmp_path: Path) -> None:
    record = daemon_record_path("local", base_dir=tmp_path)

    # No record file yet → indeterminate.
    assert record_flock_is_held(record) is None

    # Record exists but unlocked → free (owner dead / never locked).
    _write_record(record, 100)
    assert record_flock_is_held(record) is False

    # A held lock → probe reports it held; freed after release.
    lock = DaemonLifecycleLock.for_target("local", base_dir=tmp_path, pid=100)
    assert lock.acquire() is True
    assert record_flock_is_held(record) is True
    lock.release()
    assert record_flock_is_held(record) is False


def test_background_daemon_claims_record_before_connecting(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The elected child owns and records the target before opening a tunnel."""
    from triune.host import _daemon_entry
    from triune.host import identity as identity_module
    from triune.process_logging import DATA_DIR_ENV_VAR

    target = "https://server.example.com/team"
    log_path = tmp_path / "host.log"
    monkeypatch.setenv(DATA_DIR_ENV_VAR, str(tmp_path))
    monkeypatch.setenv("TRIUNE_HOST_DAEMON_CONFIG_SIG", "config-signature")
    monkeypatch.setattr(sys, "argv", ["triune.host._daemon_entry", "--server", target])
    monkeypatch.setattr(
        "triune.process_logging.configure_process_logging", lambda *_a, **_kw: log_path
    )
    monkeypatch.setattr(
        identity_module,
        "load_or_create_host_identity",
        lambda: HostIdentity(host_id=_HOST_ID, name="elected"),
    )

    connected: list[str] = []

    def _run(*, server_url: str, daemon_target: str, lifecycle_lock: object) -> None:
        assert record_flock_is_held(daemon_record_path(target, base_dir=tmp_path)) is True
        assert lifecycle_lock is not None
        other = DaemonLifecycleLock.for_target(target, base_dir=tmp_path)
        assert other.try_acquire() is False
        connected.append(f"{server_url}|{daemon_target}")

    monkeypatch.setattr("triune.host.connect.run_host_process", _run)

    _daemon_entry.main()

    payload = json.loads(daemon_record_path(target, base_dir=tmp_path).read_text())
    assert payload["pid"] == os.getpid()
    assert payload["host_id"] == _HOST_ID
    assert payload["config_sig"] == "config-signature"
    assert payload["server_url"] == target
    assert connected == [f"{target}|{target}"]
    assert record_flock_is_held(daemon_record_path(target, base_dir=tmp_path)) is False
    released = DaemonLifecycleLock.for_target(target, base_dir=tmp_path)
    assert released.try_acquire() is True
    released.release()


@pytest.mark.parametrize(
    ("flags", "crash"),
    [
        (["--serve-tailscale", "node.example.ts.net", "443", "node-id"], False),
        (["--private-access"], False),
        (["--private-access"], True),
        ([], False),
    ],
)
def test_background_daemon_local_startup_failure(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    flags: list[str],
    crash: bool,
) -> None:
    from triune.host import _daemon_entry, local_server
    from triune.process_logging import DATA_DIR_ENV_VAR

    monkeypatch.setenv(DATA_DIR_ENV_VAR, str(tmp_path))
    monkeypatch.setattr(sys, "argv", ["triune.host._daemon_entry", "--local", *flags])
    monkeypatch.setattr("triune.host.crash_reporting.install_host_crash_hooks", Mock())
    monkeypatch.setattr(
        "triune.process_logging.configure_process_logging",
        Mock(return_value=tmp_path / "host.log"),
    )
    monkeypatch.setattr(
        "triune.host.identity.load_or_create_host_identity",
        Mock(return_value=HostIdentity(host_id=_HOST_ID, name="local")),
    )
    failure = (
        RuntimeError("crash") if crash else local_server.LocalServerStartupError("Route changed.")
    )
    monkeypatch.setattr(local_server, "ensure_local_triune_server", Mock(side_effect=failure))

    if flags and not crash:
        with pytest.raises(SystemExit) as stopped:
            _daemon_entry.main()
        assert stopped.value.code == 1
        error = capsys.readouterr().err
        assert "Error: Route changed." in error
        assert "Traceback" not in error and "401" not in error
        if "--serve-tailscale" in flags:
            assert "tailscale serve status" in error
    else:
        with pytest.raises(type(failure)) as caught:
            _daemon_entry.main()
        assert caught.value is failure
    assert record_flock_is_held(daemon_record_path("local", base_dir=tmp_path)) is False


def test_background_daemon_loser_exits_before_connecting(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A second child for one target never connects or replaces its live owner."""
    from triune.host import _daemon_entry
    from triune.host import identity as identity_module
    from triune.process_logging import DATA_DIR_ENV_VAR

    target = "https://server.example.com/team"
    monkeypatch.setenv(DATA_DIR_ENV_VAR, str(tmp_path))
    monkeypatch.setattr(sys, "argv", ["triune.host._daemon_entry", "--server", target])
    monkeypatch.setattr(
        "triune.process_logging.configure_process_logging",
        lambda *_a, **_kw: tmp_path / "loser.log",
    )
    monkeypatch.setattr(
        "triune.host.connect.run_host_process",
        lambda **_kw: pytest.fail("losing daemon must not connect"),
    )
    monkeypatch.setattr(
        identity_module,
        "load_or_create_host_identity",
        lambda: HostIdentity(host_id=_HOST_ID, name="loser"),
    )
    record_path = daemon_record_path(target, base_dir=tmp_path)
    owner = DaemonLifecycleLock.for_target(target, base_dir=tmp_path, pid=4242)
    assert owner.acquire() is True
    _write_record(record_path, 4242)
    before = record_path.read_text()
    try:
        _daemon_entry.main()
        assert record_path.read_text() == before
        assert not (tmp_path / "host.pid").exists()
    finally:
        owner.release()


def _record(target: str, pid: int) -> HostDaemonRecord:
    from triune import cli

    return cli._HostDaemonRecord(
        pid=pid,
        target=target,
        mode="local",
        server_url=None,
        log_path="x",
        started_at=100,
    )


def test_daemon_owner_is_live_flock_then_pid(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from triune import cli

    monkeypatch.setattr(cli, "_HOST_PID_PATH", tmp_path / "host.pid")
    target = "local"
    record_path = cli._daemon_record_path(target)
    _write_record(record_path, 999)

    # Held lock → alive, regardless of the PID check.
    lock = DaemonLifecycleLock.for_target(target, base_dir=tmp_path, pid=999)
    assert lock.acquire() is True
    monkeypatch.setattr(cli, "_pid_alive", lambda pid: False)
    assert cli._daemon_owner_is_live(_record(target, 999)) is True
    lock.release()

    # Free lock → fall back to pid identity: a pid that is still the
    # recorded daemon (e.g. mid-startup, lock not yet grabbed) → alive.
    monkeypatch.setattr(cli, "_pid_is_recorded_daemon", lambda record: True)
    assert cli._daemon_owner_is_live(_record(target, 999)) is True

    # Free lock + a pid that is no longer the recorded daemon (dead, or
    # recycled to an unrelated process after a reboot) → dead (reapable).
    monkeypatch.setattr(cli, "_pid_is_recorded_daemon", lambda record: False)
    assert cli._daemon_owner_is_live(_record(target, 999)) is False


def test_live_daemon_conflict_uses_flock_then_pid(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from triune import cli

    monkeypatch.setattr(cli, "_HOST_PID_PATH", tmp_path / "host.pid")
    target = "local"
    claimer = _record(target, 111)

    # A different-pid record whose flock is held → a real live conflict.
    cli._write_daemon_record(_record(target, 222))
    lock = DaemonLifecycleLock.for_target(target, base_dir=tmp_path, pid=222)
    assert lock.acquire() is True
    monkeypatch.setattr(cli, "_pid_alive", lambda pid: True)
    assert cli._live_daemon_conflict(claimer) is not None
    lock.release()

    # Free lock + dead PID → the owner is gone, so not a conflict.
    monkeypatch.setattr(cli, "_pid_alive", lambda pid: False)
    assert cli._live_daemon_conflict(claimer) is None


def test_live_daemon_conflict_probes_legacy_record_lock_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from triune import cli

    monkeypatch.setattr(cli, "_HOST_PID_PATH", tmp_path / "host.pid")
    legacy_target = "https://X.Example.COM:443/api"
    existing = _record(legacy_target, 222)
    cli._write_daemon_record(existing)
    probed_paths: list[Path] = []
    monkeypatch.setattr(
        cli,
        "_record_flock_is_held",
        lambda path: probed_paths.append(path) or True,
    )
    monkeypatch.setattr(cli, "_pid_is_recorded_daemon", lambda record: False)

    canonical_target = normalize_daemon_target("https://x.example.com/api")
    conflict = cli._live_daemon_conflict(_record(canonical_target, 111))

    assert conflict == existing
    assert probed_paths == [cli._daemon_record_path(legacy_target)]


def _host_with_lock(lock: DaemonLifecycleLock) -> HostProcess:
    return HostProcess(
        identity=HostIdentity(host_id="host_lifecycle", name="test"),
        server_url="http://localhost:8000",
        lifecycle_lock=lock,
    )


async def test_monitor_terminates_after_record_delete(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(connect, "_LIFECYCLE_POLL_INTERVAL_S", 0.01)
    pid = os.getpid()
    lock = DaemonLifecycleLock.for_target("local", base_dir=tmp_path, pid=pid)
    record = daemon_record_path("local", base_dir=tmp_path)
    _write_record(record, pid)

    host = _host_with_lock(lock)

    monitor = asyncio.create_task(host._lifecycle_monitor_loop())
    try:
        # Let it confirm ownership, then delete the record.
        await asyncio.sleep(0.05)
        assert not host._lifecycle_lost.is_set()
        record.unlink()
        # On loss it sets the flag (and aborts the tunnel — a no-op here, no
        # live _ws) so run() breaks, then returns on its own.
        await asyncio.wait_for(host._lifecycle_lost.wait(), timeout=2.0)
        await asyncio.wait_for(monitor, timeout=1.0)
    finally:
        if not monitor.done():
            monitor.cancel()


async def test_monitor_startup_grace_before_first_ownership(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # No record exists yet (the launching CLI has not written it). The monitor
    # must not self-terminate until it has owned the record at least once.
    monkeypatch.setattr(connect, "_LIFECYCLE_POLL_INTERVAL_S", 0.01)
    lock = DaemonLifecycleLock.for_target("local", base_dir=tmp_path, pid=os.getpid())
    host = _host_with_lock(lock)

    monitor = asyncio.create_task(host._lifecycle_monitor_loop())
    try:
        await asyncio.sleep(0.1)
        assert not host._lifecycle_lost.is_set()
    finally:
        monitor.cancel()
        with pytest.raises(asyncio.CancelledError):
            await monitor


_SERVER = "https://server.example/team"
_HOST_ID = "a" * 32


def _server_record(
    server_url: str, *, pid: int = 4242, host_id: str = _HOST_ID
) -> HostDaemonRecord:
    """Build a live-looking server-mode daemon record for *server_url*."""
    target = normalize_daemon_target(server_url)
    return HostDaemonRecord(
        pid=pid,
        target=target,
        mode="server",
        server_url=target,
        log_path=None,
        started_at=1,
        host_id=host_id,
    )


@pytest.fixture
def _daemon_registry(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """Point the daemon registry at the temporary directory."""
    monkeypatch.setattr("triune.host.daemon_lifecycle.data_dir", lambda: tmp_path)
    return tmp_path


def test_read_daemon_records_loads_old_records_and_skips_lock_files(
    _daemon_registry: Path,
) -> None:
    from triune.host.daemon_lifecycle import read_daemon_records

    old = _server_record(_SERVER)
    path = daemon_record_path(old.target)
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {**dataclasses.asdict(old), "obsolete_field": "ignored"}
    path.write_text(json.dumps(payload))
    daemon_record_path("https://empty.example").write_text("")
    (path.parent / "other.lock").write_text(json.dumps({**payload, "pid": 42}))
    # Syntactically valid JSON with wrong-typed fields.
    daemon_record_path("https://typo.example").write_text(
        json.dumps({**payload, "target": "https://typo.example", "pid": [1]})
    )
    numeric_target = daemon_record_path("https://numeric.example")
    numeric_target.write_text(json.dumps({**payload, "target": 123, "server_url": 7}))

    records = read_daemon_records()

    assert records == [old]


def test_record_owner_is_live_without_flock_never_signals(
    _daemon_registry: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Without a flock probe, liveness uses the process table, never a signal.

    On Windows ``os.kill(pid, 0)`` terminates the process, so the fallback
    must not call it.
    """
    import subprocess
    import time

    from triune.host import daemon_lifecycle
    from triune.host.daemon_lifecycle import record_owner_is_live

    monkeypatch.setattr(daemon_lifecycle, "record_flock_is_held", lambda _path: None)

    def _no_signals(*_args: object) -> None:
        raise AssertionError("liveness must not signal a process")

    monkeypatch.setattr(os, "kill", _no_signals)
    exited = subprocess.Popen([sys.executable, "-c", "pass"])
    exited.wait()
    now = int(time.time())

    assert record_owner_is_live(
        dataclasses.replace(_server_record(_SERVER), pid=os.getpid(), started_at=now)
    )
    assert not record_owner_is_live(
        dataclasses.replace(_server_record(_SERVER), pid=exited.pid, started_at=now)
    )
    # A pid created long after the record was written is a recycled pid.
    assert not record_owner_is_live(
        dataclasses.replace(_server_record(_SERVER), pid=os.getpid(), started_at=1)
    )
