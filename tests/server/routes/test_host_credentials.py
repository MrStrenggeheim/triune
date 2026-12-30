# Modified for Triune.
"""Tests for the host-facing, provider-generic credential endpoint."""

from __future__ import annotations

from dataclasses import dataclass

from fastapi import FastAPI
from fastapi.testclient import TestClient

from triune.connections.github import GithubConnectionStore
from triune.db.db_models import workspace_scope
from triune.db.utils import now_epoch
from triune.host.identity import MANAGED_HOST_TOKEN_HEADER
from triune.server.github_app import GitHubTokenSet
from triune.server.routes.host_credentials import create_host_credentials_router
from triune.stores.host_store import HostStore


class SecretBox:  # test double for the KMS SecretCipher: key- and context-bound
    def __init__(self, key: str) -> None:
        self._key = key

    def encrypt(self, plaintext: str, *, context) -> str:
        import base64
        import json

        return base64.b64encode(
            json.dumps({"k": self._key, "c": dict(context), "p": plaintext}).encode()
        ).decode("ascii")

    def decrypt(self, ciphertext: str, *, context):
        import base64
        import json

        try:
            d = json.loads(base64.b64decode(ciphertext.encode("ascii")))
        except ValueError:
            return None
        return d["p"] if d["k"] == self._key and d["c"] == dict(context) else None


@dataclass
class _Managed:
    user_id: str


class _FakeHostStore:
    """Resolves a single (host_id, token) pair to an owner."""

    def __init__(self, host_id: str, token: str, owner: str) -> None:
        self._host_id, self._token, self._owner = host_id, token, owner

    def resolve_launch_token(self, host_id: str, token: str) -> _Managed | None:
        if host_id == self._host_id and token == self._token:
            return _Managed(self._owner)
        return None


class _BoomStore:
    """A connection store whose reads raise — to prove the route degrades."""

    def get(self, *args, **kwargs):
        raise RuntimeError("db down")


def _app(host_store: _FakeHostStore | HostStore, *, github_store) -> TestClient:
    app = FastAPI()
    # The generic route reads app.state.<provider>_{store,client}, populated by
    # the connection-provider wiring in create_app.
    app.state.github_store = github_store
    app.state.github_client = None
    app.include_router(create_host_credentials_router(host_store), prefix="/v1")  # type: ignore[arg-type]
    return TestClient(app)


_HDR = {MANAGED_HOST_TOKEN_HEADER: "launch-tok"}


def test_returns_github_credential_for_valid_host_token(db_uri: str) -> None:
    hs = _FakeHostStore("host1", "launch-tok", "alice@example.com")
    store = GithubConnectionStore(db_uri, SecretBox("enc-secret"))
    store.upsert(
        "alice@example.com",
        github_login="octocat",
        github_user_id=42,
        tokens=GitHubTokenSet("ghu_live", "ghr_x", None, None, "repo"),
    )
    tc = _app(hs, github_store=store)
    resp = tc.get("/v1/hosts/host1/credentials/github", headers=_HDR)
    assert resp.status_code == 200
    assert resp.headers.get("cache-control") == "no-store"
    assert resp.json() == {
        "connected": True,
        "owner": "alice@example.com",
        "username": "x-access-token",
        "token": "ghu_live",
        "login": "octocat",
    }


def test_broker_isolates_identical_host_and_owner_ids_by_workspace(db_uri: str) -> None:
    hosts = HostStore(db_uri)
    store = GithubConnectionStore(db_uri, SecretBox("enc-secret"))
    host_id = "a" * 32
    owner = "alice@example.test"
    for workspace in (7, 8):
        with workspace_scope(workspace):
            hosts.register_managed_host(
                host_id=host_id,
                name="managed",
                user_id=owner,
                token=f"host-{workspace}",
                provider="modal",
                sandbox_id="sandbox",
                token_expires_at=now_epoch() + 3600,
            )
            store.upsert(
                owner,
                github_login="alice",
                github_user_id=42,
                tokens=GitHubTokenSet(f"secret-{workspace}", None, None, None, "repo"),
            )

    url = f"/v1/hosts/{host_id}/credentials/github"
    client = _app(hosts, github_store=store)
    with workspace_scope(7):
        denied = client.get(url, headers={MANAGED_HOST_TOKEN_HEADER: "host-8"})
        assert denied.status_code == 401
        allowed = client.get(url, headers={MANAGED_HOST_TOKEN_HEADER: "host-7"})
        assert allowed.status_code == 200
        assert allowed.json()["token"] == "secret-7"


def test_unauthenticated_without_or_with_bad_token(db_uri: str) -> None:
    hs = _FakeHostStore("host1", "launch-tok", "alice@example.com")
    store = GithubConnectionStore(db_uri, SecretBox("enc-secret"))
    tc = _app(hs, github_store=store)
    assert tc.get("/v1/hosts/host1/credentials/github").status_code == 401
    bad = tc.get("/v1/hosts/host1/credentials/github", headers={MANAGED_HOST_TOKEN_HEADER: "nope"})
    assert bad.status_code == 401
    # Right token but wrong host id → also fails closed.
    assert tc.get("/v1/hosts/other/credentials/github", headers=_HDR).status_code == 401


def test_connected_false_when_owner_has_no_github(db_uri: str) -> None:
    hs = _FakeHostStore("host1", "launch-tok", "alice@example.com")
    store = GithubConnectionStore(db_uri, SecretBox("enc-secret"))  # no upsert
    tc = _app(hs, github_store=store)
    resp = tc.get("/v1/hosts/host1/credentials/github", headers=_HDR)
    assert resp.status_code == 200
    assert resp.json() == {"connected": False}


def test_unknown_provider_is_404_but_only_after_auth(db_uri: str) -> None:
    hs = _FakeHostStore("host1", "launch-tok", "alice@example.com")
    store = GithubConnectionStore(db_uri, SecretBox("enc-secret"))
    tc = _app(hs, github_store=store)
    # Authenticated, but no resolver/store registered for 'gitlab'.
    assert tc.get("/v1/hosts/host1/credentials/gitlab", headers=_HDR).status_code == 404
    # Unauthenticated stays 401 even for an unknown provider — auth is checked
    # first, so the endpoint reveals nothing about which providers exist.
    assert tc.get("/v1/hosts/host1/credentials/gitlab").status_code == 401


def test_resolver_fault_degrades_to_connected_false() -> None:
    hs = _FakeHostStore("host1", "launch-tok", "alice@example.com")
    tc = _app(hs, github_store=_BoomStore())
    resp = tc.get("/v1/hosts/host1/credentials/github", headers=_HDR)
    assert resp.status_code == 200
    assert resp.json() == {"connected": False}
