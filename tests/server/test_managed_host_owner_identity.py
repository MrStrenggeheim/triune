# Modified for Triune.
"""Owner credentials stay bound through managed-host launch, resume and teardown."""

from __future__ import annotations

import asyncio
import os
from collections.abc import Callable, Mapping

import pytest
from fastapi import HTTPException

from tests.server.helpers import FakeSandboxLauncher
from triune.db.utils import now_epoch
from triune.onboarding.sandboxes.base import OwnerCredentialMissingError
from triune.server.connections_registry import blocking_owner_resolver
from triune.server.managed_hosts import (
    ManagedSandboxConfig,
    ManagedSandboxDeployment,
    build_owner_launcher,
    launch_managed_host,
    relaunch_managed_host,
    resume_managed_host,
)
from triune.stores.host_store import Host, HostStore


def _owner_deployment(
    resolvers: dict[str, Callable[[str], dict[str, object] | None]] | None = None,
) -> ManagedSandboxDeployment:
    return ManagedSandboxDeployment(
        configs=(
            ManagedSandboxConfig(
                server_url="https://x.example",
                launcher_factory=lambda: _OwnerBoundFakeLauncher([]),
                provider="owner-test",
                token_ttl_s=3600,
            ),
        ),
        owner_credentials=resolvers or {},
    )


def test_build_owner_launcher_binds_the_owners_resolver() -> None:
    seen: list[str] = []

    def resolve(user_id: str) -> dict[str, object] | None:
        seen.append(user_id)
        return None

    cfg = _owner_deployment({"owner-test": resolve})
    launcher = build_owner_launcher(cfg.default, cfg, "alice@example.com")

    with pytest.raises(OwnerCredentialMissingError, match="Connect your account"):
        launcher.prepare()
    assert seen == ["alice@example.com"]


def test_build_owner_launcher_without_a_resolver_refuses_not_falls_back() -> None:
    cfg = _owner_deployment()
    launcher = build_owner_launcher(cfg.default, cfg, "alice@example.com")

    with pytest.raises(OwnerCredentialMissingError, match="no owner credential bound"):
        launcher.prepare()


async def test_launch_for_an_unconnected_owner_is_a_409_connect_prompt(db_uri: str) -> None:
    cfg = _owner_deployment({"owner-test": lambda _user: None})

    with pytest.raises(HTTPException) as info:
        await launch_managed_host(
            config=cfg, owner="alice@example.com", host_store=HostStore(db_uri)
        )

    assert info.value.status_code == 409
    assert "Connect your account" in str(info.value.detail)


_DORMANT_HOST_ID = "d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0"


def _dormant_owner_host(host_store: HostStore) -> Host:
    host_store.register_managed_host(
        host_id=_DORMANT_HOST_ID,
        name="managed-dormant",
        user_id="alice@example.com",
        token="tok-dormant",
        provider="owner-test",
        sandbox_id="sb-dormant",
        token_expires_at=now_epoch() + 3600,
    )
    host = host_store.get_host(_DORMANT_HOST_ID)
    assert host is not None
    return host


def _assert_dormant_host_kept(host_store: HostStore) -> None:
    host = host_store.get_host(_DORMANT_HOST_ID)
    assert host is not None
    assert host.sandbox_id == "sb-dormant"
    assert host_store.resolve_launch_token(_DORMANT_HOST_ID, "tok-dormant") is not None


async def test_relaunch_for_an_unconnected_owner_is_a_409_and_keeps_the_host(
    db_uri: str,
) -> None:
    host_store = HostStore(db_uri)
    host = _dormant_owner_host(host_store)
    cfg = _owner_deployment({"owner-test": lambda _user: None})

    with pytest.raises(HTTPException) as info:
        await relaunch_managed_host(config=cfg, host=host, host_store=host_store)

    assert info.value.status_code == 409
    assert "Connect your account" in str(info.value.detail)
    _assert_dormant_host_kept(host_store)


async def test_resume_for_an_unconnected_owner_is_a_409_and_keeps_the_host(
    db_uri: str,
) -> None:
    host_store = HostStore(db_uri)
    _dormant_owner_host(host_store)
    cfg = _owner_deployment({"owner-test": lambda _user: None})

    with pytest.raises(HTTPException) as info:
        await resume_managed_host(_DORMANT_HOST_ID, host_store, cfg)

    assert info.value.status_code == 409
    assert "Connect your account" in str(info.value.detail)
    _assert_dormant_host_kept(host_store)


class _OwnerBoundFakeLauncher(FakeSandboxLauncher):
    """A resumable launcher that requires its owner for every operation."""

    provider = "owner-test"

    def __init__(self, terminated_as: list[tuple[str, object]]) -> None:
        super().__init__(fail_on_host_start=True, can_resume=True)
        self._terminated_as = terminated_as
        self._resolve: Callable[[], Mapping[str, object] | None] | None = None

    @property
    def owner_credential_provider(self) -> str | None:
        return "owner-test"

    def bind_owner_credential(self, resolve: Callable[[], Mapping[str, object] | None]) -> None:
        self._resolve = resolve

    def _credential(self) -> Mapping[str, object]:
        if self._resolve is None:
            raise OwnerCredentialMissingError("no owner credential bound")
        credential = self._resolve()
        if credential is None:
            raise OwnerCredentialMissingError("Connect your account")
        return credential

    def prepare(self) -> None:
        self._credential()
        super().prepare()

    def resume(self, sandbox_id: str) -> None:
        self._credential()
        super().resume(sandbox_id)

    def terminate(self, sandbox_id: str) -> None:
        credential = self._credential()
        self._terminated_as.append((sandbox_id, credential["token"]))
        super().terminate(sandbox_id)


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-f4d570364da55b"
)
async def test_first_launch_failure_terminates_the_sandbox_as_its_owner(db_uri: str) -> None:
    # A failure after the host row is armed must still tear the Sandbox down
    # with the owner's credential, not an unbound launcher that refuses.
    terminated_as: list[tuple[str, object]] = []
    cfg = ManagedSandboxDeployment(
        configs=(
            ManagedSandboxConfig(
                server_url="https://x.example",
                launcher_factory=lambda: _OwnerBoundFakeLauncher(terminated_as),
                token_ttl_s=3600,
            ),
        ),
        owner_credentials={"owner-test": lambda user: {"token": f"tok-{user}"}},
    )
    host_store = HostStore(db_uri)
    marked: list[str] = []
    mark = host_store.mark_sandbox_terminated

    def _spy_mark(host_id: str, *, sandbox_id: str) -> bool:
        marked.append(sandbox_id)
        return mark(host_id, sandbox_id=sandbox_id)

    host_store.mark_sandbox_terminated = _spy_mark  # type: ignore[method-assign]

    with pytest.raises(HTTPException) as info:
        await launch_managed_host(config=cfg, owner="alice@example.com", host_store=host_store)

    assert info.value.status_code == 502
    assert terminated_as == [("sb-fake-1", "tok-alice@example.com")]
    assert marked == ["sb-fake-1"]
    assert host_store.list_hosts("alice@example.com") == []


async def test_owner_resolver_keeps_the_callers_workspace_scope() -> None:
    from triune.db.db_models import current_workspace_id, workspace_scope

    seen: list[int] = []

    async def resolver(user_id: str, *, store: object, client: object) -> dict[str, object]:
        seen.append(current_workspace_id())
        return {"token": user_id}

    resolve = blocking_owner_resolver(resolver, store=None, client=None)

    def _in_scope() -> dict[str, object] | None:
        with workspace_scope(7):
            return resolve("alice")

    assert await asyncio.to_thread(_in_scope) == {"token": "alice"}
    assert seen == [7]
