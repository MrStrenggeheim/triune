# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Exercise an approved native call through the owner API and real isolated-fixture CLIs."""

import asyncio
import base64
import json

import pytest

from omnigent.runner.tool_dispatch import execute_tool
from omnigent.server.vault_commands import cli_catalog, executor
from omnigent.server.vault_commands.models import CommandRequest
from omnigent.spec.types import AgentSpec
from tests.server.integration.test_vault_command_routes import OWNER, PATH, RUNNER
from tests.server.integration.test_vault_command_routes import env as env
from tests.server.test_vault_actions import example_actions as example_actions
from tests.server.test_vault_commands import _TOKEN, _URL
from tests.server.test_vault_commands import isolated_commands as isolated_commands


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["https_get", "git_ls_remote", "http", "cli"])
async def test_native_approval_runs_once_without_returning_secrets(
    env, isolated_commands, caplog, kind, example_actions
):
    # Replace only the systemd boundary. Revalidate exactly what the worker would receive.
    async def dispatch(operation, token, *, username=None):
        request = CommandRequest(operation=operation, token=token, username=username)
        wire = CommandRequest.model_validate_json(request.model_dump_json())
        result = await asyncio.to_thread(executor.perform, wire)
        return result.checked(request)

    env.run.side_effect = dispatch
    encoded = base64.b64encode(f"fixture:{_TOKEN}".encode()).decode()
    dynamic = {}
    account = {}
    if kind == "cli":
        entry = next(item for item in cli_catalog() if item["id"] == "github-add-issue-label")
        operation = {
            "kind": kind,
            "target": entry["id"],
            "definition": entry["version"],
            "arguments": {"repository": "team/project"},
            "parameters": {"number": {"type": "integer"}, "label": {"type": "slug"}},
        }
        dynamic = {"number": 42, "label": "approved"}
        expected = {"status": 200}
        received = ("/repos/team/project/issues/42/labels", "Bearer " + _TOKEN)
    elif kind == "http":
        operation = {
            "kind": kind,
            "method": "PATCH",
            "target": _URL,
            "fields": ["count"],
            "body": {"fixed": True},
            "parameters": {"number": {"type": "integer"}},
        }
        dynamic = {"number": 42}
        expected = {"status": 200, "fields": {"count": 5}}
        received = ("/summary", "Bearer " + _TOKEN)
    elif kind == "https_get":
        operation = {"kind": kind, "auth": "bearer", "target": _URL, "fields": ["count"]}
        expected = {"status": 200, "fields": {"count": 5}}
        received = ("/summary", "Bearer " + _TOKEN)
        account = {}
    else:
        operation = {
            "kind": kind,
            "auth": "basic",
            "target": "https://docs.example.test/owner/repo.git",
        }
        expected = {"status": 200, "branches": [{"name": "main", "sha": "a" * 40}]}
        received = ("/owner/repo.git/info/refs?service=git-upload-pack", "Basic " + encoded)
        account = {"username": "fixture"}
    command = await env.create(operation=operation, secret=_TOKEN, **account)
    spec = AgentSpec(spec_version=1, name="codex-native-ui")
    outputs = []

    async def native(name, args):
        env.http.headers.update(RUNNER)
        try:
            output = await execute_tool(
                tool_name=name,
                arguments=json.dumps(args),
                conversation_id=env.chat.id,
                agent_spec=spec,
                server_client=env.http,
            )
        finally:
            env.http.headers.clear()
        outputs.append(output)
        return json.loads(output)

    catalog = await native("sys_vault_commands", {})
    assert catalog["commands"][0]["id"] == command["id"]
    args = {"command_id": command["id"]}
    if dynamic:
        args["arguments"] = dynamic
    pending = await native("sys_vault_run", args)
    assert pending["requires_approval"] and isolated_commands["received"] == []
    decision = await env.http.post(
        f"{PATH}/requests/{pending['request_id']}",
        headers=OWNER,
        json=env.proof | {"approved": True},
    )
    assert decision.status_code == 200
    assert isolated_commands["received"] == []
    approved = args | {"request_id": pending["request_id"]}
    if dynamic:
        changed = approved | {"arguments": {**dynamic, "number": 43}}
        assert "error" in await native("sys_vault_run", changed)
        assert not isolated_commands["received"]
    assert await native("sys_vault_run", approved) == expected
    assert "error" in await native("sys_vault_run", approved)
    assert isolated_commands["received"] == [received]
    if kind == "cli":
        assert isolated_commands["method"] == "POST"
        assert isolated_commands["body"] == {"labels": ["approved"]}
    elif kind == "http":
        assert isolated_commands["method"] == "PATCH"
        assert isolated_commands["body"] == {"fixed": True, "number": 42}
    assert env.run.await_count == 1
    report = await env.catalog()
    assert not report["requests"]
    assert [event["succeeded"] for event in report["commands"][0]["usage"]] == [True]
    visible = json.dumps(report) + decision.text + caplog.text + "".join(outputs)
    assert all(value not in visible for value in (_TOKEN, encoded, "omit"))
    assert all("docs.example.test" not in output for output in outputs)
