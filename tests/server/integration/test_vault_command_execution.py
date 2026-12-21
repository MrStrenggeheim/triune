# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Exercise an approved native call through the owner API and real isolated-fixture CLIs."""

import asyncio
import base64
import json

import httpx
import pytest

from omnigent.runner.tool_dispatch import execute_tool
from omnigent.server.vault_commands import executor
from omnigent.server.vault_commands.models import CommandRequest
from omnigent.spec.types import AgentSpec
from tests.server.integration.test_vault_command_routes import RUNNER
from tests.server.integration.test_vault_command_routes import env as env
from tests.server.test_vault_commands import _TOKEN, _URL
from tests.server.test_vault_commands import isolated_commands as isolated_commands


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["https_get", "git_ls_remote", "http"])
async def test_native_approval_runs_once_without_returning_secrets(
    env, isolated_commands, caplog, kind
):
    # Replace only the systemd boundary. Revalidate exactly what the worker would receive.
    async def dispatch(operation, token, *, username=None):
        request = CommandRequest(operation=operation, token=token, username=username)
        wire = CommandRequest.model_validate_json(request.model_dump_json())
        result = await asyncio.to_thread(executor.perform, wire)
        return result.checked(request)

    env.run.side_effect = dispatch
    encoded = base64.b64encode(f"fixture:{_TOKEN}".encode()).decode()
    if kind == "http":
        operation = {
            "kind": kind,
            "method": "PATCH",
            "target": _URL,
            "fields": ["count"],
            "body": {"fixed": True, "number": 42},
        }
    elif kind == "https_get":
        operation = {"kind": kind, "auth": "bearer", "target": _URL, "fields": ["count"]}
    else:
        operation = {
            "kind": kind,
            "auth": "basic",
            "target": "https://docs.example.test/owner/repo.git",
        }

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=env.app), base_url=env.http.base_url, headers=RUNNER
    ) as runner:
        task = asyncio.create_task(
            execute_tool(
                tool_name="sys_vault_request",
                arguments=json.dumps({"operation": operation}),
                conversation_id=env.chat.id,
                agent_spec=AgentSpec(spec_version=1, name="codex-native-ui"),
                server_client=runner,
            )
        )
        async with asyncio.timeout(5):
            while not (reviews := await env.pending()):
                assert not task.done(), task.result()
                await asyncio.sleep(0.05)
            (review,) = reviews
            (item,) = review["items"]
            assert isolated_commands["received"] == []
            decision = await env.decide(review["id"], {"approved": True, "item_id": item["id"]})
            assert decision.status_code == 200
            output = await task

    if kind == "git_ls_remote":
        expected = {"status": 200, "branches": [{"name": "main", "sha": "a" * 40}]}
        received = ("/owner/repo.git/info/refs?service=git-upload-pack", "Basic " + encoded)
    else:
        expected = {"status": 200, "fields": {"count": 5}}
        received = ("/summary", "Bearer " + _TOKEN)
    assert json.loads(output) == expected
    assert isolated_commands["received"] == [received]
    if kind == "http":
        assert isolated_commands["method"] == "PATCH"
        assert isolated_commands["body"] == operation["body"]
    env.run.assert_awaited_once()
    assert await env.pending() == []
    assert (await env.poll(review["id"])).status_code == 409
    visible = json.dumps(review) + decision.text + caplog.text + output
    assert all(value not in visible for value in (_TOKEN, encoded, "omit"))
    assert "docs.example.test" not in output
