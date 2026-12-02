# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Inspect deployment retention evidence under the activation lock."""

import argparse
import ctypes
import errno
import fcntl
import hashlib
import json
import os
import shutil
import sqlite3
import stat
import sys
from collections.abc import Callable, Iterable, Iterator
from contextlib import ExitStack, closing, contextmanager
from dataclasses import asdict, dataclass, replace
from datetime import UTC, datetime
from pathlib import Path

from . import manage
from .deployment_retention import (
    Build,
    Decision,
    References,
    RetentionPlan,
    Snapshot,
    plan_retention,
)

QUARANTINE = ".retention-quarantine"
STORAGE = {"snapshot": "backups", "build": "releases"}


@dataclass(frozen=True)
class RetentionInventory:
    as_of: datetime
    activation_succeeded: bool
    snapshots: tuple[Snapshot, ...]
    builds: tuple[Build, ...]
    references: References
    plan: RetentionPlan


@contextmanager
def _deployment_lock(path: Path, inherited_fd: int | None) -> Iterator[None]:
    fd = (
        os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        if inherited_fd is None
        else inherited_fd
    )
    try:
        identity = os.fstat(fd)
        if not stat.S_ISREG(identity.st_mode) or not os.path.samestat(identity, path.lstat()):
            raise ValueError("the deployment lock descriptor must match the lock file")
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if not os.path.samestat(identity, path.lstat()):
            raise ValueError("the deployment lock file changed")
        yield
        if not os.path.samestat(identity, path.lstat()):
            raise ValueError("the deployment lock file changed during inventory")
    finally:
        if inherited_fd is None:
            os.close(fd)


def _mode(path: Path) -> int:
    try:
        return path.lstat().st_mode
    except FileNotFoundError:
        return 0


def _directories(root: Path) -> Iterator[Path]:
    if not stat.S_ISDIR(_mode(root)):
        raise ValueError(f"expected a deployment directory: {root}")
    for path in sorted(root.iterdir()):
        mode = _mode(path)
        if stat.S_ISDIR(mode):
            yield path
        else:
            raise ValueError(f"unexpected deployment entry: {path}")


def _target(install: Path, releases: Path, name: str) -> str | None:
    mode = _mode(install / name)
    if not mode and name != "current":
        return None
    if not stat.S_ISLNK(mode):
        raise ValueError(f"expected a deployment link: {name}")
    try:
        target = (install / name).resolve(strict=True)
    except (OSError, RuntimeError) as error:
        raise ValueError(f"unresolved deployment link: {name}") from error
    if target.parent != releases or not stat.S_ISDIR(_mode(target)):
        raise ValueError(f"deployment link points outside installed builds: {name}")
    return target.name


def _active_ids(releases: Path, paths: Iterable[Path]) -> tuple[str, ...]:
    ids = set()
    for path in paths:
        if not path.is_relative_to(releases):
            raise ValueError(f"active release path is outside installed builds: {path}")
        parts = path.relative_to(releases).parts
        if not parts or ".." in parts:
            raise ValueError(f"invalid active release path: {path}")
        ids.add(parts[0])
    return tuple(sorted(ids))


def _build(path: Path, verify: Callable[[Path], dict]) -> Build:
    manifest_path = path / "release.json"
    manifest_stat = path.lstat()
    verified = False
    try:
        if stat.S_ISREG(_mode(manifest_path)):
            manifest_stat = manifest_path.lstat()
            wheels = path / "wheels"
            if (
                stat.S_ISREG(_mode(path / "runtime.txt"))
                and stat.S_ISDIR(_mode(wheels))
                and all(stat.S_ISREG(_mode(wheel)) for wheel in wheels.iterdir())
            ):
                manifest = verify(path)
                verified = manifest["verified"] is True and manifest["release"] == path.name
    except (OSError, KeyError, TypeError, ValueError):
        # A partial or damaged build is preserved outside the verified age count.
        pass
    return Build(path.name, datetime.fromtimestamp(manifest_stat.st_mtime, UTC), verified)


def _snapshot(path: Path) -> Snapshot:
    created_at = datetime.strptime(path.name, "%Y%m%dT%H%M%SZ").replace(tzinfo=UTC)
    if created_at.strftime("%Y%m%dT%H%M%SZ") != path.name:
        raise ValueError(f"invalid activation snapshot ID: {path.name}")
    complete = stat.S_ISREG(_mode(path / "complete"))
    return Snapshot(path.name, created_at, complete, "unknown", "unknown")


@contextmanager
def _database(path: Path) -> Iterator[sqlite3.Connection]:
    if not stat.S_ISREG(_mode(path)):
        raise ValueError("snapshot database must be a regular file")
    if any(_mode(path.with_name(path.name + suffix)) for suffix in ("-wal", "-shm", "-journal")):
        raise ValueError("snapshot database has SQLite sidecars")
    # Completed SQLite backups are immutable. Reject sidecars before disabling
    # locking so SQLite cannot create files or read a stale copy without its WAL.
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro&immutable=1", uri=True)) as db:
        db.execute("PRAGMA trusted_schema = OFF")
        yield db


def _integrity(path: Path) -> str:
    try:
        with _database(path) as db:
            # An empty file is otherwise accepted as a fresh SQLite database.
            if path.stat().st_size and db.execute("PRAGMA quick_check").fetchall() == [("ok",)]:
                return "passed"
    except (OSError, ValueError):
        return "unknown"
    except sqlite3.Error:
        return "failed"
    return "failed"


def _history_rows(db: sqlite3.Connection) -> Iterator[tuple]:
    def workspace_column(table: str) -> str:
        columns = {row[1] for row in db.execute(f"PRAGMA table_info({table})")}
        return "workspace_id" if "workspace_id" in columns else "0"

    conversation_workspace = workspace_column("conversations")
    item_workspace = workspace_column("conversation_items")
    for row in db.execute(f"SELECT {conversation_workspace}, id FROM conversations"):
        yield ("conversation", *row)
    for workspace, conversation, item, created_at, kind, payload in db.execute(
        f"SELECT {item_workspace}, conversation_id, id, created_at, type, "
        "CASE WHEN type IN (1, 'message') THEN data END FROM conversation_items"
    ):
        identity = (workspace, conversation, item, created_at)
        yield ("item", *identity)
        if kind in (1, "message"):
            message = json.loads(payload)
            if not isinstance(message, dict) or message.get("role") not in ("assistant", "user"):
                raise ValueError("unknown conversation message format")
            if message["role"] == "user" or message.get("user_authored") is True:
                # Preserve edits to a saved message even when its item ID persists.
                content = message["content"]
                if not isinstance(content, list) or any(
                    not isinstance(block, dict) for block in content
                ):
                    raise ValueError("unknown conversation message content")
                canonical = json.dumps(content, sort_keys=True, ensure_ascii=True)
                yield ("user message", *identity, hashlib.sha256(canonical.encode()).digest())


def _coverage(
    backups: Path, snapshots: tuple[Snapshot, ...], initial: RetentionPlan
) -> tuple[Snapshot, ...]:
    if initial.blockers:
        return snapshots
    retained = {item.id for item in initial.snapshots if item.action == "keep"}
    history: set[tuple] = set()
    coverage: dict[str, str] = {}
    for snapshot in snapshots:
        if snapshot.id in retained and snapshot.integrity == "passed":
            try:
                with _database(backups / snapshot.id / "chat.db") as db:
                    rows = set(_history_rows(db))
                history.update(rows)
                coverage[snapshot.id] = "covered"
            except (OSError, KeyError, TypeError, ValueError, sqlite3.Error):
                coverage[snapshot.id] = "unknown"

    for snapshot in snapshots:
        if snapshot.id not in retained:
            try:
                with _database(backups / snapshot.id / "chat.db") as db:
                    covered = True
                    for row in _history_rows(db):
                        covered &= row in history
                coverage[snapshot.id] = "covered" if covered else "unique"
            except (OSError, KeyError, TypeError, ValueError, sqlite3.Error):
                coverage[snapshot.id] = "unknown"
    return tuple(replace(item, history=coverage.get(item.id, "unknown")) for item in snapshots)


def inspect_retention(
    *,
    install: Path,
    lock_path: Path,
    as_of: datetime,
    activation_succeeded: bool,
    rollback_snapshot: str | None,
    active_release_paths: Callable[[], Iterable[Path]],
    verify_build: Callable[[Path], dict],
    pinned_snapshots: tuple[str, ...] = (),
    acceptance_snapshots: tuple[str, ...] = (),
    pinned_builds: tuple[str, ...] = (),
    inherited_lock_fd: int | None = None,
) -> RetentionInventory:
    """Return a read-only preview. Recollect evidence before acting on it.

    Supply the rollback pairing from the activation record. The process reader
    runs under the lock and must raise if its inventory is incomplete. It
    returns absolute paths inside installed builds, including open files.
    Pass the deployment verifier (manage.read_release) for this install root.
    An inherited lock descriptor stays open and locked for its caller.
    """
    with _deployment_lock(lock_path, inherited_lock_fd):
        install = install.resolve(strict=True)
        backups = install / "backups"
        releases = install / "releases"
        snapshot_paths = tuple(_directories(backups))
        build_paths = tuple(_directories(releases))
        current = _target(install, releases, "current")
        previous = _target(install, releases, "previous")
        if current is None or (previous is not None and rollback_snapshot is None):
            raise ValueError("could not resolve the rollback snapshot pairing")
        references = References(
            rollback_snapshot=rollback_snapshot,
            pinned_snapshots=pinned_snapshots,
            acceptance_snapshots=acceptance_snapshots,
            current_build=current,
            previous_build=previous,
            pending_build=_target(install, releases, "pending"),
            active_builds=_active_ids(releases, active_release_paths()),
            pinned_builds=pinned_builds,
        )
        snapshots = tuple(_snapshot(path) for path in snapshot_paths)
        if activation_succeeded is True:
            snapshots = tuple(
                replace(item, integrity=_integrity(backups / item.id / "chat.db"))
                if item.complete
                else item
                for item in snapshots
            )
        builds = tuple(_build(path, verify_build) for path in build_paths)
        policy = {
            "as_of": as_of,
            "activation_succeeded": activation_succeeded,
            "builds": builds,
            "references": references,
        }
        # Select the age- and reference-based survivors before comparing history.
        baseline = tuple(
            replace(item, history="covered") if item.integrity == "passed" else item
            for item in snapshots
        )
        snapshots = _coverage(backups, snapshots, plan_retention(snapshots=baseline, **policy))
        plan = plan_retention(snapshots=snapshots, **policy)
        return RetentionInventory(as_of, activation_succeeded, snapshots, builds, references, plan)


def _record(path: Path) -> dict:
    if not stat.S_ISREG(_mode(path)):
        raise ValueError(f"missing or unsafe retention evidence: {path.name}")
    try:
        record = json.loads(path.read_text())
    except (UnicodeError, ValueError) as error:
        raise ValueError(f"invalid retention evidence: {path.name}") from error
    if not isinstance(record, dict):
        raise ValueError(f"expected a retention evidence object: {path.name}")
    return record


def _ids(values: object) -> tuple[str, ...]:
    if not isinstance(values, list) or any(
        not isinstance(value, str)
        or not value
        or value in {".", ".."}
        or Path(value).name != value
        for value in values
    ):
        raise ValueError("retention references must be a list of IDs")
    return tuple(values)


def _rollback_pair(install: Path) -> tuple[str, str, str]:
    journal = "session-restart.json"
    pair = _record(install / journal).get("retention_rollback")
    if not isinstance(pair, dict) or set(pair) != {"current", "previous", "snapshot"}:
        raise ValueError("missing exact rollback pairing in the activation journal")
    current, previous, snapshot = _ids([pair["current"], pair["previous"], pair["snapshot"]])
    releases = install / "releases"
    if (
        current == previous
        or current != _target(install, releases, "current")
        or previous != _target(install, releases, "previous")
    ):
        raise ValueError("rollback pairing disagrees with deployment links")
    backups = install / "backups"
    saved = backups / snapshot
    if (
        not stat.S_ISDIR(_mode(backups))
        or not stat.S_ISDIR(_mode(saved))
        or not stat.S_ISREG(_mode(saved / "complete"))
        or _record(saved / journal).get("retention_rollback") != pair
    ):
        raise ValueError("rollback snapshot does not match the activation journal")
    return current, previous, snapshot


def _publication_pins(install: Path) -> tuple[str, ...]:
    directory = install / "publication-decisions"
    mode = _mode(directory)
    if not mode:
        return ()
    if not stat.S_ISDIR(mode):
        raise ValueError("invalid publication decision directory")
    pins = []
    for path in sorted(directory.iterdir()):
        record = _record(path)
        decision = record.get("decision")
        if (
            path.suffix != ".json"
            or record.get("release") != path.stem
            or decision not in ("pending", "approved", "published", "declined")
        ):
            raise ValueError(f"invalid publication decision: {path.name}")
        if decision in ("pending", "approved"):
            pins.append(path.stem)
    return tuple(pins)


def _activation_references(install: Path) -> References:
    current, previous, snapshot = _rollback_pair(install)
    pins = _record(install / "retention-pins.json")
    if set(pins) != {"pinned_snapshots", "acceptance_snapshots", "pinned_builds"}:
        raise ValueError(
            "expected explicit snapshot, acceptance and build lists in retention-pins.json"
        )
    return References(
        rollback_snapshot=snapshot,
        current_build=current,
        previous_build=previous,
        pending_build=_target(install, install / "releases", "pending"),
        active_builds=(),
        pinned_snapshots=_ids(pins["pinned_snapshots"]),
        acceptance_snapshots=_ids(pins["acceptance_snapshots"]),
        pinned_builds=_ids(pins["pinned_builds"]) + _publication_pins(install),
    )


def _activation_inventory(
    install: Path,
    lock_path: Path,
    lock_fd: int,
    process_ids: dict[str, set[str]],
    references: References,
) -> RetentionInventory:
    return inspect_retention(
        install=install,
        lock_path=lock_path,
        inherited_lock_fd=lock_fd,
        as_of=datetime.now(UTC),
        activation_succeeded=True,
        rollback_snapshot=references.rollback_snapshot,
        active_release_paths=lambda: (
            install / "releases" / item_id for item_id in process_ids["build"]
        ),
        verify_build=manage.read_release,
        pinned_snapshots=references.pinned_snapshots + tuple(sorted(process_ids["snapshot"])),
        acceptance_snapshots=references.acceptance_snapshots,
        pinned_builds=references.pinned_builds,
    )


def _process_ids(values: object) -> dict[str, set[str]]:
    if not isinstance(values, dict) or set(values) != set(STORAGE):
        raise ValueError("invalid privileged process census")
    return {kind: set(_ids(values[kind])) for kind in STORAGE}


def _hold(decisions: tuple[Decision, ...], blockers: tuple[str, ...]) -> tuple[Decision, ...]:
    return tuple(
        replace(item, action="keep", reasons=blockers)
        if item.action == "remove-candidate"
        else item
        for item in decisions
    )


def _emit(event: str, **fields: object) -> None:
    print("Retention " + event + " " + json.dumps(fields), flush=True)


def _stamp(path: Path, *, identity_only: bool = False) -> tuple | None:
    try:
        status = path.lstat()
    except FileNotFoundError:
        return None
    identity = (status.st_dev, status.st_ino, status.st_mode)
    if identity_only:
        return identity
    return (*identity, status.st_ctime_ns, status.st_mtime_ns, status.st_size)


def _storage_evidence(install: Path) -> dict[Path, tuple | None]:
    """Capture identities and change stamps for the paths used by retention."""
    if not stat.S_ISDIR(_mode(install)):
        raise ValueError("expected a direct installation directory")
    result = {install: _stamp(install, identity_only=True)}
    for name in ("current", "previous", "pending", "retention-pins.json", "session-restart.json"):
        path = install / name
        result[path] = _stamp(path)
    decisions = install / "publication-decisions"
    result[decisions] = _stamp(decisions)
    if stat.S_ISDIR(_mode(decisions)):
        result.update((item, _stamp(item)) for item in decisions.iterdir())
    for kind, storage in STORAGE.items():
        root = install / storage
        result[root] = _stamp(root, identity_only=True)
        for item in _directories(root):
            result.update(_item_evidence(kind, item))
    return result


def _item_evidence(kind: str, item: Path) -> dict[Path, tuple | None]:
    result = {item: _stamp(item)}
    for parent, directories, _ in os.walk(item, onerror=_raise, followlinks=False):
        for directory in directories:
            path = Path(parent) / directory
            result[path] = _stamp(path)
    if kind == "snapshot":
        names = (
            "complete",
            "session-restart.json",
            "chat.db",
            "chat.db-wal",
            "chat.db-shm",
            "chat.db-journal",
            "config.yaml",
            "auth_tokens.json",
        )
    else:
        names = ("release.json", "runtime.txt", "wheels", "venv")
    result.update((item / name, _stamp(item / name)) for name in names)
    wheels = item / "wheels"
    if kind == "build" and stat.S_ISDIR(_mode(wheels)):
        result.update((wheel, _stamp(wheel)) for wheel in wheels.iterdir())
    return result


def _raise(error: OSError) -> None:
    raise error


def _rename_noreplace(source: str, target: str, source_fd: int, target_fd: int) -> None:
    # Linux renameat2 guarantees that a concurrent replacement survives restoration.
    rename = ctypes.CDLL(None, use_errno=True).renameat2
    if rename(source_fd, os.fsencode(source), target_fd, os.fsencode(target), 1):
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error), target)


def _remove_empty(path: Path) -> None:
    try:
        path.rmdir()
    except OSError as error:
        if error.errno != errno.ENOTEMPTY:
            raise


def _prune(
    install: Path,
    evidence: dict[Path, tuple | None],
    candidates: list[tuple[str, str]],
    process_ids: dict[str, set[str]],
    census: Callable[[], dict[str, set[str]]],
    check_references: Callable[[], None],
) -> None:
    quarantine = install / QUARANTINE
    if _mode(quarantine):
        raise ValueError("retention quarantine requires operator review")
    if not shutil.rmtree.avoids_symlink_attacks:
        raise ValueError("safe descriptor-relative removal is unavailable")

    def revalidate(expected: dict[Path, tuple | None]) -> None:
        check_references()
        if _storage_evidence(install) != expected:
            raise ValueError("deployment inventory changed after preview")

    def check_census() -> None:
        fresh = census()
        if any(fresh[kind] - process_ids[kind] for kind in STORAGE):
            raise ValueError("new active process references appeared after preview")

    revalidate(evidence)
    check_census()
    revalidate(evidence)
    quarantine.mkdir(mode=0o700)
    with ExitStack() as stack:
        stack.callback(_remove_empty, quarantine)

        def open_dir(path: Path) -> int:
            descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            stack.callback(os.close, descriptor)
            return descriptor

        source_fds = {kind: open_dir(install / name) for kind, name in STORAGE.items()}
        held_fds = {}
        for kind in STORAGE:
            directory = quarantine / kind
            directory.mkdir(mode=0o700)
            stack.callback(_remove_empty, directory)
            held_fds[kind] = open_dir(directory)
        moved = []
        expected = evidence.copy()
        held_evidence = {}
        try:
            revalidate(evidence)
            for kind, item_id in candidates:
                source = install / STORAGE[kind] / item_id
                held = quarantine / kind / item_id
                descriptor = os.open(source, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
                try:
                    status = os.fstat(descriptor)
                    identity = (status.st_dev, status.st_ino, status.st_mode)
                    if evidence[source] is None or identity != evidence[source][:3]:
                        raise ValueError(f"{kind} directory changed before quarantine: {item_id}")
                    _rename_noreplace(item_id, item_id, source_fds[kind], held_fds[kind])
                finally:
                    os.close(descriptor)
                moved.append((kind, item_id, identity))
                held_stamp = _stamp(held)
                if (
                    held_stamp is None
                    or held_stamp[:3] != identity
                    or held_stamp[4:] != evidence[source][4:]
                ):
                    raise ValueError(f"{kind} directory changed during quarantine: {item_id}")
                for path in evidence:
                    if path.is_relative_to(source):
                        del expected[path]
                        if path != source:
                            held_evidence[held / path.relative_to(source)] = evidence[path]
                held_evidence[held] = held_stamp
                _emit("result", kind=kind, id=item_id, action="quarantined")

            # A consumer attaching before rename can still be found by its open
            # paths under quarantine or by its original command path.
            check_census()
            revalidate(expected)
            actual = {}
            for kind, item_id, _ in moved:
                actual.update(_item_evidence(kind, quarantine / kind / item_id))
            if actual != held_evidence:
                raise ValueError("quarantined inventory changed before removal")
            for kind, item_id, identity in moved.copy():
                check_references()
                held = quarantine / kind / item_id
                if _stamp(held, identity_only=True) != identity:
                    raise ValueError(f"quarantined {kind} directory changed: {item_id}")
                _emit("result", kind=kind, id=item_id, action="removing")
                # Once removal starts, treat the tree as potentially incomplete.
                moved.remove((kind, item_id, identity))
                try:
                    shutil.rmtree(item_id, dir_fd=held_fds[kind])
                except OSError as error:
                    _emit(
                        "result", kind=kind, id=item_id, action="removal-failed", error=str(error)
                    )
                    raise
                _emit("result", kind=kind, id=item_id, action="removed")
        finally:
            for kind, item_id, identity in reversed(moved):
                held = quarantine / kind / item_id
                try:
                    if _stamp(held, identity_only=True) != identity:
                        raise ValueError("quarantined directory identity changed")
                    _rename_noreplace(item_id, item_id, held_fds[kind], source_fds[kind])
                    _emit("result", kind=kind, id=item_id, action="restored")
                except (OSError, ValueError) as error:
                    _emit(
                        "result", kind=kind, id=item_id, action="restore-failed", error=str(error)
                    )


def run_activation_retention(
    install_path: Path,
    lock_path: Path,
    lock_fd: int,
    census: Callable[[], object],
    *,
    prune: bool,
) -> None:
    with _deployment_lock(lock_path, lock_fd):
        install = install_path.resolve(strict=True)
        lock_identity = os.fstat(lock_fd)
        references = _activation_references(install)

        def check_references() -> None:
            if not os.path.samestat(lock_identity, lock_path.lstat()):
                raise ValueError("the deployment lock file changed")
            if install_path.resolve(strict=True) != install:
                raise ValueError("installation path changed after preview")
            if _activation_references(install) != references:
                raise ValueError("deployment references changed after preview")

        evidence = _storage_evidence(install) if prune else {}
        process_ids = _process_ids(census())
        inventory = _activation_inventory(install, lock_path, lock_fd, process_ids, references)
        blockers = inventory.plan.blockers or tuple(
            f"history coverage unknown: {item.id}"
            for item in inventory.snapshots
            if item.complete and item.history == "unknown"
        )
        _emit("preview", blockers=blockers)
        decisions = {"snapshot": inventory.plan.snapshots, "build": inventory.plan.builds}
        candidates = []
        for kind, items in decisions.items():
            for item in _hold(items, blockers) if blockers else items:
                _emit("preview", kind=kind, **asdict(item))
                if item.action == "remove-candidate":
                    candidates.append((kind, item.id))
        if prune:
            if _mode(install / QUARANTINE):
                raise ValueError("retention quarantine requires operator review")
            if candidates:
                _prune(
                    install,
                    evidence,
                    candidates,
                    process_ids,
                    lambda: _process_ids(census()),
                    check_references,
                )
            _emit("result", action="held" if blockers else "complete", removed=len(candidates))


def main() -> None:
    parser = argparse.ArgumentParser(description="Review retention after a successful activation.")
    parser.add_argument("--install", type=Path, required=True)
    parser.add_argument("--lock", type=Path, required=True)
    parser.add_argument("--lock-fd", type=int, required=True)
    parser.add_argument("--prune", action="store_true")
    args = parser.parse_args()

    try:
        first = True

        def request_census() -> object:
            nonlocal first
            if not first:
                print("Retention census requested", flush=True)
            reply = sys.stdin.readline()
            if not reply:
                raise ValueError("unexpected EOF while waiting for a retention census")
            if not first and reply == "null\n":
                # The supervisor already logged the cause. Unwind any quarantine.
                parser.exit(1)
            first = False
            try:
                return json.loads(reply)
            except json.JSONDecodeError as error:
                raise ValueError(f"invalid retention census JSON: {error}") from error

        run_activation_retention(
            args.install, args.lock, args.lock_fd, request_census, prune=args.prune
        )
    except (OSError, ValueError) as error:
        parser.exit(1, f"Retention preview blocked: {error}\n")


if __name__ == "__main__":
    main()
