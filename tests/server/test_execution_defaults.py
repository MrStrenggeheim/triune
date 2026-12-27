# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Personal defaults fill only what a new chat left open, and never cross harnesses."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest

from omnigent.errors import OmnigentError
from omnigent.harnesses.codex_native.app_server import _codex_resume_permission_params
from omnigent.server import execution_defaults
from omnigent.server.schemas import SessionCreateRequest
from omnigent.stores.conversation_store import CODEX_NATIVE_BYPASS_SANDBOX_LABEL_KEY
from omnigent.stores.harness_identity_store import Identity, Profile, _Record

AGENT = "a" * 32
HOST = "b" * 32
ACCOUNT = "c" * 32


@pytest.fixture(autouse=True)
def _harness(monkeypatch: pytest.MonkeyPatch) -> None:
    async def resolve(agent: Any, cache: Any, override: str | None) -> str:
        return override or agent.harness

    monkeypatch.setattr(execution_defaults, "agent_harness", resolve)


async def _create(
    *,
    harness: str = "codex-native",
    general: Any = None,
    personal: Any = None,
    started_by_agent: bool = False,
    **fields: Any,
) -> Any:
    state = _Record(
        new_chats=general or {},
        agents={AGENT: personal} if personal else {},
        identities=[
            Identity(
                id=ACCOUNT,
                name="Work",
                harness="codex-native",
                profiles=[Profile(host_id=HOST, account_id="d" * 32)],
            )
        ],
    )
    body = SessionCreateRequest(agent_id=AGENT, **fields)
    return await execution_defaults.apply_chat_defaults(
        body,
        set(body.model_fields_set),
        "local",
        SimpleNamespace(id=AGENT, harness=harness, operator_authored=True),
        None,
        SimpleNamespace(harness_identities=SimpleNamespace(read=lambda owner: state)),
        started_by_agent=started_by_agent,
    )


async def test_request_beats_agent_beats_general() -> None:
    body = await _create(
        general={"harness": "codex-native", "model": "general", "effort": "low"},
        personal={"model": "agent", "approval": "read-only", "speed": "priority"},
        codex_service_tier=None,
    )
    assert body.model_override == "agent"
    assert body.reasoning_effort == "low"
    assert body.terminal_launch_args[:2] == ["--sandbox", "read-only"]
    assert body.codex_service_tier is None
    assert body.harness_override is None
    cleared = await _create(personal={"model": "agent"}, model_override=None)
    assert cleared.model_override is None


async def test_general_choices_stay_with_their_harness() -> None:
    general = {"harness": "claude-native", "model": "opus", "approval": "acceptEdits"}
    body = await _create(general=general)
    assert body.model_override is None
    assert body.terminal_launch_args is None


async def test_picking_another_harness_cannot_reuse_the_agents_settings() -> None:
    with pytest.raises(OmnigentError, match="Choose model for claude-native"):
        await _create(personal={"model": "gpt"}, harness_override="claude-native")
    body = await _create(
        personal={"model": "gpt"}, harness_override="claude-native", model_override="opus"
    )
    assert body.model_override == "opus"


async def test_explicit_bypass_is_not_narrowed_by_a_saved_mode() -> None:
    body = await _create(
        personal={"approval": "read-only"},
        labels={CODEX_NATIVE_BYPASS_SANDBOX_LABEL_KEY: "1"},
    )
    assert body.terminal_launch_args is None


@pytest.mark.parametrize(
    ("fields", "error"),
    [
        ({}, "requires a selected machine"),
        ({"host_id": "e" * 32, "workspace": "/repo"}, "not linked on this machine"),
    ],
)
async def test_unusable_account_stops_the_chat(fields: dict[str, Any], error: str) -> None:
    with pytest.raises(OmnigentError, match=error):
        await _create(personal={"account": ACCOUNT}, **fields)


@pytest.mark.parametrize("mode", ["full-access", "bypass", "approve-for-me"])
async def test_agent_started_chat_leaves_out_a_broad_mode(mode: str) -> None:
    saved = {"model": "gpt", "approval": mode}
    mine = await _create(personal=saved)
    assert mine.terminal_launch_args or mine.labels == {CODEX_NATIVE_BYPASS_SANDBOX_LABEL_KEY: "1"}
    theirs = await _create(personal=saved, started_by_agent=True)
    assert theirs.terminal_launch_args is None and not theirs.labels
    assert theirs.model_override == "gpt"


@pytest.mark.parametrize(
    ("mode", "reviewer"),
    [("read-only", "user"), ("ask-for-approval", "user"), ("approve-for-me", "auto_review")],
)
def test_codex_launch_names_who_approves(mode: str, reviewer: str) -> None:
    launched = _codex_resume_permission_params(execution_defaults.CODEX_ARGS[mode])
    assert launched["approvalsReviewer"] == reviewer


async def test_agent_started_chat_keeps_a_narrow_mode() -> None:
    body = await _create(personal={"approval": "read-only"}, started_by_agent=True)
    assert body.terminal_launch_args[:2] == ["--sandbox", "read-only"]


async def test_worker_falls_back_to_restricted_general_permissions() -> None:
    body = await _create(
        general={"harness": "codex-native", "approval": "read-only"},
        personal={"approval": "full-access"},
        started_by_agent=True,
    )
    assert body.terminal_launch_args[:2] == ["--sandbox", "read-only"]


async def test_imported_history_keeps_its_recorded_settings() -> None:
    item = {"type": "message", "data": {"role": "user", "content": []}}
    body = await _create(
        personal={"account": ACCOUNT, "model": "gpt"},
        initial_items=[item],
        reasoning_effort="low",
    )
    assert body.model_override is None and body.harness_account_id is None
    assert body.reasoning_effort == "low"


async def test_sandbox_chat_cannot_use_a_personal_account() -> None:
    with pytest.raises(OmnigentError, match="managed sandbox has no personal account"):
        await _create(personal={"account": ACCOUNT}, host_type="managed")
    body = await _create(
        personal={"account": ACCOUNT}, host_type="managed", harness_account_id=None
    )
    assert body.harness_account_id is None


async def test_linked_account_and_child_chats() -> None:
    chosen = {"host_id": HOST, "workspace": "/repo"}
    body = await _create(personal={"account": ACCOUNT}, **chosen)
    assert body.harness_account_id == "d" * 32
    child = await _create(personal={"account": ACCOUNT}, parent_session_id="f" * 32)
    assert child.harness_account_id is None
