"""Local ACP registration through to a real stdio turn with a fake agent."""

import os
import shlex
import sys
from pathlib import Path
from unittest.mock import patch

import pytest
import yaml
from click.testing import CliRunner

from omnigent.cli import cli
from omnigent.harness_plugins import harness_catalog
from omnigent.inner.acp_harness import _build_acp_executor
from omnigent.inner.executor import TextChunk
from omnigent.runtime.workflow import _build_acp_spawn_env
from omnigent.spec.types import AgentSpec, ExecutorSpec
from tests._helpers.acp_agent import FAKE_ACP_AGENT_REPLY, FAKE_ACP_AGENT_SCRIPT


@pytest.mark.asyncio
async def test_registered_command_is_listed_and_launches_only_when_selected(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("OMNIGENT_CONFIG_HOME", str(tmp_path))
    monkeypatch.delenv("OMNIGENT_INFERENCE_CONFIG", raising=False)
    script = tmp_path / "Agent's helper.py"
    command = shlex.join([sys.executable, str(script), "--stdio"])
    args = ["config", "add-acp", "--no-mcp", "--env", "HELPER_KEY", "--", "My Helper", command]
    result = CliRunner().invoke(cli, args)
    assert result.exit_code == 0, result.output
    row = next(row for row in harness_catalog() if row["id"] == "acp:my-helper")
    assert row["label"] == "My Helper"
    assert "command" not in row

    script.write_text(FAKE_ACP_AGENT_SCRIPT)
    spec = AgentSpec(
        spec_version=1,
        name="my-helper",
        instructions="Test agent",
        executor=ExecutorSpec(type="omnigent", config={"harness": row["id"]}),
    )
    env = _build_acp_spawn_env(spec, cwd=tmp_path)
    assert env["HARNESS_ACP_OMNIGENT_MCP"] == "0"
    assert env["HARNESS_ACP_ENV_PASSTHROUGH"] == "HELPER_KEY"
    with patch.dict(os.environ, env, clear=True):
        executor = _build_acp_executor()
        try:
            events = [
                event
                async for event in executor.run_turn([{"role": "user", "content": "hi"}], [], "")
            ]
        finally:
            await executor.close()
    assert "".join(event.text for event in events if isinstance(event, TextChunk)) == (
        FAKE_ACP_AGENT_REPLY
    )


def test_add_preserves_unrelated_settings_and_rejects_slug_collisions(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("OMNIGENT_CONFIG_HOME", str(tmp_path))
    path = tmp_path / "config.yaml"
    previous = {"name": "First", "command": "custom", "extension": True}
    path.write_text(yaml.safe_dump({"acp": {"agents": [previous], "other": 1}, "model": "base"}))
    runner = CliRunner()
    args = ["config", "add-acp", "--model", "lite", "--", "New CLI", "other --acp"]
    result = runner.invoke(cli, args)
    assert result.exit_code == 0, result.output
    saved = path.read_text()
    assert yaml.safe_load(saved) == {
        "model": "base",
        "acp": {
            "other": 1,
            "agents": [previous, {"name": "New CLI", "command": "other --acp", "model": "lite"}],
        },
    }
    assert runner.invoke(cli, ["config", "add-acp", "new.cli", "different"]).exit_code == 1
    assert path.read_text() == saved


@pytest.mark.parametrize(
    "args",
    [
        ["--env", "KEY=private", "Example", "helper"],
        ["Example", "helper 'unclosed"],
        ["Example", "'' --stdio"],
        ["  ", "helper"],
        ["Codex Native UI", "helper"],
        ["UI", "helper"],
    ],
)
def test_invalid_registration_does_not_write(
    args: list[str], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("OMNIGENT_CONFIG_HOME", str(tmp_path))
    result = CliRunner().invoke(cli, ["config", "add-acp", *args])
    assert result.exit_code == 1
    assert "private" not in result.output
    assert not (tmp_path / "config.yaml").exists()
