# Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Remember live conversations across a local release's service restart."""

from __future__ import annotations

import argparse
import json
import os
import stat
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Any
from urllib.parse import quote

SERVER = "http://127.0.0.1:6767"
ACTIVATION_ATTEMPT = "activation-attempt.json"


def request(
    method: str,
    path: str,
    *,
    params: dict[str, str | int] | None = None,
    body: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Use the operator account's existing management authentication."""
    from omnigent.cli import _host_http_json

    result = _host_http_json(
        base_url=SERVER,
        method=method,
        path=path,
        params=params,
        json_body=body,
        timeout_s=120 if method == "POST" else 15,
    )
    if not 200 <= result.status_code < 300 or not isinstance(result.body, dict):
        raise RuntimeError(f"Session {method} failed (HTTP {result.status_code})")
    return result.body


def save(path: Path, manifest: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(".new")
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(descriptor, "w") as output:
        json.dump(manifest, output, indent=2)
        output.write("\n")
        output.flush()
        os.fsync(output.fileno())
    temporary.replace(path)


def capture(path: Path, candidate: str) -> None:
    from deploy.local.retention_inventory import _rollback_pair
    from omnigent.util.session_lifecycle import is_session_closed

    sessions: dict[str, dict[str, Any]] = {}
    after = None
    cursors = set()
    while True:
        params: dict[str, str | int] = {
            "limit": 1000,
            "include_archived": "true",
            "kind": "any",
            "visibility": "all",
        }
        if after is not None:
            params["after"] = after
        page = request("GET", "/v1/sessions", params=params)
        if not isinstance(page.get("data"), list) or type(page.get("has_more")) is not bool:
            raise ValueError("Session inventory is incomplete")
        for session in page["data"]:
            if not isinstance(session, dict) or not isinstance(session.get("id"), str):
                raise ValueError("Session inventory has an invalid entry")
            sessions[session["id"]] = session
        if not page["has_more"]:
            break
        after = page.get("last_id")
        if not page["data"] or not isinstance(after, str) or after in cursors:
            raise ValueError("Session inventory pagination made no progress")
        cursors.add(after)

    roots: dict[str, dict[str, Any]] = {}
    for session in sessions.values():
        if is_session_closed(session.get("labels", {}), session.get("title")):
            continue
        pending = session.get("pending_elicitations_count", 0) or 0
        running = session.get("status") == "running"
        if not (
            session.get("runner_online")
            or running
            or pending
            or session.get("status") == "waiting"
        ):
            continue
        owner = session
        visited = {owner["id"]}
        while owner.get("parent_session_id") in sessions:
            parent = sessions[owner["parent_session_id"]]
            shared_runner = not owner.get("host_id") and (
                owner.get("kind") == "sub_agent"
                or (owner.get("runner_id") and owner.get("runner_id") == parent.get("runner_id"))
            )
            if not shared_runner:
                break
            if parent["id"] in visited:
                raise ValueError("Session hierarchy contains a cycle")
            visited.add(parent["id"])
            owner = parent
        entry = roots.setdefault(
            owner["id"],
            {
                "id": owner["id"],
                "running": owner.get("status") == "running",
                "pending": False,
                "restored": False,
            },
        )
        # A running child needs its owner's runtime, never an extra parent prompt.
        entry["pending"] |= pending > 0 or session.get("status") == "waiting"
    for entry in roots.values():
        if entry["running"] and not entry["pending"]:
            page = request(
                "GET",
                f"/v1/sessions/{quote(entry['id'], safe='')}/items",
                params={"order": "desc", "limit": 1},
            )
            tail = page.get("first_id")
            if not isinstance(tail, str) or not tail:
                # Without a committed item there is no safe target for automatic execution.
                entry["pending"] = True
            else:
                entry["expected_last_item_id"] = tail
    manifest: dict[str, Any] = {
        "version": 1,
        "candidate": candidate,
        "sessions": list(roots.values()),
    }
    try:
        current, previous, snapshot = _rollback_pair(path.parent.resolve())
    except (OSError, ValueError):
        pass  # An unverified pairing cannot protect a guessed rollback snapshot.
    else:
        manifest["retention_rollback"] = {
            "current": current,
            "previous": previous,
            "snapshot": snapshot,
        }
    save(path, manifest)
    print(f"Saved {len(roots)} session runtimes for restart.")


def _sync_directory(path: Path) -> None:
    descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def replace_release_link(path: Path, target: Path) -> None:
    temporary = path.with_name(path.name + ".new")
    if temporary.is_symlink():
        temporary.unlink()
    temporary.symlink_to(target)
    try:
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def record_activation_attempt(install: Path, backup: Path, pair: dict[str, str]) -> None:
    """Record the completed backup before exposing the candidate through current."""
    _sync_directory(backup)
    _sync_directory(backup.parent)
    save(install / ACTIVATION_ATTEMPT, pair)
    _sync_directory(install)


def read_activation_attempt(install: Path, candidate: Path) -> Path | None:
    from deploy.local.retention_inventory import _ids, _mode, _record, _target

    record = install / ACTIVATION_ATTEMPT
    if not record.exists() and not record.is_symlink():
        return None
    pair = _record(record)
    if set(pair) != {"current", "previous", "snapshot"}:
        raise ValueError("Invalid interrupted activation pairing")
    current, previous, snapshot = _ids([pair["current"], pair["previous"], pair["snapshot"]])
    backup = install / "backups" / snapshot
    releases = install / "releases"
    if (
        current != candidate.name
        or current == previous
        or _target(install, releases, "current") != current
        or not stat.S_ISDIR(_mode(releases / previous))
        or backup.resolve(strict=True) != backup
        or not stat.S_ISREG(_mode(backup / "complete"))
        or _record(backup / "session-restart.json").get("retention_rollback") != pair
    ):
        raise ValueError(
            "Interrupted activation does not match the candidate and completed backup"
        )
    return backup


def clear_activation_attempt(install: Path, backup: Path) -> None:
    from deploy.local.retention_inventory import _record

    record = install / ACTIVATION_ATTEMPT
    if (record.exists() or record.is_symlink()) and _record(record).get("snapshot") == backup.name:
        record.unlink()
        _sync_directory(install)


def commit_activation(install: Path, backup: Path) -> None:
    """Rotate the previous link and journal after health checks, allowing a retry."""
    from deploy.local.retention_inventory import _ids, _record

    journal = install / "session-restart.json"
    prior = _record(journal)
    pair = _record(backup / journal.name)["retention_rollback"]
    current, previous = _ids([pair["current"], pair["previous"]])
    releases = install / "releases"
    if read_activation_attempt(install, releases / current) != backup:
        raise ValueError("Missing activation attempt for this backup")
    replace_release_link(install / "previous", releases / previous)
    save(journal, {**prior, "retention_rollback": pair})
    _sync_directory(install)
    clear_activation_attempt(install, backup)


def _resume(entry: dict[str, Any]) -> str | None:
    continuation = entry.get("running") is True and entry.get("pending") is False
    prior = entry.get("continuation")
    reconcile = continuation and prior in {"unknown", "scheduled", "none", "blocked"}
    checkpoint = entry.get("expected_last_item_id")
    if reconcile and not checkpoint:
        return "Continuation unconfirmed. Check the session before continuing manually."
    deadline = time.monotonic() + 60
    while True:
        if reconcile:
            data: dict[str, Any] = {
                "resume_interrupted_turn": False,
                "expected_last_item_id": checkpoint,
                "reconcile_only": True,
            }
        elif continuation:
            data = {"resume_interrupted_turn": True}
            if "expected_last_item_id" in entry:
                data["expected_last_item_id"] = checkpoint
        else:
            # Idle and waiting sessions must leave failed startup inputs untouched.
            data = {"resume_interrupted_turn": False, "restore_only": True}
        try:
            result = request(
                "POST",
                f"/v1/sessions/{quote(entry['id'], safe='')}/events",
                body={
                    "type": "retry_session",
                    "data": data,
                },
            )
            outcome = result.get("recovery_turn")
            if continuation and not reconcile and outcome == "refused":
                # The server may be healthy before the host registers its tunnel.
                if (
                    checkpoint
                    and result.get("recovery") == "no_runner"
                    and result.get("queued") is False
                    and result.get("recovered") is False
                    and time.monotonic() + 2 < deadline
                ):
                    time.sleep(2)
                    if time.monotonic() < deadline:
                        continue
                entry["continuation"] = "refused"
                return "Runner refused continuation before delivery. Retry recovery."
            if reconcile:
                if result.get("recovery") != "receipt":
                    return "Runner could not verify the continuation receipt."
            elif result.get("recovered") is True or result.get("recovery") == "already_connected":
                entry["ready"] = True
            else:
                raise RuntimeError("Session did not acknowledge recovery")
            if continuation:
                if outcome not in ("continuation", "superseded"):
                    entry["continuation"] = (
                        outcome if outcome in ("blocked", "none", "scheduled") else "unknown"
                    )
                    if outcome == "scheduled" and checkpoint and time.monotonic() < deadline:
                        reconcile = True
                        time.sleep(2)
                        continue
                    return "Continuation unconfirmed. Check the session."
                entry["continuation"] = outcome
            return None
        except (RuntimeError, OSError) as error:
            if continuation:
                entry["continuation"] = "unknown"
                if reconcile or not checkpoint:
                    return str(error)
                reconcile = True
            if time.monotonic() >= deadline:
                return str(error)
            time.sleep(2)


def resume(path: Path, candidate: str | None = None) -> bool:
    manifest = json.loads(path.read_text())
    if manifest.get("version") != 1 or not isinstance(manifest.get("sessions"), list):
        raise ValueError("Invalid session restart inventory")
    if candidate is not None and manifest.get("candidate") != candidate:
        raise ValueError("Session restart inventory belongs to another release")
    pending = [entry for entry in manifest["sessions"] if not entry.get("restored")]
    failures = 0
    with ThreadPoolExecutor(max_workers=3) as pool:
        tasks = {}
        for entry in pending:
            copy = entry.copy()
            tasks[pool.submit(_resume, copy)] = (entry, copy)
        for task in as_completed(tasks):
            entry, copy = tasks[task]
            error = task.result()
            entry.update(copy)
            if error:
                failures += 1
                print(f"Session {entry['id']} needs recovery retry: {error}")
            else:
                entry["restored"] = True
                if entry.get("continuation") == "superseded":
                    print(f"Session {entry['id']} continuation superseded by newer work.")
            save(path, manifest)
    print(f"Session restart: {len(pending) - failures} restored, {failures} awaiting retry.")
    return failures == 0


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("capture", "resume"))
    parser.add_argument("path", type=Path)
    parser.add_argument("--candidate")
    args = parser.parse_args()
    if args.action == "capture":
        if not args.candidate:
            parser.error("capture requires --candidate")
        capture(args.path, args.candidate)
    elif not resume(args.path, args.candidate):
        raise SystemExit(75)


if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
    main()
