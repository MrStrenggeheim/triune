"""A saved endpoint reaches the native relay through a real, isolated HTTPS server."""

import json
import ssl
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import httpx
import pytest

from omnigent.runner.proxy_mcp_manager import ProxyMcpManager
from omnigent.runtime.prompt import native_connector_instructions
from omnigent.server import personal_mcp
from omnigent.server.mcp_registry import McpRegistry, McpRegistryConfig
from omnigent.server.routes.connections_base import ConnectionError
from omnigent.spec.types import AgentSpec, MCPServerConfig
from omnigent.stores.credential_store.sqlalchemy_store import CredentialStore
from omnigent.stores.preference_store.sqlalchemy_store import SqlAlchemyPreferenceStore
from tests._helpers.https_server import enable_https
from tests.server.helpers import create_test_session
from tests.server.test_credential_store import _FakeCipher


@pytest.fixture
def endpoint(tmp_path, monkeypatch):
    class PublicDocs(BaseHTTPRequestHandler):
        def do_POST(self):
            assert self.headers["Host"].startswith("localhost:")
            if self.path == "/mcp/account":
                assert self.headers["Authorization"] == "Bearer synthetic-secret"
            else:
                assert "Authorization" not in self.headers
            msg = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            if "id" not in msg:
                self.send_response(202)
                self.end_headers()
                return
            result = {
                "initialize": {
                    "protocolVersion": "2025-11-25",
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": "docs", "version": "1"},
                },
                "tools/list": {
                    "tools": [
                        {"name": name, "inputSchema": {"type": "object"}}
                        for name in (
                            ("lookup", "archive")
                            if self.path == "/mcp/account"
                            else ("lookup", "other__hidden")
                        )
                    ]
                },
                "tools/call": {"content": [{"type": "text", "text": "Test article"}]},
            }[msg["method"]]
            body = json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": result}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    with ThreadingHTTPServer(("127.0.0.1", 0), PublicDocs) as server:
        trust = enable_https(server, tmp_path / "test-ca")
        context = ssl.create_default_context(cafile=trust["SSL_CERT_FILE"])

        class LocalTransport(personal_mcp.PublicEndpointTransport):
            def __init__(self):
                httpx.AsyncHTTPTransport.__init__(self, verify=context)
                self._address = None

        monkeypatch.setattr(personal_mcp, "PublicEndpointTransport", LocalTransport)
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            yield f"https://localhost:{server.server_port}/mcp"
        finally:
            server.shutdown()
            worker.join()


@pytest.fixture
def app(runtime_init, db_uri, tmp_path):
    from omnigent.runtime import get_agent_cache, get_agent_store, get_conversation_store
    from omnigent.server.app import create_app
    from omnigent.stores.artifact_store.local import LocalArtifactStore
    from omnigent.stores.file_store.sqlalchemy_store import SqlAlchemyFileStore

    presets = SqlAlchemyPreferenceStore(db_uri, authority_id="local")
    return create_app(
        agent_store=get_agent_store(),
        conversation_store=get_conversation_store(),
        agent_cache=get_agent_cache(),
        artifact_store=LocalArtifactStore(str(tmp_path / "artifacts")),
        file_store=SqlAlchemyFileStore(db_uri),
        mcp_preset_store=presets,
        mcp_registry=McpRegistry(McpRegistryConfig(services=[]), None, presets=presets),
    )


@pytest.mark.asyncio
async def test_personal_attachment_and_revocation(app, client, endpoint, monkeypatch):
    registry = app.state.mcp_registry
    assert "mcp" in (await client.get("/v1/info")).json()["enabled_connections"]
    path = "/v1/mcp-presets/docs"
    slides = await client.put(
        "/v1/mcp-presets/google-slides",
        json={"title": "Google Slides", "url": "https://slidesmcp.googleapis.com/mcp/v1"},
    )
    assert slides.is_success
    assert (await client.get("/v1/mcp-registry/services")).json()["data"] == []
    saved = await client.put(path, json={"title": "Docs", "url": endpoint})
    assert saved.status_code == 200, saved.text
    (entry,) = (await client.get("/v1/mcp-registry/services")).json()["data"]
    service = entry["id"]
    with pytest.raises(ConnectionError):
        registry.service(service, "some-other-account")
    session = await create_test_session(client, name="codex-native-ui")
    sid = session["id"]
    route = f"/v1/sessions/{sid}/agent/mcp-servers"
    selection = {"name": service, "transport": "registry"}
    assert (await client.post(route, json=selection)).status_code == 403

    # Only the test endpoint may use loopback, with the same TLS and Host checks.
    async def resolve(url):
        assert str(url) == endpoint
        return "127.0.0.1"

    monkeypatch.setattr(personal_mcp, "public_address", resolve)
    attached = await client.post(route, json=selection)
    assert attached.status_code == 200, attached.text
    assert endpoint not in (await client.get(f"/v1/sessions/{sid}/agent")).text
    spec = AgentSpec(
        spec_version=1, name="codex-native-ui", mcp_servers=[MCPServerConfig(**selection)]
    )
    proxy = ProxyMcpManager(sid, client)
    discovered = await proxy.schemas_for(spec)
    assert discovered.tool_names == {service + "__lookup"}, discovered.failures
    prefix = service.replace("-", "_") + "__"
    assert prefix in native_connector_instructions(spec)
    assert "microsoft_learn__" in native_connector_instructions(
        AgentSpec(
            spec_version=1,
            name="codex-native-ui",
            mcp_servers=[MCPServerConfig(name="microsoft-learn", transport="registry")],
        )
    )
    renamed = {"title": "Project docs", "url": endpoint}
    assert (await client.put(path, json=renamed)).is_success
    assert "Test article" in await proxy.call_tool(spec, service + "__lookup", {})
    assert (await client.put(path, json={"title": "Docs", "url": endpoint + "/new"})).is_success
    assert not (await proxy.schemas_for(spec)).tool_names
    assert (await client.put(path, json=renamed)).is_success
    (restored,) = registry.personal_services("local")
    assert restored != service
    assert not (await proxy.schemas_for(spec)).tool_names
    assert (await client.delete(path)).status_code == 204
    assert not registry.personal_services("local")
    assert (await client.put(path, json=renamed)).is_success
    (recreated,) = registry.personal_services("local")
    assert recreated not in {restored, service}
    assert not (await proxy.schemas_for(spec)).tool_names


@pytest.mark.asyncio
async def test_account_token_is_pinned_and_requires_consent_before_discovery(
    app, client, endpoint, monkeypatch, db_uri
):
    registry = app.state.mcp_registry
    store = CredentialStore(db_uri, _FakeCipher())
    registry.store = store
    catalog = "/v1/mcp-registry/services"
    path = "/v1/mcp-presets/work"
    url = endpoint + "/account"
    assert (await client.put(path, json={"title": "Docs", "url": url})).is_success
    (saved,) = (await client.get(catalog)).json()["data"]
    assert saved["bearer_preset"] == "work"
    target = f"{catalog}/{saved['id']}/accounts"
    assert (
        await client.post(target, content="{}", headers={"content-type": "text/plain"})
    ).status_code == 415
    assert (
        await client.post(
            target, json={"label": "Study"}, headers={"Origin": "https://untrusted.invalid"}
        )
    ).status_code == 403
    created = await client.post(target, json={"label": "Study"})
    assert created.is_success, created.text
    account = created.json()["id"]
    subject = f"{catalog}/{account}"

    async def current():
        return next(s for s in (await client.get(catalog)).json()["data"] if s["id"] == account)

    def assert_no_grant():
        credential = store.get(
            "local", f"personal:{saved['id']}", account_id=account, with_secret=True
        )
        assert credential.secret == {}

    destinations = []

    async def resolve(address):
        destinations.append(str(address))
        assert str(address) in {url, endpoint}
        return "127.0.0.1"

    monkeypatch.setattr(personal_mcp, "public_address", resolve)
    slot = await current()
    assert not slot["connected"] and slot["account_url"] == url
    credential = {"token": "synthetic-secret", "grant_id": slot["grant_id"]}
    connect = subject + "/connection"
    for wrong in [None, endpoint]:
        rejected = await client.put(connect, json={**credential, "confirmed_url": wrong})
        assert rejected.status_code == 400
        assert "synthetic-secret" not in rejected.text
    assert not destinations
    assert_no_grant()
    invalid = await client.put(connect, json={**credential, "token": "synthetic-secret" * 2000})
    assert invalid.status_code == 422 and "synthetic-secret" not in invalid.text
    result = await client.put(connect, json={**credential, "confirmed_url": url})
    assert result.is_success, result.text
    assert destinations == [url]
    ready = await current()
    assert ready["tools"] == ["archive", "lookup"] and not ready["access"]["tools"]
    session = await create_test_session(client, name="codex-native-ui")
    sid = session["id"]
    selector = {"name": account, "transport": "registry"}
    attached = await client.post(f"/v1/sessions/{sid}/agent/mcp-servers", json=selector)
    assert attached.is_success, attached.text
    spec = AgentSpec(
        spec_version=1, name="codex-native-ui", mcp_servers=[MCPServerConfig(**selector)]
    )
    proxy = ProxyMcpManager(sid, client)
    assert not (await proxy.schemas_for(spec)).tool_names
    grant = {"grant_id": ready["grant_id"], "access": {"tools": ["not_listed"]}}
    assert (await client.put(subject + "/access", json=grant)).status_code == 400
    grant["access"]["tools"] = ["lookup"]
    assert (await client.put(subject + "/access", json=grant)).is_success
    assert (await proxy.schemas_for(spec)).tool_names == {account + "__lookup"}
    assert "Test article" in await proxy.call_tool(spec, account + "__lookup", {})
    assert (await current())["automation_grant"]
    assert (await client.put(path, json={"title": "Updated", "url": endpoint})).is_success
    assert not store.named_mcp_accounts("local")
    assert not (await proxy.schemas_for(spec)).tool_names
    assert (
        await client.put(connect, json={**credential, "confirmed_url": endpoint})
    ).status_code == 404
    assert set(destinations) == {url}
    assert account not in registry.named_services("local")
    assert (await client.put(path, json={"title": "Again", "url": url})).is_success
    assert account not in registry.named_services("local")
