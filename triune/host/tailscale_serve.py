# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Read Tailscale status and start one consented, session-owned HTTPS proxy."""

from __future__ import annotations

import json
import re
import shutil
import subprocess
from collections.abc import Callable
from dataclasses import dataclass, field
from ipaddress import IPv6Address, ip_address
from typing import Any
from urllib.parse import urlsplit


class ServeError(Exception):
    """A safe message for the setup prompt, without CLI output or node data."""


@dataclass(frozen=True)
class ServePlan:
    hostname: str
    port: int
    node_id: str

    @property
    def origin(self) -> str:
        port = "" if self.port == 443 else f":{self.port}"
        return f"https://{self.hostname}{port}"


_PORTS = (443, 8443)
_LABEL = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
_UNSAFE = "Cannot verify Tailscale routes. Check tailscale serve status or use SSH."
_CONNECT = "Connect this device to Tailscale and check tailscale status, or use SSH."


def available() -> bool:
    """Whether the Tailscale CLI is installed, without touching any routes."""
    return shutil.which("tailscale") is not None


def _executable() -> str:
    path = shutil.which("tailscale")
    if not path:
        raise ServeError("Install the Tailscale CLI and connect this device, or use SSH.")
    return path


def _unique_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ServeError(_UNSAFE)
    return result


def _object(value: object) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise ServeError(_UNSAFE)
    return value


def _status(cli: str, *args: str) -> dict[str, Any]:
    command = [cli, *args, "status", "--json"]
    if not args:
        command.append("--peers=false")
    try:
        result = subprocess.run(
            command,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env={},
            start_new_session=True,
            timeout=5,
            check=True,
        )
        value = json.loads(result.stdout, object_pairs_hook=_unique_object)
    except (OSError, subprocess.SubprocessError, ValueError, RecursionError):
        raise ServeError(_UNSAFE if args else _CONNECT) from None
    # Older clients marshal a nil ServeConfig as null.
    return {} if args and value is None else _object(value)


def _node(cli: str) -> tuple[str, str]:
    status = _status(cli)
    node = status.get("Self")
    tailnet = status.get("CurrentTailnet")
    if (
        status.get("BackendState") != "Running"
        or status.get("HaveNodeKey", True) is not True
        or status.get("AuthURL", "") != ""
        or not isinstance(node, dict)
        or node.get("Online") is not True
        or node.get("InNetworkMap", True) is not True
        or node.get("Expired", False) is not False
        or not isinstance(tailnet, dict)
    ):
        raise ServeError(_CONNECT)
    version = status.get("Version")
    if "Version" in status and (
        not isinstance(version, str)
        or not (match := re.fullmatch(r"1\.([0-9]{1,3})\.[0-9]+(?:[-+].+)?", version))
        or int(match[1]) < 52
    ):
        raise ServeError("Update Tailscale to a version with foreground Serve support or use SSH.")

    node_id = node.get("ID")
    if not isinstance(node_id, str) or not re.fullmatch(r"[a-zA-Z0-9_-]+", node_id):
        raise ServeError(_CONNECT)
    name = node.get("DNSName")
    hostname = name.removesuffix(".") if isinstance(name, str) else ""
    suffix = hostname.partition(".")[2]
    if (
        not re.fullmatch(rf"{_LABEL}\.{_LABEL}\.ts\.net", hostname)
        or tailnet.get("MagicDNSEnabled") is not True
        or tailnet.get("MagicDNSSuffix") != suffix
        or status.get("MagicDNSSuffix", suffix) != suffix
    ):
        raise ServeError("Check MagicDNS and this device's Tailscale DNS name, or use SSH.")
    # CapMap values can be null. CertDomains identifies the actual eligible names.
    domains = status.get("CertDomains")
    if (
        not isinstance(domains, list)
        or not all(isinstance(domain, str) for domain in domains)
        or hostname not in domains
    ):
        raise ServeError(
            "Ask your tailnet admin to enable HTTPS certificates in Tailscale DNS settings, "
            "or use SSH."
        )
    if "CapMap" in node:
        capabilities = _object(node["CapMap"])
        if "https" not in capabilities or not isinstance(capabilities["https"], list | None):
            raise ServeError("Cannot verify HTTPS. Check Tailscale DNS settings or use SSH.")
    return hostname, node_id


def _port(value: str) -> int:
    if not re.fullmatch(r"[1-9][0-9]{0,4}", value) or int(value) > 65535:
        raise ServeError(_UNSAFE)
    return int(value)


def _web_port(key: str) -> int:
    host, _, port = key.partition(":")
    if not re.fullmatch(rf"{_LABEL}(?:\.{_LABEL})*", host):
        raise ServeError(_UNSAFE)
    return _port(port)


def _backend(value: str) -> tuple[str, int] | None:
    """Parse Serve's numeric, host:port and URL targets without resolving names."""
    if value.startswith("unix:") and value[5:]:
        return None
    if value.isdecimal():
        return "127.0.0.1", _port(value)
    if re.search(r"[\x00-\x20\\\x7f]", value):
        raise ServeError(_UNSAFE)
    try:
        url = urlsplit(value if "://" in value else "http://" + value)
        host, port = url.hostname, url.port
    except ValueError:
        raise ServeError(_UNSAFE) from None
    if (
        not host
        or url.username is not None
        or url.scheme not in {"http", "https", "https+insecure"}
        or url.netloc.endswith(":")
        or port == 0
        or (port is None and "://" not in value)
    ):
        raise ServeError(_UNSAFE)
    if ":" in host:
        if not re.fullmatch(r"\[[0-9a-fA-F:.]+\](?::[0-9]+)?", url.netloc):
            raise ServeError(_UNSAFE)
    elif not re.fullmatch(rf"{_LABEL}(?:\.{_LABEL})*\.?", host):
        raise ServeError(_UNSAFE)
    return host.removesuffix("."), port or (80 if url.scheme == "http" else 443)


@dataclass
class _Routes:
    listeners: dict[int, dict[str, Any] | None] = field(default_factory=dict)
    backends: list[tuple[str, int] | None] = field(default_factory=list)
    public: bool = False

    def backend_count(self, port: int) -> int:
        count = 0
        for backend in self.backends:
            if backend is None or backend[1] != port:
                continue
            host = backend[0]
            if host == "localhost":
                count += 1
                continue
            try:
                address = ip_address(host)
            except ValueError:
                # A DNS alias on the candidate port could point back at loopback.
                raise ServeError(_UNSAFE) from None
            if isinstance(address, IPv6Address) and address.ipv4_mapped:
                address = address.ipv4_mapped
            if address.is_loopback or address.is_unspecified:
                count += 1
        return count


def _listeners(config: dict[str, Any], routes: _Routes) -> set[int]:
    ports = set()
    for key, handler in _object(config.get("TCP", {})).items():
        tcp = _object(handler)
        if "TCPForward" in tcp:
            if (
                tcp.keys() - {"TCPForward", "TerminateTLS", "ProxyProtocol"}
                or not isinstance(tcp["TCPForward"], str)
                or not tcp["TCPForward"]
            ):
                raise ServeError(_UNSAFE)
            routes.backends.append(_backend(tcp["TCPForward"]))
        elif len(tcp) != 1 or (tcp.get("HTTP") is not True and tcp.get("HTTPS") is not True):
            raise ServeError(_UNSAFE)
        ports.add(_port(key))
    for key, server in _object(config.get("Web", {})).items():
        handlers = _object(_object(server).get("Handlers"))
        if not handlers or server.keys() != {"Handlers"}:
            raise ServeError(_UNSAFE)
        for path, handler in handlers.items():
            fields = _object(handler).keys() - {"AcceptAppCaps"}
            if not path.startswith("/") or len(fields) != 1:
                raise ServeError(_UNSAFE)
            kind = fields.pop()
            if (
                kind not in {"Proxy", "Text", "Path", "Redirect"}
                or not isinstance(handler[kind], str)
                or not handler[kind]
            ):
                raise ServeError(_UNSAFE)
            if kind == "Proxy":
                routes.backends.append(_backend(handler[kind]))
        ports.add(_web_port(key))
    return ports


def _routes(cli: str) -> _Routes:
    """Reserve every listener. Only direct Foreground sessions can prove ownership."""
    routes = _Routes()
    pending = [(_status(cli, "serve"), 0)]
    while pending:
        config, depth = pending.pop()
        if not isinstance(config.pop("ETag", ""), str):
            raise ServeError(_UNSAFE)
        if config.keys() - {"TCP", "Web", "Services", "AllowFunnel", "Foreground"}:
            raise ServeError(_UNSAFE)
        for key, enabled in _object(config.get("AllowFunnel", {})).items():
            _web_port(key)
            if not isinstance(enabled, bool):
                raise ServeError(_UNSAFE)
            routes.public |= enabled
        for port in _listeners(config, routes):
            if port in routes.listeners:
                raise ServeError(_UNSAFE)
            routes.listeners[port] = config if depth == 1 else None
        for name, service in _object(config.get("Services", {})).items():
            if not re.fullmatch(rf"svc:{_LABEL}", name) or not _object(service):
                raise ServeError(_UNSAFE)
            if service.keys() - {"TCP", "Web", "Tun"} or service.get("Tun", False) is not False:
                raise ServeError(_UNSAFE)
            for port in _listeners(service, routes):
                routes.listeners[port] = None
        for session, child in _object(config.get("Foreground", {})).items():
            if not session.strip() or not _object(child):
                raise ServeError(_UNSAFE)
            pending.append((child, depth + 1))
    return routes


def backend_in_use(port: int) -> bool:
    """Check for existing loopback proxies before binding a local server."""
    if type(port) is not int or not 1 <= port <= 65535:
        raise ServeError("Choose a local port between 1 and 65535.")
    return _routes(_executable()).backend_count(port) > 0


def _plan(cli: str, backend: int | None = None) -> ServePlan:
    hostname, node_id = _node(cli)
    routes = _routes(cli)
    if routes.public:
        raise ServeError("Tailscale Funnel may allow public access. Use SSH.")
    if backend is not None and routes.backend_count(backend):
        raise ServeError("Tailscale already forwards to this local port. Choose another port.")
    for port in _PORTS:
        if port not in routes.listeners:
            return ServePlan(hostname, port, node_id)
    raise ServeError("Tailscale Serve ports 443 and 8443 are in use. Use SSH instead.")


def plan_share() -> ServePlan:
    """Inspect the node and current mappings without changing either."""
    return _plan(_executable())


def _target_port(target: str) -> int:
    pattern = r"http://127\.0\.0\.1:([1-9][0-9]{0,4})"
    match = re.fullmatch(pattern, target) if isinstance(target, str) else None
    if not match or int(match[1]) > 65535:
        raise ServeError("Use the local Triune server at http://127.0.0.1:<port>.")
    return int(match[1])


def start_share(
    plan: ServePlan, target: str, *, cancelled: Callable[[], bool] | None = None
) -> subprocess.Popen[bytes]:
    """Recheck the approved plan. The caller must terminate and wait for this child."""
    backend = _target_port(target)
    cli = _executable()
    if cancelled and cancelled():
        raise ServeError("Sharing cancelled.")
    current = _plan(cli, backend)
    if current != plan:
        raise ServeError("The Tailscale node or available port changed. Review sharing again.")
    if cancelled and cancelled():
        raise ServeError("Sharing cancelled.")
    try:
        return subprocess.Popen(
            [cli, "serve", f"--https={current.port}", target],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            env={},
            start_new_session=True,
        )
    except OSError:
        raise ServeError("Cannot start Tailscale Serve. Check permissions or use SSH.") from None


def route_matches(plan: ServePlan, target: str) -> bool:
    """Fail closed unless one foreground session serves exactly this private proxy."""
    try:
        backend = _target_port(target)
        cli = _executable()
        if plan.port not in _PORTS or _node(cli) != (plan.hostname, plan.node_id):
            return False
        routes = _routes(cli)
        if routes.public or routes.backend_count(backend) != 1:
            return False
        session = routes.listeners.get(plan.port)
    except ServeError:
        return False
    return session == {
        "TCP": {str(plan.port): {"HTTPS": True}},
        "Web": {f"{plan.hostname}:{plan.port}": {"Handlers": {"/": {"Proxy": target}}}},
    }
