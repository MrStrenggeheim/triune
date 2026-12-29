# Modified for Triune.
"""Both composers discover cached Codex skills through real host processes."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import httpx
import pytest
from playwright.sync_api import expect

from tests._helpers.codex_plugins import install_codex_plugin
from tests._helpers.host import isolated_host
from tests._helpers.native_session import create_native_session
from triune.db.utils import builtin_agent_id


def test_plugin_skill_in_both_composers_after_inventory_failure(
    request: pytest.FixtureRequest,
    live_server: str,
    mock_llm_server_url: str,
    tmp_path: Path,
    output_path: str,
) -> None:
    codex = os.environ.get("TRIUNE_CODEX_PATH") or shutil.which("codex")
    if not codex:
        pytest.skip("Codex CLI required for real plugin discovery")
    home, workspace, marketplace = (tmp_path / name for name in ("codex", "workspace", "market"))
    home.mkdir()
    workspace.mkdir()
    install_codex_plugin(
        codex,
        home,
        workspace,
        marketplace,
        marketplace_name="dev-market",
        plugin_name="dev-productivity",
        skill_name="xray",
    )
    marketplace.rename(tmp_path / "market-moved")
    inventory = subprocess.run(
        [codex, "plugin", "list", "--json"],
        cwd=workspace,
        env={**os.environ, "CODEX_HOME": str(home)},
        capture_output=True,
        text=True,
        timeout=10,
    )
    assert inventory.returncode != 0
    local_skill = home / "skills" / "xray-local" / "SKILL.md"
    local_skill.parent.mkdir(parents=True)
    local_skill.write_text("---\nname: xray-local\ndescription: Local skill\n---\nCheck.\n")
    release_probe = tmp_path / "release-skill-probe"
    gated_codex = tmp_path / "gated-codex"
    gated_codex.write_text(
        f"#!{sys.executable}\n"
        "import os, sys, time\n"
        "from pathlib import Path\n"
        "args = sys.argv[1:]\n"
        f"if Path.cwd() == Path({str(workspace.resolve())!r}) and args[:1] == ['app-server']:\n"
        "    if any(arg.startswith('ws://127.0.0.1:') for arg in args):\n"
        f"        while not Path({str(release_probe)!r}).exists():\n"
        "            time.sleep(0.02)\n"
        f"os.execv({codex!r}, [{codex!r}, *args])\n"
    )
    gated_codex.chmod(0o755)
    evidence = Path(output_path)
    evidence.mkdir(parents=True, exist_ok=True)
    (evidence / "inventory-failure.txt").write_text(
        f"exit={inventory.returncode}\n{inventory.stdout}\n{inventory.stderr}"
    )
    with (
        httpx.Client(base_url=live_server, timeout=30) as client,
        isolated_host(
            tmp_path / "host",
            live_server,
            name="Plugin skill test host",
            env={
                "TRIUNE_RUNNER_ZYGOTE": "0",
                "TRIUNE_CODEX_PATH": str(gated_codex),
                "CODEX_HOME": str(home),
                "OPENAI_API_KEY": "mock-key",
                "OPENAI_BASE_URL": f"{mock_llm_server_url}/v1",
            },
        ) as host,
    ):
        host.wait_online(client, timeout=60, poll_interval=0.2)
        session_id = create_native_session(
            client,
            live_server,
            harness="codex",
            metadata={"host_id": host.host_id, "workspace": str(workspace)},
        )["session_id"]
        try:
            page = request.getfixturevalue("page")
            page.add_init_script(
                f"localStorage.setItem('triune:imports-reviewed:{host.host_id}', 'true')"
            )
            page.goto(f"{live_server}/c/{session_id}")
            composer = page.get_by_label("Message the agent")
            expect(composer).to_be_visible(timeout=60_000)
            composer.fill("$xray")
            local_row = page.get_by_test_id("slash-menu-item-xray-local")
            row = page.get_by_test_id("slash-menu-item-dev-productivity:xray")
            expect(local_row).to_be_visible(timeout=10_000)
            expect(row).to_have_count(0)
            release_probe.touch()
            expect(row).to_be_visible(timeout=30_000)
            expect(composer).to_have_value("$xray")
            page.screenshot(path=str(evidence / "session-composer.png"))
            row.click()
            expect(composer).to_have_value("$dev-productivity:xray ")

            # Restore the user's previous choice; picker interaction is covered separately.
            preferences = {
                "triune:recent-workspaces": json.dumps({host.host_id: [str(workspace)]}),
                "triune:last-agent-id": builtin_agent_id("codex-native-ui"),
                "triune:last-host-choice": host.host_id,
            }
            page.add_init_script(
                f"for (const [key, value] of Object.entries({json.dumps(preferences)})) "
                "localStorage.setItem(key, value);"
            )
            release_probe.unlink()
            page.goto(live_server)
            landing = page.get_by_test_id("new-chat-landing-input")
            expect(landing).to_be_visible(timeout=30_000)
            landing.fill("$xray")
            expect(local_row).to_be_visible(timeout=10_000)
            expect(row).to_have_count(0)
            release_probe.touch()
            expect(row).to_be_visible(timeout=30_000)
            expect(landing).to_have_value("$xray")
            page.screenshot(path=str(evidence / "new-session-composer.png"))
            row.click()
            expect(landing).to_have_value("$dev-productivity:xray ")
            page.context.close()
        finally:
            client.delete(f"/v1/sessions/{session_id}", timeout=10)
