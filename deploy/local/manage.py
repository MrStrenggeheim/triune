"""Modified for Triune: build and stage this host's custom releases.

The change register and operating instructions live in the shared KB:
infrastructure/omnigent/custom-builds.md.
"""

from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import os
import re
import socket
import sqlite3
import subprocess
import tempfile
import time
import tomllib
import urllib.request
from contextlib import closing
from pathlib import Path

SOURCE = Path(__file__).resolve().parents[2]
INSTALL = Path.home() / "apps/omnigent"
RELEASES = INSTALL / "releases"
LOCK = Path("/run/lock/stable-updates.lock")
RUNTIME = SOURCE / "deploy/local/runtime.txt"


def run(*command: str, capture: bool = False, cwd: Path = SOURCE) -> str:
    """Run a command and stop on failure."""
    result = subprocess.run(command, cwd=cwd, check=True, text=True, capture_output=capture)
    return result.stdout.strip() if capture else ""


def digest(path: Path) -> str:
    """Identify an artifact by its bytes."""
    return hashlib.sha256(path.read_bytes()).hexdigest()


def read_release(path: Path) -> dict:
    """Require an intact, verified build inside the release directory."""
    path = path.resolve(strict=True)
    if path.parent != RELEASES.resolve():
        raise ValueError("release must be directly inside the releases directory")
    manifest = json.loads((path / "release.json").read_text())
    if manifest["release"] != path.name or not manifest["verified"]:
        raise ValueError("release has not passed its verification")
    wheels = path / "wheels"
    if wheels.resolve().parent != path:
        raise ValueError("wheel directory escapes the release")
    names = {Path(filename).name.split("-")[0] for filename in manifest["artifacts"]}
    if names not in (
        {"triune", "omnigent_client", "omnigent_ui_sdk"},
        {"omnigent", "omnigent_client", "omnigent_ui_sdk"},
    ):
        raise ValueError("release must contain all three application wheels")
    for filename, expected in manifest["artifacts"].items():
        artifact = path / filename
        if artifact.resolve().parent != wheels:
            raise ValueError("invalid artifact path")
        if digest(artifact) != expected:
            raise ValueError(f"artifact has changed: {filename}")
    if digest(path / "runtime.txt") != manifest["runtime_sha256"]:
        raise ValueError("runtime inventory has changed")
    return manifest


def verify_workspace_defaults(info: dict) -> None:
    """Reject packages that lost the promoted workspace defaults."""
    required = {
        "canvas",
        "custom_agents_settings_ui",
        "harness_install",
        "import_review",
        "sidebar_grouping_ui",
        "splittable_terminal_view_ui",
        "usage_page",
    }
    missing = sorted(key for key in required if info.get("features", {}).get(key) is not True)
    if info.get("agent_install") is not True:
        missing.append("agent_install")
    if missing:
        raise RuntimeError(f"Packaged server lacks workspace defaults: {', '.join(missing)}")


def preview_environment(state: Path) -> dict[str, str]:
    return {
        "HOME": str(state),
        "PATH": os.defpath,
        "TMPDIR": str(state),
        "OMNIGENT_DATA_DIR": str(state),
        "OMNIGENT_CONFIG_HOME": str(state),
        "OMNIGENT_DATABASE_URI": f"sqlite:///{state / 'chat.db'}",
        "OMNIGENT_AUTH_PROVIDER": "header",
        "OMNIGENT_LOCAL_SINGLE_USER": "1",
        "OMNIGENT_DISABLE_CATALOG_LOOKUP": "1",
    }


def verify_preview_commit(release: Path, commit: str, state: Path) -> None:
    subprocess.run(
        [
            str(release / "venv/bin/python"),
            "-I",
            "-B",
            "-c",
            "from omnigent import _build_info; import sys; "
            "assert _build_info.COMMIT_SHA == sys.argv[1]",
            commit,
        ],
        cwd=state,
        env=preview_environment(state),
        check=True,
    )


def check_chat_database(database: Path) -> None:
    """Require a readable, versioned chat schema without creating a missing file."""
    try:
        with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as db:
            db.execute("SELECT id FROM conversations LIMIT 0")
            db.execute("SELECT conversation_id FROM conversation_items LIMIT 0")
            revision = db.execute("SELECT version_num FROM alembic_version").fetchone()
            if not revision or not revision[0]:
                raise ValueError("Missing chat database schema revision")
    except sqlite3.Error:
        raise ValueError("Missing or invalid initialized chat database") from None


def rehearse(release_id: str) -> None:
    """Run the verified package's SQLite initializer on a disposable snapshot."""
    release = RELEASES / release_id
    if Path(release_id).name != release_id or release.is_symlink():
        raise ValueError("supply a release directory name")
    with LOCK.open("rb") as lock, tempfile.TemporaryDirectory(prefix="omnigent-rehearse-") as tmp:
        fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
        manifest = read_release(release)
        state = Path(tmp)
        verify_preview_commit(release, manifest["commit"], state)
        source = Path.home() / ".omnigent/chat.db"
        if not source.is_file():
            raise ValueError(f"Operator chat database is missing: {source}")
        snapshot = state / "chat.db"
        try:
            with (
                closing(sqlite3.connect(source.as_uri() + "?mode=ro", uri=True)) as original,
                closing(sqlite3.connect(snapshot)) as copy,
            ):
                original.backup(copy)
                if copy.execute("PRAGMA quick_check").fetchone() != ("ok",):
                    raise ValueError("Invalid operator chat database snapshot")
        except sqlite3.Error:
            raise ValueError("Could not back up the operator chat database") from None
        check_chat_database(snapshot)
        result = subprocess.run(
            [
                str(release / "venv/bin/python"),
                "-I",
                "-B",
                "-c",
                "import os; from omnigent.db.utils import get_or_create_engine; "
                "get_or_create_engine(os.environ['OMNIGENT_DATABASE_URI']).dispose()",
            ],
            env=preview_environment(state),
            cwd=state,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        if result.returncode:
            raise RuntimeError(
                f"Packaged database initialization failed (exit {result.returncode})"
            )
        check_chat_database(snapshot)
    print(f"Database rehearsal passed for {release_id}")


def preview(
    release: Path, expected_version: str, expected_commit: str, *, require_drain: bool = False
) -> None:
    """Boot the packaged server and verify it initializes a fresh chat database."""
    with tempfile.TemporaryDirectory(prefix="omnigent-preview-") as directory:
        state = Path(directory)
        verify_preview_commit(release, expected_commit, state)
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            port = listener.getsockname()[1]
        with (release / "preview.log").open("w") as log:
            process = subprocess.Popen(
                [
                    str(release / "venv/bin/omnigent"),
                    "server",
                    "--host",
                    "127.0.0.1",
                    "--port",
                    str(port),
                    "--no-open",
                ],
                cwd=state,
                env=preview_environment(state),
                stdout=log,
                stderr=subprocess.STDOUT,
            )
            try:
                for _ in range(60):
                    if process.poll() is not None:
                        raise RuntimeError("preview exited; inspect preview.log")
                    try:
                        with urllib.request.urlopen(
                            f"http://127.0.0.1:{port}/health", timeout=2
                        ) as r:
                            healthy = json.load(r).get("status") == "ok"
                    except (OSError, ValueError):
                        healthy = False
                    if healthy:
                        break
                    time.sleep(0.5)
                else:
                    raise RuntimeError("preview did not become healthy; inspect preview.log")
                with urllib.request.urlopen(
                    f"http://127.0.0.1:{port}/api/version", timeout=5
                ) as r:
                    identity = json.load(r)
                    if require_drain and identity.get("release_admission") != "draining":
                        raise RuntimeError("Candidate does not honor the published release drain")
                    if identity["version"] != expected_version:
                        raise RuntimeError("preview version differs from the build")
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/v1/info", timeout=5) as r:
                    verify_workspace_defaults(json.load(r))
                check_chat_database(state / "chat.db")
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/", timeout=5) as r:
                    html = r.read().decode()
                css_paths = re.findall(r'href="([^"]+\.css)"', html)
                if not css_paths:
                    raise RuntimeError("packaged frontend has no stylesheet")
                for css_path in css_paths:
                    with urllib.request.urlopen(
                        f"http://127.0.0.1:{port}{css_path}", timeout=5
                    ) as r:
                        css = r.read().decode()
                    if "--chat-prose-width:100%" in css:
                        break
                else:
                    raise RuntimeError("packaged frontend lacks the chat-width customization")
            finally:
                process.terminate()
                try:
                    process.wait(timeout=15)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()


def check_packaged_gzip(release: Path) -> None:
    dev_site = run(
        str(SOURCE / ".venv/bin/python"),
        "-c",
        "import sysconfig; print(sysconfig.get_path('purelib'))",
        capture=True,
    )
    run(
        str(release / "venv/bin/python"),
        "-I",
        "-c",
        """
import os
import sys
import sysconfig
from pathlib import Path
from omnigent.server.routes import _gzip_route

if not Path(_gzip_route.__file__).resolve().is_relative_to(Path(sysconfig.get_path("purelib"))):
    raise RuntimeError("gzip route loaded from outside the release environment")

sys.path.append(sys.argv.pop(1))
os.environ["PYTEST_DISABLE_PLUGIN_AUTOLOAD"] = "1"
import pytest
raise SystemExit(pytest.main(sys.argv[1:]))
""",
        dev_site,
        "-c",
        os.devnull,
        "--noconftest",
        "--import-mode=importlib",
        "-p",
        "no:cacheprovider",
        "-p",
        "pytest_asyncio.plugin",
        "-o",
        "asyncio_mode=auto",
        "-q",
        str(SOURCE / "tests/server/routes/test_gzip_route.py"),
        cwd=release,
    )


def build() -> None:
    """Build a clean commit with frozen frontend and runtime dependencies."""
    if run("git", "status", "--porcelain", capture=True):
        raise ValueError("commit all source changes before building")
    commit = run("git", "rev-parse", "HEAD", capture=True)
    version = tomllib.loads((SOURCE / "pyproject.toml").read_text())["project"]["version"]
    upstream = run("git", "describe", "--tags", "--match", "v[0-9]*", "--abbrev=0", capture=True)
    release = RELEASES / f"{version}-{commit[:12]}"
    if release.exists():
        if not (release / "release.json").exists():
            raise ValueError(
                f"incomplete build at {release}; inspect and remove it before retrying"
            )
        read_release(release)
        print(f"Already built and verified: {release}")
        return
    release.mkdir(parents=True)
    wheels = release / "wheels"
    wheels.mkdir()
    run(
        str(SOURCE / ".venv/bin/python"),
        "-m",
        "pytest",
        "tests/deploy/test_local_release.py",
        "tests/runner/test_environment_filesystem.py",
        "tests/test_workspace_fs.py",
        "-q",
        "--reruns",
        "0",
    )
    run(
        str(SOURCE / ".venv/bin/python"),
        "-m",
        "pytest",
        "tests/server/routes/test_gzip_route.py",
        "tests/server/routes/test_session_resources.py",
        "-k",
        "gzip",
        "-q",
        "--reruns",
        "0",
    )
    run("pnpm", "install", "--frozen-lockfile", "--filter", "web")
    run("pnpm", "--dir", "web", "exec", "prettier", "--check", "src/index.css")
    run(
        "pnpm",
        "--filter",
        "web",
        "test",
        "src/hooks/useWorkspaceChangedFiles.test.tsx",
        "src/shell/FolderTree.test.tsx",
        "src/shell/FilesPanel.test.tsx",
        "src/shell/RevealInFileManager.test.tsx",
    )
    run("pnpm", "--filter", "web", "run", "build")
    run("uv", "build", "--wheel", "--out-dir", str(wheels))
    run(
        str(SOURCE / ".venv/bin/python"),
        "scripts/build_subpackages.py",
        "--wheel",
        "--out-dir",
        str(wheels),
        "omnigent-client",
        "omnigent-ui-sdk",
    )
    run("uv", "venv", "--python", "3.12", str(release / "venv"))
    run(
        "uv",
        "pip",
        "install",
        "--python",
        str(release / "venv/bin/python"),
        "--requirement",
        str(RUNTIME),
        *map(str, sorted(wheels.glob("*.whl"))),
        cwd=release,
    )
    frozen = run("uv", "pip", "freeze", "--python", str(release / "venv/bin/python"), capture=True)
    (release / "runtime.txt").write_text(frozen + "\n")
    run("uv", "pip", "check", "--python", str(release / "venv/bin/python"))
    check_packaged_gzip(release)
    preview(release, version, commit)
    manifest = {
        "release": release.name,
        "version": version,
        "upstream": upstream,
        "commit": commit,
        "verified": True,
        "artifacts": {
            str(p.relative_to(release)): digest(p) for p in sorted(wheels.glob("*.whl"))
        },
        "runtime_sha256": digest(release / "runtime.txt"),
    }
    (release / "release.json").write_text(json.dumps(manifest, indent=2) + "\n")
    print(f"Built and previewed: {release}")
    print(f"Stage with: omni-custom stage {release.name}")


def stage(release_id: str) -> None:
    """Select a verified release for the guarded stop-and-recover deployment."""
    if Path(release_id).name != release_id:
        raise ValueError("supply a release name, not a path")
    with LOCK.open("rb") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        stage_locked(release_id)


def stage_locked(release_id: str) -> None:
    """Replace pending while the caller holds the stable deployment lock."""
    target = RELEASES / release_id
    read_release(target)
    temporary = INSTALL / "pending.new"
    temporary.unlink(missing_ok=True)
    temporary.symlink_to(target)
    temporary.replace(INSTALL / "pending")
    print(f"Staged {release_id}; deploy with: sudo systemctl start omnigent-stable-update.service")


def main() -> None:
    """Expose build, stage, verification, and status without changing live code."""
    parser = argparse.ArgumentParser(
        description=__doc__,
        epilog="After activation, use omni-custom publication-status, decline or publish --help.",
    )
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("build")
    sub.add_parser("status")
    sub.add_parser(
        "rehearse", help="check the package schema on a temporary operator database backup"
    ).add_argument("release")
    for command in ("stage", "verify"):
        sub.add_parser(command).add_argument("release")
    args = parser.parse_args()
    if args.command == "build":
        build()
    elif args.command == "stage":
        stage(args.release)
    elif args.command == "rehearse":
        rehearse(args.release)
    elif args.command == "verify":
        print(json.dumps(read_release(RELEASES / args.release), indent=2))
    else:
        for name in ("current", "pending", "previous"):
            path = INSTALL / name
            print(f"{name}: {path.resolve() if path.is_symlink() else '(none)'}")
        print(f"source: {SOURCE}")
        print(f"commit: {run('git', 'rev-parse', '--short', 'HEAD', capture=True)}")


if __name__ == "__main__":
    main()
