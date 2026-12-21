"""Request authentication and validation at the shared-preference HTTP boundary."""

# Modified for Triune.

import os
from uuid import uuid4

import httpx
import pytest

from omnigent.runtime.agent_cache import AgentCache
from omnigent.server.app import create_app
from omnigent.server.auth import UnifiedAuthProvider
from omnigent.server.preference_requests import PreferencePolicy
from omnigent.stores.agent_store.sqlalchemy_store import SqlAlchemyAgentStore
from omnigent.stores.artifact_store.local import LocalArtifactStore
from omnigent.stores.conversation_store.sqlalchemy_store import SqlAlchemyConversationStore
from omnigent.stores.file_store.sqlalchemy_store import SqlAlchemyFileStore
from omnigent.stores.orchestration_preference_store.sqlalchemy_store import (
    SqlAlchemyOrchestrationPreferenceStore,
)
from omnigent.stores.preference_store.sqlalchemy_store import SqlAlchemyPreferenceStore


async def test_vault_owner_workspace_scope_and_concurrent_writes(db_uri, tmp_path, monkeypatch):
    import asyncio
    import base64

    from omnigent.db.db_models import workspace_scope

    monkeypatch.setenv("OMNIGENT_LOCAL_SINGLE_USER", "0")
    store = SqlAlchemyPreferenceStore(db_uri, authority_id="test-authority")
    artifacts = LocalArtifactStore(str(tmp_path / "artifacts"))
    app = create_app(
        SqlAlchemyAgentStore(db_uri),
        SqlAlchemyFileStore(db_uri),
        SqlAlchemyConversationStore(db_uri),
        artifacts,
        AgentCache(artifact_store=artifacts, cache_dir=tmp_path / "cache"),
        auth_provider=UnifiedAuthProvider(source="header"),
        vault_store=store,
    )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        path = "/v1/vault"
        alice = {"X-Forwarded-Email": "alice"}
        bob = {"X-Forwarded-Email": "bob"}
        assert (await client.get(path)).status_code == 401
        initial = (await client.get(path, headers=alice)).json()
        assert initial["revision"] == 0 and initial["envelope"] is None
        envelope = {
            "version": 1,
            "salt": base64.b64encode(os.urandom(16)).decode(),
            "iv": base64.b64encode(os.urandom(12)).decode(),
            "ciphertext": base64.b64encode(os.urandom(32000)).decode(),
        }
        body = {
            "scope": initial["scope"],
            "binding": initial["binding"],
            "expected_revision": 0,
            "envelope": envelope,
        }
        assert (await client.put(path, json=body)).status_code == 401
        assert (await client.put(path, json=body, headers=bob)).status_code == 403
        with workspace_scope(17):
            assert (await client.put(path, json=body, headers=alice)).status_code == 403
        assert (
            await client.put(path, json=body | {"binding": "0" * 64}, headers=alice)
        ).status_code == 403
        assert (
            await client.put(path, json=body, headers=alice | {"Sec-Fetch-Site": "cross-site"})
        ).status_code == 403
        for invalid in [{"secret": "private-value"}, {"version": 2}, {"iv": "invalid"}]:
            response = await client.put(
                path, json=body | {"envelope": envelope | invalid}, headers=alice
            )
            assert response.status_code == 422
            assert "private-value" not in response.text
        results = await asyncio.gather(
            *(client.put(path, json=body, headers=alice) for _ in range(2))
        )
        assert sorted(r.status_code for r in results) == [200, 409]
        saved = await client.get(path, headers=alice)
        assert "no-store" in saved.headers["cache-control"]
        assert saved.json() == initial | {"envelope": envelope, "revision": 1}
        assert (await client.get(path, headers=bob)).json()["envelope"] is None
        with workspace_scope(17):
            assert (await client.get(path, headers=alice)).json()["envelope"] is None
        assert not store.read(user_id="alice").entries


@pytest.mark.parametrize("auth_mode", ["keyword", "positional", "disabled"])
async def test_authenticated_preference_operations(db_uri, tmp_path, monkeypatch, auth_mode):
    monkeypatch.setenv("OMNIGENT_LOCAL_SINGLE_USER", "0")
    store = SqlAlchemyPreferenceStore(db_uri, authority_id="test-authority")
    orchestration_store = SqlAlchemyOrchestrationPreferenceStore(db_uri)
    artifacts = LocalArtifactStore(str(tmp_path / "artifacts"))
    stores = [
        SqlAlchemyAgentStore(db_uri),
        SqlAlchemyFileStore(db_uri),
        SqlAlchemyConversationStore(db_uri),
        artifacts,
        AgentCache(artifact_store=artifacts, cache_dir=tmp_path / "cache"),
    ]
    provider = None if auth_mode == "disabled" else UnifiedAuthProvider(source="header")
    enabled = True
    policy = PreferencePolicy(enabled=lambda: enabled)
    # Exercise positional auth while keeping preference_store keyword-only.
    app = (
        create_app(
            *stores,
            *([None] * 6),
            provider,
            preference_store=store,
            preference_policy=policy,
            orchestration_preference_store=orchestration_store,
        )
        if auth_mode == "positional"
        else create_app(
            *stores,
            auth_provider=provider,
            preference_store=store,
            mcp_preset_store=store,
            preference_policy=policy,
            orchestration_preference_store=orchestration_store,
        )
    )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        from omnigent.db.db_models import workspace_scope
        from omnigent.server.feature_flags import Feature, FeatureFlags

        orchestration_path = "/v1/preferences/session-orchestration"
        alice_headers = {} if auth_mode == "disabled" else {"X-Forwarded-Email": "alice"}
        if auth_mode == "keyword":
            collection = "/v1/mcp-presets"
            path = collection + "/docs"
            body = {"title": "Documentation", "url": "https://docs.example.test/mcp"}
            assert (await client.get(collection)).status_code == 401
            assert (await client.put(path, json=body)).status_code == 401
            assert (await client.delete(path)).status_code == 401
            for invalid in (
                {"headers": {"Authorization": "secret"}},
                {"url": "https://secret@docs.example.test/mcp"},
                {"url": "https://docs.example.test/mcp?token=secret"},
                {"url": "https://docs.example.test/mcp#secret"},
                {"url": "http://docs.example.test/mcp"},
                {"url": "https://docs.example.test/${secret}"},
                {"title": "   "},
            ):
                rejected = await client.put(path, headers=alice_headers, json=body | invalid)
                assert rejected.status_code == 422
                assert "secret" not in rejected.text
            assert (await client.put(path, headers=alice_headers, json=body)).json() == {
                "name": "docs",
                **body,
            }
            other = {"X-Forwarded-Email": "bob"}
            assert (await client.delete(path, headers=other)).status_code == 204
            assert (await client.get(collection, headers=other)).json() == {"presets": []}
            with workspace_scope(17):
                assert (await client.get(collection, headers=alice_headers)).json() == {
                    "presets": []
                }
            response = await client.get(collection, headers=alice_headers)
            assert response.headers["cache-control"] == "no-store"
            assert response.json() == {"presets": [{"name": "docs", **body}]}
            edited = body | {"title": "Reader"}
            assert (await client.put(path, headers=alice_headers, json=edited)).is_success
            assert (await client.get(collection, headers=alice_headers)).json() == {
                "presets": [{"name": "docs", **edited}]
            }
            assert (await client.delete(path, headers=alice_headers)).status_code == 204
            assert (await client.get(collection, headers=alice_headers)).json() == {"presets": []}
        app.state.feature_flags = FeatureFlags(frozenset({Feature.SESSION_ORCHESTRATION}))
        if auth_mode != "disabled":
            assert (await client.get(orchestration_path)).status_code == 401
            assert (
                await client.put(orchestration_path, json={"enabled": False})
            ).status_code == 401
        assert (await client.get(orchestration_path, headers=alice_headers)).json() == {
            "enabled": True,
            "server_enabled": True,
        }
        for enabled_value in (False, True, False):
            expected = {"enabled": enabled_value, "server_enabled": True}
            assert (
                await client.put(
                    orchestration_path, headers=alice_headers, json={"enabled": enabled_value}
                )
            ).json() == expected
            assert (await client.get(orchestration_path, headers=alice_headers)).json() == expected
        if auth_mode != "disabled":
            assert (
                await client.get(orchestration_path, headers={"X-Forwarded-Email": "bob"})
            ).json()["enabled"] is True
        with workspace_scope(17):
            assert (await client.get(orchestration_path, headers=alice_headers)).json()[
                "enabled"
            ] is True
        assert (await client.get(orchestration_path, headers=alice_headers)).json()[
            "enabled"
        ] is False
        for invalid in (
            {},
            {"enabled": "false"},
            {"enabled": 0},
            {"enabled": None},
            {"enabled": True, "user_id": "bob"},
        ):
            assert (
                await client.put(orchestration_path, headers=alice_headers, json=invalid)
            ).status_code == 422
        for content, content_type, status in (
            ("{bad", "application/json", 422),
            ('{"enabled": false}', "text/plain", 415),
            (" " * 1025, "application/json", 413),
        ):
            assert (
                await client.put(
                    orchestration_path,
                    headers={**alice_headers, "Content-Type": content_type},
                    content=content,
                )
            ).status_code == status
        app.state.feature_flags = FeatureFlags()
        assert (
            await client.put(orchestration_path, headers=alice_headers, json={"enabled": True})
        ).json() == {"enabled": True, "server_enabled": False}
        assert (await client.get(orchestration_path, headers=alice_headers)).json() == {
            "enabled": True,
            "server_enabled": False,
        }
        profile_path = "/v1/preferences/configuration"
        if auth_mode != "disabled":
            assert (await client.get(profile_path)).status_code == 401
        profile_headers = (
            {} if auth_mode == "disabled" else {"X-Forwarded-Email": "alice@example.test"}
        )
        profile = (await client.get(profile_path, headers=profile_headers)).json()
        profile_save = {
            "identity": profile["identity"],
            "expected_revision": 0,
            "configuration": {"model": "imported"},
        }
        assert (
            await client.put(profile_path, headers=profile_headers, json=profile_save)
        ).status_code == 200
        assert (await client.get(profile_path, headers=profile_headers)).json()["configuration"][
            "model"
        ] == "imported"
        assert (
            await client.put(
                profile_path,
                headers=profile_headers,
                json={**profile_save, "configuration": {"providers": {"token": "never-store"}}},
            )
        ).status_code == 422
        if auth_mode != "disabled":
            assert (
                await client.put(
                    profile_path,
                    headers={"X-Forwarded-Email": "bob@example.test"},
                    json=profile_save,
                )
            ).status_code == 403
        enabled = False
        assert (await client.get(profile_path, headers=profile_headers)).status_code == 404
        assert (
            await client.put(profile_path, headers=profile_headers, json=profile_save)
        ).status_code == 404
        enabled = True
        path = "/v1/preferences/shared"
        if auth_mode != "disabled":
            assert (await client.get(path)).status_code == 401
            if auth_mode == "positional":
                return
        alice = {} if auth_mode == "disabled" else {"X-Forwarded-Email": "alice@example.test"}
        bob = {"X-Forwarded-Email": "bob@example.test"}
        response = await client.get(path, headers=alice)
        assert response.status_code == 200, response.text
        initial = response.json()
        operation = {
            "protocol_version": 1,
            "identity": initial["identity"],
            "operation_id": str(uuid4()),
            "installation_id": "laptop",
            "key": {"kind": "harness", "name": "default"},
            "expected_version": 0,
            "value": "pi-native",
        }
        if auth_mode == "disabled":
            assert initial["identity"]["user_id"] == "local"
            saved = await client.post(path + "/operations", json=operation)
            assert saved.status_code == 200, saved.text
            assert (await client.get(path)).json()["entries"] == [saved.json()["entry"]]
            assert store.read(user_id=None).entries[0].value == "pi-native"
            foreign = {**operation, "identity": {**initial["identity"], "user_id": "alice"}}
            assert (await client.post(path + "/operations", json=foreign)).status_code == 403
            return
        assert (await client.post(path + "/operations", json=operation)).status_code == 401
        overlong = {"X-Forwarded-Email": "a" * 123 + "@example.test"}
        assert (await client.get(path, headers=overlong)).status_code == 400
        assert (
            await client.post(path + "/operations", json=operation, headers=overlong)
        ).status_code == 400
        assert (
            await client.post(path + "/operations", json=operation, headers=bob)
        ).status_code == 403
        invalid = {**operation, "value": False}
        assert (
            await client.post(path + "/operations", json=invalid, headers=alice)
        ).status_code == 422
        response = await client.post(path + "/operations", json=operation, headers=alice)
        assert response.status_code == 200, response.text
        assert response.json()["entry"]["value"] == "pi-native"
        assert (await client.get(path, headers=bob)).json()["entries"] == []
        assert (
            await client.post(path + "/operations", json=operation, headers=alice)
        ).json() == response.json()
        assert (
            await client.post(
                path + "/operations", json={**operation, "value": "claude-native"}, headers=alice
            )
        ).status_code == 409
        conflict = {**operation, "operation_id": str(uuid4()), "value": "codex-native"}
        assert (await client.post(path + "/operations", json=conflict, headers=alice)).json()[
            "status"
        ] == "conflict"
        first = (await client.get(path, params={"limit": 1}, headers=alice)).json()
        assert first["next_cursor"] and len(first["conflicts"]) == 1
        last = (
            await client.get(
                path, params={"limit": 1, "cursor": first["next_cursor"]}, headers=alice
            )
        ).json()
        assert last["next_cursor"] is None and len(last["entries"]) == 1
        assert first["revision"] == last["revision"]
        for params, status in [
            ({"limit": 0}, 422),
            ({"limit": 101}, 422),
            ({"cursor": "bad"}, 400),
            ({"cursor": "x" * 4097}, 422),
        ]:
            assert (await client.get(path, params=params, headers=alice)).status_code == status
        newer = {
            **operation,
            "operation_id": str(uuid4()),
            "expected_version": 1,
            "value": "claude-native",
        }
        assert (
            await client.post(path + "/operations", json=newer, headers=alice)
        ).status_code == 200
        assert (
            await client.get(path, params={"cursor": first["next_cursor"]}, headers=alice)
        ).status_code == 409
        monkeypatch.setattr(store, "_authority", "other-authority")
        assert (await client.get(path, headers=alice)).status_code == 409
        foreign_authority = {
            **operation,
            "identity": {**initial["identity"], "authority_id": "other-authority"},
        }
        assert (
            await client.post(path + "/operations", json=foreign_authority, headers=alice)
        ).status_code == 409


async def test_preferences_not_mounted_by_default(client):
    assert (await client.get("/v1/preferences/session-orchestration")).status_code == 404
    assert (
        await client.put("/v1/preferences/session-orchestration", json={"enabled": False})
    ).status_code == 404
    assert (await client.get("/v1/preferences/configuration")).status_code == 404
    assert (await client.get("/v1/preferences/shared")).status_code == 404


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-f99d06d329f3fd"
)
async def test_configuration_body_limit_before_parsing(db_uri):
    from fastapi import FastAPI

    from omnigent.server.routes.preferences import create_preferences_router

    app = FastAPI()
    store = SqlAlchemyPreferenceStore(db_uri, authority_id="bounded-test")
    app.include_router(create_preferences_router(store))

    async def chunks():
        yield b" " * 9000
        yield b" " * 9000

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        response = await client.put("/preferences/configuration", content=chunks())
        assert response.status_code == 413
        assert store.read_configuration(user_id=None).configuration is None
