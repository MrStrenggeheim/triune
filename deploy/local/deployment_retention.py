# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Plan Triune retention from an explicit inventory of deployment evidence."""

import argparse
import json
from dataclasses import asdict, dataclass
from datetime import UTC, date, datetime, timedelta
from pathlib import Path

RECOVERY_SNAPSHOT = "20261112T180331Z"


@dataclass(frozen=True)
class Snapshot:
    id: str
    created_at: datetime
    complete: bool
    integrity: str
    history: str


@dataclass(frozen=True)
class Build:
    id: str
    completed_at: datetime
    verified: bool


@dataclass(frozen=True)
class References:
    rollback_snapshot: str | None
    pinned_snapshots: tuple[str, ...]
    acceptance_snapshots: tuple[str, ...]
    current_build: str
    previous_build: str | None
    pending_build: str | None
    active_builds: tuple[str, ...]
    pinned_builds: tuple[str, ...]


@dataclass(frozen=True)
class Decision:
    id: str
    action: str
    reasons: tuple[str, ...]


@dataclass(frozen=True)
class RetentionPlan:
    blockers: tuple[str, ...]
    snapshots: tuple[Decision, ...]
    builds: tuple[Decision, ...]


def _utc(value: datetime) -> datetime:
    if value.utcoffset() is None:
        raise ValueError("timestamps must include a UTC offset")
    return value.astimezone(UTC)


def _week_start(day: date) -> date:
    return day - timedelta(days=day.weekday())


def _reason_index(items: tuple[Snapshot, ...] | tuple[Build, ...]) -> dict[str, list[str]]:
    reasons: dict[str, list[str]] = {}
    for item in items:
        if not isinstance(item.id, str) or not item.id or item.id in reasons:
            raise ValueError(f"empty, invalid or duplicate inventory ID: {item.id!r}")
        reasons[item.id] = []
    return reasons


def _protect(
    reasons: dict[str, list[str]], role: str, ids: tuple[str, ...], blockers: list[str]
) -> None:
    if not isinstance(ids, (list, tuple)) or any(
        not isinstance(item_id, str) or not item_id for item_id in ids
    ):
        raise ValueError(f"{role} references must be a list of nonempty IDs")
    for item_id in sorted(set(ids)):
        if item_id in reasons:
            reasons[item_id].append(role)
        else:
            blockers.append(f"unresolved {role} reference: {item_id}")


def _decisions(
    reasons: dict[str, list[str]], blockers: list[str], removal_reason: str
) -> tuple[Decision, ...]:
    return tuple(
        Decision(item_id, "keep", tuple(item_reasons or blockers))
        if item_reasons or blockers
        else Decision(item_id, "remove-candidate", (removal_reason,))
        for item_id, item_reasons in sorted(reasons.items())
    )


def plan_retention(
    *,
    as_of: datetime,
    activation_succeeded: bool,
    snapshots: tuple[Snapshot, ...],
    builds: tuple[Build, ...],
    references: References,
) -> RetentionPlan:
    """Return decisions without consulting the clock, filesystem or updater."""
    as_of = _utc(as_of)
    if type(activation_succeeded) is not bool:
        raise ValueError("activation_succeeded must be a boolean")
    snapshot_reasons = _reason_index(snapshots)
    build_reasons = _reason_index(builds)
    blockers = [] if activation_succeeded else ["activation did not succeed"]

    for role, ids in (
        ("recovery source", (RECOVERY_SNAPSHOT,)),
        (
            "rollback snapshot",
            () if references.rollback_snapshot is None else (references.rollback_snapshot,),
        ),
        ("pinned snapshot", references.pinned_snapshots),
        ("unresolved acceptance", references.acceptance_snapshots),
    ):
        _protect(snapshot_reasons, role, ids, blockers)
    for role, ids in (
        ("current build", (references.current_build,)),
        (
            "previous build",
            () if references.previous_build is None else (references.previous_build,),
        ),
        ("pending build", () if references.pending_build is None else (references.pending_build,)),
        ("active process", references.active_builds),
        ("pinned build", references.pinned_builds),
    ):
        _protect(build_reasons, role, ids, blockers)

    ranked_snapshots = sorted(
        snapshots, key=lambda item: (_utc(item.created_at), item.id), reverse=True
    )
    current_week = _week_start(as_of.date())
    earliest_week = current_week - timedelta(weeks=4)
    weekly_winners: set[date] = set()
    complete_count = 0
    snapshot_blockers = blockers.copy()
    for snapshot in ranked_snapshots:
        if type(snapshot.complete) is not bool:
            raise ValueError("snapshot complete must be a boolean")
        if snapshot.integrity not in ("passed", "failed", "unknown"):
            raise ValueError("snapshot integrity must be passed, failed or unknown")
        if snapshot.history not in ("covered", "unique", "unknown"):
            raise ValueError("snapshot history must be covered, unique or unknown")

        reasons = snapshot_reasons[snapshot.id]
        created_at = _utc(snapshot.created_at)
        if not snapshot.complete and reasons:
            snapshot_blockers.append(f"referenced snapshot incomplete: {snapshot.id}")
        if created_at > as_of:
            reasons.append("future snapshot timestamp")
        if not snapshot.complete:
            reasons.append("incomplete snapshot")
        if snapshot.complete and created_at <= as_of:
            complete_count += 1
            if complete_count <= 3:
                reasons.append("one of the three newest complete snapshots")
            week = _week_start(created_at.date())
            if earliest_week <= week < current_week and week not in weekly_winners:
                weekly_winners.add(week)
                reasons.append(f"newest complete snapshot in UTC week of {week}")

        if snapshot.history == "unique":
            reasons.append("unique history")
        if snapshot.history == "unknown":
            reasons.append("history coverage unknown")
        if snapshot.integrity == "failed":
            snapshot_blockers.append(f"snapshot integrity failed: {snapshot.id}")
        if snapshot.integrity == "unknown" and snapshot.complete and reasons:
            snapshot_blockers.append(f"retained snapshot integrity unknown: {snapshot.id}")

    # Superseded builds go: only current, rollback, referenced and not-yet-activated builds stay.
    current_completed_at = next(
        (_utc(build.completed_at) for build in builds if build.id == references.current_build),
        None,
    )
    for build in builds:
        if type(build.verified) is not bool:
            raise ValueError("build verified must be a boolean")
        reasons = build_reasons[build.id]
        completed_at = _utc(build.completed_at)
        if completed_at > as_of:
            reasons.append("future build timestamp")
        if not build.verified:
            reasons.append("unverified build")
        if current_completed_at is not None and completed_at > current_completed_at:
            reasons.append("newer than current build")

    return RetentionPlan(
        tuple(snapshot_blockers),
        _decisions(
            snapshot_reasons, snapshot_blockers, "outside snapshot policy with history covered"
        ),
        _decisions(build_reasons, blockers, "outside build policy with no protected reference"),
    )


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dry-run", type=Path, required=True, metavar="INVENTORY.json")
    args = parser.parse_args()
    try:
        inventory = json.loads(args.dry_run.read_text(encoding="utf-8"))
        inventory["as_of"] = datetime.fromisoformat(inventory["as_of"])
        for snapshot in inventory["snapshots"]:
            snapshot["created_at"] = datetime.fromisoformat(snapshot["created_at"])
        for build in inventory["builds"]:
            build["completed_at"] = datetime.fromisoformat(build["completed_at"])
        inventory["snapshots"] = tuple(Snapshot(**item) for item in inventory["snapshots"])
        inventory["builds"] = tuple(Build(**item) for item in inventory["builds"])
        inventory["references"] = References(**inventory["references"])
        plan = plan_retention(**inventory)
    except (KeyError, OSError, TypeError, ValueError) as error:
        parser.error(f"invalid inventory: {error}")
    print(json.dumps(asdict(plan), indent=2))


if __name__ == "__main__":
    main()
