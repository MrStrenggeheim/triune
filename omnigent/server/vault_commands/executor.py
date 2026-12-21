# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""One-shot read adapter for the restricted Linux service. Never invoke from the API."""

from __future__ import annotations

import fcntl
import ipaddress
import json
import os
import signal
import socket
import subprocess
import sys
from typing import Any
from urllib.parse import urlsplit

from .models import (
    _REPO_FIELDS,
    MAX_BRANCHES,
    MAX_PACKET,
    Branch,
    CommandError,
    CommandRequest,
    CommandResult,
)

_LIMIT = 1024 * 1024
_ENV = {
    "PATH": "/usr/bin:/bin",
    "HOME": "/nonexistent",
    "XDG_CONFIG_HOME": "/nonexistent",
    "LC_ALL": "C",
    "GIT_CONFIG_NOSYSTEM": "1",
    "GIT_ATTR_NOSYSTEM": "1",
    "GIT_ALLOW_PROTOCOL": "https",
    "GIT_TERMINAL_PROMPT": "0",
    "GIT_EXEC_PATH": "/usr/lib/git-core",
    "GIT_CONFIG_SYSTEM": "/dev/null",
}


def _require(condition: object) -> None:
    if not condition:
        raise CommandError("The operation was refused.")


def _resolve(host: str) -> str:
    """Pin one public IPv4 address. Refuse mixed DNS answers and transition networks."""
    answers = socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM, proto=socket.IPPROTO_TCP)
    selected = None
    for answer in answers:
        ip = ipaddress.ip_address(answer[4][0])
        _require(ip.is_global and not ip.is_multicast and not ip.is_reserved)
        if isinstance(ip, ipaddress.IPv6Address):
            _require(not (ip.ipv4_mapped or ip.sixtofour or ip.teredo))
        else:
            _require(str(ip) != "168.63.129.16")
            selected = selected or str(ip)
    if not selected:
        raise CommandError("Public IPv4 resolution was unavailable.")
    return f"{host}:443:{selected}"


def _run(args: list[str], *, config: str | None = None, stdin: bytes = b"") -> bytes:
    """Use a sealed anonymous file for Git because its HTTPS helper rereads config."""
    env = _ENV.copy()
    fd = None
    try:
        if config is not None:
            fd = os.memfd_create("git-config", os.MFD_CLOEXEC | os.MFD_ALLOW_SEALING)
            data = config.encode("ascii")
            _require(os.write(fd, data) == len(data))
            os.lseek(fd, 0, os.SEEK_SET)
            fcntl.fcntl(
                fd,
                fcntl.F_ADD_SEALS,
                fcntl.F_SEAL_GROW | fcntl.F_SEAL_SHRINK | fcntl.F_SEAL_WRITE | fcntl.F_SEAL_SEAL,
            )
            env["GIT_CONFIG_GLOBAL"] = f"/proc/self/fd/{fd}"
        with subprocess.Popen(
            args,
            cwd="/",
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            pass_fds=() if fd is None else (fd,),
            start_new_session=True,
        ) as process:
            try:
                assert process.stdin and process.stdout
                with process.stdin:
                    process.stdin.write(stdin)
                data = process.stdout.read(_LIMIT + 16)
                _require(len(data) <= _LIMIT + 4 and process.wait(timeout=2) == 0)
                return data
            finally:
                if process.poll() is None:
                    os.killpg(process.pid, signal.SIGKILL)
    finally:
        if fd is not None:
            os.close(fd)


def _git(request: CommandRequest, pin: str) -> CommandResult:
    config = (
        "[credential]\n\thelper =\n"
        "[core]\n\thooksPath = /dev/null\n"
        "[http]\n\tfollowRedirects = false\n\tsslVerify = true\n\tproxy =\n"
        f"\tcurloptResolve = {pin}\n"
        f"\textraHeader = Authorization: {request.authorization()}\n"
    )
    result = _run(
        ["/usr/bin/git", "ls-remote", "--heads", "--refs", "--", request.operation.url],
        config=config,
    )
    branches = []
    for line in result.splitlines()[:MAX_BRANCHES]:
        sha, ref = line.decode("ascii").split("\t", 1)
        _require(ref.startswith("refs/heads/"))
        branches.append(Branch(name=ref.removeprefix("refs/heads/"), sha=sha))
    return CommandResult(status=200, branches=branches)


def _unique(items: list[tuple[str, Any]]) -> dict[str, Any]:
    result = dict(items)
    _require(len(result) == len(items))
    return result


def _curl(request: CommandRequest, pin: str) -> CommandResult:
    operation = request.operation
    result = _run(
        [
            "/usr/bin/curl",
            "-q",
            "--silent",
            "--globoff",
            "--proto",
            "=https",
            "--disallow-username-in-url",
            "--noproxy",
            "*",
            "--ipv4",
            "--tlsv1.2",
            "--max-redirs",
            "0",
            "--connect-timeout",
            "4",
            "--max-time",
            "12",
            "--resolve",
            pin,
            "--max-filesize",
            str(_LIMIT),
            "--header",
            "Accept: application/json",
            "--header",
            "@-",
            "--write-out",
            "\n%{http_code}",
            "--url",
            operation.url,
        ],
        stdin=f"Authorization: {request.authorization()}\n".encode("ascii"),
    )
    body, separator, code = result.rpartition(b"\n")
    _require(separator and len(code) == 3 and code.isdigit() and 200 <= int(code) < 300)
    status = int(code)
    if operation.kind == "https_get" and not operation.fields:
        return CommandResult(status=status)
    obj = json.loads(body.decode("utf-8"), object_pairs_hook=_unique)
    if operation.kind == "github_branches":
        _require(isinstance(obj, list) and len(obj) <= MAX_BRANCHES)
        return CommandResult(
            status=status,
            branches=[Branch(name=entry["name"], sha=entry["commit"]["sha"]) for entry in obj],
        )
    _require(isinstance(obj, dict))
    fields = sorted(_REPO_FIELDS) if operation.kind == "github_repo" else operation.fields
    return CommandResult(status=status, fields={key: obj[key] for key in fields})


def perform(request: CommandRequest) -> CommandResult:
    host = urlsplit(request.operation.url).hostname
    _require(host)
    pin = _resolve(host or "")
    dispatch = _git if request.operation.kind == "git_ls_remote" else _curl
    return dispatch(request, pin).checked(request)


def main() -> None:
    # systemd's wall-clock and memory caps also cover all child processes.
    signal.alarm(18)
    response = b'{"ok":false}'
    try:
        data = sys.stdin.buffer.readline(MAX_PACKET + 1)
        _require(data.endswith(b"\n") and len(data) <= MAX_PACKET)
        request = CommandRequest.model_validate_json(data)
        packet = perform(request).model_dump_json(exclude_none=True).encode()
        _require(len(packet) < MAX_PACKET)
        response = packet
    except Exception:  # noqa: BLE001 — no upstream or validation details on the socket
        response = b'{"ok":false}'
    sys.stdout.buffer.write(response + b"\n")
    sys.stdout.buffer.flush()
