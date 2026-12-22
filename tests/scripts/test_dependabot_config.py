"""Offline policy checks for ``.github/dependabot.yml``.

A YAML syntax check cannot tell whether the config keeps the promises its
header makes: capped version groups, separate MLflow security updates, every
lockfile declared once at its root, and every declared path actually present.
Dependabot only validates the file after it is on ``main``, so these assertions
are the pre-merge gate.
"""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

import pytest
import yaml

REPO_ROOT = Path(__file__).resolve().parents[2]
CONFIG = REPO_ROOT / ".github/dependabot.yml"


@pytest.fixture(scope="module")
def entries() -> list[dict[str, Any]]:
    config = yaml.safe_load(CONFIG.read_text(encoding="utf-8"))
    assert config["version"] == 2
    return config["updates"]


def _directories(entry: dict[str, Any]) -> list[str]:
    assert ("directory" in entry) ^ ("directories" in entry), entry["package-ecosystem"]
    return entry.get("directories") or [entry["directory"]]


def _version_updates_on(entry: dict[str, Any]) -> bool:
    return entry.get("open-pull-requests-limit", 5) > 0


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-475e27fdf1deb4"
)
def test_every_entry_has_a_schedule(entries: list[dict[str, Any]]) -> None:
    for entry in entries:
        assert entry["schedule"]["interval"] in {"daily", "weekly", "monthly"}, entry


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d36ad377e7200b"
)
def test_every_declared_directory_exists(entries: list[dict[str, Any]]) -> None:
    """A path Dependabot cannot find is a silent no-op, not an error it reports."""
    for entry in entries:
        for directory in _directories(entry):
            relative = directory.strip("/")
            matches = (
                [REPO_ROOT]
                if not relative
                else [p for p in REPO_ROOT.glob(relative) if p.is_dir()]
            )
            assert matches, f"{entry['package-ecosystem']}: {directory} matches no directory"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-f106a17356a5bb"
)
def test_each_ecosystem_directory_is_declared_once(entries: list[dict[str, Any]]) -> None:
    seen: set[tuple[str, str]] = set()
    for entry in entries:
        for directory in _directories(entry):
            key = (entry["package-ecosystem"], directory)
            assert key not in seen, f"{key} declared twice"
            seen.add(key)


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-de3c38f6b56f03"
)
def test_lockfiles_are_declared_at_their_workspace_roots(entries: list[dict[str, Any]]) -> None:
    """pnpm and uv keep one root lockfile; a member entry would update a manifest
    without it (pre-commit then fails on the mismatch) and file duplicate PRs."""
    npm_dirs = [d for e in entries if e["package-ecosystem"] == "npm" for d in _directories(e)]
    assert "/" in npm_dirs
    members = yaml.safe_load((REPO_ROOT / "pnpm-workspace.yaml").read_text())["packages"]
    for member in members:
        assert f"/{member}" not in npm_dirs, f"pnpm member {member} declared as its own npm root"

    assert not [e for e in entries if e["package-ecosystem"] == "pip"], (
        "uv.lock needs `uv`, not pip"
    )
    uv_dirs = [d for e in entries if e["package-ecosystem"] == "uv" for d in _directories(e)]
    assert uv_dirs == ["/"]


def test_version_groups_and_security_policy(entries: list[dict[str, Any]]) -> None:
    limits = {
        "uv": 2,
        "npm": 1,
        "github-actions": 1,
        "cargo": 1,
        "gradle": 1,
        "bundler": 1,
        "docker": 1,
        "pre-commit": 1,
    }
    active = [entry for entry in entries if _version_updates_on(entry)]
    assert sorted(entry["package-ecosystem"] for entry in active) == sorted(limits)
    multi_directory = {
        "github-actions": {"/", "/.github/actions/*"},
        "cargo": {"/dev/omnidev", "/tests/codex_parity/sidecar"},
        "docker": {"/deploy/docker", "/deploy/cloudflare", "/deploy/hf-spaces"},
    }
    mlflow = ["mlflow", "mlflow-skinny", "mlflow-tracing"]
    for entry in active:
        ecosystem = entry["package-ecosystem"]
        assert entry["open-pull-requests-limit"] == limits[ecosystem], ecosystem
        if ecosystem in multi_directory:
            assert set(entry["directories"]) == multi_directory[ecosystem]
        expected = {}
        if ecosystem == "uv":
            expected["mlflow"] = {"applies-to": "version-updates", "patterns": mlflow}
            expected["mlflow-security"] = {"applies-to": "security-updates", "patterns": mlflow}
        expected[f"{ecosystem}-versions"] = {"applies-to": "version-updates", "patterns": ["*"]}
        # Dependabot uses the first matching group, so MLflow must precede the wildcard.
        assert list(entry["groups"].items()) == list(expected.items()), ecosystem


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-8df1682f82560c"
)
def test_disabled_entries_ignore_everything(entries: list[dict[str, Any]]) -> None:
    """An entry kept only to silence the security toggle must not bump anything."""
    (pins,) = [entry for entry in entries if not _version_updates_on(entry)]
    assert pins["package-ecosystem"] == "npm"
    assert pins["open-pull-requests-limit"] == 0
    assert not pins.get("groups")
    assert {"dependency-name": "*"} in pins["ignore"]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-537fa82219eba3"
)
def test_web_workspace_never_receives_major_bumps(entries: list[dict[str, Any]]) -> None:
    (npm_root,) = [
        e for e in entries if e["package-ecosystem"] == "npm" and _directories(e) == ["/"]
    ]
    assert {"dependency-name": "*", "update-types": ["version-update:semver-major"]} in (
        npm_root.get("ignore") or []
    )


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-ccf55810b912f9"
)
def test_active_ecosystems_share_the_seven_day_cooldown(entries: list[dict[str, Any]]) -> None:
    """Mirrors pnpm's minimumReleaseAge and uv's exclude-newer so all three agree."""
    for entry in entries:
        if _version_updates_on(entry):
            assert entry.get("cooldown", {}).get("default-days") == 7, entry["package-ecosystem"]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-a43dde7d85a934"
)
def test_github_actions_cover_the_composite_actions(entries: list[dict[str, Any]]) -> None:
    (actions,) = [e for e in entries if e["package-ecosystem"] == "github-actions"]
    assert set(_directories(actions)) >= {"/", "/.github/actions/*"}


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-287a4099ca4be4"
)
def test_active_ecosystems_carry_labels_and_commit_prefix(entries: list[dict[str, Any]]) -> None:
    for entry in entries:
        if not _version_updates_on(entry):
            continue
        assert "dependencies" in entry.get("labels", []), entry["package-ecosystem"]
        assert entry.get("commit-message", {}).get("prefix") == "chore(deps)", entry


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-5e724fec573f15"
)
def test_workspace_coverage_maps_to_real_jobs_and_steps():
    import json

    policy = json.loads((REPO_ROOT / ".github/dependabot-automerge.json").read_text())
    for importer, coverage in policy["npm"]["consumers"].items():
        assert (REPO_ROOT / importer / "package.json").is_file()
        for consumer in coverage:
            assert consumer["workflow"] in policy["workflow_test_jobs"], consumer
            workflow = yaml.safe_load(
                (REPO_ROOT / ".github/workflows" / consumer["workflow"]).read_text()
            )
            jobs = [job for job in workflow["jobs"].values() if job.get("name") == consumer["job"]]
            assert len(jobs) == 1, consumer
            assert not jobs[0].get("continue-on-error"), consumer
            steps = [step for step in jobs[0]["steps"] if step.get("name") == consumer["step"]]
            assert len(steps) == 1 and not steps[0].get("continue-on-error"), consumer


@pytest.mark.parametrize(
    "path,allowed",
    [
        ("uv.lock", True),
        ("pnpm-lock.yaml", True),
        ("tests/codex_parity/sidecar/Cargo.lock", True),
        (".github/actions/setup-uv/action.yml", True),
        (".github/workflows/ci.yml", True),
        (".github/workflows/ui-snapshot-update.yml", True),
        (".github/workflows/release-omnigent.yml", False),
        (".github/workflows/benchmark-pr.yml", False),
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-62afb400b1936b"
)
def test_app_refresh_permissions_cover_optional_and_reusable_workflows(monkeypatch, path, allowed):
    monkeypatch.syspath_prepend(str(REPO_ROOT / ".github/scripts"))
    from dependabot_policy import NeedsReview, require_refresh_permissions

    workflows = {
        str(workflow.relative_to(REPO_ROOT)): workflow.read_text()
        for workflow in (REPO_ROOT / ".github/workflows").iterdir()
        if workflow.suffix in {".yml", ".yaml"}
    }
    if allowed:
        require_refresh_permissions(workflows, {path}, "dependabot/uv/ruff")
    else:
        with pytest.raises(NeedsReview, match="automatic branch refresh") as raised:
            require_refresh_permissions(workflows, {path}, "dependabot/uv/ruff")
        assert path in str(raised.value)


@pytest.mark.parametrize("name", ["oss-regen-on-comment.yml", "oss-regenerate-and-smoke.yml"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d9a6924d1a0a7a"
)
def test_regeneration_preserves_pins_and_skips_install_scripts(name):
    workflow = yaml.safe_load((REPO_ROOT / ".github/workflows" / name).read_text())
    steps = [step for job in workflow["jobs"].values() for step in job["steps"]]
    regeneration = [
        step["run"] for step in steps if "pnpm install --lockfile-only" in step.get("run", "")
    ]
    assert len(regeneration) == 1
    assert "pnpm install --lockfile-only --ignore-scripts" in regeneration[0]
    assert not any("rm -f pnpm-lock.yaml" in step.get("run", "") for step in steps)
    if name == "oss-regen-on-comment.yml":
        setup = next(step for step in steps if "/setup-uv@" in step.get("uses", ""))
        assert setup["with"]["version"] == "0.13.4"
