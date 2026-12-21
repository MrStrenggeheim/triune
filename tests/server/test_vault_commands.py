"""Use disposable credentials and real curl/Git against a fixture-only HTTPS listener."""

import base64
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import AsyncMock, Mock

import pytest
from pydantic import ValidationError

from omnigent.inner.egress.ca import ensure_ca
from omnigent.inner.egress.certs import HostCertCache
from omnigent.server.vault_commands import (
    CommandError,
    Operation,
    available,
    client,
    execute,
    executor,
)
from omnigent.server.vault_commands.models import CommandRequest, CommandResult

_TOKEN = "fixture-token-1234"
_URL = "https://docs.example.test/summary"


@pytest.mark.parametrize(
    "target",
    [
        "https://127.0.0.1/private",
        "http://example.test/",
        "https://localhost/",
        "https://a.example.test:8443/path",
        "https://user:pass@example.test/",
        "https://example.test/../new",
        "https://example.test/%2e%2e",
        "https://example.test/path?param=1",
        "https://example.test/path#anchor",
        "https://example.test/a\nb",
        "https://example.test/{one,two}",
    ],
)
def test_only_literal_https_targets(target):
    with pytest.raises(ValidationError):
        Operation(kind="https_get", target=target)


def test_no_shell_arguments_or_unapproved_fields():
    for data in [
        {"kind": "https_get", "target": _URL, "args": ["--output", "file"]},
        {"kind": "https_get", "target": _URL, "fields": ["password"]},
        {
            "kind": "git_ls_remote",
            "target": "https://example.test/owner/repo.git",
            "fields": ["name"],
        },
        {"kind": "github_repo", "target": "--exec/repo"},
        {"kind": "github_repo", "target": "name/repo", "auth": "basic"},
    ]:
        with pytest.raises(ValidationError):
            Operation.model_validate(data)
    with pytest.raises(ValidationError):
        CommandRequest(operation=Operation(kind="https_get", target=_URL), token="unsafe\nextra")


@pytest.mark.asyncio
async def test_no_executor_fallback(monkeypatch):
    monkeypatch.delenv("TRIUNE_VAULT_COMMAND_SOCKET", raising=False)
    assert not available()
    with pytest.raises(CommandError, match="unavailable"):
        await execute(Operation(kind="https_get", target=_URL), _TOKEN)


@pytest.mark.parametrize(
    "address", ["127.0.0.1", "169.254.169.254", "10.0.0.1", "168.63.129.16", "::1", "fc00::1"]
)
def test_mixed_private_dns_is_rejected(monkeypatch, address):
    monkeypatch.setattr(
        executor.socket,
        "getaddrinfo",
        lambda *a, **kw: [(None, None, None, None, (ip, 443)) for ip in ("1.1.1.1", address)],
    )
    with pytest.raises(CommandError):
        executor._resolve("example.test")


@pytest.fixture
def isolated_commands(tmp_path, monkeypatch):
    observed = set()
    process_started = threading.Event()
    original_popen = executor.subprocess.Popen
    owned_pid = None

    def observe_launch(*args, **kwargs):
        nonlocal owned_pid
        process = original_popen(*args, **kwargs)
        owned_pid = process.pid
        process_started.set()
        return process

    def inspect_process(pid):
        # Inspect only this test's still-blocked process and its own children.
        root = Path("/proc") / str(pid)
        argv = (root / "cmdline").read_bytes()
        environment = (root / "environ").read_bytes()
        assert _TOKEN.encode() not in argv + environment
        assert base64.b64encode(f"fixture:{_TOKEN}".encode()) not in argv + environment
        assert b"HTTPS_PROXY=" not in environment
        observed.add((root / "exe").resolve().name)
        for child in (root / "task" / str(pid) / "children").read_text().split():
            inspect_process(int(child))

    monkeypatch.setattr(executor.subprocess, "Popen", observe_launch)

    class Site(BaseHTTPRequestHandler):
        def do_GET(self):
            state["method"] = self.command
            if self.command in {"POST", "PUT", "PATCH"}:
                state["body"] = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            assert process_started.wait(2)
            inspect_process(owned_pid)
            assert self.headers["Host"] == f"docs.example.test:{self.server.server_port}"
            authorization = self.headers["Authorization"]
            state["received"].append((self.path, authorization))
            if self.path.startswith("/owner/repo.git/info/refs"):
                mime = "application/x-git-upload-pack-advertisement"
                item = b"a" * 40 + b" refs/heads/main\x00multi_ack thin-pack side-band\n"
                body = (
                    b"001e# service=git-upload-pack\n0000"
                    + f"{len(item) + 4:04x}".encode()
                    + item
                    + b"0000"
                )
            else:
                body = json.dumps(state["reply"]).encode()
                mime = "application/json"
            self.send_response(state["status"])
            if state["status"] == 302:
                self.send_header("Location", "/other")
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        do_POST = do_GET
        do_PUT = do_GET
        do_PATCH = do_GET
        do_DELETE = do_GET

    state = {
        "status": 200,
        "reply": {"count": 5, "secret": "omit"},
        "received": [],
        "observed": observed,
    }
    with ThreadingHTTPServer(("127.0.0.1", 0), Site) as server:
        ca, key = ensure_ca(cache_dir=tmp_path / "ca")
        # Use a reserved test domain so both clients must use their pinned address.
        tls = HostCertCache(ca, key).get_ssl_context("docs.example.test")
        server.socket = tls.wrap_socket(server.socket, server_side=True)
        port = server.server_port
        real = executor._run

        def local(args, *, config=None, stdin=b"", body=None):
            process_started.clear()
            assert _TOKEN not in repr(args)
            assert args[0] in {"/usr/bin/git", "/usr/bin/curl"}
            host = "wrong.example.test" if state.get("wrong_host") else "docs.example.test"
            args[-1] = (
                args[-1]
                .replace("api.github.com", "docs.example.test")
                .replace("docs.example.test", f"{host}:{port}")
            )
            assert args[-1].startswith(f"https://{host}:{port}/")
            pin = f"{host}:{port}:127.0.0.1"
            if config:
                assert "curloptResolve = docs.example.test:443:127.0.0.1" in config
                config = config.replace("docs.example.test:443:127.0.0.1", pin)
                config += f"\n[http]\nsslCAInfo = {ca}\n"
            else:
                index = args.index("--resolve") + 1
                assert args[index].endswith(":443:127.0.0.1")
                args[index] = pin
                args[2:2] = ["--cacert", str(ca)]
            return real(args, config=config, stdin=stdin, body=body)

        monkeypatch.setattr(executor, "_resolve", lambda host: f"{host}:443:127.0.0.1")
        monkeypatch.setattr(executor, "_run", local)
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            yield state
        finally:
            server.shutdown()
            worker.join()


def test_curl_and_git_read_through_exact_credentials(isolated_commands, monkeypatch):
    monkeypatch.setenv("GIT_CONFIG_COUNT", "1")
    monkeypatch.setenv("GIT_CONFIG_KEY_0", "protocol.https.allow")
    monkeypatch.setenv("GIT_CONFIG_VALUE_0", "never")
    monkeypatch.setenv("HTTPS_PROXY", "http://127.0.0.1:1")
    request = CommandRequest(
        operation=Operation(kind="https_get", target=_URL, fields=["count"]), token=_TOKEN
    )
    assert executor.perform(request) == CommandResult(status=200, fields={"count": 5})
    assert isolated_commands["received"] == [("/summary", "Bearer " + _TOKEN)]
    git = CommandRequest(
        operation=Operation(
            kind="git_ls_remote", auth="basic", target="https://docs.example.test/owner/repo.git"
        ),
        username="fixture",
        token=_TOKEN,
    )
    result = executor.perform(git).model_dump(exclude_none=True)
    assert result == {"status": 200, "branches": [{"name": "main", "sha": "a" * 40}]}
    assert isolated_commands["received"][-1] == (
        "/owner/repo.git/info/refs?service=git-upload-pack",
        "Basic " + base64.b64encode(f"fixture:{_TOKEN}".encode()).decode(),
    )
    assert _TOKEN not in repr(request) + repr(git) + repr(result)
    assert {"git", "curl", "git-remote-http"} <= isolated_commands["observed"]


@pytest.mark.parametrize(
    ("kind", "target"),
    [("git_ls_remote", "https://docs.example.test/owner/repo.git"), ("https_get", _URL)],
)
def test_tls_mismatch_and_redirect_fail_closed(isolated_commands, kind, target):
    request = CommandRequest(operation=Operation(kind=kind, target=target), token=_TOKEN)
    isolated_commands["wrong_host"] = True
    with pytest.raises(CommandError):
        executor.perform(request)
    assert not isolated_commands["received"]
    isolated_commands["wrong_host"] = False
    isolated_commands["status"] = 302
    with pytest.raises(CommandError):
        executor.perform(request)
    assert len(isolated_commands["received"]) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "reply",
    [
        {"ok": False, "error": _TOKEN},
        {"status": 200, "fields": {"name": _TOKEN}},
        {"status": 200, "fields": {"name": "OK", "unapproved": "private"}},
        {"status": 200, "fields": {"name": "OK"}, "stderr": _TOKEN},
    ],
)
async def test_invalid_socket_reply_never_reaches_caller(monkeypatch, reply):
    reader = AsyncMock()
    reader.readuntil.return_value = json.dumps(reply).encode() + b"\n"
    writer = Mock()
    writer.get_extra_info.return_value.getsockopt.return_value = bytes(12)
    writer.drain = AsyncMock()
    writer.wait_closed = AsyncMock()
    monkeypatch.setattr(client, "_socket_path", lambda: Path("/fixture"))
    monkeypatch.setattr(
        client.asyncio, "open_unix_connection", AsyncMock(return_value=(reader, writer))
    )
    with pytest.raises(CommandError) as caught:
        await execute(Operation(kind="https_get", target=_URL, fields=["name"]), _TOKEN)
    assert _TOKEN not in str(caught.value) and "private" not in str(caught.value)
    writer.close.assert_called_once()


def test_redirect_reflection_and_untrusted_output_do_not_escape(isolated_commands):
    req = CommandRequest(
        operation=Operation(kind="https_get", target=_URL, fields=["name"]), token=_TOKEN
    )
    for item in [
        _TOKEN,
        base64.b64encode(_TOKEN.encode()).decode(),
        "line one\nline two",
        {"secret": "a"},
    ]:
        isolated_commands["reply"] = {"name": item}
        with pytest.raises((CommandError, ValidationError)):
            executor.perform(req)
    isolated_commands["status"] = 302
    with pytest.raises(CommandError):
        executor.perform(req)
    assert all(path == "/summary" for path, _ in isolated_commands["received"])


def test_github_reads_are_projected(isolated_commands):
    isolated_commands["reply"] = [
        {"name": "main", "commit": {"sha": "a" * 40, "url": "not returned"}}
    ]
    request = CommandRequest(
        operation=Operation(kind="github_branches", target="owner/repo"), token=_TOKEN
    )
    result = executor.perform(request).model_dump(exclude_none=True)
    assert result["branches"] == [{"name": "main", "sha": "a" * 40}]
    assert isolated_commands["received"] == [
        ("/repos/owner/repo/branches?per_page=30", "Bearer " + _TOKEN)
    ]
