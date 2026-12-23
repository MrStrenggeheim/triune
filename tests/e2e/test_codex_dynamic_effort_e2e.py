"""Exercise a catalog-provided effort through a real Codex thread restart."""

import asyncio
import json
import tomllib
import uuid
from pathlib import Path

from omnigent.harnesses.codex_native.bridge import read_bridge_state
from tests._helpers.live_server import terminate_process
from tests._helpers.polling import poll_until
from tests._helpers.session import send_user_text
from tests.e2e import test_codex_native_supported_efforts_e2e as native

pytestmark = native.pytestmark
codex_effort_rig = native.codex_effort_rig


def _assert_persistent_turn(rig: native._Rig, session: native._Session, model: str) -> None:
    marker = f"PERSISTENT_OK_{uuid.uuid4().hex}"
    rig.model.post(
        "/mock/configure", json={"key": marker, "responses": [], "match": marker}
    ).raise_for_status()
    rig.model.post("/mock/set_fallback", json={"key": marker, "text": marker}).raise_for_status()
    send_user_text(rig.api, session_id=session.id, text=f"Reply with {marker}")
    path = f"/v1/sessions/{session.id}"

    def completed() -> bool:
        snapshot = native._json(rig.api.get(path))
        assert snapshot["status"] != "failed", snapshot.get("status_error")
        state = read_bridge_state(session.bridge)
        items = native._json(rig.api.get(f"{path}/items"))["data"]
        if state is None or state.active_turn_id is not None:
            return False
        return any(
            item.get("role") == "assistant" and marker in json.dumps(item["content"])
            for item in items
        )

    poll_until(completed, timeout_s=60)
    state = read_bridge_state(session.bridge)
    assert state is not None
    settings = asyncio.run(native._native_settings(session, model))
    thread = settings["thread"]
    config = tomllib.loads((Path(state.codex_home) / "config.toml").read_text())
    assert config["model_reasoning_effort"] == "persistent"
    assert native._json(rig.api.get(path))["reasoning_effort"] == "persistent"
    if "reasoningEffort" in thread:
        assert thread["reasoningEffort"] == "persistent"
    else:
        contexts = [
            row["payload"]
            for line in Path(thread["path"]).read_text().splitlines()
            if (row := json.loads(line)).get("type") == "turn_context"
        ]
        assert contexts[-1]["effort"] == "persistent"

    # Background title requests can contain the same marker on a different thread.
    requests = [
        request
        for request in native._json(rig.model.get("/mock/requests"))["requests"]
        if request.get("prompt_cache_key") == state.thread_id
        and marker in json.dumps(request["input"])
    ]
    assert requests
    for request in requests:
        assert request["model"] == model
        # Codex 0.177.4 encodes persistent separately from ordinary effort levels.
        assert request["reasoning"]["effort"] == "disabled"
        assert request["reasoning"]["context"] == "all_turns"


def test_codex_persistent_effort_survives_resume(codex_effort_rig: native._Rig) -> None:
    rig = codex_effort_rig
    model = "gpt-6.3-astra"
    effort = "persistent"
    assert effort in rig.capabilities(model)
    with native._session(rig, "gpt-5.5", "medium") as session:
        path = f"/v1/sessions/{session.id}"
        selection = {"model_override": model, "reasoning_effort": effort}
        response = rig.api.patch(path, json=selection)
        assert response.is_success, response.text
        saved = native._json(rig.api.get(path))
        assert saved["model_override"] == model
        assert saved["reasoning_effort"] == effort
        _assert_persistent_turn(rig, session, model)

        original = read_bridge_state(session.bridge)
        assert original is not None
        terminate_process(rig.stack.runner)
        rig.stack.runner = None
        status = f"/v1/runners/{rig.stack.runner_id}/status"
        poll_until(lambda: not native._json(rig.api.get(status))["online"], timeout_s=15)
        rig.stack.start_runner(cwd=native._REPO_ROOT, env=rig.runner_env)
        session.ensure_terminal(rig)
        resumed = read_bridge_state(session.bridge)
        assert resumed is not None
        assert resumed.socket_path != original.socket_path
        assert resumed.thread_id == original.thread_id
        _assert_persistent_turn(rig, session, model)
