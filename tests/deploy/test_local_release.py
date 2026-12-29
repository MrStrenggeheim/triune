# Modified for Triune: preserve verified deployment and rollback.
"""Custom release validation and deployment failure recovery."""

from __future__ import annotations

import importlib.util
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import sysconfig
from pathlib import Path

import pytest

from deploy.local.deployment_retention import RECOVERY_SNAPSHOT
from deploy.local.manage import digest
from deploy.local.retention_inventory import _activation_references, _rollback_pair

_ROOT = Path(__file__).resolve().parents[2]


@pytest.fixture
def manager(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    spec = importlib.util.spec_from_file_location(
        "local_release", _ROOT / "deploy/local/manage.py"
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    monkeypatch.setattr(module, "INSTALL", tmp_path / "app")
    monkeypatch.setattr(module, "RELEASES", module.INSTALL / "releases")
    return module


@pytest.fixture
def release(manager):
    path = manager.RELEASES / "0.20.0-test"
    (path / "wheels").mkdir(parents=True)
    (path / "runtime.txt").write_text("starlette==1.10.0\n")
    artifacts = {}
    for package in ("triune", "triune_client", "triune_ui_sdk"):
        wheel = path / "wheels" / f"{package}-0.20.0-py3-none-any.whl"
        wheel.write_bytes(package.encode())
        artifacts[str(wheel.relative_to(path))] = manager.digest(wheel)
    manifest = {
        "release": path.name,
        "version": "0.20.0",
        "commit": "a" * 40,
        "verified": True,
        "artifacts": artifacts,
        "runtime_sha256": manager.digest(path / "runtime.txt"),
    }
    (path / "release.json").write_text(json.dumps(manifest))
    return path


def test_packaged_workspace_defaults(manager) -> None:
    from triune.server.feature_flags import resolve_feature_flags

    flags = resolve_feature_flags({}).frontend_dict()
    manager.verify_workspace_defaults({"features": flags, "agent_install": True})
    with pytest.raises(RuntimeError, match="agent_install"):
        manager.verify_workspace_defaults({"features": flags})
    flags["canvas"] = False
    with pytest.raises(RuntimeError, match="canvas"):
        manager.verify_workspace_defaults({"features": flags, "agent_install": True})


def test_release_rejects_a_changed_wheel(manager, release: Path) -> None:
    wheel = next((release / "wheels").iterdir())
    wheel.write_bytes(b"changed after verification")
    with pytest.raises(ValueError, match="artifact"):
        manager.read_release(release)


@pytest.fixture
def rehearsal(manager, release, tmp_path, monkeypatch):
    home = tmp_path / "operator with # in name"
    source = home / ".triune/chat.db"
    source.parent.mkdir(parents=True)
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setattr(manager, "LOCK", tmp_path / "stable.lock")
    manager.LOCK.touch()
    (release / "venv").symlink_to(sys.prefix)
    # The fixture has wheel stand-ins and uses the checkout's actual database code.
    monkeypatch.setattr(manager, "verify_preview_commit", lambda *_args: None)
    monkeypatch.setattr(sys, "argv", ["triune-custom", "rehearse", release.name])
    return source


def test_rehearse_disposes_of_snapshot_and_migrates_only_copy(manager, rehearsal, monkeypatch):
    from alembic import command

    from triune.db.utils import _build_alembic_config, _get_head_db_revision

    source = rehearsal
    uri = f"sqlite:///{source}"
    old_revision = "ad1b2c3d4e5f"
    monkeypatch.setenv("TRIUNE_DB_URL", uri)
    command.upgrade(_build_alembic_config(uri), old_revision)
    head = _get_head_db_revision(uri)
    assert old_revision != head
    snapshots = []
    checked = manager.check_chat_database

    def inspect_snapshot(path):
        checked(path)
        assert path != source
        with sqlite3.connect(path) as db:
            assert db.execute("SELECT value FROM rehearsal_marker").fetchone() == ("wal",)
            revision = db.execute("SELECT version_num FROM alembic_version").fetchone()
            assert revision == (head if snapshots else old_revision,)
        snapshots.append(path)

    monkeypatch.setattr(manager, "check_chat_database", inspect_snapshot)
    with sqlite3.connect(source) as operator:
        operator.execute("PRAGMA journal_mode=WAL")
        operator.execute("CREATE TABLE rehearsal_marker(value)")
        operator.execute("INSERT INTO rehearsal_marker VALUES ('wal')")
        operator.commit()
        manager.main()
        assert operator.execute("SELECT version_num FROM alembic_version").fetchone() == (
            old_revision,
        )
    assert len(snapshots) == 2 and snapshots[0] == snapshots[1]
    assert not snapshots[0].parent.exists()
    assert not (manager.INSTALL / "pending").exists()


@pytest.mark.parametrize("kind", ["missing", "corrupt", "unrelated", "unverified"])
def test_rehearse_requires_verified_release_and_initialized_database(manager, rehearsal, kind):
    if kind == "unverified":
        release = manager.RELEASES / sys.argv[-1]
        next((release / "wheels").iterdir()).write_bytes(b"tampered")
        message = "artifact has changed"
    elif kind == "corrupt":
        rehearsal.write_bytes(b"not sqlite")
        message = "back up"
    elif kind == "unrelated":
        with sqlite3.connect(rehearsal) as db:
            db.execute("CREATE TABLE unrelated(id)")
        message = "invalid initialized chat database"
    else:
        message = "database is missing"
    with pytest.raises(ValueError, match=message):
        manager.main()
    assert rehearsal.exists() == (kind in ("corrupt", "unrelated"))


@pytest.mark.parametrize("name", ["../outside", "/tmp/outside"])
def test_stage_rejects_paths_before_reading_release(manager, name: str) -> None:
    with pytest.raises(ValueError, match="release name"):
        manager.stage(name)
    assert not manager.INSTALL.exists()


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-89b7120e21a26b"
)
def test_release_rejects_an_empty_artifact_inventory(manager, release: Path) -> None:
    manifest_path = release / "release.json"
    manifest = json.loads(manifest_path.read_text())
    manifest["artifacts"] = {}
    manifest_path.write_text(json.dumps(manifest))
    with pytest.raises(ValueError):
        manager.read_release(release)


def test_release_rejects_wheels_outside_its_directory(manager, release: Path) -> None:
    wheels = release / "wheels"
    outside = manager.INSTALL / "outside-wheels"
    wheels.rename(outside)
    wheels.symlink_to(outside, target_is_directory=True)
    with pytest.raises(ValueError):
        manager.read_release(release)


def test_build_refuses_dirty_source_before_creating_a_release(
    manager, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls = []

    def run(*command: str, **_kwargs) -> str:
        calls.append(command)
        assert command == ("git", "status", "--porcelain")
        return " M changed.py"

    monkeypatch.setattr(manager, "run", run)
    with pytest.raises(ValueError, match="commit all source changes"):
        manager.build()
    assert len(calls) == 1
    assert not manager.RELEASES.exists()


def test_packaged_gzip_checks_the_candidate_module(manager, tmp_path, monkeypatch, capfd):
    subprocess.run([sys.executable, "-m", "venv", "--without-pip", tmp_path / "venv"], check=True)
    site = Path(sysconfig.get_path("purelib", vars={"base": str(tmp_path / "venv")}))
    # Supply the installed runtime dependencies without fetching a wheel.
    (site / "dependencies.pth").write_text(sysconfig.get_path("purelib") + "\n")
    package = site
    for name in ("triune", "server", "routes"):
        package = package / name
        package.mkdir()
        (package / "__init__.py").touch()
    source = _ROOT / "triune/server/routes/_gzip_route.py"
    candidate = package / source.name
    shutil.copyfile(source, candidate)
    monkeypatch.setenv("PYTHONPATH", str(_ROOT))
    manager.check_packaged_gzip(tmp_path)

    candidate.unlink()
    candidate.symlink_to(source)
    with pytest.raises(subprocess.CalledProcessError):
        manager.check_packaged_gzip(tmp_path)
    assert "gzip route loaded from outside the release environment" in capfd.readouterr().err


def _executable(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    path.chmod(0o755)


@pytest.mark.parametrize("role", ["api", "host"])
def test_preview_uses_only_worktree_runtime_and_isolated_state(tmp_path: Path, role: str):
    runtime = tmp_path / "preview"
    home = runtime / "home"
    home.mkdir(parents=True)
    (runtime / "workspace").mkdir()
    tree = tmp_path / "tree"
    _executable(
        tree / ".venv/bin/python",
        "#!/bin/sh\nset -eu\n"
        'test "$TRIUNE_DATA_DIR" = "$HOME/.triune"\n'
        'test "$TRIUNE_CONFIG_HOME" = "$TRIUNE_DATA_DIR"\n'
        'test -z "${TRIUNE_DATABASE_URI-}${DATABASE_URL-}${TRIUNE_CONFIG-}"\n'
        'echo "$3"\n',
    )
    (runtime / "current").symlink_to(tree)
    script = (_ROOT / "deploy/local/worktree-preview/run").read_text()
    script = script.replace("/home/agent/apps/triune-preview", str(runtime))
    assert "/home/agent" not in script
    command = ["bash", "-c", script, "preview", role]
    env = {
        "HOME": str(home),
        "TRIUNE_DATABASE_URI": "outside",
        "DATABASE_URL": "outside",
        "TRIUNE_CONFIG": "outside",
        "PREVIEW_ORIGIN": "https://preview.example",
    }
    expected = "server" if role == "api" else "host"
    assert subprocess.check_output(command, env=env, text=True).strip() == expected
    outside = tmp_path / "outside"
    outside.mkdir()
    (home / ".triune").symlink_to(outside)
    for location in (outside, home):
        result = subprocess.run(
            command, env=dict(env, HOME=str(location)), text=True, capture_output=True
        )
        assert result.returncode == 1
        assert "isolated preview HOME" in result.stderr


@pytest.mark.parametrize("public_url", ["", "https://studio.example.com/triune"])
def test_status_reports_triune_host_health_and_public_url(tmp_path: Path, public_url: str) -> None:
    fake_bin = tmp_path / "bin"
    _executable(fake_bin / "id", "#!/bin/sh\necho 1000\n")
    for command in ("grep", "sed"):
        (fake_bin / command).symlink_to(Path("/usr/bin") / command)
    _executable(
        fake_bin / "systemctl",
        '#!/bin/sh\n[ "$*" = "--no-pager --lines=0 status triune-server triune-host" ]'
        ' && echo "Active: active"\n',
    )
    _executable(
        fake_bin / "sudo",
        '#!/bin/sh\n[ "$*" = "-iu agent triune host status" ] && echo "Host: fixture online"\n',
    )
    _executable(
        fake_bin / "curl",
        '#!/bin/sh\n[ "$*" = "-sf -m3 -o /dev/null http://127.0.0.1:6767/health" ]\n',
    )
    result = subprocess.run(
        ["/bin/sh", str(_ROOT / "deploy/local/triune-ctl"), "status"],
        cwd=tmp_path,
        env={"PATH": str(fake_bin), "TRIUNE_PUBLIC_URL": public_url},
        capture_output=True,
        text=True,
        check=True,
    )
    assert result.stdout.splitlines() == [
        "Active: active",
        "Host: fixture online",
        "health: ok",
        *([f"url:    {public_url}"] if public_url else []),
    ]


def test_upgrade_requests_the_guarded_custom_deployment(tmp_path: Path) -> None:
    fake_bin = tmp_path / "bin"
    calls = tmp_path / "calls"
    _executable(fake_bin / "id", "#!/bin/sh\nprintf '0\\n'\n")
    _executable(fake_bin / "systemctl", '#!/bin/sh\nprintf "%s\\n" "$*" >> "$COMMAND_LOG"\n')
    for command in ("sudo", "uv"):
        _executable(fake_bin / command, "#!/bin/sh\nexit 99\n")
    result = subprocess.run(
        ["/bin/sh", str(_ROOT / "deploy/local/triune-ctl"), "upgrade"],
        env={**os.environ, "PATH": f"{fake_bin}:{os.environ['PATH']}", "COMMAND_LOG": str(calls)},
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    assert calls.read_text().splitlines() == ["start triune-stable-update.service"]


@pytest.fixture
def deployment(tmp_path: Path):
    home = tmp_path / "home"
    app = home / "apps/triune"
    source = tmp_path / "source"
    source.mkdir()
    (source / "deploy").symlink_to(_ROOT / "deploy")
    fake_bin = tmp_path / "bin"
    state = home / ".triune"
    state.mkdir(parents=True)
    copied = tmp_path / "copied-state"
    copied.mkdir()
    (copied / "config.yaml").write_text("workspace: /fixture/workspace\n")
    (copied / "auth_tokens.json").write_text('{"fixture": "disposable-token"}\n')
    for path in copied.iterdir():
        shutil.copy2(path, state / path.name)
    (home / ".local/bin").mkdir(parents=True)
    previous = app / "releases/previous"
    candidate = app / "releases/candidate"
    previous.mkdir(parents=True)
    candidate.mkdir()
    (app / "current").symlink_to(previous)
    (app / "pending").symlink_to(candidate)
    database = state / "chat.db"
    with sqlite3.connect(database) as connection:
        connection.execute("CREATE TABLE state (value TEXT)")
        connection.execute("INSERT INTO state VALUES ('original')")
        connection.execute("CREATE TABLE conversations (workspace_id INTEGER, id BLOB)")
        connection.execute(
            "CREATE TABLE conversation_items (workspace_id INTEGER, conversation_id BLOB, "
            "id BLOB, created_at INTEGER, type INTEGER, data TEXT)"
        )
    log = tmp_path / "commands.log"
    running = tmp_path / "running"
    running.write_text("running")
    env = dict(os.environ, HOME=str(home), COMMAND_LOG=str(log), RUNNING=str(running))
    env["TEST_DATABASE"] = str(database)
    env["FAILED_START"] = str(tmp_path / "failed-start")
    env["RETENTION_PYTHON"] = sys.executable
    env["RETENTION_SOURCE"] = str(_ROOT)
    proc = tmp_path / "proc"
    (proc / "self/ns").mkdir(parents=True)
    (proc / "self/ns/mnt").symlink_to("mnt:[1]")
    (proc / "self/mountinfo").write_text("1 0 1:1 / / rw - ext4 /dev/test rw\n")
    fake_bin.mkdir()
    _executable(
        fake_bin / "runuser",
        "#!/bin/bash\n"
        "shift 3\n"
        'if [[ "$*" == *"/usr/bin/python3 - "* || "$*" == *"/usr/bin/python3 -I - "* ]]; then\n'
        "    payload=$(cat)\n"
        '    if [[ "$payload" == *"original.backup"* ]]; then\n'
        '        echo backup >> "$COMMAND_LOG"\n'
        '        if [[ "$MODE" == backup-fail ]]; then\n'
        '            mkdir -p "${@: -3:1}"\n'
        '            : > "${@: -3:1}/chat.db"\n'
        "            exit 1\n"
        "        fi\n"
        '    elif [[ "$payload" == *"expected = json.loads"* ]]; then\n'
        '        echo health-check >> "$COMMAND_LOG"\n'
        '        [[ "$MODE" =~ ^(success|busy|resume-fail|receipt-fail|commit-fail|'
        "published.*)$ ]]\n"
        "        exit $?\n"
        '    elif [[ "$payload" == *"commit_activation("* ]]; then\n'
        '        echo commit >> "$COMMAND_LOG"\n'
        '        [[ "$MODE" != commit-fail ]] || exit 1\n'
        '    elif [[ "$payload" == *"read_activation_attempt("* ]]; then\n'
        '        echo attempt >> "$COMMAND_LOG"\n'
        "    else\n"
        '        echo restore >> "$COMMAND_LOG"\n'
        '        [[ $(cat "$RUNNING") == stopped ]] || exit 9\n'
        "    fi\n"
        '    printf "%s\\n" "$payload" | "$@"\n'
        "else\n"
        '    exec "$@"\n'
        "fi\n",
    )
    _executable(
        fake_bin / "systemctl",
        "#!/bin/bash\n"
        'echo "systemctl $*" >> "$COMMAND_LOG"\n'
        'case "$1" in\n'
        "is-active) exit 0 ;;\n"
        'stop) echo stopped > "$RUNNING"; [[ "$MODE" != partial-stop ]] ;;\n'
        "start)\n"
        '    echo running > "$RUNNING"\n'
        '    if [[ "$MODE" == *start-fail && ! -f "$FAILED_START" ]]; then\n'
        '        touch "$FAILED_START"\n'
        '        state=$(dirname "$TEST_DATABASE")\n'
        '        printf "workspace: /fixture/failed\n" > "$state/config.yaml"\n'
        '        printf "{}\n" > "$(dirname "$TEST_DATABASE")/auth_tokens.json"\n'
        "        /usr/bin/python3 - <<'PY'\n"
        "import os, sqlite3\n"
        "with sqlite3.connect(os.environ['TEST_DATABASE']) as c:\n"
        "    c.execute(\"UPDATE state SET value = 'candidate'\")\n"
        "PY\n"
        "        exit 1\n"
        "    fi ;;\n"
        "esac\n",
    )
    for runtime in (previous, candidate):
        _executable(
            runtime / "venv/bin/python",
            "#!/bin/bash\n"
            'echo "sessions $2" >> "$COMMAND_LOG"\n'
            'if [[ "$2" == capture ]]; then\n'
            '    [[ "$MODE" != capture-fail ]] || exit 1\n'
            '    PYTHONPATH="$RETENTION_SOURCE" exec "$RETENTION_PYTHON" - "$3" "$5" <<\'PY\'\n'
            "import sys\n"
            "from pathlib import Path\n"
            "from deploy.local import session_restart\n"
            "session_restart.request = lambda *a, **k: {\n"
            "    'data': [{'id': 'busy', 'status': 'running'}], 'has_more': False,\n"
            "}\n"
            "session_restart.capture(Path(sys.argv[1]), sys.argv[2])\n"
            "PY\n"
            'elif [[ "$2" == resume ]]; then\n'
            '    PYTHONPATH="$RETENTION_SOURCE" exec "$RETENTION_PYTHON" - "$3" "$5" <<\'PY\'\n'
            "import os, sys\n"
            "from pathlib import Path\n"
            "from deploy.local import session_restart\n"
            "resume_fails = os.environ['MODE'].endswith('resume-fail')\n"
            "failure = 'Host unavailable' if resume_fails else None\n"
            "session_restart._resume = lambda entry: failure\n"
            "sys.exit(0 if session_restart.resume(Path(sys.argv[1]), sys.argv[2]) else 75)\n"
            "PY\n"
            "fi\n",
        )
    _executable(
        source / ".venv/bin/python",
        "#!/bin/bash\n"
        'if [[ "$1" == -m && "$2" == deploy.local.retention_inventory ]]; then\n'
        '    echo retention >> "$COMMAND_LOG"\n'
        '    if flock --nonblock "${LOCK_PATH}" true; then exit 99; fi\n'
        '    PYTHONPATH="$RETENTION_SOURCE" exec "$RETENTION_PYTHON" "$@"\n'
        "fi\n"
        'if [[ "$2" == apply && "$MODE" == published* ]]; then\n'
        '    if flock --nonblock "${LOCK_PATH}" true; then exit 99; fi\n'
        '    digest=$(sha256sum "$(readlink -f "$TEST_INSTALL/pending")/release.json")\n'
        '    echo "1.0-aaaaaaaaaaaa ${digest%% *}"\n'
        "    exit 0\n"
        "fi\n"
        'echo "manager $2" >> "$COMMAND_LOG"\n'
        'if [[ "$2" == verify ]]; then echo "{\\"origin\\":\\"$MODE\\"}"; fi\n'
        '[[ "$2" != activation-complete || "$MODE" != receipt-fail ]]\n',
    )
    original = (_ROOT / "deploy/local/triune-stable-update").read_text()
    script = tmp_path / "deploy"
    lock = tmp_path / "stable.lock"
    lock.touch()
    env["LOCK_PATH"] = str(lock)
    env["TEST_INSTALL"] = str(app)
    original = original.replace("/run/lock/stable-updates.lock", str(lock))
    original = original.replace("/home/agent/apps/triune", str(app))
    original = original.replace("source=/home/agent/projects/triune", f"source={source}")
    original = original.replace("/home/agent", str(home))
    original = original.replace('proc = Path("/proc")', f"proc = Path({str(proc)!r})")
    original = original.replace("reserve = 15 * 1024**3", "reserve = 0")
    original = original.replace(
        "/etc/triune-retention-prune", str(tmp_path / "retention-prune")
    ).replace("status.st_uid != 0", "status.st_uid != os.getuid()")
    assert "/home/agent" not in original
    assert f"app={app}\n" in original and f"source={source}\n" in original
    lines = original.splitlines()
    lines = [
        f"export PATH={fake_bin}:/usr/bin:/bin" if line.startswith("export PATH=") else line
        for line in lines
    ]
    _executable(script, "\n".join(lines) + "\n")
    return app, database, log, env, script


RETENTION_REFERENCES = (
    "exe",
    "cwd",
    "root",
    "file",
    "mapping",
    "argv",
    "env",
    "relative",
    "alias",
    "relative-up",
)
OLDER_SNAPSHOT = "20260101T000000Z"


def _retention_install(deployment, *, published=False):
    app, database, _, _, script = deployment
    releases = app / "releases"
    if published:
        candidate = "1.0-aaaaaaaaaaaa"
        (releases / "candidate").rename(releases / candidate)
        (app / "pending").unlink()
        (app / "pending").symlink_to(releases / candidate)
    else:
        candidate = "candidate"
    for rank, release in enumerate(
        (
            candidate,
            "previous",
            "third",
            "old",
            "owner-pin",
            *RETENTION_REFERENCES,
        )
    ):
        path = releases / release
        (path / "wheels").mkdir(parents=True)
        (path / "runtime.txt").touch()
        artifacts = {}
        for package in ("triune", "triune_client", "triune_ui_sdk"):
            wheel = path / "wheels" / f"{package}-1.0-py3-none-any.whl"
            wheel.write_text(package)
            artifacts[str(wheel.relative_to(path))] = digest(wheel)
        manifest = path / "release.json"
        manifest.write_text(
            json.dumps(
                {
                    "release": release,
                    "verified": True,
                    "artifacts": artifacts,
                    "runtime_sha256": digest(path / "runtime.txt"),
                }
            )
        )
        os.utime(manifest, (1_760_000_000 - rank, 1_760_000_000 - rank))
    for name in (OLDER_SNAPSHOT, RECOVERY_SNAPSHOT, "20261120T000000Z", "20990101T000000Z"):
        snapshot = app / "backups" / name
        snapshot.mkdir(parents=True)
        shutil.copyfile(database, snapshot / "chat.db")
        (snapshot / "complete").touch()
    (app / "retention-pins.json").write_text(
        json.dumps(
            {"pinned_snapshots": [], "acceptance_snapshots": [], "pinned_builds": ["owner-pin"]}
        )
    )
    # Only the active release can be published, so an open decision keeps no other build.
    decisions = app / "publication-decisions"
    decisions.mkdir()
    (decisions / "old.json").write_text(json.dumps({"release": "old", "decision": "approved"}))
    task = script.parent / "proc/100/task/100"
    (task / "fd").mkdir(parents=True)
    (task / "ns").mkdir()
    (task / "ns/mnt").symlink_to("mnt:[1]")
    (task / "stat").write_text("100 (fixture task) S " + "0 " * 20)
    for name in ("exe", "cwd", "root"):
        (task / name).symlink_to(releases / name)
    (task / "fd/1").symlink_to(f"{releases}/file/chat.db (deleted)")
    (task / "maps").write_text(f"001-002 r-xp 000000 01:01 1 {releases}/mapping/library.so\n")
    (task / "cmdline").write_bytes(
        os.fsencode(f"{releases}/argv/bin/python\0../relative/worker.py\0")
    )
    (task / "environ").write_bytes(os.fsencode(f"PYTHONPATH=/example:{releases}/env/lib\0"))
    alias = script.parent / "release-script-alias"
    alias.symlink_to(releases / "alias/runtime.txt")
    relative_up = script.parent / "release-directory-alias"
    (releases / "relative-up/subdir").mkdir()
    relative_up.symlink_to(releases / "relative-up/subdir")
    other = script.parent / "proc/101/task/101"
    (other / "fd").mkdir(parents=True)
    (other / "ns").mkdir()
    (other / "ns/mnt").symlink_to("mnt:[1]")
    (other / "stat").write_text("101 (alias task) S " + "0 " * 20)
    (other / "exe").symlink_to("/usr/bin/python3")
    (other / "cwd").symlink_to(script.parent)
    (other / "root").symlink_to("/")
    (other / "maps").touch()
    (other / "cmdline").write_bytes(
        os.fsencode(f"./{alias.name}\0./{relative_up.name}/../runtime.txt\0")
    )
    (other / "environ").touch()
    return candidate, task


def _retention_preview(output):
    return [
        json.loads(line.removeprefix("Retention preview "))
        for line in output.splitlines()
        if line.startswith("Retention preview {")
    ]


def _seed_prior_rollback(app: Path, previous: str) -> dict[str, str]:
    (app / "previous").symlink_to(f"releases/{previous}")
    pair = {"current": "previous", "previous": previous, "snapshot": OLDER_SNAPSHOT}
    journal = json.dumps(
        {
            "version": 1,
            "candidate": "previous",
            "sessions": [{"id": "old-capture", "restored": True}],
            "retention_rollback": pair,
        }
    )
    (app / "session-restart.json").write_text(journal)
    (app / "backups" / OLDER_SNAPSHOT / "session-restart.json").write_text(journal)
    assert _rollback_pair(app) == ("previous", previous, OLDER_SNAPSHOT)
    return pair


@pytest.mark.parametrize("published", [False, True])
def test_authorized_activation_prunes_only_disposable_candidates(deployment, published):
    app, _, _, env, script = deployment
    _, _ = _retention_install(deployment, published=published)
    (script.parent / "retention-prune").write_text("triune-retention-prune-v1\n")
    releases = app / "releases"
    backups = app / "backups"
    pinned = releases / "owner-pin/release.json"
    snapshot = backups / RECOVERY_SNAPSHOT / "chat.db"
    before = (pinned.read_bytes(), snapshot.read_bytes())
    old_db = backups / OLDER_SNAPSHOT / "chat.db"
    old_size = old_db.stat().st_size
    command = [str(script), "--published"] if published else [str(script)]
    result = subprocess.run(
        command,
        env=dict(env, MODE="published" if published else "success"),
        text=True,
        capture_output=True,
        check=True,
    )
    phases = [
        json.loads(line.removeprefix("Retention census "))["sequence"]
        for line in result.stdout.splitlines()
        if line.startswith("Retention census {")
    ]
    assert phases == [1, 2, 3], (result.stdout, result.stderr)
    removed = {
        (row["kind"], row["id"])
        for line in result.stdout.splitlines()
        if line.startswith("Retention result {")
        for row in [json.loads(line.removeprefix("Retention result "))]
        if row["action"] == "removed"
    }
    assert removed == {("build", "old"), ("build", "third"), ("snapshot", OLDER_SNAPSHOT)}
    assert old_size > 0 and not old_db.exists()
    assert not (releases / "old").exists()
    assert (releases / "previous").is_dir()
    assert all((releases / name).is_dir() for name in RETENTION_REFERENCES)
    assert (pinned.read_bytes(), snapshot.read_bytes()) == before
    assert not (app / ".retention-quarantine").exists()


def test_backup_reserve_includes_wal_before_session_capture(deployment):
    app, database, log, env, script = deployment
    database.with_name("chat.db-wal").write_bytes(b"wal")
    free = 15 * 1024**3 + database.stat().st_size
    script.write_text(
        script.read_text()
        .replace("reserve = 0", "reserve = 15 * 1024**3")
        .replace("if free - estimate", f"if {free} - estimate")
    )
    result = subprocess.run(
        [script], env=dict(env, MODE="success"), text=True, capture_output=True
    )
    assert result.returncode != 0
    assert "breach 15 GiB reserve" in result.stderr
    assert "sessions capture" not in log.read_text()
    assert "systemctl stop" not in log.read_text()
    assert not (app / "backups").exists()


@pytest.mark.parametrize("option", ["--retention-only", "--retention-preview"])
def test_standalone_retention_does_not_activate(deployment, option):
    app, _, log, env, script = deployment
    _retention_install(deployment)
    env = dict(env, MODE="success")
    subprocess.run([script], env=env, check=True)
    (app / "pending").symlink_to(app / "releases/third")
    before = log.read_text()
    other = script.parent / "proc/101/task/101"
    (other / "ns/mnt").unlink()
    (other / "ns/mnt").symlink_to("mnt:[2]")
    (other / "mountinfo").write_text(
        "1 0 1:1 / / rw - ext4 /dev/test rw\n2 1 0:7 / /proc rw - proc proc rw,hidepid=2\n"
    )
    if option == "--retention-preview":
        (script.parent / "retention-prune").write_text("triune-retention-prune-v1\n")
    result = subprocess.run([script, option], env=env, capture_output=True, text=True, check=True)
    rows = _retention_preview(result.stdout)
    assert rows[0] == {"blockers": []}
    assert any(row.get("id") == "alias" and "active process" in row["reasons"] for row in rows)
    assert "Retention result" not in result.stdout
    assert log.read_text() == before + "retention\n"
    assert (app / "pending").resolve().name == "third"
    assert (app / "releases/old").is_dir()
    if option == "--retention-only":
        (script.parent / "retention-prune").write_text("triune-retention-prune-v1\n")
        run = subprocess.run([script, option], env=env, capture_output=True, text=True, check=True)
        assert run.stdout.count("Retention census {") == 3
        assert not (app / "releases/old").exists()
        assert (app / "pending").resolve().name == "third"
        assert (app / "pending").is_dir()
        assert (app / "releases/alias").is_dir()


def test_foreign_container_mount_alias_blocks_retention(deployment):
    app, _, _, env, script = deployment
    _, task = _retention_install(deployment)
    (task / "ns/mnt").unlink()
    (task / "ns/mnt").symlink_to("mnt:[2]")
    (task / "mountinfo").write_text(
        "1 0 0:8 / / rw - overlay overlay rw\n"
        f"2 1 1:1 {app}/backups /data rw - ext4 /dev/test rw\n"
    )
    result = subprocess.run([script, "--retention-only"], env=env, capture_output=True, text=True)
    assert result.returncode != 0
    assert "mount alias obscures" in result.stderr


def test_invalid_opt_in_keeps_candidates(deployment):
    app, _, _, env, script = deployment
    _retention_install(deployment)
    marker = script.parent / "retention-prune"
    marker.write_text("triune-retention-prune-v1\n")
    marker.chmod(0o666)
    result = subprocess.run(
        [str(script)], env=dict(env, MODE="success"), text=True, capture_output=True, check=True
    )
    assert "invalid root retention authorization" in result.stderr
    assert _retention_preview(result.stdout) == []
    assert (app / "releases/old").is_dir()


def test_privileged_census_detects_open_path_under_quarantine(deployment):
    app, _, _, env, script = deployment
    _, task = _retention_install(deployment)
    (script.parent / "retention-prune").write_text("triune-retention-prune-v1\n")
    fd = task / "fd/88"
    quarantined = app / ".retention-quarantine/build/old/runtime.txt"
    script.write_text(
        script.read_text().replace(
            "    report = census()",
            f"    if sequence == 3:\n        Path({str(fd)!r}).symlink_to({str(quarantined)!r})\n"
            "    report = census()",
        )
    )
    result = subprocess.run(
        [str(script)], env=dict(env, MODE="success"), text=True, capture_output=True, check=True
    )
    assert "new active process references appeared after preview" in result.stderr
    assert result.stdout.count('"action": "restored"') == 3
    assert '"action": "removed"' not in result.stdout
    assert (app / "releases/old/runtime.txt").is_file()
    assert (app / "backups" / OLDER_SNAPSHOT / "chat.db").is_file()
    assert not (app / ".retention-quarantine").exists()


@pytest.mark.parametrize("sequence", [2, 3])
def test_refused_follow_up_census_keeps_all_candidates(deployment, sequence):
    app, _, log, env, script = deployment
    candidate, _ = _retention_install(deployment)
    (script.parent / "retention-prune").write_text("triune-retention-prune-v1\n")
    release = app / "releases/old/runtime.txt"
    snapshot = app / "backups" / OLDER_SNAPSHOT / "chat.db"
    before_bytes = (release.read_bytes(), snapshot.read_bytes())
    reason = "new process references appeared during the scan"
    script.write_text(
        script.read_text().replace(
            "    report = census()",
            f"    if sequence == {sequence}:\n        raise ValueError({reason!r})\n"
            "    report = census()",
            1,
        )
    )

    outcome = subprocess.run(
        [str(script)], env=dict(env, MODE="success"), text=True, capture_output=True, check=True
    )

    assert [
        row for row in outcome.stderr.splitlines() if row.startswith("Retention preview blocked:")
    ] == [f"Retention preview blocked: {reason}"]
    assert "Retention preview or pruning incomplete." in outcome.stderr
    successful = [
        json.loads(line.removeprefix("Retention census "))["sequence"]
        for line in outcome.stdout.splitlines()
        if line.startswith("Retention census {")
    ]
    assert successful == list(range(1, sequence))
    assert "Retention census requested" not in outcome.stdout
    results = [
        json.loads(line.removeprefix("Retention result "))
        for line in outcome.stdout.splitlines()
        if line.startswith("Retention result {")
    ]
    if sequence == 2:
        assert results == []
    else:
        assert [row["action"] for row in results] == ["quarantined"] * 3 + ["restored"] * 3
        assert [(row["kind"], row["id"]) for row in results] == [
            ("snapshot", OLDER_SNAPSHOT),
            ("build", "old"),
            ("build", "third"),
            ("build", "third"),
            ("build", "old"),
            ("snapshot", OLDER_SNAPSHOT),
        ]
    assert (release.read_bytes(), snapshot.read_bytes()) == before_bytes
    assert not (app / ".retention-quarantine").exists()
    assert (app / "current").resolve().name == candidate
    assert not (app / "pending").exists()
    assert log.read_text().splitlines().count("retention") == 1


@pytest.mark.parametrize("published", [False, True])
def test_activation_previews_retention_under_shared_lock(deployment, published):
    app, _, log, env, script = deployment
    candidate, _ = _retention_install(deployment, published=published)
    command = [str(script), "--published"] if published else [str(script)]
    result = subprocess.run(
        command,
        env=dict(env, MODE="published" if published else "success"),
        text=True,
        capture_output=True,
        check=True,
    )
    preview = _retention_preview(result.stdout)
    assert preview[0] == {"blockers": []}, result.stderr
    rows = {(item["kind"], item["id"]): item for item in preview[1:]}
    pair = json.loads((app / "session-restart.json").read_text())["retention_rollback"]
    snapshot = pair["snapshot"]
    assert pair == {"current": candidate, "previous": "previous", "snapshot": snapshot}
    saved = app / "backups" / snapshot
    assert json.loads((saved / "session-restart.json").read_text())["retention_rollback"] == pair
    assert "rollback snapshot" in rows["snapshot", snapshot]["reasons"]
    assert rows["snapshot", "20990101T000000Z"]["reasons"] == ["future snapshot timestamp"]
    assert rows["snapshot", OLDER_SNAPSHOT]["action"] == "remove-candidate"
    assert rows["build", "old"]["action"] == "remove-candidate"
    assert rows["build", "owner-pin"]["reasons"] == ["pinned build"]
    assert all(
        rows["build", name]["reasons"] == ["active process"] for name in RETENTION_REFERENCES
    )
    events = log.read_text().splitlines()
    assert events.index("manager activation-complete") < events.index("retention")
    assert (app / "releases/old/release.json").is_file()
    assert (app / "backups" / OLDER_SNAPSHOT / "chat.db").is_file()


@pytest.mark.parametrize("published", [False, True])
def test_recovery_retry_uses_the_same_rollback_pair(deployment, published):
    app, _, log, env, script = deployment
    _retention_install(deployment, published=published)
    cmd = [str(script), "--published"] if published else [str(script)]
    mode = "published-resume-fail" if published else "resume-fail"
    first = subprocess.run(cmd, env=dict(env, MODE=mode), capture_output=True, text=True)
    assert first.returncode == 75
    assert _retention_preview(first.stdout) == []
    assert "retention" not in log.read_text().splitlines()
    before_retry = log.read_text().splitlines()
    pair = json.loads((app / "session-restart.json").read_text())["retention_rollback"]
    assert _rollback_pair(app) == (pair["current"], pair["previous"], pair["snapshot"])
    existing_snapshots = set((app / "backups").iterdir())
    retry = subprocess.run(
        [str(script)], env=dict(env, MODE="success"), capture_output=True, text=True, check=True
    )
    assert set((app / "backups").iterdir()) == existing_snapshots
    assert set(log.read_text().splitlines()).issuperset(
        {"retention", "manager activation-complete"}
    )
    assert any(
        row.get("id") == pair["snapshot"] and "rollback snapshot" in row["reasons"]
        for row in _retention_preview(retry.stdout)
    )
    commands = log.read_text().splitlines()
    assert commands.count("backup") == 1
    assert commands.count("commit") == 1
    assert not any(step.startswith("systemctl stop") for step in commands[len(before_retry) :])


def test_interrupted_pair_commit_rechecks_health_and_reuses_the_completed_backup(deployment):
    app, _, log, env, script = deployment
    _retention_install(deployment)
    candidate = app / "releases/candidate"
    stopped_before = set((app / "backups").iterdir())
    first = subprocess.run([str(script)], env=dict(env, MODE="commit-fail"), capture_output=True)
    assert first.returncode == 75, first.stderr
    assert (app / "current").readlink() == candidate
    assert (app / "pending").readlink() == candidate
    attempt = app / "activation-attempt.json"
    pair = json.loads(attempt.read_text())
    assert set((app / "backups").iterdir()) - stopped_before == {
        app / "backups" / pair["snapshot"]
    }
    before_retry = len(log.read_text().splitlines())

    blocked = subprocess.run([str(script)], env=dict(env, MODE="unhealthy"), capture_output=True)
    assert blocked.returncode == 75, blocked.stderr
    assert (app / "pending").is_symlink()
    assert json.loads(attempt.read_text()) == pair

    retry = subprocess.run([str(script)], env=dict(env, MODE="success"), capture_output=True)
    assert retry.returncode == 0, retry.stderr
    assert not attempt.exists()
    assert not (app / "pending").exists()
    assert _rollback_pair(app) == (pair["current"], pair["previous"], pair["snapshot"])
    commands = log.read_text().splitlines()[before_retry:]
    assert [entry for entry in commands if entry in {"health-check", "commit"}] == [
        "health-check",
        "health-check",
        "commit",
    ]
    assert not any(
        entry.startswith(("systemctl stop", "systemctl start", "sessions capture"))
        for entry in commands
    )


def test_retry_blocks_retention_if_the_saved_rollback_pair_differs(deployment):
    app, _, _, env, script = deployment
    _retention_install(deployment)
    first = subprocess.run([str(script)], env=dict(env, MODE="resume-fail"), capture_output=True)
    assert first.returncode == 75
    pair = json.loads((app / "session-restart.json").read_text())["retention_rollback"]
    saved = app / "backups" / pair["snapshot"] / "session-restart.json"
    saved.write_text(json.dumps({"retention_rollback": pair | {"snapshot": OLDER_SNAPSHOT}}))
    retry = subprocess.run(
        [str(script)], env=dict(env, MODE="success"), capture_output=True, text=True, check=True
    )
    assert "rollback snapshot does not match the activation journal" in retry.stderr
    assert _retention_preview(retry.stdout) == []
    assert not (app / "pending").exists()


@pytest.mark.parametrize(
    "failure", ["process", "mount-alias", "unknown-build", "coverage", "pins"]
)
def test_retention_uncertainty_does_not_retry_healthy_activation(deployment, failure):
    app, _, _, env, script = deployment
    candidate, task = _retention_install(deployment)
    if failure == "process":
        (task / "ns/mnt").unlink()
        (task / "ns/mnt").symlink_to("mnt:[2]")
    elif failure == "mount-alias":
        mounts = script.parent / "proc/self/mountinfo"
        mounts.write_text(
            mounts.read_text() + f"2 1 1:1 {app}/releases/old /alias rw - ext4 /dev/test rw\n"
        )
    elif failure == "unknown-build":
        (task / "fd/2").symlink_to(app / "releases/gone/open-file")
    elif failure == "coverage":
        with sqlite3.connect(app / "backups" / OLDER_SNAPSHOT / "chat.db") as db:
            db.execute("DROP TABLE conversation_items")
    else:
        (app / "retention-pins.json").unlink()
    result = subprocess.run(
        [str(script)], env=dict(env, MODE="success"), capture_output=True, text=True, check=True
    )
    preview = _retention_preview(result.stdout)
    if failure == "process":
        assert "cannot resolve release paths in mount namespace" in result.stderr
        assert preview == []
    elif failure == "mount-alias":
        assert "mount alias obscures active release references" in result.stderr
        assert preview == []
    elif failure == "pins":
        assert "missing or unsafe retention evidence: retention-pins.json" in result.stderr
        assert preview == []
    else:
        reason = (
            "unresolved active process reference"
            if failure == "unknown-build"
            else "history coverage unknown"
        )
        assert any(blocker.startswith(reason) for blocker in preview[0]["blockers"])
        assert all(row["action"] == "keep" for row in preview[1:])
    assert (app / "current").resolve().name == candidate
    assert not (app / "pending").exists()
    assert (app / "releases/old/release.json").is_file()


def test_timestamp_collision_cannot_restore_another_activations_snapshot(deployment):
    app, database, log, env, script = deployment
    oldest = app / "backups" / OLDER_SNAPSHOT
    oldest.mkdir(parents=True)
    (oldest / "complete").touch()
    (oldest / "chat.db").write_bytes(b"another activation database")
    _executable(script.parent / "bin/date", f"#!/bin/sh\necho {OLDER_SNAPSHOT}\n")
    original = database.read_bytes()
    result = subprocess.run([str(script)], env=dict(env, MODE="success"), capture_output=True)
    assert result.returncode != 0
    assert database.read_bytes() == original
    assert (oldest / "chat.db").read_bytes() == b"another activation database"
    assert (app / "current").resolve().name == "previous"
    assert "systemctl stop" not in log.read_text()


def test_default_unit_refuses_an_interrupted_published_stage(deployment) -> None:
    app, _database, log, env, script = deployment
    result = subprocess.run(
        [str(script)], env=dict(env, MODE="github-release"), capture_output=True, text=True
    )
    assert "requires fenced activation" in result.stderr
    assert result.returncode != 0
    assert (app / "current").resolve().name == "previous"
    assert "systemctl stop" not in log.read_text()


def test_busy_deployment_restarts_sessions_instead_of_deferring(deployment) -> None:
    app, database, log, env, script = deployment
    result = subprocess.run(
        [str(script)], env=dict(env, MODE="busy"), capture_output=True, text=True
    )
    assert result.returncode == 0, result.stderr
    assert (app / "current").resolve().name == "candidate"
    commands = log.read_text().splitlines()
    assert commands.index("sessions capture") < commands.index(
        "systemctl stop triune.target triune-host.service triune-server.service"
    )
    assert commands.index("health-check") < commands.index("sessions resume")
    assert next((app / "backups").glob("*/session-restart.json")).exists()
    with sqlite3.connect(database) as connection:
        assert connection.execute("SELECT value FROM state").fetchone() == ("original",)


def test_failed_capture_leaves_live_services_and_code_untouched(deployment) -> None:
    app, _database, log, env, script = deployment
    result = subprocess.run(
        [str(script)], env=dict(env, MODE="capture-fail"), capture_output=True, text=True
    )
    assert result.returncode == 1
    assert (app / "current").resolve().name == "previous"
    assert "systemctl stop" not in log.read_text()
    assert not (app / "backups").exists()


def test_failed_session_recovery_retries_without_restarting_healthy_release(deployment) -> None:
    app, _database, log, env, script = deployment
    result = subprocess.run(
        [str(script)], env=dict(env, MODE="resume-fail"), capture_output=True, text=True
    )
    assert result.returncode == 75
    assert (app / "current").resolve().name == "candidate"
    assert (app / "pending").exists()
    assert "restore" not in log.read_text()
    before = log.read_text()
    result = subprocess.run(
        [str(script)], env=dict(env, MODE="success"), capture_output=True, text=True
    )
    assert result.returncode == 0, result.stderr
    assert not (app / "pending").exists()
    added = log.read_text()[len(before) :]
    assert "sessions resume" in added
    assert "systemctl stop" not in added
    assert "sessions capture" not in added
    assert "manager activation-complete" not in before
    assert added.index("sessions resume") < added.index("manager activation-complete")


@pytest.mark.parametrize("published", [False, True], ids=["local", "published"])
@pytest.mark.parametrize("prior", ["valid", "absent", "invalid"])
def test_failed_start_stops_services_before_restoring_database(
    deployment, published: bool, prior: str
) -> None:
    app, database, log, env, script = deployment
    staged, _ = _retention_install(deployment, published=published)
    original_previous = "third" if published else staged
    prior_snapshot = app / "backups" / OLDER_SNAPSHOT
    prior_journal = prior_snapshot / "session-restart.json"
    prior_pair = None
    if prior != "absent":
        prior_pair = _seed_prior_rollback(app, original_previous)
        if prior == "invalid":
            prior_journal.write_text("{}")
    prior_journal_bytes = prior_journal.read_bytes() if prior_journal.exists() else None
    prior_database = (prior_snapshot / "chat.db").read_bytes()
    expected_snapshots = set((app / "backups").iterdir())
    command = [str(script), "--published"] if published else [str(script)]
    mode = "published-start-fail" if published else "start-fail"
    result = subprocess.run(command, env=dict(env, MODE=mode), capture_output=True, text=True)
    assert result.returncode == 1, result.stderr
    assert (app / "current").resolve().name == "previous"
    if prior == "absent":
        assert not os.path.lexists(app / "previous")
    else:
        assert (app / "previous").readlink() == Path("releases") / original_previous
    assert os.path.lexists(app / "pending") is not published
    assert (app / "releases" / staged).is_dir()
    commands = log.read_text().splitlines()
    failed_start = commands.index(
        "systemctl start triune.target triune-server.service triune-host.service"
    )
    restore = commands.index("restore")
    assert "commit" not in commands
    assert "retention" not in commands
    assert (
        "systemctl stop triune.target triune-host.service triune-server.service"
        in commands[failed_start + 1 : restore]
    )
    with sqlite3.connect(database) as connection:
        assert connection.execute("SELECT value FROM state").fetchone() == ("original",)
    [attempt] = set((app / "backups").iterdir()) - expected_snapshots
    assert (attempt / "complete").is_file()
    live = json.loads((app / "session-restart.json").read_text())
    saved = json.loads((attempt / "session-restart.json").read_text())
    assert live["candidate"] == saved["candidate"] == staged
    assert live["sessions"] == [{**saved["sessions"][0], "restored": True}]
    assert saved["sessions"][0]["id"] == "busy"
    assert saved["sessions"][0]["restored"] is False
    assert saved["retention_rollback"] == {
        "current": staged,
        "previous": "previous",
        "snapshot": attempt.name,
    }
    if prior == "valid":
        assert live["retention_rollback"] == prior_pair
        references = _activation_references(app)
        assert references.current_build == "previous"
        assert references.previous_build == original_previous
        assert references.rollback_snapshot == OLDER_SNAPSHOT
        assert references.pending_build == (None if published else staged)
    else:
        assert "retention_rollback" not in live
        with pytest.raises(ValueError, match="missing exact rollback pairing"):
            _rollback_pair(app)
    assert (prior_snapshot / "chat.db").read_bytes() == prior_database
    if prior_journal_bytes is not None:
        assert prior_journal.read_bytes() == prior_journal_bytes
    for name in ("config.yaml", "auth_tokens.json"):
        expected = (script.parent / "copied-state" / name).read_bytes()
        assert (database.parent / name).read_bytes() == expected
        assert (attempt / name).read_bytes() == expected


def test_failed_backup_never_restores_an_incomplete_snapshot(deployment) -> None:
    app, database, log, env, script = deployment
    _retention_install(deployment)
    prior_pair = _seed_prior_rollback(app, "third")
    snapshots = set((app / "backups").iterdir())
    result = subprocess.run(
        [str(script)], env=dict(env, MODE="backup-fail"), capture_output=True, text=True
    )
    assert result.returncode == 1, result.stderr
    assert (app / "current").resolve().name == "previous"
    assert (app / "previous").readlink() == Path("releases/third")
    assert _rollback_pair(app) == ("previous", "third", OLDER_SNAPSHOT)
    journal = json.loads((app / "session-restart.json").read_text())
    assert journal["retention_rollback"] == prior_pair
    assert journal["sessions"][0]["restored"] is True
    [incomplete] = set((app / "backups").iterdir()) - snapshots
    assert not (incomplete / "complete").exists()
    assert "commit" not in log.read_text().splitlines()
    with sqlite3.connect(database) as connection:
        assert connection.execute("SELECT value FROM state").fetchone() == ("original",)


def test_successful_deployment_waits_for_both_services_before_switching(deployment) -> None:
    app, database, log, env, script = deployment
    result = subprocess.run(
        [str(script)], env=dict(env, MODE="success"), capture_output=True, text=True, timeout=10
    )
    assert result.returncode == 0, result.stderr
    assert (app / "current").resolve().name == "candidate"
    assert (app / "previous").resolve().name == "previous"
    assert not (app / "pending").exists()
    (launcher,) = (app.parent.parent / ".local/bin").iterdir()
    assert launcher.name == "triune"
    assert launcher.readlink() == app / "current/venv/bin/triune"
    commands = log.read_text().splitlines()
    stop = commands.index("systemctl stop triune.target triune-host.service triune-server.service")
    backup = commands.index("backup")
    start = commands.index(
        "systemctl start triune.target triune-server.service triune-host.service"
    )
    assert stop < backup < start < commands.index("health-check")
    assert (
        commands.index("health-check")
        < commands.index("commit")
        < commands.index("sessions resume")
    )
    assert commands.index("sessions resume") < commands.index("manager activation-complete")
    assert "restore" not in commands
    saved_database = next((app / "backups").glob("*/chat.db"))
    with sqlite3.connect(saved_database) as connection:
        assert connection.execute("SELECT value FROM state").fetchone() == ("original",)
    with sqlite3.connect(database) as connection:
        assert connection.execute("SELECT value FROM state").fetchone() == ("original",)
    for name in ("config.yaml", "auth_tokens.json"):
        expected = (script.parent / "copied-state" / name).read_bytes()
        assert (database.parent / name).read_bytes() == expected
        assert saved_database.with_name(name).read_bytes() == expected


def test_check_requires_managed_runtime(deployment):
    app, _, log, env, script = deployment
    (app / "pending").unlink()
    (app / "current/venv/bin/python").unlink()
    result = subprocess.run(
        [script, "--check"], env=env, text=True, capture_output=True, timeout=10
    )
    assert result.returncode != 0
    assert "current/venv/bin/python" in result.stderr
    assert not log.exists()


@pytest.fixture
def publication(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(_ROOT / "deploy/local"))
    import publication

    app = tmp_path / "app"
    releases = app / "releases"
    monkeypatch.setattr(publication.manage, "INSTALL", app)
    monkeypatch.setattr(publication.manage, "RELEASES", releases)
    monkeypatch.setattr(publication, "LOCK", tmp_path / "lock")
    publication.LOCK.touch()
    commit = "a" * 40
    path = releases / f"0.20.0-{commit[:12]}"
    (path / "wheels").mkdir(parents=True)
    (app / "current").symlink_to(path)
    artifacts = {}
    for name in ("triune", "triune_client", "triune_ui_sdk"):
        wheel = path / "wheels" / f"{name}-0.20.0-py3-none-any.whl"
        wheel.write_bytes(name.encode())
        artifacts[str(wheel.relative_to(path))] = publication.manage.digest(wheel)
    (path / "runtime.txt").write_text("local inventory")
    (path / "private.log").write_text("private")
    (path / "release.json").write_text(
        json.dumps(
            {
                "release": path.name,
                "version": "0.20.0",
                "commit": commit,
                "verified": True,
                "artifacts": artifacts,
                "runtime_sha256": publication.manage.digest(path / "runtime.txt"),
            }
        )
    )

    # Every subprocess path through the release helper is sealed by default.
    def unexpected(*cmd, **kwargs):
        pytest.fail(f"unexpected subprocess: {cmd}")

    monkeypatch.setattr(publication.manage, "run", unexpected)
    return publication, path


def test_owner_decision_is_local_and_activation_specific(publication, capsys):
    pub, path = publication
    pub.activated(path.name)
    pub.status()
    assert f"Publish activated {path.name}" in capsys.readouterr().out
    pub.decide(path.name, approve=False)
    assert json.loads(pub.receipt_path(path.name).read_text())["decision"] == "declined"
    with pytest.raises(ValueError, match="not the active"):
        pub.decide("old", approve=True)
    capsys.readouterr()
    pub.activated(path.name)
    assert "Publish activated" not in capsys.readouterr().out
    assert json.loads(pub.receipt_path(path.name).read_text())["decision"] == "declined"


@pytest.mark.parametrize(
    "change", ["wheel", "manifest", "runtime", "commit", "pending", "sidecar"]
)
def test_publication_rejects_changed_or_unfinished_activation(publication, change):
    pub, path = publication
    pub.activated(path.name)
    manifest = path / "release.json"
    if change == "wheel":
        next((path / "wheels").iterdir()).write_bytes(b"changed")
    elif change == "runtime":
        (path / "runtime.txt").write_text("changed")
    elif change == "manifest":
        manifest.write_text(manifest.read_text() + "\n")
    elif change == "pending":
        (pub.manage.INSTALL / "pending").symlink_to(path)
    else:
        data = json.loads(manifest.read_text())
        if change == "commit":
            data["commit"] = "b" * 40
        else:
            source = next((path / "wheels").glob("triune-*"))
            unsafe = source.with_suffix(".log")
            source.rename(unsafe)
            data["artifacts"][str(unsafe.relative_to(path))] = data["artifacts"].pop(
                str(source.relative_to(path))
            )
        manifest.write_text(json.dumps(data))
    with pytest.raises(ValueError):
        pub.decide(path.name, approve=True)


def test_cli_requires_explicit_yes(publication, monkeypatch):
    pub, path = publication
    monkeypatch.setattr("sys.argv", ["triune-custom", "publish", path.name])
    with pytest.raises(SystemExit) as result:
        pub.main()
    assert result.value.code == 2


def test_publish_exact_tag_resumes_verified_draft_and_rejects_conflicts(publication, monkeypatch):
    pub, path = publication
    pub.activated(path.name)
    commit = "a" * 40
    tag = pub.release_tag(path.name)
    ref = f"refs/tags/{tag}"
    assets = {}
    remote_releases = []
    mutations = []
    remote = None
    maintainer = False
    interrupted = False
    prerelease_on_final_read = False
    listed = False
    draft_list_reads = 0
    sleeps = []
    monkeypatch.setattr(pub.time, "sleep", sleeps.append)

    def command(*cmd, capture=False):
        nonlocal remote, interrupted, listed, draft_list_reads
        if cmd[0] == "git":
            if cmd[1] == "rev-parse":
                assert cmd[2:] == ("--verify", commit + "^{commit}")
                return commit
            if cmd[1] == "ls-remote":
                assert cmd[2:] == (pub.REMOTE, ref, ref + "^{}")
                return f"{remote}\t{ref}" if remote else ""
            assert cmd == ("git", "push", "--no-follow-tags", pub.REMOTE, f"{commit}:{ref}")
            mutations.append("push")
            remote = commit
        elif cmd[:2] == ("gh", "api"):
            assert cmd[2:4] == ("--hostname", "github.com")
            api = f"repos/{pub.REPO}"
            if cmd[4:] == (api,):
                return json.dumps({"permissions": {"maintain": maintainer}})
            if "--paginate" in cmd:
                if cmd[5] == api + "/releases/1/assets":
                    return "\n".join(map(json.dumps, assets.values()))
                assert cmd[5] == api + "/releases?per_page=100"
                assert tag in cmd[-1]
                if remote_releases and not assets:
                    draft_list_reads += 1
                    if draft_list_reads == 1:
                        return ""
                    if draft_list_reads == 2:
                        raise subprocess.CalledProcessError(1, cmd)
                if prerelease_on_final_read and listed:
                    return json.dumps(dict(remote_releases[0], prerelease=True))
                listed = True
                return "\n".join(map(json.dumps, remote_releases))
            assert cmd[4:] == (
                "-X",
                "PATCH",
                api + "/releases/1",
                "-f",
                f"tag_name={tag}",
                "-f",
                f"target_commitish={commit}",
                "-F",
                "draft=false",
                "-F",
                "prerelease=false",
            )
            assert len(assets) == 4
            mutations.append("publish")
            remote_releases[0].update(draft=False, published_at="2026-11-19T00:00:00Z")
            raise OSError("publish reply lost")
        else:
            assert cmd[:2] == ("gh", "release")
            assert cmd[3:6] == (tag, "--repo", f"github.com/{pub.REPO}")
            if cmd[2] == "create":
                assert "--draft" in cmd and "--verify-tag" in cmd
                assert cmd[cmd.index("--target") + 1] == commit
                mutations.append("draft")
                remote_releases.append(
                    {
                        "id": 1,
                        "draft": True,
                        "prerelease": False,
                        "body": cmd[-1],
                        "target_commitish": commit,
                    }
                )
            else:
                assert cmd[2] == "upload"
                for filename in cmd[6:]:
                    asset = Path(filename)
                    assert asset.name not in assets
                    assert asset.name == "SHA256SUMS" or asset.suffix == ".whl"
                    if asset.name == "SHA256SUMS":
                        expected_lines = [
                            f"{sha}  {name}\n"
                            for name, sha in sorted(pub.identity(path.name)["wheels"].items())
                        ]
                        assert asset.read_bytes() == "".join(expected_lines).encode("ascii")
                        for line in asset.read_text().splitlines():
                            sha, name = line.split("  ")
                            assert sha == pub.manage.digest(path / "wheels" / name)
                    assets[asset.name] = {
                        "name": asset.name,
                        "state": "uploaded",
                        "digest": "sha256:" + pub.manage.digest(asset),
                    }
                    mutations.append(asset.name)
                    if not interrupted:
                        interrupted = True
                        raise OSError("interrupted upload")
        return ""

    monkeypatch.setattr(pub.manage, "run", command)
    with pytest.raises(PermissionError):
        pub.decide(path.name, approve=True)
    assert not mutations
    maintainer = True
    with pytest.raises(OSError, match="interrupted upload"):
        pub.decide(path.name, approve=True)
    assert sleeps == [1, 2]
    assert mutations.count("draft") == 1
    assert remote_releases[0]["draft"]
    with pytest.raises(OSError, match="publish reply lost"):
        pub.decide(path.name, approve=True)
    assert json.loads(pub.receipt_path(path.name).read_text())["decision"] == "approved"
    listed = False
    prerelease_on_final_read = True
    with pytest.raises(ValueError, match="could not be verified"):
        pub.decide(path.name, approve=True)
    assert json.loads(pub.receipt_path(path.name).read_text())["decision"] == "approved"
    prerelease_on_final_read = False
    pub.decide(path.name, approve=True)
    pub.activated(path.name)
    assert json.loads(pub.receipt_path(path.name).read_text())["decision"] == "published"
    assert mutations[:2] == ["push", "draft"] and mutations[-1] == "publish"
    assert len(mutations) == 7
    assert json.loads(pub.receipt_path(path.name).read_text())["decision"] == "published"
    pub.decide(path.name, approve=True)
    assert len(mutations) == 7
    remote = "b" * 40
    with pytest.raises(ValueError, match="remote tag"):
        pub.decide(path.name, approve=True)
    remote = commit
    assets["SHA256SUMS"]["digest"] = "sha256:" + "0" * 64
    with pytest.raises(ValueError, match="conflicting"):
        pub.decide(path.name, approve=True)
    assert len(mutations) == 7


def test_activation_receipt_failure_keeps_pending_until_retry(deployment):
    app, _, log, env, script = deployment
    check = subprocess.run([script, "--check"], env=dict(env, MODE="success"), check=False)
    assert check.returncode == 0
    assert "activation-complete" not in log.read_text()
    failure = subprocess.run([script], env=dict(env, MODE="receipt-fail"), check=False)
    assert failure.returncode == 75
    assert (app / "current").resolve() == (app / "pending").resolve()
    before = log.read_text()
    assert "retention" not in before.splitlines()
    subprocess.run([script], env=dict(env, MODE="success"), check=True)
    assert "systemctl stop" not in log.read_text()[len(before) :]
    assert not (app / "pending").exists()


def test_same_release_id_cannot_replace_the_approved_build_identity(publication):
    pub, path = publication
    pub.activated(path.name)
    receipt = pub.receipt_path(path.name).read_bytes()
    manifest = path / "release.json"
    manifest.write_text(manifest.read_text() + "\n")
    with pytest.raises(ValueError, match="different build bytes"):
        pub.activated(path.name)
    assert pub.receipt_path(path.name).read_bytes() == receipt


def test_publication_uses_the_activation_lock_until_remote_operations_finish(
    publication, monkeypatch
):
    pub, path = publication
    pub.activated(path.name)

    def inspect_lock(*_):
        with pub.LOCK.open("rb") as contender, pytest.raises(BlockingIOError):
            pub.fcntl.flock(contender, pub.fcntl.LOCK_EX | pub.fcntl.LOCK_NB)

    monkeypatch.setattr(pub, "publish", inspect_lock)
    pub.decide(path.name, approve=True)
    with pub.LOCK.open("rb") as contender:
        pub.fcntl.flock(contender, pub.fcntl.LOCK_EX | pub.fcntl.LOCK_NB)


def test_unattended_prompt_survives_until_next_operator_process(publication, tmp_path):
    pub, path = publication
    pub.activated(path.name)
    # Reopen the CLI with a separate HOME and interpreter, as on operator resume.
    home = tmp_path / "operator"
    (home / "apps").mkdir(parents=True)
    (home / "apps/triune").symlink_to(pub.manage.INSTALL)
    resumed = subprocess.run(
        [sys.executable, str(_ROOT / "deploy/local/publication.py"), "publication-status"],
        env=dict(os.environ, HOME=str(home)),
        capture_output=True,
        text=True,
        check=True,
    )
    assert f"Publish activated {path.name} ({'a' * 40})" in resumed.stdout
    assert "MrStrenggeheim/triune?" in resumed.stdout
    assert json.loads(pub.receipt_path(path.name).read_text())["decision"] == "pending"


@pytest.mark.parametrize("kind", ["platform", "empty"])
def test_publisher_rejects_wheels_the_installer_cannot_consume(publication, kind):
    pub, path = publication
    manifest = path / "release.json"
    data = json.loads(manifest.read_text())
    wheel = next((path / "wheels").glob("triune-*.whl"))
    del data["artifacts"][str(wheel.relative_to(path))]
    if kind == "empty":
        wheel.write_bytes(b"")
    else:
        wheel = wheel.rename(wheel.with_name(wheel.name.replace("-any.whl", "-win_amd64.whl")))
    data["artifacts"][str(wheel.relative_to(path))] = pub.manage.digest(wheel)
    manifest.write_text(json.dumps(data))
    pub.activated(path.name)
    with pytest.raises(ValueError, match="downstream install contract"):
        pub.decide(path.name, approve=True)


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-44c752e8923124"
)
def test_stable_updater_separates_root_and_agent_command_paths():
    script = (_ROOT / "deploy/local/triune-stable-update").read_text()
    (root_path,) = [
        line.removeprefix("export PATH=")
        for line in script.splitlines()
        if line.startswith("export PATH=")
    ]
    assert set(root_path.split(":")) <= {
        "/usr/local/sbin",
        "/usr/local/bin",
        "/usr/sbin",
        "/usr/bin",
        "/sbin",
        "/bin",
    }
    helper = script.split("agent_command=(", 1)[1].split(")\nas_agent", 1)[0]
    assert helper.index("runuser -u agent --") < helper.index("PATH=/home/agent/.local/bin:")
    assert "/home/agent/.local/bin" not in script.replace(helper, "")


@pytest.mark.parametrize("previous", ["none", "pending", "declined", "legacy-downstream"])
def test_downstream_activation_skips_publication_and_preserves_prior_receipts(
    publication, previous, capsys
):
    pub, path = publication
    if previous in ("pending", "declined"):
        pub.activated(path.name)
        if previous == "declined":
            pub.decide(path.name, approve=False)
    manifest_path = path / "release.json"
    local_manifest = manifest_path.read_bytes()
    manifest = json.loads(local_manifest)
    manifest_path.write_text(json.dumps(dict(manifest, origin="github-release")))
    decision_path = pub.receipt_path(path.name)
    if previous == "legacy-downstream":
        # Earlier success hooks created a publication question for this installed build.
        decision_path.parent.mkdir()
        legacy = dict(pub.identity(path.name), decision="pending")
        del legacy["origin"]
        decision_path.write_text(json.dumps(legacy))
    old_decision = decision_path.read_bytes() if decision_path.exists() else None
    capsys.readouterr()
    pub.status()
    for _ in range(2):
        pub.activated(path.name)
        pub.status()
        downstream_path = pub.receipt_path(path.name, downstream=True)
        assert json.loads(downstream_path.read_text()) == {
            **pub.identity(path.name),
            "origin": "github-release",
            "activation": "successful",
        }
    output = capsys.readouterr().out
    assert "Publish activated" not in output
    assert f"{path.name}: activation successful; already published" in output
    assert f"https://github.com/{pub.REPO}/releases/tag/{pub.release_tag(path.name)}" in output
    for approve in (True, False):
        with pytest.raises(ValueError, match="existing GitHub Release"):
            pub.decide(path.name, approve=approve)
    assert (decision_path.read_bytes() if decision_path.exists() else None) == old_decision

    # A receipt for earlier manifest bytes cannot attest to a fresh activation.
    manifest_path.write_bytes(manifest_path.read_bytes() + b"\n")
    pub.status()
    assert "awaiting an activation receipt" in capsys.readouterr().out

    if previous != "legacy-downstream":
        manifest_path.write_bytes(local_manifest)
        pub.activated(path.name)
        result = capsys.readouterr().out
        if previous == "declined":
            assert f"{path.name}: declined" in result
        else:
            assert f"Publish activated {path.name}" in result


def test_partial_stop_restores_services_without_completing_activation(deployment):
    app, _, log, env, script = deployment
    result = subprocess.run([script], env=dict(env, MODE="partial-stop"), check=False)
    assert result.returncode != 0
    assert (app / "current").resolve().name == "previous"
    assert (app / "pending").resolve().name == "candidate"
    commands = log.read_text().splitlines()
    restart = commands.index(
        "systemctl start triune.target triune-server.service triune-host.service"
    )
    for unit in ("triune.target", "triune-server.service", "triune-host.service"):
        assert f"systemctl is-active --quiet {unit}" in commands[restart + 1 :]
    assert Path(env["RUNNING"]).read_text().strip() == "running"
    assert "manager activation-complete" not in commands
    assert "backup" not in commands


@pytest.mark.parametrize("mismatch", ["candidate", "manifest"])
def test_published_stage_binding_fails_before_stopping_services(deployment, tmp_path, mismatch):
    app, _, log, env, script = deployment
    release = "0.20.0-bbbbbbbbbbbb"
    target = app / "releases" / release
    target.mkdir()
    (target / "release.json").write_text("{}")
    if mismatch == "manifest":
        (app / "pending").unlink()
        (app / "pending").symlink_to(target)
    manager = tmp_path / "source/.venv/bin/python"
    _executable(manager, f"#!/bin/sh\necho '{release} {'f' * 64}'\n")
    result = subprocess.run([script, "--published"], env=env, capture_output=True, text=True)
    assert result.returncode != 0
    assert "Staged" in result.stderr
    assert (app / "current").resolve().name == "previous"
    assert (app / "pending").exists() == (mismatch == "candidate")
    assert not log.exists() or "systemctl stop" not in log.read_text()


def test_stable_unit_inherits_existing_flock_and_direct_stage_cannot_overlap(deployment, tmp_path):
    import fcntl

    _, _, log, env, script = deployment
    lock = tmp_path / "stable.lock"
    with lock.open("rb") as held:
        fcntl.flock(held, fcntl.LOCK_EX)
        for activation in ("--check", "--published"):
            result = subprocess.run([script, activation], env=env, capture_output=True)
            assert result.returncode != 0 and not log.exists()
    result = subprocess.run(
        ["/usr/bin/flock", "--nonblock", lock, script, "--check"], env=env, capture_output=True
    )
    assert result.returncode == 0, result.stderr
    assert "systemctl stop" not in log.read_text()
