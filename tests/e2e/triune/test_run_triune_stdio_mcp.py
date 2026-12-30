# Modified for Triune.
"""A real stdio MCP subprocess supplies the result of a model tool call.

The default journey verifies the model request after tool execution against a
loopback Responses API. Only an explicit integration run with a supplied key
can select the live OpenAI endpoint.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest
import yaml

from tests._helpers.live_server import isolated_process_env
from tests.e2e.conftest import configure_mock_llm, get_mock_requests
from triune.testing.process_reaper import reap_leaked_triune_processes

# Model chosen for predictable tool-calling behavior + low cost.
# gpt-4o-mini follows the "call the tool" instruction reliably
# enough that a single shot produces the echo fingerprint.
_OPENAI_MODEL = "gpt-4o-mini"

# Use the OpenAI API directly.
_HARNESS = "openai-agents"

# Probe token the LLM must pass to the ``echo`` tool. Picked to
# be obviously synthetic — a model "guessing" a reply string
# wouldn't match this by accident.
_PROBE = "ap-stdio-mcp-probe-7431"

# Assistant reply MUST include this exact fragment for the test
# to pass. The echo MCP server returns ``f"echo: {text}"`` (see
# ``tests/tools/fixtures/echo_stdio_mcp_server.py``); the LLM
# should either pass that back verbatim or paraphrase around it.
# Either way, ``echo: <probe>`` proves the tool body ran inside
# the MCP subprocess and its output flowed back through the
# full Triune mode stack.
_SUCCESS_MARKER = f"echo: {_PROBE}"

# 3 minutes leaves headroom for cold-start imports, subprocess
# spawn, MCP handshake, one LLM round-trip, and shutdown. The
# existing Triune mode example-agent tests use 240s; shorter here
# because the MCP is trivial and there are no skill-loading or
# sub-agent phases.
_TIMEOUT_SEC = 180

# Echo MCP fixture path, resolved against the repo root at
# runtime so the test doesn't assume a cwd.
_ECHO_MCP_REL = Path("tests/tools/fixtures/echo_stdio_mcp_server.py")


def _write_stdio_mcp_yaml(tmp_path: Path, repo_root: Path) -> Path:
    """
    Materialize a triune agent YAML that declares the
    echo-test MCP as a stdio subprocess.

    The YAML is emitted fresh each test run (rather than checked
    in under ``examples/``) because the ``command:`` is the
    current Python interpreter's absolute path — baking that in
    as a committed example would be either brittle (wrong on
    other machines) or indirect (an ``sh -c`` wrapper to find
    python). A test-generated YAML sidesteps both.

    :param tmp_path: Per-test temporary directory.
    :param repo_root: Triune repo root — used to resolve the
        absolute path to the echo MCP fixture.
    :returns: Path to the generated YAML.
    """
    echo_server_abs = repo_root / _ECHO_MCP_REL
    assert echo_server_abs.is_file(), (
        f"Expected echo MCP fixture at {echo_server_abs} — the "
        f"test depends on the bundled FastMCP server. If the "
        f"fixture moved, update ``_ECHO_MCP_REL`` alongside."
    )
    agent = {
        "name": "echo_triune_stdio_mcp_test",
        "prompt": (
            "You have exactly one tool available: ``echo``, which "
            "takes a single ``text`` argument and returns the "
            'input prefixed with ``"echo: "``. When the user '
            "asks you to echo a specific string, call ``echo`` "
            "with that string as the ``text`` argument, then "
            "reply to the user quoting the tool's exact return "
            "value."
        ),
        "tools": {
            "echo_mcp": {
                "type": "mcp",
                "command": sys.executable,
                "args": [str(echo_server_abs)],
            },
        },
    }
    yaml_path = tmp_path / "echo_triune_stdio.yaml"
    yaml_path.write_text(yaml.dump(agent))
    return yaml_path


def test_triune_stdio_mcp_tool_roundtrip(
    tmp_path: Path,
    request: pytest.FixtureRequest,
    isolated_mock_llm_server_url: str,
) -> None:
    """Exercise the real CLI and echo server, including tool registration and output."""
    repo_root = Path(__file__).resolve().parents[3]
    yaml_path = _write_stdio_mcp_yaml(tmp_path, repo_root)
    live_key = (
        request.config.getoption("--llm-api-key")
        if request.config.getoption("--integration")
        else None
    )
    endpoint = "https://api.openai.com/v1" if live_key else f"{isolated_mock_llm_server_url}/v1"
    home = tmp_path / "home"
    config = home / ".triune"
    config.mkdir(parents=True)
    env = isolated_process_env(
        home,
        {
            "TRIUNE_CONFIG_HOME": str(config),
            "TRIUNE_SKIP_ONBOARD": "1",
            "TRIUNE_NO_UPDATE_CHECK": "1",
            "OPENAI_BASE_URL": endpoint,
            "OPENAI_API_KEY": live_key or "mock-key",
        },
        {
            key: value
            for key, value in os.environ.items()
            if key in {"PATH", "LANG", "LC_ALL", "SYSTEMROOT", "TRIUNE_HARNESS_TMP_PARENT"}
        },
    )
    if not live_key:
        configure_mock_llm(
            isolated_mock_llm_server_url,
            [
                {
                    "tool_calls": [
                        {
                            "call_id": "echo-probe",
                            "name": "echo_mcp__echo",
                            "arguments": json.dumps({"text": _PROBE}),
                        }
                    ]
                },
                {"text": _SUCCESS_MARKER},
            ],
            key="stdio-probe",
            match=_PROBE,
        )

    # Explicit tool-name hint in the prompt so the LLM doesn't
    # mistake the ask for one of Triune' auto-registered
    # builtins (``check_task``, ``sys_cancel_task``, ...). gpt-4o-mini
    # was observed routing to ``check_task`` when the prompt said
    # only "echo X" — it heard "task-id X" instead of "text X".
    prompt = f"Use the ``echo`` tool with text='{_PROBE}' and reply with the tool's exact return."
    args = [
        sys.executable,
        "-m",
        "triune",
        "run",
        str(yaml_path),
        "--model",
        _OPENAI_MODEL,
        "--harness",
        _HARNESS,
        "-p",
        prompt,
    ]
    try:
        result = subprocess.run(
            args,
            env=env,
            cwd=str(tmp_path),
            capture_output=True,
            text=True,
            timeout=_TIMEOUT_SEC,
        )
    finally:
        _, survivors = reap_leaked_triune_processes(config)
        assert not survivors, survivors

    combined = result.stdout + result.stderr

    # Harness-side failure modes that would otherwise paper over
    # as a successful exit but with an empty/error reply. The
    # Triune path has historically swallowed a few of these
    # (see designs/TRIUNE_INTEGRATION.md gap log), so assert
    # up front.
    forbidden = (
        "401",
        # validator failure — the translator emitted a spec the
        # validator rejects.
        "invalid agent spec synthesized",
        # The pre-stdio-MCP translator fail-loud. If this shows
        # up, the MCPTool rejection regressed.
        "cannot yet translate",
    )
    for marker in forbidden:
        assert marker not in combined, (
            f"Forbidden marker {marker!r} in output — a --triune "
            f"failure mode fired. stderr tail:\n{result.stderr[-2000:]}"
        )

    assert result.returncode == 0, (
        f"--triune exited {result.returncode}. "
        f"stderr tail:\n{result.stderr[-2000:]}\n"
        f"stdout tail:\n{result.stdout[-2000:]}"
    )

    if not live_key:
        requests = get_mock_requests(isolated_mock_llm_server_url)
        outputs = [
            item.get("output")
            for body in requests
            for item in body.get("input", [])
            if isinstance(item, dict)
            and item.get("type") == "function_call_output"
            and item.get("call_id") == "echo-probe"
        ]
        assert _SUCCESS_MARKER in json.dumps(outputs), outputs
    assert _SUCCESS_MARKER in result.stdout, (
        f"Expected {_SUCCESS_MARKER!r} in stdout but didn't "
        f"find it — the LLM either didn't call the ``echo`` "
        f"tool, or the tool's output never reached the reply. "
        f"stdout tail:\n{result.stdout[-2500:]}"
    )
