# Modified for Triune.
"""Triune image builds must run the SPA build on the native build platform."""

from __future__ import annotations

import re
import runpy
import shlex
import sys
import tomllib
from pathlib import Path
from unittest.mock import MagicMock

import pytest
import yaml

_ROOT = Path(__file__).resolve().parents[2]
_WORKFLOW = _ROOT / ".github/workflows/docker-build.yml"
_DOCKERFILE = _ROOT / "deploy/docker/Dockerfile"

_FROM_LINE = re.compile(
    r"^FROM\s+(?P<flags>(?:--[\w-]+=\S+\s+)*)(?P<base>\S+)(?:\s+AS\s+(?P<name>\S+))?",
    re.IGNORECASE | re.MULTILINE,
)
_COPY_FROM = re.compile(
    r"^COPY\s+(?:--[\w-]+=\S+\s+)*?--from=(?P<stage>\S+)", re.IGNORECASE | re.MULTILINE
)
_WEB_BUILD = re.compile(r"^RUN\b.*\bpnpm\b.*\brun build\b", re.MULTILINE)
_BUILD_PLATFORM = re.compile(r"--platform=\$\{?BUILDPLATFORM\}?")


def _stages(dockerfile: str) -> list[dict]:
    # Join backslash continuations so a wrapped RUN still reads as one instruction.
    dockerfile = dockerfile.replace("\\\n", " ")
    froms = list(_FROM_LINE.finditer(dockerfile))
    stages = []
    for index, match in enumerate(froms):
        end = froms[index + 1].start() if index + 1 < len(froms) else len(dockerfile)
        body = dockerfile[match.end() : end]
        stages.append(
            {
                "name": match.group("name") or match.group("base"),
                "deps": {match.group("base"), *_COPY_FROM.findall(body)},
                "builds_web": bool(_WEB_BUILD.search(body)),
                "on_build_platform": bool(_BUILD_PLATFORM.search(match.group("flags"))),
            }
        )
    return stages


def _emulated_web_build_stages(stages: list[dict], target: str) -> list[str]:
    by_name = {stage["name"]: stage for stage in stages}
    pending, seen, hits = [target], set(), []
    while pending:
        name = pending.pop()
        if name in seen or name not in by_name:
            continue
        seen.add(name)
        stage = by_name[name]
        if stage["builds_web"] and not stage["on_build_platform"]:
            hits.append(name)
        pending.extend(stage["deps"])
    return hits


def _uses(step: dict, action: str) -> bool:
    return str(step.get("uses", "")).startswith(action)


def _step_platforms(inputs: dict, label: str) -> str:
    """A step's literal `platforms`; this guard cannot evaluate workflow expressions."""
    platforms = str(inputs.get("platforms", ""))
    if "${{" in platforms:
        pytest.fail(f"{label}: cannot resolve platforms {platforms!r}; extend this guard")
    return platforms


def test_release_image_builds_do_not_run_web_build_under_emulation() -> None:
    workflow = yaml.safe_load(_WORKFLOW.read_text())
    stages_by_file: dict[str, list[dict]] = {}

    inspected, emulated = [], []
    for job_name, job in workflow["jobs"].items():
        steps = job.get("steps", [])
        for step in steps:
            if not _uses(step, "docker/build-push-action"):
                continue
            label = f"{job_name} / {step.get('name', step['uses'])}"
            inputs = step.get("with", {})
            _step_platforms(inputs, label)
            inspected.append(label)
            dockerfile = str(inputs.get("file", "Dockerfile"))
            if dockerfile not in stages_by_file:
                stages_by_file[dockerfile] = _stages((_ROOT / dockerfile).read_text())
            stages = stages_by_file[dockerfile]
            target = inputs.get("target", stages[-1]["name"])
            for stage in _emulated_web_build_stages(stages, target):
                emulated.append(f"{label} -> stage {stage}")

    assert inspected, "no Docker image builds found in the build workflow"
    assert set(stages_by_file) >= {"deploy/docker/Dockerfile", "deploy/docker/Dockerfile.ubi"}
    assert not emulated, f"Web stages need --platform=$BUILDPLATFORM for cross-builds: {emulated}"


@pytest.mark.parametrize(
    "dockerfile", [_DOCKERFILE, _ROOT / "deploy/docker/Dockerfile.ubi"], ids=["slim", "ubi"]
)
def test_web_builder_stage_is_pinned_to_the_build_platform(dockerfile: Path) -> None:
    stages = {stage["name"]: stage for stage in _stages(dockerfile.read_text())}
    assert stages["web-builder"]["builds_web"]
    assert stages["web-builder"]["on_build_platform"], (
        f"{dockerfile.name}: web-builder runs the SPA build on the target platform; pin it "
        "to --platform=$BUILDPLATFORM so a cross-build never emulates it"
    )


def test_wrapper_builds_use_the_smoked_local_server_image() -> None:
    job = yaml.safe_load(_WORKFLOW.read_text())["jobs"]["build"]
    assert job["env"]["TRIUNE_IMAGE"].startswith("triune-server:pr-")
    steps = job["steps"]
    server = next(step["with"] for step in steps if _uses(step, "docker/build-push-action"))
    assert server["file"] == "deploy/docker/Dockerfile"
    assert server["load"] and server["tags"] == "${{ env.TRIUNE_IMAGE }}"
    smoke = next(step for step in steps if step.get("name") == "CLI smoke")
    assert smoke["run"] == 'docker run --rm "$TRIUNE_IMAGE" triune --help'

    consumers = steps[steps.index(smoke) + 1 :]
    wrangler = next(
        step for step in consumers if "wrangler deploy --dry-run" in step.get("run", "")
    )
    assert wrangler["env"]["BUILDX_BUILDER"] == "default"
    assert "ARG TRIUNE_IMAGE=$TRIUNE_IMAGE" in wrangler["run"]

    wrappers = set()
    for step in consumers:
        run = step.get("run", "")
        if run.startswith("docker build "):
            args = shlex.split(run)
            assert args[args.index("--builder") + 1] == "default"
            assert args[args.index("--build-arg") + 1] == "TRIUNE_IMAGE=$TRIUNE_IMAGE"
            wrappers.add(args[args.index("-f") + 1])
    assert wrappers == {
        "deploy/cloudflare/Dockerfile",
        "deploy/hf-spaces/Dockerfile",
        "deploy/docker/Dockerfile.prebuilt",
    }


def test_operator_builds_use_the_checkout_or_an_explicit_image() -> None:
    railway = tomllib.loads((_ROOT / "railway.toml").read_text())["build"]
    fly = tomllib.loads((_ROOT / "deploy/fly/fly.toml").read_text())["build"]
    render = yaml.safe_load((_ROOT / "render.yaml").read_text())["services"][0]
    assert railway["dockerfilePath"] == fly["dockerfile"] == "deploy/docker/Dockerfile"
    assert "image" not in fly
    assert render["dockerContext"] == "." and _ROOT / render["dockerfilePath"] == _DOCKERFILE
    settings = {entry["key"]: entry for entry in render["envVars"]}
    assert settings["TRIUNE_ACCOUNTS_INIT_ADMIN_USERNAME"]["value"] == "admin"
    password = "TRIUNE_ACCOUNTS_INIT_ADMIN_PASSWORD"
    assert settings[password] == {"key": password, "sync": False}
    deployment = yaml.safe_load((_ROOT / "deploy/kubernetes/base/deployment.yaml").read_text())
    server = deployment["spec"]["template"]["spec"]["containers"][0]
    assert server["image"] == "registry.invalid/triune-server:replace-me"


def test_modal_requires_an_operator_image(monkeypatch: pytest.MonkeyPatch) -> None:
    modal = MagicMock()
    monkeypatch.setitem(sys.modules, "modal", modal)
    app = str(_ROOT / "deploy/modal/modal_app.py")
    monkeypatch.delenv("TRIUNE_IMAGE", raising=False)
    with pytest.raises(KeyError, match="TRIUNE_IMAGE"):
        runpy.run_path(app)
    image = "registry.invalid/team/triune-server:test"
    monkeypatch.setenv("TRIUNE_IMAGE", image)
    runpy.run_path(app)
    modal.Image.from_registry.assert_called_once_with(image)
    modal.Image.from_registry.return_value.env.assert_called_once_with({"TRIUNE_IMAGE": image})


def test_stages_detects_a_line_continued_web_build() -> None:
    dockerfile = (
        "FROM node AS web-builder\nRUN pnpm install && \\\n    pnpm --filter web run build\n"
    )
    assert _stages(dockerfile)[0]["builds_web"]


def test_step_platforms_rejects_workflow_expressions() -> None:
    with pytest.raises(pytest.fail.Exception, match="cannot resolve platforms"):
        _step_platforms({"platforms": "${{ matrix.platform }}"}, "job / step")
