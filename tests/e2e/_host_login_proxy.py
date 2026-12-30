# Modified for Triune.
"""A local TLS proxy serving the Triune CLI ticket contract under a mount."""

from __future__ import annotations

import base64
import hashlib
import json
import select
import socket
import ssl
import subprocess
import threading
from contextlib import AbstractContextManager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import httpx
from cryptography import x509
from cryptography.hazmat.primitives import serialization

USER_EMAIL = "onboarding@example.test"
ACCESS_TOKEN = "local-onboarding-access-token"
MOUNT = "/team/triune"


class HostLoginProxy(AbstractContextManager):
    """Forward authenticated calls to a local header-auth server."""

    def __init__(self, root: Path, upstream_url: str) -> None:
        root.mkdir(parents=True)
        self.cert = root / "cert.pem"
        key = root / "key.pem"
        subprocess.run(
            [
                "openssl",
                "req",
                "-x509",
                "-newkey",
                "rsa:2048",
                "-sha256",
                "-days",
                "2",
                "-nodes",
                "-keyout",
                str(key),
                "-out",
                str(self.cert),
                "-subj",
                "/CN=localhost",
                "-addext",
                "subjectAltName=DNS:localhost,IP:127.0.0.1",
            ],
            check=True,
            capture_output=True,
            timeout=30,
        )
        self.upstream_url = upstream_url
        cert = x509.load_pem_x509_certificate(self.cert.read_bytes())
        public_key = cert.public_key().public_bytes(
            serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo
        )
        self.certificate_pin = base64.b64encode(hashlib.sha256(public_key).digest()).decode()
        self.authorizations = 0
        self.authenticated_requests: list[str] = []
        self.challenge = ""
        self.authorized = threading.Event()
        self.token_exchanges = 0
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _ProxyHandler)
        self.server.daemon_threads = True
        self.server.proxy = self
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.minimum_version = ssl.TLSVersion.TLSv1_2
        context.load_cert_chain(str(self.cert), str(key))
        self.server.socket = context.wrap_socket(self.server.socket, server_side=True)
        self.url = f"https://127.0.0.1:{self.server.server_port}"
        self.server_url = self.url + MOUNT
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    def __enter__(self) -> HostLoginProxy:
        self.thread.start()
        return self

    def __exit__(self, *exc: object) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)


class _ProxyHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    @property
    def proxy(self) -> HostLoginProxy:
        return self.server.proxy

    def _json(self, status: int, payload: object, **headers: str) -> None:
        body = json.dumps(payload).encode()
        self.send_response(status)
        for name, value in headers.items():
            self.send_header(name, value.replace("\r", "").replace("\n", ""))
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        proxy = self.proxy
        request = urlsplit(self.path)
        if request.path == MOUNT + "/auth/confirm":
            proxy.authorizations += 1
            proxy.authorized.set()
            self._json(200, {"approved": True})
        elif request.path == MOUNT + "/auth/cli-poll":
            verifier = self.headers.get("X-Triune-Code-Verifier", "")
            digest = hashlib.sha256(verifier.encode("ascii")).digest()
            challenge = base64.urlsafe_b64encode(digest).rstrip(b"=").decode()
            if (
                parse_qs(request.query).get("ticket") != ["test-ticket"]
                or challenge != proxy.challenge
            ):
                self._json(403, {"error": "invalid ticket or verifier"})
            elif not proxy.authorized.is_set():
                self._json(202, {})
            else:
                proxy.token_exchanges += 1
                self._json(200, {"user_id": USER_EMAIL, "token": ACCESS_TOKEN, "expires_in": 3600})
        elif request.path.startswith(MOUNT + "/v1/"):
            if self.headers.get("Authorization") == f"Bearer {ACCESS_TOKEN}":
                self._forward()
            else:
                self._json(401, {"login_url": "/auth/login"})
        else:
            self._json(404, {})

    def do_POST(self) -> None:
        if self.path != MOUNT + "/auth/cli-login":
            self._json(404, {})
            return
        data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if data.get("code_challenge_method") != "S256" or not data.get("code_challenge"):
            self._json(400, {})
            return
        self.proxy.challenge = data["code_challenge"]
        self._json(200, {"ticket": "test-ticket", "login_url": "/auth/confirm"})

    def _forward(self) -> None:
        self.proxy.authenticated_requests.append(self.path)
        relative = self.path.removeprefix(MOUNT)
        headers = {
            name: value
            for name, value in self.headers.items()
            if name.lower() not in ("host", "content-length", "authorization", "x-forwarded-email")
        }
        headers["X-Forwarded-Email"] = USER_EMAIL
        if self.headers.get("Upgrade", "").lower() == "websocket":
            upstream = urlsplit(self.proxy.upstream_url)
            with socket.create_connection(
                (upstream.hostname, upstream.port), timeout=10
            ) as tunnel:
                request = f"GET {relative} HTTP/1.1\r\nHost: {upstream.netloc}\r\n"
                request += "".join(f"{name}: {value}\r\n" for name, value in headers.items())
                tunnel.sendall((request + "\r\n").encode())
                tunnel.settimeout(None)
                while True:
                    pending = [self.connection] if self.connection.pending() else []
                    readable = pending or select.select([self.connection, tunnel], [], [], 1)[0]
                    for source in readable:
                        data = source.recv(65536)
                        if not data:
                            return
                        destination = tunnel if source is self.connection else self.connection
                        destination.sendall(data)
        else:
            with httpx.Client(trust_env=False) as client:
                response = client.get(self.proxy.upstream_url + relative, headers=headers)
            self.send_response(response.status_code)
            self.send_header(
                "Content-Type", response.headers.get("Content-Type", "application/json")
            )
            self.send_header("Content-Length", str(len(response.content)))
            self.end_headers()
            self.wfile.write(response.content)

    def log_message(self, format: str, *args: object) -> None:
        pass
