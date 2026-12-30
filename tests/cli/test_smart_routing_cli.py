"""Tests for CLI-side Smart Routing: preflight, the armed create, and launch."""

# Modified for Triune.

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

import httpx
import pytest
import respx
from click import ClickException, UsageError
from click.testing import CliRunner

from triune.cli import _reject_smart_routing_prompt, _smart_routing_decision, cli
from triune.smart_routing_cli import (
    ROUTING_SESSION_LABELS,
    arm_smart_routing_session,
    check_smart_routing_available,
    known_host_id,
)

_BASE = "http://localhost:6767"
_HOST_ID = "host_abc123"
_SESSION_ID = "conv_routed"


def _mock_info(
    *,
    enabled: bool = True,
    external: bool | None = None,
    oss: bool = False,
    omit_sources: bool = False,
) -> None:
    """Report the server’s explicitly configured routing sources."""
    payload: dict[str, Any] = {"smart_routing_enabled": enabled}
    if not omit_sources:
        payload["smart_routing_sources"] = {
            "external": enabled if external is None else external,
            "oss": oss,
        }
    respx.get(f"{_BASE}/v1/info").mock(return_value=httpx.Response(200, json=payload))


def _mock_hosts() -> None:
    host = {"host_id": _HOST_ID, "status": "online"}
    respx.get(f"{_BASE}/v1/hosts").mock(return_value=httpx.Response(200, json={"hosts": [host]}))


def _mock_create(**session: Any) -> respx.Route:
    """Mock the armed create with one session body."""
    body = {"id": _SESSION_ID, **session}
    return respx.post(f"{_BASE}/v1/sessions").mock(return_value=httpx.Response(201, json=body))


# ── preflight ────────────────────────────────────────────────────────────


@pytest.mark.parametrize("external,oss", [(True, False), (False, True), (True, True)])
@respx.mock
def test_preflight_supports_configured_routers(external: bool, oss: bool) -> None:
    _mock_info(external=external, oss=oss)
    check_smart_routing_available(base_url=_BASE)
    assert [call.request.url.path for call in respx.calls] == ["/v1/info"]


@respx.mock
def test_preflight_rejects_when_server_cannot_route() -> None:
    """No routing client on the server is a hard error naming the reason."""
    _mock_info(enabled=False)

    with pytest.raises(ClickException, match="no routing model configured"):
        check_smart_routing_available(base_url=_BASE)


@respx.mock
def test_preflight_uses_enabled_flag_for_servers_without_source_metadata() -> None:
    _mock_info(omit_sources=True)
    check_smart_routing_available(base_url=_BASE)


@pytest.mark.parametrize(
    "sources",
    [None, [], {}, {"external": False, "oss": False}, {"external": "true", "oss": 1}],
)
@respx.mock
def test_preflight_rejects_when_neither_source_can_serve(sources: object) -> None:
    respx.get(f"{_BASE}/v1/info").respond(
        200, json={"smart_routing_enabled": True, "smart_routing_sources": sources}
    )

    with pytest.raises(ClickException, match="no routing model configured"):
        check_smart_routing_available(base_url=_BASE)


@pytest.mark.parametrize("stage", ["info", "hosts", "sessions"])
@respx.mock
def test_denied_routing_request_stops_launch(stage: str, _routing_env: None) -> None:
    if stage != "info":
        _mock_info()
    if stage == "sessions":
        _mock_hosts()
        respx.post(f"{_BASE}/v1/sessions").respond(403)
    else:
        respx.get(f"{_BASE}/v1/{stage}").respond(401)
    with pytest.raises(ClickException, match="request denied"):
        _smart_routing_decision(server=_BASE, harness="codex-native")
    assert respx.calls.last.request.url.path == f"/v1/{stage}"


@respx.mock
def test_routing_uses_mount_and_affinity_only_for_host_calls(
    _routing_env: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("TRIUNE_HOST_SLICE_KEY_ENABLED", "1")
    monkeypatch.setenv("TRIUNE_REMOTE_AUTH_TOKEN", "synthetic")
    base = "https://proxy.example/team"
    respx.get(f"{base}/v1/info").respond(200, json={"smart_routing_sources": {"oss": True}})
    respx.get(f"{base}/v1/hosts").respond(200, json={"hosts": [{"host_id": _HOST_ID}]})
    respx.post(f"{base}/v1/sessions").respond(201, json={"id": _SESSION_ID})
    armed = _smart_routing_decision(server=base, harness="codex-native")
    assert armed.session_id == _SESSION_ID
    requests = [call.request for call in respx.calls]
    assert [r.url.path for r in requests] == [
        "/team/v1/info",
        "/team/v1/hosts",
        "/team/v1/sessions",
    ]
    assert all(r.headers["Authorization"] == "Bearer synthetic" for r in requests)
    assert [r.headers.get("X-Triune-Slice-Key") for r in requests] == [None, _HOST_ID, _HOST_ID]


# ── the armed create ─────────────────────────────────────────────────────


@respx.mock
def test_arming_sends_the_mode_but_never_a_message() -> None:
    """The CLI arms the session; the harness routes the first typed message."""
    route = _mock_create(harness="claude-native")

    armed = arm_smart_routing_session(
        base_url=_BASE,
        harness="claude-native",
        host_id=_HOST_ID,
        workspace="/repo",
    )

    payload = json.loads(route.calls.last.request.content)
    # The mode override is what arms Smart Routing (and what the hook's
    # server-side gate reads); a message would route at create time, which is
    # the web UI's job, not the CLI's.
    assert payload["cost_control_mode_override"] == "on"
    assert "smart_routing_message" not in payload
    assert "harness_override" not in payload
    assert payload["host_type"] == "external"
    # Bound to the launch host + its workspace: the pane's model catalog comes
    # from that host, and the server 400s a host_id with no workspace.
    assert payload["host_id"] == _HOST_ID
    assert payload["workspace"] == "/repo"
    assert payload["labels"] == ROUTING_SESSION_LABELS
    assert armed == type(armed)(session_id=_SESSION_ID, notice=None)


@respx.mock
def test_arming_omits_the_workspace_when_there_is_no_host() -> None:
    """No host means no workspace either — the server validates them together."""
    route = _mock_create(harness="claude-native")

    arm_smart_routing_session(base_url=_BASE, harness="claude-native")

    payload = json.loads(route.calls.last.request.content)
    assert "host_id" not in payload
    assert "workspace" not in payload


@respx.mock
def test_arming_binds_the_requested_harnesss_own_wrapper() -> None:
    """Each harness arms its own built-in wrapper agent, never a placeholder."""
    from triune.db.utils import builtin_agent_id

    route = _mock_create(harness="codex-native")

    arm_smart_routing_session(base_url=_BASE, harness="codex-native")

    payload = json.loads(route.calls.last.request.content)
    assert payload["agent_id"] == builtin_agent_id("codex-native-ui")


@respx.mock
def test_arming_never_deletes_the_session_it_created() -> None:
    """The armed session IS the session — the wrapper attaches to it."""
    deleted = respx.delete(f"{_BASE}/v1/sessions/{_SESSION_ID}").mock(
        return_value=httpx.Response(204)
    )
    _mock_create(harness="claude-native")

    arm_smart_routing_session(base_url=_BASE, harness="claude-native")

    assert not deleted.called


# A create that is rejected, unreachable, or missing a session id never blocks
# the launch: it returns no session and a notice.
@respx.mock
@pytest.mark.parametrize(
    ("mock_kwargs", "notice_contains"),
    [
        ({"return_value": httpx.Response(400, text="runner is offline")}, "400"),
        ({"side_effect": httpx.ConnectError("refused")}, "could not reach"),
        ({"return_value": httpx.Response(201, json={})}, "no session id"),
    ],
)
def test_arming_fails_open(mock_kwargs: dict[str, Any], notice_contains: str) -> None:
    respx.post(f"{_BASE}/v1/sessions").mock(**mock_kwargs)

    armed = arm_smart_routing_session(base_url=_BASE, harness="claude-native")

    assert armed.session_id is None
    assert armed.notice is not None
    assert notice_contains in armed.notice


# ── preflight + arm, as the subcommands call it ──────────────────────────


@pytest.fixture
def _routing_env(monkeypatch: pytest.MonkeyPatch) -> None:
    """Point the launch helpers at a fake backend, daemon, and host identity."""
    monkeypatch.setattr("triune.cli._ensure_backend", lambda _s: _BASE)
    monkeypatch.setattr("triune.cli._ensure_host_daemon", lambda _s: False)
    monkeypatch.setattr(
        "triune.host.identity.load_or_create_host_identity",
        lambda: type("_Id", (), {"host_id": _HOST_ID})(),
    )


@respx.mock
def test_the_decision_binds_the_launch_host_and_cwd(_routing_env: None) -> None:
    """The armed session runs here, so it carries this host and this workspace."""
    _mock_info()
    _mock_hosts()
    route = _mock_create(harness="claude-native")

    armed = _smart_routing_decision(server=_BASE, harness="claude-native")

    assert armed.session_id == _SESSION_ID
    payload = json.loads(route.calls.last.request.content)
    assert payload["host_id"] == _HOST_ID
    assert payload["workspace"] == str(Path.cwd().resolve())


@respx.mock
def test_the_decision_routes_hostlessly_when_the_server_does_not_know_the_host(
    _routing_env: None,
) -> None:
    """An unregistered host degrades to a hostless create, not a failed one."""
    _mock_info()
    respx.get(f"{_BASE}/v1/hosts").mock(return_value=httpx.Response(200, json={"hosts": []}))
    route = _mock_create(harness="claude-native")

    _smart_routing_decision(server=_BASE, harness="claude-native")

    payload = json.loads(route.calls.last.request.content)
    assert "host_id" not in payload
    assert "workspace" not in payload


def test_known_host_id_requires_the_server_to_have_seen_the_host() -> None:
    with respx.mock:
        _mock_hosts()
        assert known_host_id(base_url=_BASE, host_id=_HOST_ID) == _HOST_ID
        assert known_host_id(base_url=_BASE, host_id="host_other") is None
        assert known_host_id(base_url=_BASE, host_id=None) is None


@respx.mock
def test_the_routing_preflight_reads_are_not_on_the_creates_long_budget() -> None:
    """
    A wedged server cannot stall the launch before the session exists.

    The preflight checks precede any session creation, which has a longer
    budget to validate the workspace and read the model catalog.
    """
    from triune.smart_routing_cli import _PREFLIGHT_TIMEOUT, _TIMEOUT

    assert _PREFLIGHT_TIMEOUT.read is not None
    assert _PREFLIGHT_TIMEOUT.connect is not None
    assert _PREFLIGHT_TIMEOUT.read <= 8.0
    assert _TIMEOUT.read is not None
    assert _PREFLIGHT_TIMEOUT.read < _TIMEOUT.read


# ── rejected combinations ────────────────────────────────────────────────


def test_reject_prompt_only_fires_on_real_text() -> None:
    # Whitespace is not a prompt; a bare launch must stay servable.
    assert _reject_smart_routing_prompt(None) is None
    assert _reject_smart_routing_prompt("   ") is None
    with pytest.raises(UsageError, match="cannot be combined with -p"):
        _reject_smart_routing_prompt("fix the flaky test")


@pytest.mark.parametrize(
    "args",
    [
        ["claude", "--smart-routing", "-p", "fix the flaky test"],
        ["claude", "--smart-routing", "--prompt", "fix the flaky test"],
        ["codex", "--smart-routing", "-p", "port the parser"],
    ],
)
def test_a_prompt_with_smart_routing_is_rejected(args: list[str]) -> None:
    # The CLI routes what you type in the TUI, so a create-time prompt has no
    # path — say where it does have one instead of launching unrouted.
    result = CliRunner().invoke(cli, args)

    assert result.exit_code == 2, result.output
    assert "cannot be combined with -p/--prompt" in result.output
    assert "web UI" in result.output


@pytest.mark.parametrize(
    "args",
    [
        ["claude", "--smart-routing", "--resume", "conv_old"],
        ["codex", "--smart-routing", "--resume", "conv_old"],
        ["claude", "--smart-routing", "--session", "conv_old"],
    ],
)
def test_smart_routing_with_a_resume_is_rejected(args: list[str]) -> None:
    result = CliRunner().invoke(cli, args)

    assert result.exit_code == 1, result.output
    assert "routes a new session" in result.output


@pytest.mark.parametrize(
    "args",
    [
        ["run", "--smart-routing"],
        ["run", "--smart-routing", "-p", "review the last commit"],
        ["run", "--harness", "claude-native", "--smart-routing", "-p", "hi"],
    ],
)
def test_run_smart_routing_is_removed(args: list[str]) -> None:
    # `run` never routed from inside a harness, and its create-time route is
    # gone — the rejection has to name both surfaces that still route.
    result = CliRunner().invoke(cli, args)

    assert result.exit_code == 1, result.output
    assert "per-harness first-message only" in result.output
    assert "triune claude --smart-routing" in result.output
    assert "web UI" in result.output


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-54b54a7d420857"
)
def test_run_no_longer_advertises_smart_routing() -> None:
    result = CliRunner().invoke(cli, ["run", "--help"])

    assert result.exit_code == 0, result.output
    assert "--smart-routing" not in result.output


# ── the dedicated subcommands ────────────────────────────────────────────


@respx.mock
@pytest.mark.parametrize(
    ("command", "launcher"),
    [
        ("claude", "triune.harnesses.claude_native.main.run_claude_native"),
        ("codex", "triune.harnesses.codex_native.main.run_codex_native"),
    ],
)
def test_a_subcommand_arms_the_session_and_launches_bare(
    command: str, launcher: str, monkeypatch: pytest.MonkeyPatch, _routing_env: None
) -> None:
    # `triune claude|codex --smart-routing` takes no -p: the hook routes.
    _mock_info()
    _mock_hosts()
    route = _mock_create(harness=f"{command}-native")
    captured: dict[str, Any] = {}
    monkeypatch.setattr("triune.cli._load_effective_config", dict)
    monkeypatch.setattr(launcher, lambda **kw: captured.update(kw))

    result = CliRunner().invoke(cli, [command, "--smart-routing"])

    assert result.exit_code == 0, result.output
    payload = json.loads(route.calls.last.request.content)
    assert payload["cost_control_mode_override"] == "on"
    assert "smart_routing_message" not in payload
    # Attach, not bundle: the armed session carries the mode, the wrapper labels
    # and the decision card the server wrote at create.
    assert captured["session_id"] == _SESSION_ID
    assert captured["prompt"] is None
    # Nothing is picked at create, so no routed model reaches the wrapper.
    assert captured["extra_args"] == ()
    assert captured.get("model") is None
    assert "Smart Routing is on for this session" in result.output


@respx.mock
def test_an_explicit_model_survives_arming(
    monkeypatch: pytest.MonkeyPatch, _routing_env: None
) -> None:
    """Arming picks nothing, so a model the user typed reaches the launch."""
    _mock_info()
    _mock_hosts()
    _mock_create(harness="codex-native")
    captured: dict[str, Any] = {}
    monkeypatch.setattr("triune.cli._load_effective_config", dict)
    monkeypatch.setattr(
        "triune.harnesses.codex_native.main.run_codex_native", lambda **kw: captured.update(kw)
    )

    result = CliRunner().invoke(cli, ["codex", "--smart-routing", "--model", "gpt-5.4"])

    assert result.exit_code == 0, result.output
    assert captured["model"] == "gpt-5.4"


@respx.mock
def test_a_subcommand_falls_back_to_a_fresh_session(
    monkeypatch: pytest.MonkeyPatch, _routing_env: None
) -> None:
    """A rejected create leaves the wrapper to bundle its own session."""
    _mock_info()
    _mock_hosts()
    respx.post(f"{_BASE}/v1/sessions").mock(return_value=httpx.Response(500, text="boom"))
    captured: dict[str, Any] = {}
    monkeypatch.setattr("triune.cli._load_effective_config", dict)
    monkeypatch.setattr(
        "triune.harnesses.claude_native.main.run_claude_native", lambda **kw: captured.update(kw)
    )

    result = CliRunner().invoke(cli, ["claude", "--smart-routing"])

    assert result.exit_code == 0, result.output
    assert captured["session_id"] is None
    assert "Smart Routing was unavailable" in result.output


@respx.mock
def test_a_create_rejected_for_a_non_routing_reason_says_so_and_still_launches(
    monkeypatch: pytest.MonkeyPatch, _routing_env: None
) -> None:
    """
    A 400 that has nothing to do with routing is announced, not swallowed.

    Live evidence: a routed create rejected with "runner is offline" dropped
    the CLI into a plain wrapper session with no notice at all, so the user
    typed at a session that was quietly ignoring the ``--smart-routing`` they
    had asked for. The fallback is right — routing must never be fatal — but it
    has to be visible, and the reason has to reach stderr.
    """
    _mock_info()
    _mock_hosts()
    respx.post(f"{_BASE}/v1/sessions").mock(
        return_value=httpx.Response(400, text="runner is offline")
    )
    captured: dict[str, Any] = {}
    monkeypatch.setattr("triune.cli._load_effective_config", dict)
    monkeypatch.setattr(
        "triune.harnesses.claude_native.main.run_claude_native", lambda **kw: captured.update(kw)
    )

    result = CliRunner().invoke(cli, ["claude", "--smart-routing"])

    # Not fatal.
    assert result.exit_code == 0, result.output
    # One explicit line, naming the status the server answered with.
    assert "Smart Routing was unavailable" in result.output
    assert "400" in result.output
    # And the session still launches, unrouted.
    assert captured["session_id"] is None
    assert captured["extra_args"] == ()


@respx.mock
def test_an_unavailable_preflight_blocks_the_launch(
    monkeypatch: pytest.MonkeyPatch, _routing_env: None
) -> None:
    """An unavailable-routing error must stop before any wrapper runs."""
    _mock_info(enabled=False)

    def _must_not_launch(**_kwargs: Any) -> None:
        raise AssertionError("wrapper launched despite unavailable routing")

    monkeypatch.setattr("triune.cli._load_effective_config", dict)
    monkeypatch.setattr("triune.harnesses.claude_native.main.run_claude_native", _must_not_launch)

    result = CliRunner().invoke(cli, ["claude", "--smart-routing"])

    assert result.exit_code == 1, result.output
    assert "Smart Routing is not enabled" in result.output
