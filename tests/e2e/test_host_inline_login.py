# Modified for Triune.
"""CLI ticket sign-in followed by authenticated host registration and reuse."""

from __future__ import annotations

import contextlib
import json
import os
import re
import shutil
import signal
import subprocess
import sys
from pathlib import Path

import httpx
import pexpect
import pytest
from playwright.sync_api import sync_playwright

from tests._helpers.live_server import isolated_local_server, isolated_process_env
from tests._helpers.polling import poll_until
from tests.e2e._host_login_proxy import ACCESS_TOKEN, MOUNT, USER_EMAIL, HostLoginProxy

pytestmark = [
    pytest.mark.skipif(sys.platform != "linux", reason="browser opener uses Linux xdg-open"),
    pytest.mark.skipif(
        not shutil.which("openssl"),
        reason="openssl required for the local test CA",
    ),
    pytest.mark.timeout(180),
]

_CONNECTED = re.compile(r"Connected as '[^']+' \(([0-9a-f]{32})\)")


_CLI = [
    sys.executable,
    "-c",
    "import os, certifi\n"
    "certifi.where = lambda: os.environ['SSL_CERT_FILE']\n"
    "from triune.cli import main\n"
    "main()\n",
]


def test_login_rejects_embedded_user_without_changing_state(tmp_path: Path) -> None:
    """Credentials saved for one mount must survive an invalid server URL."""
    with HostLoginProxy(tmp_path / "proxy", "http://127.0.0.1:1") as proxy:
        home = tmp_path / "cli-home"
        data = home / ".triune"
        data.mkdir(parents=True)
        auth_file = data / "auth_tokens.json"
        auth_file.write_text(
            json.dumps(
                {
                    proxy.server_url: {
                        "token": "original",
                        "expires_at": 4102444800,
                        "user_id": USER_EMAIL,
                    }
                }
            )
        )
        original_auth = auth_file.read_bytes()
        config_file = data / "config.yaml"
        config_file.write_text("server: http://127.0.0.1:1\n")
        original_config = config_file.read_bytes()
        env = isolated_process_env(home, {"SSL_CERT_FILE": str(proxy.cert)}, None)
        result = subprocess.run(
            [*_CLI, "login", proxy.server_url.replace("://", "://user@")],
            env=env,
            cwd=home,
            capture_output=True,
            text=True,
            timeout=60,
        )
        output = result.stdout + result.stderr
        assert result.returncode != 0, output
        assert "Invalid server URL" in output
        assert not proxy.authenticated_requests and not proxy.challenge
        assert "triune stop" not in output
        assert auth_file.read_bytes() == original_auth
        assert config_file.read_bytes() == original_config


def test_first_host_login_registers_and_reuses_credentials(tmp_path: Path) -> None:
    """A synthetic ticket authorizes two host launches with one exchange."""
    with sync_playwright() as playwright:
        if not Path(playwright.chromium.executable_path).exists():
            pytest.skip("install this checkout's Playwright Chromium")
        with (
            isolated_local_server(tmp_path / "server") as base_url,
            HostLoginProxy(tmp_path / "proxy", base_url) as proxy,
            httpx.Client(base_url=base_url, headers={"X-Forwarded-Email": USER_EMAIL}) as client,
        ):
            home = tmp_path / "host-home"
            home.mkdir()
            browser_url = tmp_path / "browser-url.txt"
            browser_bin = tmp_path / "bin"
            browser_bin.mkdir()
            opener = browser_bin / "xdg-open"
            opener.write_text('#!/bin/sh\nprintf "%s\\n" "$1" > "$HOST_LOGIN_BROWSER_URL"\n')
            opener.chmod(0o755)
            env = isolated_process_env(
                home,
                {
                    "TRIUNE_CONFIG_HOME": str(home / ".triune"),
                    "TRIUNE_NO_UPDATE_CHECK": "1",
                    "SSL_CERT_FILE": str(proxy.cert),
                    "REQUESTS_CA_BUNDLE": str(proxy.cert),
                    "PATH": str(browser_bin) + os.pathsep + os.environ["PATH"],
                    "HOST_LOGIN_BROWSER_URL": str(browser_url),
                    "TERM": "xterm",
                    "BROWSER": "xdg-open %s",
                    "OPENAI_API_KEY": None,
                    "XDG_CONFIG_HOME": str(home / ".config"),
                    "XDG_CACHE_HOME": str(home / ".cache"),
                },
                None,
            )
            login = pexpect.spawn(
                sys.executable,
                [*_CLI[1:], "login", proxy.server_url],
                env=env,
                cwd=str(home),
                encoding="utf-8",
                timeout=60,
            )
            try:
                login.expect("Opening browser for login")
                poll_until(browser_url.exists, timeout_s=30, interval_s=0.1)
                confirmation = browser_url.read_text().strip()
                assert confirmation == proxy.server_url + "/auth/confirm"
                browser = playwright.chromium.launch(
                    args=[f"--ignore-certificate-errors-spki-list={proxy.certificate_pin}"]
                )
                try:
                    page = browser.new_page()
                    response = page.goto(confirmation, timeout=30_000)
                    assert response is not None and response.ok
                finally:
                    browser.close()
                login.expect_exact(f"Logged in as {USER_EMAIL}")
                login.expect(pexpect.EOF)
                assert login.wait() == 0
            finally:
                login.close(force=True)
            host_id = None
            for attempt in ("first-host", "saved-login"):
                with (tmp_path / f"{attempt}.txt").open("w") as transcript:
                    child = pexpect.spawn(
                        sys.executable,
                        [*_CLI[1:], "host", proxy.server_url, "--no-open"],
                        env=env,
                        cwd=str(home),
                        encoding="utf-8",
                        timeout=60,
                        dimensions=(40, 80),
                    )
                    child.logfile_read = transcript
                    try:
                        child.expect(_CONNECTED)
                        connected_id = child.match.group(1)
                        assert host_id is None or connected_id == host_id
                        host_id = connected_id

                        def registered_online(
                            expected_id: str = host_id,
                            evidence_path: Path = tmp_path / f"{attempt}-hosts.json",
                        ) -> bool:
                            response = client.get("/v1/hosts")
                            response.raise_for_status()
                            hosts = response.json()["hosts"]
                            evidence_path.write_text(json.dumps(hosts))
                            return any(
                                host["host_id"] == expected_id
                                and host["status"] == "online"
                                and host["owner"] == USER_EMAIL
                                for host in hosts
                            )

                        poll_until(registered_online, timeout_s=15, interval_s=0.1)
                        auth = json.loads((home / ".triune/auth_tokens.json").read_text())
                        assert auth[proxy.server_url]["token"] == ACCESS_TOKEN
                        assert auth[proxy.server_url]["user_id"] == USER_EMAIL
                        assert proxy.authorizations == 1
                        assert proxy.token_exchanges == 1
                        assert any(
                            path.startswith(MOUNT + "/v1/hosts")
                            for path in proxy.authenticated_requests
                        )
                    finally:
                        with contextlib.suppress(OSError):
                            child.kill(signal.SIGINT)
                        with contextlib.suppress(pexpect.TIMEOUT, pexpect.EOF):
                            child.expect(pexpect.EOF, timeout=15)
                        child.close(force=True)
                if attempt == "saved-login":
                    assert "Opening browser" not in Path(transcript.name).read_text()
