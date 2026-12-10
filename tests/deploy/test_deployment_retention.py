import json
import subprocess
import sys
from dataclasses import replace
from datetime import datetime
from pathlib import Path

import pytest

from deploy.local.deployment_retention import Build, References, Snapshot, plan_retention

FIXTURE = Path(__file__).with_name("fixtures") / "deployment-retention.json"


@pytest.fixture
def inventory():
    data = json.loads(FIXTURE.read_text())
    data["as_of"] = datetime.fromisoformat(data["as_of"])
    data["snapshots"] = tuple(
        Snapshot(**(item | {"created_at": datetime.fromisoformat(item["created_at"])}))
        for item in data["snapshots"]
    )
    data["builds"] = tuple(
        Build(**(item | {"completed_at": datetime.fromisoformat(item["completed_at"])}))
        for item in data["builds"]
    )
    data["references"] = References(**data["references"])
    return data


def test_age_and_protection_reasons(inventory):
    plan = plan_retention(**inventory)
    assert plan.blockers == ()
    snapshots = {item.id: item for item in plan.snapshots}
    builds = {item.id: item for item in plan.builds}
    assert {item.id for item in plan.snapshots if item.action == "remove-candidate"} == {
        "same-week",
        "fifth-week",
        "tie-a",
    }
    assert snapshots["monday"].reasons == ("one of the three newest complete snapshots",)
    assert snapshots["sunday"].reasons == (
        "one of the three newest complete snapshots",
        "newest complete snapshot in UTC week of 2026-11-23",
    )
    assert snapshots["tie-b"].reasons == ("newest complete snapshot in UTC week of 2026-11-16",)
    assert snapshots["20261112T180331Z"].reasons == (
        "recovery source",
        "newest complete snapshot in UTC week of 2026-11-09",
    )
    assert snapshots["fourth-week"].reasons == (
        "newest complete snapshot in UTC week of 2026-11-02",
    )
    assert snapshots["partial"].reasons == ("incomplete snapshot", "history coverage unknown")
    assert snapshots["pinned"].reasons == ("pinned snapshot",)
    assert snapshots["rollback"].reasons == ("rollback snapshot",)
    assert snapshots["acceptance"].reasons == ("unresolved acceptance",)
    assert snapshots["unique"].reasons == ("unique history",)
    assert snapshots["unknown"].reasons == ("history coverage unknown",)
    assert {item.id for item in plan.builds if item.action == "remove-candidate"} == {"old"}
    assert builds["third"].reasons == ("newer than current build",)
    assert builds["unverified"].reasons == ("unverified build", "newer than current build")
    assert builds["current"].reasons == ("current build", "active process")
    assert builds["previous"].reasons == ("previous build",)
    assert builds["pending"].reasons == ("pending build",)
    assert builds["active"].reasons == ("active process",)
    assert builds["pinned-build"].reasons == ("pinned build",)


def test_recovery_is_kept_outside_weekly_window_and_plan_is_repeatable(inventory):
    inventory["as_of"] = datetime.fromisoformat("2027-01-04T00:00:00Z")
    plan = plan_retention(**inventory)
    recovery = next(item for item in plan.snapshots if item.id == "20261112T180331Z")
    assert recovery.action == "keep"
    assert recovery.reasons == ("recovery source",)
    assert plan == plan_retention(
        **(
            inventory
            | {"snapshots": inventory["snapshots"][::-1], "builds": inventory["builds"][::-1]}
        )
    )
    kept_snapshots = {item.id for item in plan.snapshots if item.action == "keep"}
    kept_builds = {item.id for item in plan.builds if item.action == "keep"}
    inventory["snapshots"] = tuple(
        snapshot for snapshot in inventory["snapshots"] if snapshot.id in kept_snapshots
    )
    inventory["builds"] = tuple(build for build in inventory["builds"] if build.id in kept_builds)
    replay = plan_retention(**inventory)
    assert replay.blockers == ()
    assert all(item.action == "keep" for item in (*replay.snapshots, *replay.builds))


@pytest.mark.parametrize(
    ("reference", "value", "reason"),
    [
        ("rollback_snapshot", "missing", "rollback snapshot"),
        ("active_builds", ("missing",), "active process"),
        ("pinned_snapshots", ("missing",), "pinned snapshot"),
    ],
)
def test_unresolved_reference_holds_candidates(inventory, reference, value, reason):
    inventory["references"] = replace(inventory["references"], **{reference: value})
    plan = plan_retention(**inventory)
    assert plan.blockers == (f"unresolved {reason} reference: missing",)
    assert all(item.action == "keep" for item in (*plan.snapshots, *plan.builds))


def test_failed_activation_holds_candidates(inventory):
    plan = plan_retention(**(inventory | {"activation_succeeded": False}))
    assert plan.blockers == ("activation did not succeed",)
    assert all(item.action == "keep" for item in (*plan.snapshots, *plan.builds))


def test_incomplete_rollback_snapshot_holds_snapshot_candidates(inventory):
    inventory["references"] = replace(inventory["references"], rollback_snapshot="partial")
    plan = plan_retention(**inventory)
    assert plan.blockers == ("referenced snapshot incomplete: partial",)
    assert all(item.action == "keep" for item in plan.snapshots)


@pytest.mark.parametrize(
    ("snapshot_id", "integrity", "reason"),
    [
        ("sunday", "unknown", "retained snapshot integrity unknown"),
        ("fifth-week", "failed", "snapshot integrity failed"),
    ],
)
def test_integrity_evidence_holds_snapshot_candidates(inventory, snapshot_id, integrity, reason):
    inventory["snapshots"] = tuple(
        replace(snapshot, integrity=integrity) if snapshot.id == snapshot_id else snapshot
        for snapshot in inventory["snapshots"]
    )
    plan = plan_retention(**inventory)
    assert plan.blockers == (f"{reason}: {snapshot_id}",)
    assert all(item.action == "keep" for item in plan.snapshots)


def test_dry_run_outputs_reasons_without_writing(tmp_path):
    script = Path(__file__).resolve().parents[2] / "deploy/local/deployment_retention.py"
    inventory = tmp_path / "inventory.json"
    inventory.write_bytes(FIXTURE.read_bytes())
    command = [sys.executable, str(script), "--dry-run", str(inventory)]
    result = subprocess.run(command, cwd=tmp_path, check=True, capture_output=True, text=True)
    preview = json.loads(result.stdout)
    assert preview["blockers"] == []
    assert {
        "id": "old",
        "action": "remove-candidate",
        "reasons": ["outside build policy with no protected reference"],
    } in preview["builds"]
    assert {"id": "rollback", "action": "keep", "reasons": ["rollback snapshot"]} in preview[
        "snapshots"
    ]
    assert list(tmp_path.iterdir()) == [inventory]
    assert inventory.read_bytes() == FIXTURE.read_bytes()

    inventory.write_text(inventory.read_text().replace("true", '"true"', 1))
    result = subprocess.run(command, cwd=tmp_path, check=False, capture_output=True, text=True)
    assert result.returncode == 2
    assert result.stdout == ""
    assert "activation_succeeded must be a boolean" in result.stderr
