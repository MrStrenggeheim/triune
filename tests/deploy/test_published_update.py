"""Exercise the downstream consumer against a loopback GitHub Release fixture."""

import hashlib
import io
import json
import os
import sqlite3
import subprocess
import sys
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import Mock
from urllib.error import URLError
from zipfile import ZipFile

import pytest

from triune.server.feature_flags import resolve_feature_flags

VERSION = "0.20.0"
COMMIT = "b" * 40
RELEASE = VERSION + "-" + COMMIT[:12]
PACKAGES = ("triune", "triune_client", "triune_ui_sdk")


def wheel(package):
    data = io.BytesIO()
    info = f"{package}-{VERSION}.dist-info"
    with ZipFile(data, "w") as archive:
        archive.writestr(
            f"{info}/METADATA", f"Metadata-Version: 2.1\nName: {package}\nVersion: {VERSION}\n"
        )
        archive.writestr(
            f"{info}/WHEEL",
            "Wheel-Version: 1.0\nGenerator: fixture\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
        )
        archive.writestr(f"{info}/RECORD", "")
        if package == "triune":
            archive.writestr("triune/__init__.py", "")
            archive.writestr("triune/_build_info.py", f"COMMIT_SHA={COMMIT!r}")
            archive.writestr(
                f"{info}/entry_points.txt",
                "[console_scripts]\ntriune = triune.fixture_preview:serve\n",
            )
            archive.writestr(
                "triune/fixture_preview.py",
                "import os, sqlite3, sys\nfrom pathlib import Path\n"
                "from http.server import HTTPServer, SimpleHTTPRequestHandler\n"
                "def serve():\n"
                "    state = Path(os.environ['TRIUNE_DATA_DIR'])\n"
                "    assert Path.home() == state and Path.cwd() == state\n"
                "    db = state / 'chat.db'\n"
                "    assert not db.exists()\n"
                "    with sqlite3.connect(db) as conn:\n"
                "        conn.execute('CREATE TABLE conversations(id)')\n"
                "        conn.execute('CREATE TABLE conversation_items(conversation_id)')\n"
                "        conn.execute('CREATE TABLE alembic_version(version_num)')\n"
                "        conn.execute(\"INSERT INTO alembic_version VALUES ('fixture')\")\n"
                "    os.chdir(Path(__file__).parent / 'static')\n"
                "    port = int(sys.argv[sys.argv.index('--port') + 1])\n"
                "    HTTPServer(('127.0.0.1', port), SimpleHTTPRequestHandler).serve_forever()\n",
            )
            archive.writestr("triune/static/health", '{"status":"ok"}')
            archive.writestr(
                "triune/static/api/version",
                json.dumps({"version": VERSION, "release_admission": "draining"}),
            )
            archive.writestr(
                "triune/static/v1/info",
                json.dumps(
                    {"agent_install": True, "features": resolve_feature_flags({}).frontend_dict()}
                ),
            )
            archive.writestr("triune/static/index.html", '<link href="/assets/style.css">')
            archive.writestr("triune/static/assets/style.css", ":root{--chat-prose-width:100%}")
    return data.getvalue()


@pytest.fixture
def published_updater(monkeypatch):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[2] / "deploy/local"))
    import published_update as updater

    return updater


@pytest.fixture
def downstream(tmp_path, monkeypatch, published_updater):
    import release_origin as origin

    updater = published_updater
    manage = updater.manage
    app = tmp_path / "install"
    releases = app / "releases"
    current = releases / (VERSION + "-" + "a" * 12)
    (current / "wheels").mkdir(parents=True)
    (current / "venv/bin").mkdir(parents=True)
    (current / "venv/bin/python").symlink_to(sys.executable)
    runtime = current / "runtime.txt"
    runtime.write_text("")
    artifacts = {}
    for package in PACKAGES:
        path = current / "wheels" / f"{package}-{VERSION}-py3-none-any.whl"
        path.write_bytes(wheel(package))
        artifacts[str(path.relative_to(current))] = manage.digest(path)
    (current / "release.json").write_text(
        json.dumps(
            {
                "release": current.name,
                "commit": "a" * 40,
                "version": VERSION,
                "verified": True,
                "artifacts": artifacts,
                "runtime_sha256": manage.digest(runtime),
            }
        )
    )
    (app / "current").symlink_to(current)
    monkeypatch.setattr(manage, "INSTALL", app)
    monkeypatch.setattr(manage, "RELEASES", releases)
    monkeypatch.setattr(manage, "LOCK", tmp_path / "deployment.lock")
    manage.LOCK.touch()
    monkeypatch.setattr(manage, "RUNTIME", runtime)
    monkeypatch.setattr(updater, "STATE", tmp_path)
    monkeypatch.setattr(updater, "prerequisites", lambda: None)
    monkeypatch.setattr(updater, "require_admission", lambda expected: None)
    monkeypatch.setattr(updater, "unit_state", lambda: "inactive")
    monkeypatch.setattr(updater, "command", lambda *a, **kw: pytest.fail("host command"))
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("UV_OFFLINE", "true")
    monkeypatch.setenv("UV_CACHE_DIR", str(tmp_path / "cache"))
    # A routine preview that tries to back up operator state will fail.
    (tmp_path / ".triune").mkdir()
    (tmp_path / ".triune/chat.db").write_bytes(b"synthetic invalid operator database")
    with sqlite3.connect(tmp_path / "chat.db") as db:
        db.execute("CREATE TABLE conversations(workspace_id, id)")
        db.execute(
            "CREATE TABLE triune_conversation_metadata(live_status, pending_elicitation_count, "
            "runner_id, host_id, terminal_launch_args, workspace_transition, workspace_id, id)"
        )
        db.execute("CREATE TABLE scheduled_task_runs(status)")
        db.execute("CREATE TABLE conversation_items(response_id)")
        db.execute("CREATE TABLE triune_message_queues(payload)")
    public = tmp_path / "origin"
    tag = "triune-v" + VERSION
    for directory in ("releases/assets", "git/ref/tags", "git/tags", "compare"):
        (public / directory).mkdir(parents=True)
    (public / "git/ref/tags" / tag).write_text(
        json.dumps({"object": {"type": "tag", "sha": "c" * 40}})
    )
    (public / "git/tags" / ("c" * 40)).write_text(
        json.dumps({"object": {"type": "commit", "sha": COMMIT}})
    )
    (public / "compare" / ("a" * 40 + "..." + COMMIT)).write_text('{"status":"ahead"}')
    assets = {p.name: p.read_bytes() for p in (current / "wheels").iterdir()}
    assets["SHA256SUMS"] = "".join(
        f"{hashlib.sha256(assets[n]).hexdigest()}  {n}\n" for n in sorted(assets)
    ).encode()
    rows = []
    for i, (name, data) in enumerate(assets.items(), 1):
        (public / f"releases/assets/{i}").write_bytes(data)
        rows.append(
            {
                "id": i,
                "name": name,
                "digest": "sha256:" + hashlib.sha256(data).hexdigest(),
                "size": len(data),
                "state": "uploaded",
            }
        )
    (public / "releases/latest").write_text(
        json.dumps(
            {
                "tag_name": tag,
                "draft": False,
                "prerelease": False,
                "published_at": "2026-11-19",
                "assets": rows,
                "body": f"Activated Triune build {RELEASE}\nCommit: {COMMIT}\nManifest SHA-256: "
                + "d" * 64,
            }
        )
    )
    server = ThreadingHTTPServer(
        ("127.0.0.1", 0), partial(SimpleHTTPRequestHandler, directory=str(public))
    )
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    monkeypatch.setattr(origin, "API", f"http://127.0.0.1:{server.server_port}")
    try:
        yield updater, public
    finally:
        server.shutdown()
        thread.join()
        server.server_close()


@pytest.fixture
def admission_fd(downstream):
    updater, _ = downstream
    fd = os.open(updater.manage.INSTALL, os.O_DIRECTORY)
    try:
        yield fd
    finally:
        os.close(fd)


def test_stage_verified_wheels_offline_and_reject_tampering(downstream, admission_fd):
    updater, public = downstream
    manage = updater.manage
    state = updater.check()
    assert state["status"] == "available" and state["can_install"]
    updater.write(
        updater.REQUEST,
        {"release": RELEASE, "fingerprint": state["fingerprint"], "automatic": False},
    )
    path = public / "releases/assets/1"
    data = path.read_bytes()
    path.write_bytes(b"x" * len(data))
    with manage.LOCK.open("rb") as lock:
        with pytest.raises(ValueError, match="SHA-256"):
            updater.apply(lock, admission_fd)
        assert not (manage.INSTALL / "pending").exists()
        assert not (manage.RELEASES / RELEASE).exists()
        path.write_bytes(data)

        release, digest = updater.apply(lock, admission_fd)
        target = (manage.INSTALL / "pending").resolve()
        assert target == manage.RELEASES / release
        assert digest == manage.digest(target / "release.json")
        assert manage.read_release(target)["origin"] == "github-release"
        with pytest.raises(BlockingIOError):
            manage.stage(release)
        assert (manage.INSTALL / "current").resolve() != target
        # A cached candidate must boot on another fresh database under the same drain.
        (manage.INSTALL / "pending").unlink()
        assert updater.apply(lock, admission_fd) == (release, digest)


@pytest.mark.parametrize(
    "change", ["draft", "prerelease", "missing_digest", "path", "bad_tag", "checksum"]
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-375dcb053b4b4f"
)
def test_unverified_metadata_cannot_offer_install(downstream, change):
    updater, public = downstream
    path = public / "releases/latest"
    row = json.loads(path.read_text())
    if change in ("draft", "prerelease"):
        row[change] = True
    elif change == "bad_tag":
        (public / "git/tags" / ("c" * 40)).write_text(
            json.dumps({"object": {"type": "commit", "sha": "e" * 40}})
        )
    elif change == "checksum":
        (public / "releases/assets/4").write_text("unsafe checksum\n")
    elif change == "path":
        row["assets"][0]["name"] = "../outside.whl"
    else:
        row["assets"][0].pop("digest")
    path.write_text(json.dumps(row))
    result = updater.check()
    assert result["status"] == "unknown" and not result["can_install"]
    assert not (updater.manage.INSTALL / "pending").exists()


@pytest.mark.parametrize(
    ("response", "expected"),
    [
        (b'{"status":"ahead","commits":[]}', "available"),
        (b'{"status":"behind","commits":[]}', "up_to_date"),
        (b'{"status":"diverged"}', ValueError),
        (b'{"commits":[]}', KeyError),
        (b"{", json.JSONDecodeError),
    ],
)
def test_compare_uses_status_without_first_page_patches(
    published_updater, monkeypatch, response, expected
):
    import release_origin as origin

    fetch = Mock(return_value=response)
    monkeypatch.setattr(origin, "fetch", fetch)
    current = {"commit": "a" * 40, "version": "0.19.0"}
    published = origin.Published(RELEASE, VERSION, COMMIT, "", {})
    if isinstance(expected, str):
        assert published_updater.update_status(current, published) == expected
    else:
        with pytest.raises(expected):
            published_updater.update_status(current, published)
    fetch.assert_called_once_with(f"/compare/{current['commit']}...{COMMIT}?per_page=1&page=2")


def test_current_missing_offline_busy_and_changed_request(downstream, monkeypatch, admission_fd):
    updater, public = downstream
    manage = updater.manage
    compare = public / "compare" / ("a" * 40 + "..." + COMMIT)
    compare.write_text('{"status":"behind"}')
    assert updater.check()["status"] == "up_to_date"
    compare.write_text('{"status":"ahead"}')
    with manage.LOCK.open("rb") as lock:
        updater.write(
            updater.REQUEST, {"release": RELEASE, "fingerprint": "0" * 64, "automatic": False}
        )
        with pytest.raises(ValueError, match="changed"):
            updater.apply(lock, admission_fd)
        with sqlite3.connect(updater.STATE / "chat.db") as db:
            db.execute(
                "INSERT INTO triune_conversation_metadata "
                "(live_status, pending_elicitation_count) VALUES (2, 0)"
            )
        result = updater.check()
        assert not result["can_install"]
        updater.write(
            updater.REQUEST,
            {"release": RELEASE, "fingerprint": result["fingerprint"], "automatic": False},
        )
        with pytest.raises(ValueError, match="Active"):
            updater.apply(lock, admission_fd)
    (public / "releases/latest").unlink()
    assert "No published stable" in updater.check()["detail"]

    def offline():
        raise URLError("fixture offline")

    monkeypatch.setattr(updater, "latest", offline)
    assert updater.check()["status"] == "offline"
    assert not (manage.INSTALL / "pending").exists()


def test_root_interface_only_probes_or_starts_the_fixed_unit(tmp_path):
    local = Path(__file__).resolve().parents[2] / "deploy/local"
    script = tmp_path / "control"
    systemctl = tmp_path / "systemctl"
    systemctl.write_text("#!/bin/sh\nprintf '%s\\n' \"$@\"\n")
    systemctl.chmod(0o755)
    script.write_text(
        (local / "triune-release-control")
        .read_text()
        .replace("/usr/bin/id -u", "echo 0")
        .replace("/usr/bin/systemctl", str(systemctl))
    )

    def run(action, *args):
        return subprocess.run(
            ["/bin/sh", script, *args], input=action + "\n", text=True, capture_output=True
        )

    assert run("probe").stdout.strip() == "triune-release-control-v1"
    assert run("start").stdout.splitlines() == [
        "--no-block",
        "start",
        "triune-release-update.service",
    ]
    for result in (run("other"), run("start", "other.service")):
        assert result.returncode == 2 and not result.stdout


def test_prerequisites_and_automatic_mode_fail_closed(downstream, monkeypatch, admission_fd):
    updater, _ = downstream
    state = updater.check()
    updater.write(
        updater.REQUEST,
        {"release": RELEASE, "fingerprint": state["fingerprint"], "automatic": True},
    )
    with updater.manage.LOCK.open("rb") as lock, pytest.raises(ValueError, match="disabled"):
        updater.apply(lock, admission_fd)
    assert not (updater.manage.INSTALL / "pending").exists()
    assert not (updater.manage.RELEASES / RELEASE).exists()

    def missing_unit():
        raise ValueError("fixture unit is unavailable")

    monkeypatch.setattr(updater, "prerequisites", missing_unit)
    monkeypatch.setattr(updater, "latest", lambda: pytest.fail("unprovisioned origin lookup"))
    state = updater.check()
    assert state["status"] == "unsupported" and not state["can_install"]


@pytest.mark.parametrize(
    "sql",
    [
        "INSERT INTO conversations VALUES (0, 'missing-metadata')",
        "INSERT INTO triune_conversation_metadata "
        "(live_status, pending_elicitation_count, runner_id) VALUES (1, 0, 'offline-runner')",
        "INSERT INTO triune_conversation_metadata "
        "(live_status, pending_elicitation_count) VALUES (NULL, 0)",
        "INSERT INTO conversation_items VALUES ('pending_input')",
        "INSERT INTO scheduled_task_runs VALUES (6)",
        """INSERT INTO triune_message_queues VALUES ('{"messages":[],"inflight":"turn"}')""",
    ],
)
def test_uncertain_or_pending_work_blocks_install(downstream, sql):
    updater, _ = downstream
    with sqlite3.connect(updater.STATE / "chat.db") as db:
        db.execute(sql)
    assert not updater.check()["can_install"]


@pytest.mark.parametrize(
    "payload",
    [
        {"followups": {"message": {"state": "waiting"}}},
        {"followups": {"message": {"state": "interrupted"}}},
        {"messages": [{"stableId": "queued"}]},
        {"suspended": None},
        {"suspended": {}},
        {"suspended": [{}]},
        {"requests": []},
        {"inflight": "message"},
        {"inflight": False},
        {"pending_receipt_change": {"id": "message"}},
        {"pending_receipt_change": None},
        {"control_turn": "compact:message"},
        {"selected_turn": "turn"},
        {"turn": "running", "ended": False},
        {"claude_questions": {"question": {"event": {}}}},
        {"claude_questions": {"question": {"event": {}, "resolved": "a" * 64, "receipt": {}}}},
        {"claude_questions": {"question": {"event": {}, "resolved": True}}},
        {"claude_questions": []},
        {"followups": []},
        {"messages": {}},
        {"recalls": {"message": []}},
        {"completed_receipt_change": "invalid"},
        {"ready": "yes"},
        {"unknown": []},
        '{"messages":[]}',
        '{"inflight":null}',
        '{"messages":[1],"messages":[],"inflight":null}',
        '{"messages":[],"inflight":null,"suspended":[{}],"suspended":[]}',
        "null",
        "[]",
        "{",
        None,
    ],
)
def test_unsettled_or_unknown_queue_blocks_install(published_updater, payload):
    if isinstance(payload, dict):
        payload = json.dumps({"messages": [], "inflight": None, **payload})
    assert not published_updater._queue_is_idle(payload)


@pytest.fixture
def suspended_draft():
    from triune.entities.conversation import Conversation
    from triune.server.message_queue import execution_scope
    from triune.server.routes.message_queue import QueuedInput

    stable = "a" * 32
    draft = QueuedInput.model_validate(
        {
            "queueId": f"q_{stable}",
            "stableId": stable,
            "text": "private",
            "event": {
                "type": "message",
                "data": {
                    "role": "user",
                    "stable_id": stable,
                    "content": [
                        {"type": "input_file", "file_id": "file1", "filename": "notes"},
                        {"type": "input_text", "text": "private"},
                    ],
                },
            },
        }
    )
    return {
        **draft.model_dump(exclude={"requiresRetry"}),
        "author": "editor",
        "scope": execution_scope(
            Conversation(id="b" * 32, created_at=1, updated_at=1, root_conversation_id="b" * 32)
        ),
        "headers": {"x-triune-background-session-titles": "off"},
        "error": "Send permission was revoked. Review this saved draft.",
    }


@pytest.mark.parametrize(
    "change",
    [
        {"author": None},
        {"author": "  "},
        {"queueId": ""},
        {"queueId": "interrupted_" + "a" * 32},
        {"stableId": "b" * 32},
        {"text": "changed"},
        {"command": "compact"},
        {"scope": {}},
        {"headers": {"unexpected": "on"}},
        {"error": None},
        {"error": "Authorization unavailable"},
        {"error": "Send permission was revoked. Review this message."},
        {"error": "Delivery failed. Review and retry this message."},
        {"selected": True},
        {"request": {}},
        {"receipt": {}},
        {"dispatching": False},
        {"unknown": None},
    ],
)
def test_suspension_requires_an_unsent_private_draft(published_updater, suspended_draft, change):
    row = {**suspended_draft, **change}
    payload = {"messages": [], "inflight": None, "suspended": [row]}
    assert not published_updater._queue_is_idle(json.dumps(payload))


@pytest.mark.parametrize(
    "fields",
    [
        {"sub_agent_name": "reviewer"},
        {"labels": {"triune.sandbox.requested_host_id": "c" * 32}},
    ],
)
def test_suspended_draft_allows_inert_execution_scope(published_updater, suspended_draft, fields):
    from triune.entities.conversation import Conversation
    from triune.server.message_queue import execution_scope

    conversation = Conversation(
        id="b" * 32, created_at=1, updated_at=1, root_conversation_id="b" * 32, **fields
    )
    scope = execution_scope(conversation)
    row = {**suspended_draft, "scope": scope}
    payload = {"messages": [], "inflight": None, "suspended": [row]}
    assert scope.get("sub_agent_name") or scope.get("requested_host_id")
    assert published_updater._queue_is_idle(json.dumps(payload))
    for invalid in (
        {"dispatching": True},
        {"sub_agent_name": " "},
        {"host_id": "a", "requested_host_id": "b"},
    ):
        row["scope"] = {**scope, **invalid}
        assert not published_updater._queue_is_idle(json.dumps(payload))


@pytest.mark.parametrize(
    "active",
    [
        {"messages": [{"author": "disabled", "error": "Review this message."}]},
        {"inflight": "a" * 32},
        {"followups": {"a" * 32: {"state": "unknown", "request": {"content": []}}}},
        {"pending_receipt_change": {"id": "a" * 32}},
        {"claude_questions": {"question": {"event": {}, "resolved": "a" * 64, "receipt": {}}}},
        {"request": {}},
        {"selected_turn": "turn"},
        {"control_turn": "compact:turn"},
        {"unknown": False},
    ],
)
def test_suspension_never_masks_work(published_updater, suspended_draft, active):
    row = {"messages": [], "inflight": None, "suspended": [suspended_draft], **active}
    assert not published_updater._queue_is_idle(json.dumps(row))


@pytest.mark.asyncio
async def test_durable_suspended_draft_survives_idle_checks_and_recovery(
    downstream, suspended_draft, monkeypatch, tmp_path
):
    from triune.server.message_queue import QueuedStartupInputs
    from triune.stores.conversation_store.sqlalchemy_store import SqlAlchemyConversationStore

    updater, _ = downstream
    state = tmp_path / "durable"
    state.mkdir()
    monkeypatch.setattr(updater, "STATE", state)
    conversations = SqlAlchemyConversationStore(f"sqlite:///{state}/chat.db")
    sid = conversations.create_conversation().id
    conversations.set_session_live_status(sid, "idle")
    conversations.set_pending_elicitation_count(sid, 0)
    startup = QueuedStartupInputs(conversations, None)
    queue = startup.message_queue
    try:
        queue.store.mutate(
            sid, "seed_draft", lambda row, _: row.update(suspended=[suspended_draft])
        )
        await queue.status(None, sid, "running", "turn")
        assert not updater.idle()
        await queue.status(None, sid, "idle", "turn")
        before = queue.store.read(sid)
        assert updater.check()["can_install"]
        await queue.recover_all(None)
        assert queue.store.read(sid) == before
        assert before["suspended"] == [suspended_draft]
        assert not conversations.list_pending_inputs(sid)
        await queue.status(None, sid, "running", "next")
        await queue.status(None, sid, "failed", "next")
        assert updater.idle()
        queue.store.mutate(sid, "delete_draft", lambda row, _: row["suspended"].clear())
        assert updater.idle()
    finally:
        await startup.shutdown()


def test_queue_rechecked_after_review_before_staging(downstream, admission_fd, monkeypatch):
    updater, _ = downstream
    settled = {
        "messages": [],
        "suspended": [],
        "inflight": None,
        "followups": {},
        "turn": "previous",
        "selected_turn": None,
        "ready": True,
        "ended": True,
        "recalls": {"message": [None, "receipt"]},
        "completed_receipt_change": "b" * 32,
        "claude_questions": {"question": {"event": {}, "resolved": "a" * 64}},
    }
    with sqlite3.connect(updater.STATE / "chat.db") as db:
        db.execute("INSERT INTO triune_message_queues VALUES (?)", (json.dumps(settled),))
        db.execute(
            """INSERT INTO triune_message_queues VALUES ('{"messages":[],"inflight":null}')"""
        )
    reviewed = updater.check()
    assert reviewed["can_install"]
    updater.write(
        updater.REQUEST,
        {"release": RELEASE, "fingerprint": reviewed["fingerprint"], "automatic": False},
    )
    with sqlite3.connect(updater.STATE / "chat.db") as db:
        db.execute(
            "INSERT INTO triune_message_queues VALUES (?)",
            (json.dumps({**settled, "followups": {"late": {"state": "waiting"}}}),),
        )
    assert not updater.check()["can_install"]
    monkeypatch.setattr(updater, "build_environment", lambda *_: pytest.fail("staging began"))
    with updater.manage.LOCK.open("rb") as lock, pytest.raises(ValueError, match="Active"):
        updater.apply(lock, admission_fd)
    assert not (updater.manage.INSTALL / "pending").exists()
    assert not (updater.manage.RELEASES / RELEASE).exists()


@pytest.mark.asyncio
async def test_request_handoff_excludes_work_until_unit_exits(downstream, monkeypatch):
    import asyncio

    from triune import release_admission
    from triune.server.message_queue import QueuedStartupInputs
    from triune.server.scheduled.dispatch_scheduler import PersistentTaskScheduler

    updater, _ = downstream
    monkeypatch.setattr(release_admission, "MANAGED", True)
    monkeypatch.setattr(release_admission, "INSTALL", updater.manage.INSTALL)
    state = updater.check()
    entered = asyncio.Event()
    finish = asyncio.Event()

    async def work(scope, receive, send):
        entered.set()
        await finish.wait()
        if send:
            await send({"type": "http.response.start", "status": 200})

    middleware = release_admission.ReleaseAdmissionMiddleware(work)
    scope = {"type": "http", "method": "POST", "path": "/v1/sessions/chat/events"}
    running = asyncio.create_task(middleware(scope, None, None))
    await asyncio.wait_for(entered.wait(), 2)
    with pytest.raises(BlockingIOError):
        updater.request_install(RELEASE, state["fingerprint"])
    assert updater.read(updater.REQUEST, None) is None
    finish.set()
    await running

    def start_mock_unit(*args, stdin):
        assert stdin == "start\n"
        with release_admission.admit_work() as admitted:
            assert not admitted  # requester owns the first fence
        process = subprocess.Popen(
            [
                sys.executable,
                "-c",
                "import sys,fcntl,os; fd=os.open(sys.argv[1], os.O_DIRECTORY); "
                "fcntl.flock(fd,fcntl.LOCK_EX); print('ready',flush=True); sys.stdin.read()",
                str(updater.manage.INSTALL),
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
        )
        processes.append(process)

    processes = []
    monkeypatch.setattr(updater, "command", start_mock_unit)
    try:
        result = await asyncio.to_thread(updater.request_install, RELEASE, state["fingerprint"])
        assert result["status"] == "installing"
        assert processes[0].stdout.readline().strip() == "ready"
        replies = []

        async def send(frame):
            replies.append(frame)

        for method, path, status in (
            ("GET", "/v1/info", 200),
            ("POST", "/v1/info", 503),
            ("HEAD", "/v1/info", 503),
            ("GET", "/v1/info/", 503),
            ("GET", "/v1/info/extra", 503),
            ("GET", "/v1/me", 503),
            ("GET", "/api/release-notice", 503),
            ("POST", "/v1/sessions/chat/events", 503),
        ):
            replies.clear()
            await middleware({"type": "http", "method": method, "path": path}, None, send)
            assert replies[0]["status"] == status, (method, path)
        await middleware({"type": "websocket", "path": "/v1/info"}, None, send)
        assert replies[-1] == {"type": "websocket.close", "code": 1013}
        await middleware({"type": "websocket", "path": "/v1/runners/runner/tunnel"}, None, send)
        assert replies[-1] == {"type": "websocket.close", "code": 1013}
        # These real background entry points would access their stores if admitted.
        await PersistentTaskScheduler.poll_once(None)
        assert await QueuedStartupInputs._recover_session(None, None, "chat", None) is False
        assert await QueuedStartupInputs._deliver(None, None, "chat", None) is None
        assert release_admission.start_admitted_task(work(None, None, None), "fire") is None
        with release_admission.admit_work() as admitted:
            assert not admitted
    finally:
        for process in processes:
            process.communicate(timeout=5)
    with release_admission.admit_work() as admitted:
        assert admitted


@pytest.mark.parametrize("healthy", [True, False])
def test_shell_holds_admission_through_health_or_rollback(tmp_path, healthy):
    """Run the tracked shell against fixture command recorders and pre-made symlinks."""
    local = Path(__file__).resolve().parents[2] / "deploy/local"
    app = tmp_path / "app"
    candidate = app / "releases" / RELEASE
    candidate.mkdir(parents=True)
    (app / "pending").symlink_to(candidate)
    (app / "current").symlink_to(app / "releases" / "previous")
    lock = tmp_path / "deployment.lock"
    lock.touch()
    proc = tmp_path / "proc"
    (proc / "self/ns").mkdir(parents=True)
    (proc / "self/ns/mnt").symlink_to("mnt:[1]")
    (proc / "self/mountinfo").write_text("1 0 1:1 / / rw - ext4 /dev/test rw\n")
    commands = tmp_path / "bin"
    commands.mkdir()
    log = tmp_path / "calls"
    stub = commands / "record"
    stub.write_text(
        f"#!{sys.executable}\n"
        "import os, sys, fcntl\nfrom pathlib import Path\n"
        f"app = Path({str(app)!r})\n"
        "fd = os.open(app, os.O_DIRECTORY)\n"
        "try:\n    fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)\n    state = 'open'\n"
        "except BlockingIOError:\n    state = 'draining'\n"
        "args = sys.argv[1:]\ncmd = Path(sys.argv[0]).name\n"
        "if cmd == 'systemctl': phase = args[0]\n"
        "elif cmd == 'sleep': sys.exit(0)\n"
        "elif 'apply' in args:\n"
        "    assert os.path.samestat(os.fstat(3), app.stat())\n"
        "    phase = 'apply'\n"
        f"    print({RELEASE!r}, 'a' * 64)\n"
        "elif 'sha256sum' in args: phase = 'digest'; print('a' * 64, 'release.json')\n"
        "elif 'verify' in args: phase = 'verify'; print('{}')\n"
        "elif 'capture' in args: phase = 'capture'\n"
        "elif 'mkdir' in args:\n"
        "    phase = 'reserve'\n"
        "    path = Path(args[-1])\n"
        "    assert path.is_relative_to(app / 'backups')\n"
        "    path.mkdir(exist_ok='-p' in args)\n"
        "elif 'resume' in args: phase = 'resume'\n"
        "elif 'activation-complete' in args: phase = 'receipt'\n"
        "elif 'rm' in args: phase = 'cleanup'\n"
        "elif 'deploy.local.retention_inventory' in args:\n"
        "    phase = 'retention'\n"
        f"    assert os.path.samestat(os.fstat(3), Path({str(lock)!r}).stat())\n"
        "    import json\n"
        "    assert json.load(sys.stdin) == {'build': [], 'snapshot': []}\n"
        "elif '/usr/bin/python3' in args:\n"
        "    body = sys.stdin.read()\n"
        "    if 'urlopen' in body: phase = 'health'\n"
        "    elif 'clear_activation_attempt(' in body: phase = 'rollback'\n"
        "    elif 'commit_activation(' in body: phase = 'commit'\n"
        "    else: phase = 'switch'\n"
        "else: raise AssertionError(args)\n"
        f"with open({str(log)!r}, 'a') as output: print(phase, state, file=output)\n"
        f"sys.exit(1 if phase == 'health' and not {healthy!r} else 0)\n"
    )
    stub.chmod(0o755)
    for command in ("runuser", "systemctl", "sleep"):
        (commands / command).symlink_to(stub)
    script = (local / "triune-stable-update").read_text()
    script = script.replace("export PATH=", f"export PATH={commands}:")
    script = script.replace("app=/home/agent/apps/triune", f"app={app}")
    script = script.replace("source=/home/agent/projects/triune", f"source={tmp_path}")
    script = script.replace("/home/agent", str(tmp_path / "home"))
    assert "/home/agent" not in script
    assert f"app={app}\n" in script and f"source={tmp_path}\n" in script
    script = script.replace("/run/lock/stable-updates.lock", str(lock))
    script = script.replace("/etc/triune-retention-prune", str(tmp_path / "retention-prune"))
    script = script.replace('proc = Path("/proc")', f"proc = Path({str(proc)!r})")
    result = subprocess.run(
        ["bash", "-c", script, "fixture", "--published"],
        capture_output=True,
        text=True,
        timeout=20,
    )
    assert (result.returncode == 0) == healthy, result.stderr
    phases = log.read_text().splitlines()
    for phase in ("apply", "capture", "reserve", "stop", "switch", "start", "health"):
        assert f"{phase} draining" in phases
    if healthy:
        assert phases.index("health draining") < phases.index("commit draining")
        assert phases.index("commit draining") < phases.index("resume open")
        assert "retention open" in phases
    else:
        assert "rollback draining" in phases
        assert "commit draining" not in phases
        assert "retention open" not in phases
    assert "resume open" in phases


def test_native_runner_wins_or_defers_before_harness_start(downstream, monkeypatch):
    import fcntl
    from concurrent.futures import ThreadPoolExecutor

    from triune import release_admission
    from triune.runner import _entry

    updater, _ = downstream
    monkeypatch.setattr(release_admission, "MANAGED", True)
    monkeypatch.setattr(release_admission, "INSTALL", updater.manage.INSTALL)
    monkeypatch.setattr("triune.process_logging.configure_process_logging", lambda *a, **kw: None)
    monkeypatch.setattr(_entry, "_install_crash_logging", lambda: None)
    monkeypatch.setattr(_entry, "_maybe_prewarm_ambient_detection", lambda: None)
    entered, finish = threading.Event(), threading.Event()

    async def harness():
        entered.set()
        assert finish.wait(5)

    monkeypatch.setattr(_entry, "_run_tunnel_from_env", harness)
    with ThreadPoolExecutor(max_workers=1) as pool:
        runner = pool.submit(_entry.main)
        try:
            assert entered.wait(5)
            with pytest.raises(BlockingIOError):
                updater.request_install(RELEASE, "a" * 64)
        finally:
            finish.set()
        runner.result(timeout=5)

    fd = os.open(updater.manage.INSTALL, os.O_DIRECTORY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        entered.clear()
        with pytest.raises(SystemExit, match="activation"):
            _entry.main()
        assert not entered.is_set()
    finally:
        os.close(fd)


@pytest.mark.asyncio
async def test_queue_worker_already_reading_holds_request_fence(downstream, monkeypatch):
    import asyncio
    from types import SimpleNamespace

    from triune import release_admission
    from triune.server.message_queue import DurableMessageQueue

    updater, _ = downstream
    monkeypatch.setattr(release_admission, "MANAGED", True)
    monkeypatch.setattr(release_admission, "INSTALL", updater.manage.INSTALL)
    reading, finish = threading.Event(), threading.Event()

    def read(session_id):
        reading.set()
        assert finish.wait(5)
        return {"messages": []}

    async def retire(app, session_id):
        return None

    worker = SimpleNamespace(
        _closing=False, store=SimpleNamespace(read=read), retire_if_empty=retire
    )
    recovery = asyncio.create_task(DurableMessageQueue.recover(worker, None, "chat"))
    try:
        assert await asyncio.to_thread(reading.wait, 5)
        with pytest.raises(BlockingIOError):
            updater.request_install(RELEASE, "a" * 64)
    finally:
        finish.set()
        await recovery


def test_failed_control_request_reopens_runtime(downstream, monkeypatch):
    from triune import release_admission

    updater, _ = downstream
    monkeypatch.setattr(release_admission, "MANAGED", True)
    monkeypatch.setattr(release_admission, "INSTALL", updater.manage.INSTALL)
    ready = updater.check()

    def unavailable(*args, stdin):
        raise OSError("fixture unit unavailable")

    monkeypatch.setattr(updater, "command", unavailable)
    with pytest.raises(OSError, match="unavailable"):
        updater.request_install(RELEASE, ready["fingerprint"])
    with release_admission.admit_work() as admitted:
        assert admitted
