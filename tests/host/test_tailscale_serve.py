# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Synthetic Tailscale CLI responses. No daemon, tailnet or network access."""

import json
import subprocess
from typing import Any
from unittest.mock import Mock

import pytest

from triune.host import tailscale_serve as serve

CLI = "/fake/tailscale"
HOST = "desktop.example.ts.net"
TARGET = "http://127.0.0.1:6767"
PLAN = serve.ServePlan(HOST, 443, "node-1")
STATUS: dict[str, Any] = {
    "Version": "1.106.7-t123",
    "BackendState": "Running",
    "HaveNodeKey": True,
    "Self": {
        "ID": PLAN.node_id,
        "DNSName": HOST + ".",
        "Online": True,
        "InNetworkMap": True,
        "Active": False,
        "CapMap": {"https": None},
    },
    "CurrentTailnet": {"MagicDNSEnabled": True, "MagicDNSSuffix": "example.ts.net"},
    "CertDomains": [HOST],
}


def proxy(port: int = 443, target: str = TARGET, host: str = HOST) -> dict[str, Any]:
    return {
        "TCP": {str(port): {"HTTPS": True}},
        "Web": {f"{host}:{port}": {"Handlers": {"/": {"Proxy": target}}}},
    }


def foreground(config: object) -> dict[str, Any]:
    return {"Foreground": {"session": config}}


def response(data: object) -> subprocess.CompletedProcess[bytes]:
    output = data if isinstance(data, bytes) else json.dumps(data).encode()
    return subprocess.CompletedProcess([], 0, stdout=output)


@pytest.fixture
def cli(monkeypatch: pytest.MonkeyPatch) -> Mock:
    fake = Mock()
    fake.which.return_value = CLI
    monkeypatch.setattr(serve.shutil, "which", fake.which)
    monkeypatch.setattr(serve.subprocess, "run", fake.run)
    monkeypatch.setattr(serve.subprocess, "Popen", fake.launch)
    return fake


@pytest.mark.parametrize("empty", [None, {}, {"TCP": {}, "Web": {}, "Foreground": {}}])
def test_read_only_plan_recheck_launch_and_verify(cli: Mock, empty: object) -> None:
    cli.run.side_effect = [
        response(STATUS),
        response(empty),
        response(STATUS),
        response(empty),
        response(STATUS),
        response(foreground(proxy())),
    ]
    assert serve.plan_share() == PLAN
    assert PLAN.origin == f"https://{HOST}"
    cli.launch.assert_not_called()
    assert serve.start_share(PLAN, TARGET) is cli.launch.return_value
    assert cli.run.call_count == 4
    assert serve.route_matches(PLAN, TARGET)
    assert [call.args[0] for call in cli.run.call_args_list] == [
        [CLI, "status", "--json", "--peers=false"],
        [CLI, "serve", "status", "--json"],
    ] * 3
    for call in cli.run.call_args_list:
        assert call.kwargs["check"] and 0 < call.kwargs["timeout"] <= 5
        assert call.kwargs["env"] == {}
        assert call.kwargs["start_new_session"]
        assert call.kwargs["stdin"] == call.kwargs["stderr"] == subprocess.DEVNULL
        assert call.kwargs["stdout"] == subprocess.PIPE
    cli.launch.assert_called_once_with(
        [CLI, "serve", "--https=443", TARGET],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
        env={},
    )


@pytest.mark.parametrize(
    "existing",
    [
        {"TCP": {"443": {"TCPForward": "localhost:444"}}},
        {"Web": {f"{HOST}:443": {"Handlers": {"/app": {"Text": "existing"}}}}},
        foreground(proxy(target="http://127.0.0.1:8888")),
        foreground(foreground({"TCP": {"443": {"HTTP": True}}})),
        {"Services": {"svc:files": {"TCP": {"443": {"HTTPS": True}}}}},
    ],
)
def test_reserve_existing_ports_without_overwriting(cli: Mock, existing: object) -> None:
    cli.run.side_effect = [response(STATUS), response(existing)] * 2
    plan = serve.plan_share()
    assert plan == serve.ServePlan(HOST, 8443, PLAN.node_id)
    assert plan.origin == f"https://{HOST}:8443"
    serve.start_share(plan, TARGET)
    assert cli.launch.call_args.args[0] == [CLI, "serve", "--https=8443", TARGET]


def test_alternate_remains_valid_when_other_listener_goes_away(cli: Mock) -> None:
    plan = serve.ServePlan(HOST, 8443, PLAN.node_id)
    cli.run.side_effect = [response(STATUS), response(foreground(proxy(8443)))]
    assert serve.route_matches(plan, TARGET)


def test_status_metadata_and_independent_service(cli: Mock) -> None:
    config = {
        "ETag": "opaque",
        "AllowFunnel": {f"{HOST}:443": False},
        "Services": {
            "svc:files": {
                **proxy(443, "localhost:9999", "files.example.ts.net"),
                "Tun": False,
            },
        },
    }
    cli.run.side_effect = [
        response(STATUS),
        response(config),
        response(STATUS),
        response({**config, **foreground({"ETag": "", **proxy(8443)})}),
    ]
    plan = serve.plan_share()
    assert plan.port == 8443
    assert serve.route_matches(plan, TARGET)


@pytest.mark.parametrize(
    "config",
    [
        proxy(target="6767"),
        proxy(target="localhost:6767"),
        proxy(target="http://LOCALHOST.:6767/existing?x=1"),
        proxy(target="https+insecure://[::1]:6767/"),
        foreground(foreground(proxy(target="https://127.0.0.1:6767/"))),
        {"Services": {"svc:files": proxy(target="http://[::ffff:127.0.0.1]:6767")}},
        {"Services": {"svc:files": {"TCP": {"444": {"TCPForward": "[::1]:6767"}}}}},
        foreground({"TCP": {"443": {"TCPForward": "127.0.0.1:6767"}}}),
        {**proxy(), "AllowFunnel": {f"{HOST}:443": True}},
        {"Web": {f"{HOST}:8443": {"Handlers": {"/old": {"Proxy": TARGET}}}}},
    ],
)
def test_backend_preflight_finds_independent_proxies(cli: Mock, config: object) -> None:
    cli.run.return_value = response(config)
    assert serve.backend_in_use(6767)
    assert cli.run.call_args.args[0] == [CLI, "serve", "status", "--json"]
    cli.run.assert_called_once()
    assert not serve.backend_in_use(6768)
    cli.launch.assert_not_called()


@pytest.mark.parametrize(
    "config",
    [
        None,
        proxy(6767, "localhost:8888"),
        proxy(target="http://192.0.2.1:6767"),
        proxy(target="unix:/tmp/synthetic.sock"),
        {"Web": {f"{HOST}:443": {"Handlers": {"/": {"Text": TARGET}}}}},
    ],
)
def test_backend_check_ignores_unrelated_destinations(cli: Mock, config: object) -> None:
    cli.run.return_value = response(config)
    assert not serve.backend_in_use(6767)
    cli.launch.assert_not_called()


@pytest.mark.parametrize(
    "target",
    [
        "localhost:invalid",
        "http://127.0.0.1:0",
        "http://127.0.0.1:99999",
        "http://[::1",
        "http://alias.example:6767",
        "http://foo@127.0.0.1:6767",
        "file://localhost:6767",
        "http://[::1]extra:6767",
    ],
)
def test_ambiguous_destinations_are_not_free(cli: Mock, target: str) -> None:
    cli.run.return_value = response(proxy(target=target))
    with pytest.raises(serve.ServeError, match="SSH"):
        serve.backend_in_use(6767)
    cli.launch.assert_not_called()


def test_backend_claimed_before_or_after_launch(cli: Mock) -> None:
    stale = proxy(9999, "localhost:6767")
    cli.run.side_effect = [
        response({}),
        response(STATUS),
        response(stale),
        response(STATUS),
        response({**stale, **foreground(proxy())}),
    ]
    assert not serve.backend_in_use(6767)
    with pytest.raises(serve.ServeError, match="already forwards"):
        serve.start_share(PLAN, TARGET)
    cli.launch.assert_not_called()
    assert not serve.route_matches(PLAN, TARGET)


def test_invalid_backend_port_never_invokes_cli(cli: Mock) -> None:
    with pytest.raises(serve.ServeError, match="local port"):
        serve.backend_in_use(0)
    cli.which.assert_not_called()


@pytest.mark.parametrize(
    "change",
    [
        {"Version": "1.50.1"},
        {"Version": None},
        {"BackendState": "NeedsLogin"},
        {"BackendState": "Starting"},
        {"HaveNodeKey": False},
        {"AuthURL": "private-fixture"},
        {"Self": None},
        {"Self": {"Online": 1}},
        {"Self": {"Online": False}},
        {"Self": {"Expired": True}},
        {"Self": {"InNetworkMap": False}},
        {"Self": {"ID": ""}},
        {"Self": {"ID": 3}},
        {"Self": {"DNSName": "-invalid.example.ts.net."}},
        {"Self": {"DNSName": "x" * 64 + ".example.ts.net."}},
        {"Self": {"DNSName": HOST + ".."}},
        {"Self": {"DNSName": "x@desktop.example.ts.net"}},
        {"Self": {"DNSName": "desktop.different.ts.net"}},
        {"CurrentTailnet": None},
        {"CurrentTailnet": {"MagicDNSEnabled": False}},
        {"MagicDNSSuffix": "unexpected.ts.net"},
    ],
)
def test_refuse_before_reading_routes(cli: Mock, change: dict[str, Any]) -> None:
    status: dict[str, Any] = dict(STATUS)
    for key, value in change.items():
        status[key] = status[key] | value if isinstance(value, dict) else value
    cli.run.return_value = response(status)
    with pytest.raises(serve.ServeError, match="SSH") as error:
        serve.plan_share()
    assert "private-fixture" not in str(error.value)
    cli.run.assert_called_once()
    cli.launch.assert_not_called()


@pytest.mark.parametrize("domains", [None, [], ["other.example.ts.net"], HOST, [HOST, 2]])
def test_no_interactive_https_enablement(cli: Mock, domains: object) -> None:
    cli.run.return_value = response({**STATUS, "CertDomains": domains})
    with pytest.raises(serve.ServeError, match="HTTPS certificates"):
        serve.start_share(PLAN, TARGET)
    cli.run.assert_called_once()
    cli.launch.assert_not_called()


@pytest.mark.parametrize("capabilities", [{"other": None}, {"https": False}])
def test_conflicting_https_capability(cli: Mock, capabilities: object) -> None:
    node = {**STATUS["Self"], "CapMap": capabilities}
    cli.run.return_value = response({**STATUS, "Self": node})
    with pytest.raises(serve.ServeError, match="HTTPS"):
        serve.plan_share()
    cli.run.assert_called_once()


@pytest.mark.parametrize("extra", [{"Capabilities": ["https"]}, {"CapMap": {"https": []}}])
def test_status_with_eligible_domain_and_capability_variants(cli: Mock, extra: dict) -> None:
    node = {**STATUS["Self"], "DNSName": HOST}
    del node["CapMap"]
    cli.run.side_effect = [response({**STATUS, "Self": node | extra}), response({})]
    assert serve.plan_share() == PLAN


@pytest.mark.parametrize(
    "config",
    [
        {**proxy(target="localhost:3000"), **foreground(proxy(8443, "localhost:3001"))},
        {**proxy(), **foreground(proxy())},
        {"TCP": {"443": {"HTTP": True, "HTTPS": True}}},
        {"TCP": {"0443": {"HTTPS": True}}},
        {"TCP": {"65536": {"HTTPS": True}}},
        {"TCP": {"443": None}},
        {"Web": {"*:443": {"Handlers": {"/": {"Text": "anything"}}}}},
        {"Web": {HOST: {"Handlers": {"/": {"Text": "implicit port"}}}}},
        {"Web": {f"{HOST}:443": {"Handlers": {"/": {}}}}},
        {"Web": []},
        {"Foreground": [proxy()]},
        foreground(None),
        {"Services": {"svc:gateway": {"Tun": True}}},
        {"AllowFunnel": {f"{HOST}:443": True}},
        foreground(foreground({"AllowFunnel": {f"{HOST}:8443": True}})),
        {"AllowFunnel": {f"{HOST}:443": "false"}},
        {"Unknown": {}},
        [],
        b'{"TCP":{"443":{"HTTPS":true}},"TCP":{}}',
        b"private-fixture",
    ],
)
def test_unsafe_or_unreadable_routes_never_launch(cli: Mock, config: object) -> None:
    cli.run.side_effect = [response(STATUS), response(config)] * 2
    with pytest.raises(serve.ServeError, match="SSH") as error:
        serve.start_share(PLAN, TARGET)
    assert "private-fixture" not in str(error.value)
    assert not serve.route_matches(PLAN, TARGET)
    cli.launch.assert_not_called()


@pytest.mark.parametrize(
    "target",
    [
        "http://localhost:6767",
        "http://0.0.0.0:6767",
        "https://127.0.0.1:6767",
        "http://127.0.0.1:0",
        "http://127.0.0.1:06767",
        "http://127.0.0.1:65536",
        TARGET + "/",
        TARGET + "@host",
        TARGET + "?q",
        TARGET + "\n",
        "--bg",
    ],
)
def test_bad_target_never_invokes_cli(cli: Mock, target: str) -> None:
    with pytest.raises(serve.ServeError, match="local Triune"):
        serve.start_share(PLAN, target)
    assert not serve.route_matches(PLAN, target)
    cli.which.assert_not_called()
    cli.run.assert_not_called()
    cli.launch.assert_not_called()


@pytest.mark.parametrize("during", [False, True])
def test_abort_before_or_during_preflight_prevents_share(cli: Mock, during: bool) -> None:
    cli.run.side_effect = [response(STATUS), response({})]
    with pytest.raises(serve.ServeError, match="cancelled"):
        serve.start_share(PLAN, TARGET, cancelled=lambda: not during or cli.run.called)
    assert cli.run.call_count == (2 if during else 0)
    cli.launch.assert_not_called()


def test_consent_does_not_transfer_to_different_node_or_port(cli: Mock) -> None:
    replacement = {**STATUS, "Self": {**STATUS["Self"], "ID": "node-2"}}
    cli.run.side_effect = [
        response(STATUS),
        response({}),
        response(STATUS),
        response(proxy(target="localhost:3000")),
        response(replacement),
        response({}),
        response(replacement),
    ]
    plan = serve.plan_share()
    for _ in range(2):
        with pytest.raises(serve.ServeError, match="changed"):
            serve.start_share(plan, TARGET)
    assert not serve.route_matches(plan, TARGET)
    cli.launch.assert_not_called()


@pytest.mark.parametrize(
    "config",
    [
        None,
        proxy(),
        foreground(foreground(proxy())),
        foreground(proxy(8443)),
        foreground(proxy(target=TARGET + "/")),
        foreground({"TCP": proxy()["TCP"]}),
        foreground({"Web": proxy()["Web"]}),
        foreground({**proxy(), "TCP": {"443": {"HTTP": True}}}),
        foreground({**proxy(), "TCP": {"443": {"HTTPS": 1}}}),
        foreground(proxy(host="other.example.ts.net")),
        foreground({**proxy(), "Web": {f"{HOST}:443": {"Handlers": {"/app": {"Proxy": TARGET}}}}}),
        {**foreground(proxy()), "AllowFunnel": {f"{HOST}:8443": True}},
        {"Foreground": {"ours": proxy(), "public": {"AllowFunnel": {f"{HOST}:443": True}}}},
        {"Foreground": {"first": proxy(), "second": proxy()}},
    ],
)
def test_only_exact_private_foreground_proxy_matches(cli: Mock, config: object) -> None:
    cli.run.side_effect = [response(STATUS), response(config)]
    assert not serve.route_matches(PLAN, TARGET)


def test_extra_mount_on_approved_origin_fails_verification(cli: Mock) -> None:
    config = proxy()
    config["Web"][f"{HOST}:443"]["Handlers"]["/other"] = {"Text": "existing"}
    cli.run.side_effect = [response(STATUS), response(foreground(config))]
    assert not serve.route_matches(PLAN, TARGET)


def test_missing_cli_never_runs_commands(cli: Mock) -> None:
    assert serve.available()
    cli.which.return_value = None
    assert not serve.available()
    with pytest.raises(serve.ServeError, match="Install"):
        serve.plan_share()
    cli.run.assert_not_called()
    cli.launch.assert_not_called()


def test_command_failures_do_not_disclose_output(cli: Mock) -> None:
    cli.run.side_effect = [
        subprocess.TimeoutExpired("private-fixture", 5),
        subprocess.CalledProcessError(1, "private-fixture"),
        response(STATUS),
        response({}),
    ]
    assert not serve.route_matches(PLAN, TARGET)
    with pytest.raises(serve.ServeError) as error:
        serve.plan_share()
    assert "private-fixture" not in str(error.value)
    cli.launch.side_effect = PermissionError("private-fixture")
    with pytest.raises(serve.ServeError, match="permissions") as error:
        serve.start_share(PLAN, TARGET)
    assert "private-fixture" not in str(error.value)
