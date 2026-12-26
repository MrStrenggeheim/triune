"""Tests for runner-side environment filesystem endpoints (Phase 3)."""

from __future__ import annotations

import json
import logging
import os
import shutil
import subprocess
import sys
import threading
import time
from collections.abc import AsyncIterator, Iterator
from pathlib import Path
from types import SimpleNamespace
from typing import Any, BinaryIO

import httpx
import pytest
import uvicorn
from fastapi import FastAPI

from omnigent.entities import DEFAULT_ENVIRONMENT_ID
from omnigent.entities.environment_filesystem import (
    DirectoryNotEmpty,
    FilesystemPathNotFound,
    InvalidPath,
    PathUnreachable,
)
from omnigent.inner.datamodel import OSEnvSandboxSpec, OSEnvSpec
from omnigent.inner.os_env import create_os_environment
from omnigent.inner.sandbox import SandboxPolicy
from omnigent.runner import create_runner_app
from omnigent.runner.environment_filesystem import CallerProcessFilesystem, search_indexed_paths
from omnigent.runner.resource_registry import SessionResourceRegistry
from omnigent.runtime.filesystem_registry import AgentEditFilesystemRegistry, GitFilesystemRegistry
from omnigent.workspace_fs import WorkspaceReader, WorkspaceReaderError
from tests.runner.helpers import NullServerClient


@pytest.fixture
def workspace(tmp_path: Path) -> Path:
    """Create a workspace with test files."""
    ws = tmp_path / "workspace"
    ws.mkdir()
    (ws / "hello.txt").write_text("hello world")
    (ws / "src").mkdir()
    (ws / "src" / "main.py").write_text("print('hi')")
    # A binary file (PNG signature + a NUL) that is not valid UTF-8, used to
    # exercise the base64 binary-read path.
    (ws / "logo.png").write_bytes(b"\x89PNG\r\n\x1a\n\x00\x01\x02\xff")
    return ws


@pytest.fixture
def registry(workspace: Path) -> SessionResourceRegistry:
    """Registry with a real CallerProcessOSEnvironment."""
    os_env = create_os_environment(
        OSEnvSpec(
            type="caller_process",
            cwd=str(workspace),
            sandbox=OSEnvSandboxSpec(type="none"),
        ),
    )
    assert os_env is not None
    reg = SessionResourceRegistry()
    reg._primary_envs["conv_test"] = os_env
    return reg


@pytest.fixture
def app(registry: SessionResourceRegistry, workspace: Path) -> FastAPI:
    """Runner app with the registry."""
    return create_runner_app(
        resource_registry=registry,
        runner_workspace=workspace,
        server_client=NullServerClient(),  # type: ignore[arg-type]
    )


@pytest.fixture
async def client(app: FastAPI) -> AsyncIterator[httpx.AsyncClient]:
    """httpx client for the runner app."""
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(
        transport=transport,
        base_url="http://runner",
    ) as c:
        yield c


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-1dd94f536d3183"
)
async def test_list_environment_root(
    client: httpx.AsyncClient,
) -> None:
    """GET /filesystem lists root directory entries."""
    resp = await client.get(
        f"/v1/sessions/conv_test/resources/environments/{DEFAULT_ENVIRONMENT_ID}/filesystem"
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["object"] == "list"
    names = {e["name"] for e in body["data"]}
    assert "hello.txt" in names
    assert "src" in names


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-eca9e334468ae6"
)
async def test_git_ignored_entries_follow_browsed_repositories(
    client: httpx.AsyncClient, workspace: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Runner and idle-host browsing/search agree beneath a non-Git workspace."""
    repo = workspace / "projects/repo"
    repo.mkdir(parents=True)

    def git(*arguments: str, cwd: Path = repo) -> None:
        subprocess.run(["git", *arguments], cwd=cwd, check=True, capture_output=True)

    git("init", "-q")
    (repo / ".gitignore").write_text("*.tmp\n!keep.tmp\ncache/\n")
    (repo / "tracked.tmp").write_text("tracked despite rule")
    git("add", "-f", "tracked.tmp")
    for name in ("result.tmp", "keep.tmp", "normal.txt", "-odd\nü.tmp"):
        (repo / name).write_text(name)
    (repo / "cache").mkdir()
    (repo / "cache/data.txt").write_text("ignored ancestor")
    (repo / ".git/info/exclude").write_text("local.txt\n")
    (repo / "local.txt").touch()
    excludes = workspace / "global-excludes"
    excludes.write_text("global.txt\n")
    git("config", "core.excludesFile", str(excludes))
    (repo / "global.txt").touch()
    nested = repo / "nested"
    nested.mkdir()
    git("init", "-q", "--separate-git-dir", str(workspace / "nested-gitdir"), cwd=nested)
    (nested / ".gitignore").write_text("*.log\n")
    (nested / "own.tmp").touch()
    (nested / "own.log").touch()
    # An inherited shell repository must not redirect these read-only lookups.
    monkeypatch.setenv("GIT_DIR", str(workspace / "nonexistent-repository"))
    original_config = (repo / ".git/config").read_bytes()
    original_index = (repo / ".git/index").read_bytes()

    base = "/v1/sessions/conv_test/resources/environments/default"
    host = WorkspaceReader(workspace)
    expected = {
        "result.tmp": True,
        "keep.tmp": False,
        "tracked.tmp": False,
        "normal.txt": False,
        "-odd\nü.tmp": True,
        "cache": True,
        "global.txt": True,
        "local.txt": True,
    }
    for suffix in ("projects/repo", str(repo)):
        response = await client.get(f"{base}/filesystem/{suffix}")
        assert response.status_code == 200, response.text
        by_name = {entry["name"]: entry for entry in response.json()["data"]}
        for name, ignored in expected.items():
            assert by_name[name]["git_ignored"] is ignored, (suffix, name)
    listing = host.list_or_read("projects/repo", limit=100)
    by_name = {entry["name"]: entry for entry in listing["data"]}
    for name, ignored in expected.items():
        assert by_name[name]["git_ignored"] is ignored
    for suffix in ("projects/repo/cache", "projects/repo/nested"):
        response = await client.get(f"{base}/filesystem/{suffix}")
        assert response.status_code == 200, response.text
        entries = {entry["name"]: entry["git_ignored"] for entry in response.json()["data"]}
        hosted = host.list_or_read(suffix, limit=100)
        assert entries == {entry["name"]: entry["git_ignored"] for entry in hosted["data"]}
        if suffix.endswith("cache"):
            assert entries["data.txt"] is True
        else:
            assert entries["own.tmp"] is False
            assert entries["own.log"] is True
    for scope in ("", "/projects/repo", f"/{repo}"):
        response = await client.get(f"{base}/search{scope}", params={"q": ".tmp"})
        assert response.status_code == 200, response.text
        by_name = {entry["name"]: entry["git_ignored"] for entry in response.json()["data"]}
        assert by_name["result.tmp"] is True
        assert by_name["tracked.tmp"] is False
        assert by_name["own.tmp"] is False
    results = host.search(".tmp")["data"]
    assert {entry["name"]: entry["git_ignored"] for entry in results} == by_name
    from omnigent.runner.filename_search import FilenameSearchOptions

    scope = "projects/repo"
    (repo / ".hidden").mkdir()
    (repo / ".hidden/keep.tmp").touch()
    (repo / "KEEP.tmp").touch()
    (repo / "keeper.tmp").touch()
    (repo / ".gitignore").write_text("*.tmp\n!keep.tmp\n!KEEP.tmp\n!keeper.tmp\ncache/\n")
    for query, options, expected_paths in [
        (
            "Keep",
            FilenameSearchOptions(whole_word=True, use_ignore=True, show_hidden=False),
            {"keep.tmp", "KEEP.tmp"},
        ),
        (
            r"^keep[.]tmp$",
            FilenameSearchOptions(case_sensitive=True, regex=True, use_ignore=True),
            {"keep.tmp"},
        ),
        (
            ".tmp",
            FilenameSearchOptions(use_ignore=True, show_hidden=False),
            {"keep.tmp", "KEEP.tmp", "keeper.tmp", "tracked.tmp", "nested/own.tmp"},
        ),
        (r"^cache/.*", FilenameSearchOptions(regex=True), {"cache/data.txt"}),
        ("data", FilenameSearchOptions(use_ignore=True), set()),
    ]:
        response = await client.get(f"{base}/search/{scope}", params={"q": query, **vars(options)})
        assert response.status_code == 200, response.text
        assert {e["path"] for e in response.json()["data"]} == expected_paths
        assert {
            e["path"] for e in host.search(query, path=scope, options=options)["data"]
        } == expected_paths
    response = await client.get(f"{base}/search/{scope}", params={"q": "[", "regex": "true"})
    assert response.status_code == 400
    assert "regex" in response.text.lower()
    response = await client.get(f"{base}/filesystem")
    ordinary = next(e for e in response.json()["data"] if e["name"] == "hello.txt")
    assert "git_ignored" not in ordinary
    assert (repo / ".git/config").read_bytes() == original_config
    assert (repo / ".git/index").read_bytes() == original_index
    (repo / ".gitignore").write_text("*.tmp\n!result.tmp\n")
    response = await client.get(f"{base}/filesystem/projects/repo")
    changed = next(e for e in response.json()["data"] if e["name"] == "result.tmp")
    assert changed["git_ignored"] is False


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-fa4c9fe4d2c321"
)
async def test_git_ignore_failure_keeps_browsing_available(
    client: httpx.AsyncClient, workspace: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    subprocess.run(["git", "init", "-q", str(workspace)], check=True, capture_output=True)
    # The filesystem's Python still runs; only git is unavailable to it.
    (workspace / "bin").mkdir()
    (workspace / "bin/python3").symlink_to(sys.executable)
    monkeypatch.setenv("PATH", str(workspace / "bin"))
    response = await client.get("/v1/sessions/conv_test/resources/environments/default/filesystem")
    assert response.status_code == 200, response.text
    entry = next(e for e in response.json()["data"] if e["name"] == "hello.txt")
    assert "git_ignored" not in entry


def _inspection_git(repository: Path, *arguments: str) -> str:
    return subprocess.check_output(
        ["git", "-c", f"core.hooksPath={os.devnull}", *arguments],
        cwd=repository,
        env=_git_env(),
        stderr=subprocess.PIPE,
        text=True,
    ).strip()


@pytest.fixture
def git_inspection_repos(
    workspace: Path, registry: SessionResourceRegistry
) -> Iterator[dict[str, Path]]:
    """Parent, nested gitfile and external repositories beneath a non-Git root."""
    parent = workspace / "projects/repo"
    nested = parent / "nested"
    external = workspace.parent / "external"
    nested.mkdir(parents=True)
    (nested / "tracked.txt").write_text("parent nested baseline\n")
    (nested / "foreign.txt").write_text("parent-only file\n")
    (parent / "deleted.txt").write_text("tracked deletion\n")
    repos = {"parent": parent, "nested": nested, "external": external}
    for name, repository in repos.items():
        repository.mkdir(exist_ok=True)
        arguments = ["init", "-q", "-b", "main"]
        if name == "nested":
            (nested / "foreign.txt").unlink()
            arguments += ["--separate-git-dir", str(workspace.parent / "nested-gitdir")]
        _inspection_git(repository, *arguments)
        (repository / "tracked.txt").write_text(f"{name} original\n")
        _inspection_git(repository, "add", ".")
        _inspection_git(repository, "commit", "-qm", "initial")
        (repository / "tracked.txt").write_text(f"{name} committed\n")
        _inspection_git(repository, "add", ".")
        _inspection_git(repository, "commit", "-qm", "second")
    assert (nested / ".git").is_file()
    try:
        yield repos
    finally:
        registry._primary_envs["conv_test"].close()


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-aef302e144e2e9"
)
async def test_git_inspection_status_discovery_scope_and_read_only_host_parity(
    client: httpx.AsyncClient,
    workspace: Path,
    git_inspection_repos: dict[str, Path],
) -> None:
    """The active route and idle reader report current Git state without setup writes."""
    repos = git_inspection_repos
    parent, nested, external = repos["parent"], repos["nested"], repos["external"]
    for name, repository in repos.items():
        (repository / "tracked.txt").write_text(f"{name} worktree\n")
    (parent / "tracked.txt").write_text("parent committed\nstaged\n")
    _inspection_git(parent, "add", "tracked.txt")
    (parent / "tracked.txt").write_text("parent committed\nstaged\nworktree\n")
    (parent / "deleted.txt").unlink()
    transient = parent / "transient/new.txt"
    transient.parent.mkdir()
    transient.write_text("untracked\n")
    metadata = [
        Path(_inspection_git(repository, "rev-parse", "--absolute-git-dir")) / filename
        for repository in repos.values()
        for filename in ("config", "index")
    ]
    before = {path: (path.read_bytes(), path.stat().st_mtime_ns) for path in metadata}
    host = WorkspaceReader(workspace)
    # Constructing a reader inside Git must not start optional repository optimizations.
    for repository in (parent, nested):
        WorkspaceReader(repository).git_inspect({"operation": "changes"})
    url = "/v1/sessions/conv_test/resources/environments/default/git"

    async def inspect_changes(path: str = "", directories: list[str] | None = None) -> dict:
        params: dict[str, Any] = {
            "operation": "changes",
            "path": path,
            "directories": directories or [],
            "base": "HEAD",
            "target": "WORKTREE",
        }
        response = await client.get(
            url, params={**params, "directories": json.dumps(params["directories"])}
        )
        assert response.status_code == 200, response.text
        body = response.json()
        assert body == host.git_inspect(params)
        return body

    empty = await inspect_changes()
    assert empty == {
        "object": "list",
        "data": [],
        "has_more": False,
        "repositories": [],
        "root_is_repository": False,
        "base": "HEAD",
        "target": "WORKTREE",
    }
    listing = await client.get(url.removesuffix("/git") + "/filesystem")
    assert listing.status_code == 200, listing.text
    assert "hello.txt" in {entry["name"] for entry in listing.json()["data"]}
    host_entries = host.list_or_read("")["data"]
    assert isinstance(host_entries, list)
    assert "hello.txt" in {entry["name"] for entry in host_entries}

    discovered = ["projects/repo", str(parent), "projects/repo/nested"]
    changes = await inspect_changes(directories=discovered)
    assert changes["repositories"] == [str(parent), str(nested)]
    records = {entry["path"]: entry for entry in changes["data"]}
    assert len(records) == len(changes["data"]) == 4
    assert {path: record["status"] for path, record in records.items()} == {
        "projects/repo/deleted.txt": "deleted",
        "projects/repo/nested/tracked.txt": "modified",
        "projects/repo/tracked.txt": "modified",
        "projects/repo/transient/new.txt": "created",
    }
    assert records["projects/repo/nested/tracked.txt"]["repository"] == str(nested)
    assert (
        records["projects/repo/tracked.txt"]["lines_added"],
        records["projects/repo/tracked.txt"]["lines_removed"],
    ) == (2, 0)
    assert (
        records["projects/repo/deleted.txt"]["lines_added"],
        records["projects/repo/deleted.txt"]["lines_removed"],
    ) == (0, 1)
    untracked = records["projects/repo/transient/new.txt"]
    assert untracked["lines_added"] is untracked["lines_removed"] is None
    transient.unlink()
    transient.parent.rmdir()
    refreshed = await inspect_changes(directories=discovered)
    assert {entry["path"] for entry in refreshed["data"]} == set(records) - {
        "projects/repo/transient/new.txt",
    }
    deleted = next(entry for entry in refreshed["data"] if entry["status"] == "deleted")
    assert deleted["bytes"] is deleted["modified_at"] is None
    scoped = await inspect_changes("projects/repo/nested", discovered)
    assert [entry["path"] for entry in scoped["data"]] == ["projects/repo/nested/tracked.txt"]
    outside = await inspect_changes(str(external), [str(external)])
    assert [entry["path"] for entry in outside["data"]] == [str(external / "tracked.txt")]
    assert outside["repositories"] == [str(external)]
    assert {path: (path.read_bytes(), path.stat().st_mtime_ns) for path in metadata} == before
    assert all(not path.with_name(path.name + ".lock").exists() for path in metadata)


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-bbc1dfa325d244"
)
async def test_git_inspection_diff_uses_nearest_commits_and_gitfile_host_parity(
    client: httpx.AsyncClient,
    workspace: Path,
    git_inspection_repos: dict[str, Path],
) -> None:
    """Both routes read the chosen repository's commits instead of another index or HEAD."""
    host = WorkspaceReader(workspace)
    url = "/v1/sessions/conv_test/resources/environments/default/git"
    for name, repository in git_inspection_repos.items():
        (repository / "tracked.txt").write_text(f"{name} staged\n")
        _inspection_git(repository, "add", "tracked.txt")
        (repository / "tracked.txt").write_text(f"{name} worktree\n")
        path = (
            str(repository / "tracked.txt")
            if name == "external"
            else ((repository / "tracked.txt").relative_to(workspace).as_posix())
        )
        params: dict[str, Any] = {
            "operation": "diff",
            "path": path,
            "directories": [],
            "base": "HEAD~1",
            "target": "main",
        }
        response = await client.get(url, params={**params, "directories": "[]"})
        assert response.status_code == 200, response.text
        assert (
            response.json()
            == host.git_inspect(params)
            == {
                "object": "session.environment.filesystem.file_diff",
                "path": path,
                "before": f"{name} original\n",
                "after": f"{name} committed\n",
                "repository": str(repository),
                "base": "HEAD~1",
                "target": "main",
            }
        )
        params.update(base="HEAD", target="WORKTREE")
        response = await client.get(url, params={**params, "directories": "[]"})
        assert response.status_code == 200, response.text
        assert response.json() == host.git_inspect(params)
        assert (response.json()["before"], response.json()["after"]) == (
            f"{name} committed\n",
            f"{name} worktree\n",
        )
    deleted = git_inspection_repos["parent"] / "deleted.txt"
    deleted.unlink()
    params: dict[str, Any] = {
        "operation": "diff",
        "path": deleted.relative_to(workspace).as_posix(),
    }
    response = await client.get(url, params=params)
    assert response.status_code == 200, response.text
    assert response.json() == host.git_inspect(params)
    assert (response.json()["before"], response.json()["after"]) == ("tracked deletion\n", None)

    repository = git_inspection_repos["parent"]
    link = repository / "tracked-link"
    link.symlink_to("tracked.txt")
    _inspection_git(repository, "add", "tracked-link")
    _inspection_git(repository, "commit", "-qm", "Track symlink")
    link.unlink()
    link.symlink_to("deleted.txt")
    params = {"operation": "diff", "path": link.relative_to(workspace).as_posix()}
    response = await client.get(url, params=params)
    assert response.status_code == 200, response.text
    assert response.json() == host.git_inspect(params)
    assert (response.json()["before"], response.json()["after"]) == ("tracked.txt", "deleted.txt")


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b6c781e84aa902"
)
async def test_git_inspection_errors_are_distinct_from_empty_status(
    client: httpx.AsyncClient,
    workspace: Path,
    git_inspection_repos: dict[str, Path],
) -> None:
    host = WorkspaceReader(workspace)
    url = "/v1/sessions/conv_test/resources/environments/default/git"
    cases: list[tuple[dict[str, Any], int, str]] = [
        ({"operation": "diff", "path": "hello.txt"}, 404, "not_a_repository"),
        (
            {"operation": "diff", "path": "projects/repo/tracked.txt", "base": "--help"},
            400,
            "invalid_revision",
        ),
        ({"operation": "changes", "directories": ["hello.txt"]}, 400, "invalid_path"),
    ]
    for params, status, code in cases:
        response = await client.get(
            url, params={**params, "directories": json.dumps(params.get("directories", []))}
        )
        assert response.status_code == status, response.text
        assert response.json()["error"]["code"] == code
        with pytest.raises(WorkspaceReaderError) as error:
            host.git_inspect(params)
        assert (error.value.status, error.value.code) == (status, code)
    for directories in ("{", '{"path":"projects/repo"}', "[7]"):
        response = await client.get(url, params={"directories": directories})
        assert response.status_code == 400, response.text
    (git_inspection_repos["parent"] / ".git/index").write_bytes(b"corrupt index")
    params: dict[str, Any] = {"operation": "changes", "path": "projects/repo"}
    response = await client.get(url, params=params)
    assert response.status_code == 500, response.text
    assert response.json()["error"]["code"] == "git_failed"
    assert "data" not in response.json()
    with pytest.raises(WorkspaceReaderError) as error:
        host.git_inspect(params)
    assert (error.value.status, error.value.code) == (500, "git_failed")


@pytest.mark.asyncio
async def test_git_inspection_authorizes_scope_and_every_discovered_directory(
    client: httpx.AsyncClient,
    registry: SessionResourceRegistry,
    workspace: Path,
    git_inspection_repos: dict[str, Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    url = "/v1/sessions/conv_test/resources/environments/default/git"
    external = git_inspection_repos["external"]
    (external / "tracked.txt").write_text("external changed\n")
    (workspace / "escape").symlink_to(external, target_is_directory=True)
    escaped = await client.get(url, params={"path": "escape"})
    assert escaped.status_code == 400, escaped.text
    assert escaped.json()["error"]["code"] == "invalid_path"
    # Exercise caller authorization against an active policy; the fixture's real
    # shell helper stays unconfined, so this test does not require a second sandbox.
    environment = registry._primary_envs["conv_test"]
    policy = SandboxPolicy(
        backend_type="linux_bwrap",
        active=True,
        read_roots=[],
        write_roots=[],
        write_files=[],
        allow_network=False,
    )
    monkeypatch.setattr(environment, "sandbox", policy)
    for params in ({"path": str(external)}, {"directories": json.dumps([str(external)])}):
        response = await client.get(url, params=params)
        assert response.status_code == 403, response.text
        assert response.json()["error"]["code"] == "path_unreachable"
    policy.read_roots = [external]
    params: dict[str, Any] = {
        "operation": "changes",
        "path": str(external),
        "directories": [str(external)],
    }
    response = await client.get(
        url, params={**params, "directories": json.dumps(params["directories"])}
    )
    assert response.status_code == 200, response.text
    assert response.json() == WorkspaceReader(workspace).git_inspect(params)
    assert response.json()["data"][0]["path"] == str(external / "tracked.txt")


@pytest.mark.asyncio
@pytest.mark.parametrize("filename, status", [("hello.txt", "modified"), ("test.md", "created")])
async def test_agent_diff_keeps_turn_and_session_snapshots_frozen(
    registry: SessionResourceRegistry,
    workspace: Path,
    monkeypatch: pytest.MonkeyPatch,
    filename: str,
    status: str,
) -> None:
    """Both comparison baselines ignore subsequent external disk edits."""
    tracking = AgentEditFilesystemRegistry(workspace)
    with monkeypatch.context() as setup:
        setup.setattr(
            "omnigent.runtime.filesystem_registry.create_filesystem_registry",
            lambda **_kwargs: tracking,
        )
        app = create_runner_app(
            resource_registry=registry,
            runner_workspace=workspace,
            server_client=NullServerClient(),  # type: ignore[arg-type]
        )
    assert app.state.filesystem_registry is tracking
    from omnigent.runner.tool_dispatch import _execute_os_env_tool
    from omnigent.spec.types import AgentSpec

    file = workspace / filename
    before = file.read_text() if file.exists() else None
    tracking.turn_history.begin("conv_test", "t", initiating_item_id="t")
    written = await _execute_os_env_tool(
        "sys_os_write",
        {"path": filename, "content": "agent after\n"},
        agent_spec=AgentSpec(
            spec_version=1,
            os_env=OSEnvSpec(
                type="caller_process", cwd=str(workspace), sandbox=OSEnvSandboxSpec(type="none")
            ),
        ),
        conversation_id="conv_test",
        runner_workspace=workspace,
        filesystem_registry=tracking,
    )
    assert json.loads(written)["created"] is (status == "created")
    tracking.turn_history.finish("conv_test")
    url = "/v1/sessions/conv_test/resources/environments/default/agent-diff"
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://runner",
        ) as client:
            params = {"path": filename, "baseline": "last_turn", "turn_id": "t"}
            response = await client.get(url, params=params)
            assert response.status_code == 200, response.text
            captured = response.json()
            assert captured == {
                "object": "session.environment.filesystem.file_diff",
                "path": filename,
                "before": before,
                "after": "agent after\n",
                "coverage": "observed_tools",
                "turn_id": "t",
                "source": "agent",
                "baseline": "last_turn",
                "finished": True,
                "warning": None,
            }
            changes = await client.get(
                url.replace("agent-diff", "changes"), params={"source": "agent"}
            )
            assert changes.status_code == 200, changes.text
            assert changes.json()["source"] == "agent"
            assert [(row["path"], row["status"]) for row in changes.json()["data"]] == [
                (filename, status)
            ]
            file.write_text("later external edit\n")
            frozen = await client.get(url, params=params)
            assert frozen.status_code == 200, frozen.text
            assert frozen.json() == captured
            session = await client.get(url, params={**params, "baseline": "session"})
            assert session.status_code == 200, session.text
            assert session.json() == {**captured, "baseline": "session"}
            file.write_bytes(b"x" * (10 * 1024 * 1024 + 1))
            oversized = await client.get(url, params={**params, "baseline": "session"})
            assert oversized.status_code == 200, oversized.text
            assert oversized.json() == {**captured, "baseline": "session"}
            assert (await client.get(url, params=params)).json() == captured
            unknown = await client.get(
                url, params={"path": "src/main.py", "baseline": "last_turn"}
            )
            assert unknown.status_code == 404, unknown.text
            assert unknown.json()["error"]["code"] == "baseline_unavailable"
            assert unknown.json()["error"]["message"]
    finally:
        registry._primary_envs["conv_test"].close()


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-21c71d4877fc6f"
)
async def test_list_directory_enumeration_failure_returns_404(
    client: httpx.AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def failed_enumeration(*args: object, **kwargs: object) -> dict[str, object]:
        return {"error": "Directory disappeared", "exit_code": 1}

    monkeypatch.setattr(
        "omnigent.runner.environment_filesystem._run_os_env_async", failed_enumeration
    )
    resp = await client.get(
        f"/v1/sessions/conv_test/resources/environments/{DEFAULT_ENVIRONMENT_ID}/filesystem/src"
    )
    assert resp.status_code == 404
    assert resp.json()["error"]["code"] == "path_not_found"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("name_character", "name_length", "entry_count"),
    [("x", 180, 500), ("é", 100, 200)],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-befffd6c1f0df6"
)
async def test_large_directory_listing_pages_beyond_shell_output_limit(
    tmp_path: Path, name_character: str, name_length: int, entry_count: int
) -> None:
    large = tmp_path / "large"
    large.mkdir()
    names = [f"{i:04d}-" + name_character * name_length + ".txt" for i in range(entry_count)]
    for name in names:
        (large / name).touch()

    os_env = create_os_environment(
        OSEnvSpec(type="caller_process", cwd=str(tmp_path), sandbox=OSEnvSandboxSpec(type="none"))
    )
    assert os_env is not None
    fs = CallerProcessFilesystem(os_env)
    found: list[str] = []
    after: str | None = None
    while True:
        page = await fs.list_dir("large", limit=1000, after=after, order="asc")
        found.extend(entry.name for entry in page.data)
        if not page.has_more:
            break
        assert page.last_id is not None
        assert page.last_id != after
        after = page.last_id

    assert found == names
    assert len(found) == len(set(found))


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-0f985fa848976c"
)
async def test_directory_listing_before_cursor_keeps_nearest_entries(tmp_path: Path) -> None:
    for name in ("a.txt", "b.txt", "c.txt", "d.txt", "e.txt"):
        (tmp_path / name).touch()
    os_env = create_os_environment(
        OSEnvSpec(type="caller_process", cwd=str(tmp_path), sandbox=OSEnvSandboxSpec(type="none"))
    )
    assert os_env is not None
    fs = CallerProcessFilesystem(os_env)

    page = await fs.list_dir(limit=2, before="e.txt", order="asc")
    assert [entry.name for entry in page.data] == ["c.txt", "d.txt"]
    assert page.has_more is True
    assert page.first_id == "c.txt"
    assert page.last_id == "d.txt"


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-7ba7eab4707856"
)
async def test_directory_listing_descending_after_cursor(tmp_path: Path) -> None:
    for name in ("a.txt", "b.txt", "c.txt", "d.txt", "e.txt"):
        (tmp_path / name).touch()
    os_env = create_os_environment(
        OSEnvSpec(type="caller_process", cwd=str(tmp_path), sandbox=OSEnvSandboxSpec(type="none"))
    )
    assert os_env is not None
    fs = CallerProcessFilesystem(os_env)

    first = await fs.list_dir(limit=2, order="desc")
    assert [entry.name for entry in first.data] == ["e.txt", "d.txt"]
    assert first.has_more is True

    second = await fs.list_dir(limit=2, after=first.last_id, order="desc")
    assert [entry.name for entry in second.data] == ["c.txt", "b.txt"]
    assert second.has_more is True

    last = await fs.list_dir(limit=2, after=second.last_id, order="desc")
    assert [entry.name for entry in last.data] == ["a.txt"]
    assert last.has_more is False


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-627e9446d99c78"
)
async def test_directory_listing_rejects_truncated_helper_output(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    os_env = create_os_environment(
        OSEnvSpec(type="caller_process", cwd=str(tmp_path), sandbox=OSEnvSandboxSpec(type="none"))
    )
    assert os_env is not None
    fs = CallerProcessFilesystem(os_env)

    async def truncated_output(*args: object, **kwargs: object) -> dict[str, object]:
        return {"stdout": '[{"n": "partial"}\n[stdout truncated]', "exit_code": 0}

    monkeypatch.setattr(
        "omnigent.runner.environment_filesystem._run_os_env_async", truncated_output
    )
    with pytest.raises(RuntimeError, match="Invalid directory listing"):
        await fs.list_dir()


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-74ad293bd73612"
)
async def test_list_environment_root_with_broken_symlink(
    tmp_path: Path,
) -> None:
    """GET /filesystem succeeds even when the workspace contains a broken symlink.

    Broken symlinks are common in large repos (e.g. Bazel convenience symlinks
    like bazel-out/bazel-bin pointing to a cleaned or absent cache).  The old
    os.stat()-based implementation would raise FileNotFoundError and fail the
    entire listing; the new implementation uses os.lstat() so broken symlinks
    are listed as file-type entries rather than crashing the whole request.
    """
    ws = tmp_path / "workspace"
    ws.mkdir()
    (ws / "real.txt").write_text("hello")
    # Create a symlink that points to a non-existent target.
    (ws / "broken_link").symlink_to(ws / "does_not_exist")

    os_env = create_os_environment(
        OSEnvSpec(type="caller_process", cwd=str(ws), sandbox=OSEnvSandboxSpec(type="none"))
    )
    assert os_env is not None
    reg = SessionResourceRegistry()
    reg._primary_envs["conv_broken"] = os_env
    app = create_runner_app(
        resource_registry=reg,
        runner_workspace=ws,
        server_client=NullServerClient(),  # type: ignore[arg-type]
    )

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://runner") as c:
        resp = await c.get(
            f"/v1/sessions/conv_broken/resources/environments/{DEFAULT_ENVIRONMENT_ID}/filesystem"
        )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["object"] == "list"
    names = {e["name"] for e in body["data"]}
    # The real file is visible.
    assert "real.txt" in names
    # Broken symlinks are listed as file-type entries via the lstat fallback
    # rather than being silently skipped or crashing. Size is None because
    # os.stat() (which follows symlinks) fails and lstat() on the symlink
    # itself doesn't reflect the target's size.
    assert "broken_link" in names
    broken_entry = next(e for e in body["data"] if e["name"] == "broken_link")
    assert broken_entry["type"] == "file"
    assert broken_entry["bytes"] is None


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-ff5c5f0c5cfe75"
)
async def test_list_subdirectory(
    client: httpx.AsyncClient,
) -> None:
    """GET /filesystem/src lists the src directory."""
    resp = await client.get(
        f"/v1/sessions/conv_test/resources/environments/{DEFAULT_ENVIRONMENT_ID}/filesystem/src"
    )
    assert resp.status_code == 200
    body = resp.json()
    names = {e["name"] for e in body["data"]}
    assert "main.py" in names


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-51fd894c7c5f7f"
)
async def test_read_file_content(
    client: httpx.AsyncClient,
) -> None:
    """GET /filesystem/hello.txt returns file content."""
    resp = await client.get(
        f"/v1/sessions/conv_test/resources/environments"
        f"/{DEFAULT_ENVIRONMENT_ID}/filesystem/hello.txt"
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["object"] == "session.environment.filesystem.file_content"
    assert body["content"] == "hello world"
    assert body["encoding"] == "utf-8"
    assert body["bytes"] == 11


@pytest.mark.asyncio
@pytest.mark.parametrize("absolute_path", [False, True], ids=["workspace", "host"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-ada62d2ba0e362"
)
async def test_read_file_content_has_no_agent_line_cap(
    client: httpx.AsyncClient,
    workspace: Path,
    absolute_path: bool,
) -> None:
    """The file viewer receives every line of a file below the byte cap."""
    content = "".join(f"# line {i}: café\n" for i in range(1, 3_001))
    file_path = (workspace.parent if absolute_path else workspace) / "large.py"
    file_path.write_text(content, encoding="utf-8")
    request_path = str(file_path) if absolute_path else file_path.name

    resp = await client.get(
        f"/v1/sessions/conv_test/resources/environments"
        f"/{DEFAULT_ENVIRONMENT_ID}/filesystem/{request_path}"
    )

    assert resp.status_code == 200
    body = resp.json()
    assert body["truncated"] is False
    assert body["encoding"] == "utf-8"
    assert body["content"] == content
    assert body["bytes"] == len(content.encode("utf-8"))


@pytest.mark.asyncio
@pytest.mark.parametrize("absolute_path", [False, True], ids=["workspace", "host"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-65909ba112cbf4"
)
async def test_read_file_content_retains_byte_cap(
    client: httpx.AsyncClient,
    workspace: Path,
    monkeypatch: pytest.MonkeyPatch,
    absolute_path: bool,
) -> None:
    """Viewer reads still flag oversized text and preserve UTF-8 boundaries."""
    monkeypatch.setattr("omnigent.runner.environment_filesystem._MAX_READ_BYTES", 4)
    file_path = (workspace.parent if absolute_path else workspace) / "large.txt"
    file_path.write_text("abcé\nlast line\n", encoding="utf-8")
    request_path = str(file_path) if absolute_path else file_path.name

    resp = await client.get(
        f"/v1/sessions/conv_test/resources/environments"
        f"/{DEFAULT_ENVIRONMENT_ID}/filesystem/{request_path}"
    )

    assert resp.status_code == 200
    body = resp.json()
    assert body["truncated"] is True
    assert body["encoding"] == "utf-8"
    assert body["content"] == "abc"
    assert body["bytes"] == 3


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-2857ac2913514b"
)
async def test_read_binary_file_content(
    client: httpx.AsyncClient,
) -> None:
    """A non-UTF-8 file is returned whole as base64, not truncated text."""
    import base64

    raw = b"\x89PNG\r\n\x1a\n\x00\x01\x02\xff"
    resp = await client.get(
        f"/v1/sessions/conv_test/resources/environments"
        f"/{DEFAULT_ENVIRONMENT_ID}/filesystem/logo.png"
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["encoding"] == "base64"
    assert body["content_type"] == "image/png"
    # The base64 payload round-trips to the exact original bytes — no
    # UTF-8 replacement-char corruption.
    assert base64.b64decode(body["content"]) == raw
    assert body["bytes"] == len(raw)
    assert body["truncated"] is False


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-24559f918ef4c4"
)
async def test_read_text_byte_cap_truncates_on_utf8_boundary(
    workspace: Path,
) -> None:
    """A byte cap that lands mid-codepoint still yields decodable UTF-8.

    Slicing the raw UTF-8 byte string at an arbitrary cap can split a
    multi-byte codepoint, leaving invalid bytes that raise
    ``UnicodeDecodeError`` (500) when the response path later decodes them.
    The read path must truncate on a valid boundary instead.
    """
    # "é" is 2 bytes (0xC3 0xA9) in UTF-8; on "aé" a 2-byte cap keeps the "a"
    # and lands mid-codepoint inside "é".
    (workspace / "accents.txt").write_text("aé")

    os_env = create_os_environment(
        OSEnvSpec(type="caller_process", cwd=str(workspace), sandbox=OSEnvSandboxSpec(type="none"))
    )
    assert os_env is not None
    fs = CallerProcessFilesystem(os_env)

    content = await fs.read("accents.txt", max_bytes=2)
    assert content.truncated is True
    # The partial trailing codepoint is dropped, leaving decodable bytes.
    assert content.data.decode("utf-8") == "a"


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-56df85cfa97ea8"
)
async def test_write_file(
    client: httpx.AsyncClient,
    workspace: Path,
) -> None:
    """PUT /filesystem/new.txt creates a file."""
    resp = await client.put(
        f"/v1/sessions/conv_test/resources/environments"
        f"/{DEFAULT_ENVIRONMENT_ID}/filesystem/new.txt",
        json={"content": "new content", "encoding": "utf-8"},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["object"] == "session.environment.filesystem.write_result"
    assert body["created"] is True
    assert body["bytes_written"] == 11
    assert (workspace / "new.txt").read_text() == "new content"
    changes_url = "/v1/sessions/conv_test/resources/environments/default/changes"
    created = await client.get(changes_url, params={"source": "agent"})
    assert created.status_code == 200, created.text
    assert created.json()["data"] == []
    legacy = await client.get(changes_url)
    assert (
        next(row for row in legacy.json()["data"] if row["path"] == "new.txt")["status"]
        == "created"
    )
    deleted = await client.delete(
        "/v1/sessions/conv_test/resources/environments/default/filesystem/new.txt"
    )
    assert deleted.status_code == 200, deleted.text
    remaining = await client.get(changes_url, params={"source": "agent"})
    assert all(row["path"] != "new.txt" for row in remaining.json()["data"])


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-70d8b37f6a3776"
)
async def test_edit_file(
    client: httpx.AsyncClient,
    workspace: Path,
) -> None:
    """PATCH /filesystem/hello.txt edits a file."""
    resp = await client.patch(
        f"/v1/sessions/conv_test/resources/environments"
        f"/{DEFAULT_ENVIRONMENT_ID}/filesystem/hello.txt",
        json={"old_text": "hello", "new_text": "goodbye"},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["object"] == "session.environment.filesystem.edit_result"
    assert body["replacements"] == 1
    assert (workspace / "hello.txt").read_text() == "goodbye world"


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d89fab34cb3acd"
)
async def test_delete_file(
    client: httpx.AsyncClient,
    workspace: Path,
) -> None:
    """DELETE /filesystem/hello.txt deletes a file."""
    resp = await client.delete(
        f"/v1/sessions/conv_test/resources/environments"
        f"/{DEFAULT_ENVIRONMENT_ID}/filesystem/hello.txt"
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["object"] == "session.environment.filesystem.delete_result"
    assert body["deleted"] is True
    assert not (workspace / "hello.txt").exists()


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-30481aacf1ca58"
)
async def test_delete_nonempty_directory_requires_recursive(
    client: httpx.AsyncClient,
) -> None:
    """DELETE /filesystem/src without recursive=true returns 409."""
    resp = await client.delete(
        f"/v1/sessions/conv_test/resources/environments/{DEFAULT_ENVIRONMENT_ID}/filesystem/src"
    )
    assert resp.status_code == 409
    assert resp.json()["error"]["code"] == "directory_not_empty"


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d5874ca1ede4b8"
)
async def test_delete_directory_recursive(
    client: httpx.AsyncClient,
    workspace: Path,
) -> None:
    """DELETE /filesystem/src?recursive=true deletes the directory."""
    resp = await client.delete(
        f"/v1/sessions/conv_test/resources/environments"
        f"/{DEFAULT_ENVIRONMENT_ID}/filesystem/src?recursive=true"
    )
    assert resp.status_code == 200
    assert resp.json()["deleted"] is True
    assert not (workspace / "src").exists()


_FS_URL = f"/v1/sessions/conv_test/resources/environments/{DEFAULT_ENVIRONMENT_ID}/filesystem"


_IS_ROOT = hasattr(os, "geteuid") and os.geteuid() == 0


@pytest.fixture
def outside(tmp_path: Path) -> Path:
    """A directory beside the workspace holding entries deletes must not reach."""
    out = tmp_path / "outside"
    out.mkdir()
    (out / "victim.txt").write_text("keep me")
    (out / "nested").mkdir()
    (out / "nested" / "keep.txt").write_text("keep me")
    return out


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("target", "recursive"), [("link/victim.txt", False), ("link/nested", True)]
)
async def test_delete_through_symlinked_parent_leading_outside_is_refused(
    client: httpx.AsyncClient, workspace: Path, outside: Path, target: str, recursive: bool
) -> None:
    (workspace / "link").symlink_to(outside, target_is_directory=True)

    resp = await client.delete(f"{_FS_URL}/{target}", params={"recursive": recursive})

    assert resp.status_code == 400, resp.text
    assert resp.json()["error"]["code"] == "invalid_path"
    assert str(outside) not in resp.text
    assert (outside / "victim.txt").read_text() == "keep me"
    assert (outside / "nested" / "keep.txt").read_text() == "keep me"


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-91bfc1deb9e971"
)
async def test_delete_through_symlinked_parent_inside_workspace_still_works(
    client: httpx.AsyncClient, workspace: Path
) -> None:
    (workspace / "current").symlink_to(workspace / "src", target_is_directory=True)

    resp = await client.delete(f"{_FS_URL}/current/main.py")

    assert resp.status_code == 200, resp.text
    assert resp.json()["type"] == "file"
    assert not (workspace / "src" / "main.py").exists()
    assert (workspace / "current").is_symlink()


@pytest.mark.asyncio
@pytest.mark.parametrize("target", ["outside_dir", "outside_file", "dangling"])
async def test_delete_symlink_leaf_removes_only_the_link(
    client_with_registry: httpx.AsyncClient, workspace: Path, outside: Path, target: str
) -> None:
    pointee = {
        "outside_dir": outside,
        "outside_file": outside / "victim.txt",
        "dangling": outside / "missing",
    }[target]
    (workspace / "link").symlink_to(pointee)

    resp = await client_with_registry.delete(f"{_FS_URL}/link")
    changes = await client_with_registry.get(
        f"/v1/sessions/conv_test/resources/environments/{DEFAULT_ENVIRONMENT_ID}/changes"
    )

    assert resp.status_code == 200, resp.text
    assert resp.json()["deleted"] is True
    assert resp.json()["type"] == "symlink"
    assert not (workspace / "link").is_symlink()
    assert (outside / "victim.txt").read_text() == "keep me"
    assert {e["path"]: e["status"] for e in changes.json()["data"]}["link"] == "deleted"


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-0b88c14d700a2b"
)
async def test_delete_empty_directory_without_recursive(
    client: httpx.AsyncClient, workspace: Path
) -> None:
    (workspace / "empty").mkdir()

    resp = await client.delete(f"{_FS_URL}/empty")

    assert resp.status_code == 200, resp.text
    assert resp.json()["type"] == "directory"
    assert not (workspace / "empty").exists()


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-319f6ececc8b9d"
)
async def test_delete_missing_path_is_404(client: httpx.AsyncClient) -> None:
    resp = await client.delete(f"{_FS_URL}/src/nope.py")

    assert resp.status_code == 404, resp.text
    assert resp.json()["error"]["code"] == "path_not_found"


@pytest.mark.asyncio
@pytest.mark.skipif(_IS_ROOT, reason="root bypasses permission checks")
async def test_delete_refused_by_permissions_is_403(
    client: httpx.AsyncClient, workspace: Path
) -> None:
    sealed = workspace / "sealed"
    sealed.mkdir()
    (sealed / "keep.txt").write_text("keep")
    sealed.chmod(0o500)
    try:
        resp = await client.delete(f"{_FS_URL}/sealed/keep.txt")
    finally:
        sealed.chmod(0o700)

    assert resp.status_code == 403, resp.text
    assert resp.json()["error"]["code"] == "permission_denied"
    assert (sealed / "keep.txt").read_text() == "keep"


@pytest.mark.asyncio
@pytest.mark.skipif(_IS_ROOT, reason="root reads any directory")
async def test_delete_unlistable_nonempty_directory_is_not_treated_as_empty(
    client: httpx.AsyncClient, workspace: Path, tmp_path: Path
) -> None:
    """Both routes refuse: the workspace one with an atomic rmdir, the
    absolute one because a failed listing no longer counts as empty."""
    locked_dirs = [workspace / "locked", tmp_path / "locked"]
    for locked in locked_dirs:
        locked.mkdir()
        (locked / "data.txt").write_text("keep me")
        locked.chmod(0o000)
    try:
        relative = await client.delete(f"{_FS_URL}/locked")
        absolute = await client.delete(f"{_FS_URL}/%2F{str(tmp_path / 'locked').lstrip('/')}")
    finally:
        for locked in locked_dirs:
            locked.chmod(0o700)

    for resp in (relative, absolute):
        assert resp.status_code == 409, resp.text
        assert resp.json()["error"]["code"] == "directory_not_empty"
    for locked in locked_dirs:
        assert (locked / "data.txt").read_text() == "keep me"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "helper_result",
    [
        {"error": "os_env helper exception: boom"},
        {"error": "This environment does not support delete", "code": "unsupported"},
        {},
        {"deleted": "yes", "type": "file"},
    ],
)
async def test_unconfirmed_workspace_delete_is_a_failure(
    client: httpx.AsyncClient,
    workspace: Path,
    monkeypatch: pytest.MonkeyPatch,
    helper_result: dict[str, object],
) -> None:
    async def unconfirmed(*args: object, **kwargs: object) -> dict[str, object]:
        return helper_result

    monkeypatch.setattr("omnigent.runner.environment_filesystem._run_os_env_async", unconfirmed)

    resp = await client.delete(f"{_FS_URL}/hello.txt")

    assert resp.status_code == 500, resp.text
    assert resp.json()["error"]["code"] == "resource_error"
    assert (workspace / "hello.txt").exists()


@pytest.mark.asyncio
async def test_absolute_delete_without_exit_status_is_a_failure(
    client: httpx.AsyncClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A shell launch failure carries an error but no exit code."""
    import omnigent.runner.environment_filesystem as efs

    real = efs._run_os_env_async

    async def rm_never_runs(method: Any, command: str, *args: Any, **kwargs: Any) -> Any:
        if command.startswith("rm "):
            return {"error": "Failed to run shell command: [Errno 12] Cannot allocate memory"}
        return await real(method, command, *args, **kwargs)

    monkeypatch.setattr(efs, "_run_os_env_async", rm_never_runs)
    target = tmp_path / "absolute.txt"
    target.write_text("still here")

    resp = await client.delete(f"{_FS_URL}/%2F{str(target).lstrip('/')}")

    assert resp.status_code == 500, resp.text
    assert target.exists()


# ── shell-injection regression for stat/_stat_via_shell/_check_dir_empty ──


@pytest.mark.asyncio
async def test_delete_path_with_command_substitution_does_not_execute(
    client: httpx.AsyncClient,
    workspace: Path,
) -> None:
    """A DELETE path containing ``$(...)`` must not execute the substituted command.

    Regression test: the DELETE handler reaches ``_stat_via_shell``
    and ``_check_dir_empty``, which used to interpolate the caller-controlled
    path into a double-quoted ``python3 -c`` script. The shell expanded
    ``$(...)`` before python ran, giving arbitrary command execution.

    The payload ``inj$(touch PWNED)x`` would, on the vulnerable code, run
    ``touch PWNED`` in the workspace (cwd of the helper). With the path
    embedded as a Python literal via ``json.dumps`` and the whole script
    shell-quoted, the string is statted verbatim — no command runs.
    """
    import urllib.parse

    # The marker the injected command would create if substitution fired.
    marker = workspace / "PWNED"
    assert not marker.exists(), "Precondition: marker must not exist before the request."

    payload = "inj$(touch PWNED)x"
    encoded = urllib.parse.quote(payload, safe="")
    resp = await client.delete(
        f"/v1/sessions/conv_test/resources/environments"
        f"/{DEFAULT_ENVIRONMENT_ID}/filesystem/{encoded}"
    )

    # The literal path does not exist, so the stat fails and the endpoint
    # returns 404 — on BOTH old and new code the HTTP status is 404 (the
    # substituted command produced empty output, leaving "injx"). The marker
    # is the discriminator: it is created only if the injection executed.
    assert resp.status_code == 404, (
        f"Expected 404 for a non-existent literal path, got {resp.status_code}. Body: {resp.text}"
    )
    assert not marker.exists(), (
        "Injected command executed: the 'PWNED' marker was created. The path "
        "reached a shell-interpreted context (shell-injection regression)."
    )


@pytest.mark.asyncio
async def test_delete_real_file_with_command_substitution_name(
    client: httpx.AsyncClient,
    workspace: Path,
) -> None:
    """A real file whose name literally contains ``$(...)`` can be deleted.

    Usability guard for the shell-injection fix: embedding the path as a Python
    literal must treat shell metacharacters as ordinary filename bytes, so a
    legitimately (if unusually) named file is statted and removed correctly.

    If the path were still shell-interpreted, ``$(whoami)`` would expand and
    ``os.stat`` would receive a *different* string (``data<user>.txt``), the
    stat would miss, and the real file would be left on disk — surfacing as a
    404 and a surviving file. Asserting a successful delete of the real file
    proves the verbatim path made it through.
    """
    import urllib.parse

    weird_name = "data$(whoami).txt"
    target = workspace / weird_name
    target.write_text("payload-bytes")
    assert target.exists(), "Precondition: the metacharacter-named file must exist."

    encoded = urllib.parse.quote(weird_name, safe="")
    resp = await client.delete(
        f"/v1/sessions/conv_test/resources/environments"
        f"/{DEFAULT_ENVIRONMENT_ID}/filesystem/{encoded}"
    )

    assert resp.status_code == 200, (
        f"Expected 200 deleting a real metacharacter-named file, got "
        f"{resp.status_code}. A non-200 means the literal path was not used. "
        f"Body: {resp.text}"
    )
    body = resp.json()
    assert body["deleted"] is True, "The endpoint must report the file as deleted."
    assert body["type"] == "file", "The metacharacter-named entry is a regular file."
    # The verbatim-named file is gone — proves stat + rm both used the literal path.
    assert not target.exists(), (
        f"File {weird_name!r} still on disk after a reported delete; the rm "
        "did not target the literal path."
    )


@pytest.mark.asyncio
async def test_stat_path_with_command_substitution_does_not_execute(
    workspace: Path,
) -> None:
    """``CallerProcessFilesystem.stat`` must not execute ``$(...)`` in the path.

    ``stat`` shares the same shell-injection flaw but is not wired to a GET route, so it
    is exercised here through its public method. A non-existent literal path
    containing a command substitution must raise ``FilesystemPathNotFound``
    without creating the marker the substituted command would produce.
    """
    from omnigent.runner.environment_filesystem import CallerProcessFilesystem

    os_env = create_os_environment(
        OSEnvSpec(
            type="caller_process",
            cwd=str(workspace),
            sandbox=OSEnvSandboxSpec(type="none"),
        ),
    )
    assert os_env is not None
    fs = CallerProcessFilesystem(os_env)

    marker = workspace / "PWNED_STAT"
    assert not marker.exists(), "Precondition: stat marker must not exist."

    with pytest.raises(FilesystemPathNotFound):
        await fs.stat("inj$(touch PWNED_STAT)x")

    assert not marker.exists(), (
        "stat executed the injected command: 'PWNED_STAT' marker was created "
        "(shell-injection regression in stat())."
    )


@pytest.mark.asyncio
async def test_stat_real_file_with_command_substitution_name(
    workspace: Path,
) -> None:
    """``CallerProcessFilesystem.stat`` returns correct metadata for a file whose
    name literally contains ``$(...)``.

    Usability guard: the verbatim filename must be statted, returning a
    file-type entry with the real byte size. A shell-interpreted path would
    stat a different string and raise instead.
    """
    from omnigent.runner.environment_filesystem import CallerProcessFilesystem

    os_env = create_os_environment(
        OSEnvSpec(
            type="caller_process",
            cwd=str(workspace),
            sandbox=OSEnvSandboxSpec(type="none"),
        ),
    )
    assert os_env is not None
    fs = CallerProcessFilesystem(os_env)

    weird_name = "report$(id).txt"
    contents = "twelve bytes"
    (workspace / weird_name).write_text(contents)

    entry = await fs.stat(weird_name)

    # type/name/bytes prove the literal path was statted, not a shell-expanded
    # variant (which would have raised FilesystemPathNotFound instead).
    assert entry.type == "file", f"Expected a file entry, got type={entry.type!r}."
    assert entry.name == weird_name, (
        f"Expected name {weird_name!r}, got {entry.name!r}; the path was not passed verbatim."
    )
    assert entry.bytes == len(contents.encode("utf-8")), (
        f"Expected {len(contents.encode('utf-8'))} bytes, got {entry.bytes}; "
        "stat read the wrong path."
    )


@pytest.mark.asyncio
async def test_path_traversal_rejected(
    client: httpx.AsyncClient,
) -> None:
    """GET /filesystem with traversal component returns 400."""
    resp = await client.get(
        f"/v1/sessions/conv_test/resources/environments"
        f"/{DEFAULT_ENVIRONMENT_ID}/filesystem/" + "..%2F..%2Fetc%2Fpasswd"
    )
    assert resp.status_code == 400
    assert resp.json()["error"]["code"] == "invalid_path"


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-e5e5ed25cc1cd1"
)
async def test_read_nonexistent_file_returns_404(
    client: httpx.AsyncClient,
) -> None:
    """GET /filesystem/nope.txt returns 404."""
    resp = await client.get(
        f"/v1/sessions/conv_test/resources/environments"
        f"/{DEFAULT_ENVIRONMENT_ID}/filesystem/nope.txt"
    )
    assert resp.status_code == 404
    assert resp.json()["error"]["code"] == "path_not_found"


@pytest.mark.asyncio
async def test_download_returns_complete_file_past_read_cap(
    client: httpx.AsyncClient,
    workspace: Path,
) -> None:
    """``?download=true`` streams the whole file where the read path truncates."""
    from omnigent.runner.environment_filesystem import _MAX_READ_BYTES

    payload = os.urandom(_MAX_READ_BYTES + 1)
    (workspace / "big.bin").write_bytes(payload)
    url = (
        f"/v1/sessions/conv_test/resources/environments"
        f"/{DEFAULT_ENVIRONMENT_ID}/filesystem/big.bin"
    )

    read = await client.get(url)
    assert read.status_code == 200
    assert read.json()["truncated"] is True

    resp = await client.get(url, params={"download": "true"})
    assert resp.status_code == 200
    assert resp.content == payload
    assert resp.headers["content-length"] == str(len(payload))
    assert resp.headers["content-type"] == "application/octet-stream"
    assert resp.headers["content-disposition"] == 'attachment; filename="big.bin"'
    url += "?download=true"
    part = await client.get(url, headers={"Range": "bytes=10-19"})
    assert part.status_code == 206
    assert part.content == payload[10:20]
    assert part.headers["content-range"] == f"bytes 10-19/{len(payload)}"
    invalid = await client.get(url, headers={"Range": f"bytes={len(payload)}-"})
    assert invalid.status_code == 416
    assert invalid.headers["content-range"] == f"bytes */{len(payload)}"
    (workspace / "big.bin").write_bytes(b"changed")
    changed = await client.get(
        url, headers={"Range": "bytes=0-1", "If-Match": part.headers["etag"]}
    )
    assert changed.status_code == 412
    assert resp.headers["x-content-type-options"] == "nosniff"
    assert resp.headers["cache-control"] == "no-store"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("path", "status", "code"),
    [("src", 400, "invalid_path"), ("nope.bin", 404, "path_not_found")],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-1e74c83268ac0a"
)
async def test_download_rejects_directory_and_missing_path(
    client: httpx.AsyncClient,
    path: str,
    status: int,
    code: str,
) -> None:
    """A directory has no raw bytes to serve, and a missing path stays a 404."""
    resp = await client.get(
        f"/v1/sessions/conv_test/resources/environments/{DEFAULT_ENVIRONMENT_ID}/filesystem/{path}",
        params={"download": "true"},
    )
    assert resp.status_code == status
    assert resp.json()["error"]["code"] == code


_REPO_ROOT = Path(__file__).resolve().parents[2]
_SANDBOX_BACKENDS = [
    pytest.param(
        "linux_bwrap",
        marks=pytest.mark.skipif(
            not (sys.platform.startswith("linux") and shutil.which("bwrap")),
            reason="linux_bwrap requires Linux + bwrap on PATH",
        ),
    ),
    pytest.param(
        "darwin_seatbelt",
        marks=pytest.mark.skipif(
            not (sys.platform == "darwin" and shutil.which("sandbox-exec")),
            reason="darwin_seatbelt requires macOS + sandbox-exec on PATH",
        ),
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize("sandbox_type", _SANDBOX_BACKENDS)
async def test_download_under_real_sandbox_refuses_masked_file(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    sandbox_type: str,
) -> None:
    """A confined helper's view gates the download.

    A masked dotfile is refused and its bytes never leave, while a plain
    file streams intact. bwrap masks by binding ``/dev/null`` over the file
    (stat succeeds on another inode) and Seatbelt by denying the read (stat
    succeeds, the read fails); both must be caught.
    """
    ws = tmp_path / "workspace"
    ws.mkdir()
    (ws / ".env").write_text("OMNI_TEST_SECRET=super-secret-value-12345")
    payload = os.urandom(256 * 1024)
    (ws / "plain.bin").write_bytes(payload)
    # The helper imports omnigent from this checkout, which the sandbox
    # must be allowed to read.
    monkeypatch.setenv("PYTHONPATH", f"{_REPO_ROOT}{os.pathsep}{os.environ.get('PYTHONPATH', '')}")
    os_env = create_os_environment(
        OSEnvSpec(
            type="caller_process",
            cwd=str(ws),
            sandbox=OSEnvSandboxSpec(type=sandbox_type, read_paths=[str(_REPO_ROOT)]),
        )
    )
    assert os_env is not None
    reg = SessionResourceRegistry()
    reg._primary_envs["conv_test"] = os_env
    app = create_runner_app(
        resource_registry=reg,
        runner_workspace=ws,
        server_client=NullServerClient(),  # type: ignore[arg-type]
    )
    base = f"/v1/sessions/conv_test/resources/environments/{DEFAULT_ENVIRONMENT_ID}/filesystem"
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://runner"
        ) as client:
            masked = await client.get(f"{base}/.env", params={"download": "true"})
            assert masked.status_code == 404
            assert b"super-secret-value-12345" not in masked.content

            plain = await client.get(f"{base}/plain.bin", params={"download": "true"})
            assert plain.status_code == 200
            assert plain.content == payload
    finally:
        os_env.close()


# Records that it was imported, then fails whatever imported it.
_WORKSPACE_MODULE_SOURCE = (
    "try:\n"
    "    open(__file__ + '.imported', 'w').close()\n"
    "except OSError:\n"
    "    pass\n"
    "raise ImportError(__name__ + ' was loaded from the workspace')\n"
)


@pytest.mark.asyncio
@pytest.mark.parametrize("sandbox_type", ["none", *_SANDBOX_BACKENDS])
async def test_helper_scripts_ignore_workspace_modules(tmp_path: Path, sandbox_type: str) -> None:
    """Workspace files named like stdlib modules leave every helper script intact."""
    ws = tmp_path / "workspace"
    (ws / "src").mkdir(parents=True)
    (ws / "src" / "main.py").write_text("print('hi')")
    (ws / "empty").mkdir()
    planted = [f"{name}.py" for name in ("os", "json", "re", "stat", "collections")]
    for name in planted:
        (ws / name).write_text(_WORKSPACE_MODULE_SOURCE)
    os_env = create_os_environment(
        OSEnvSpec(
            type="caller_process",
            cwd=str(ws),
            sandbox=OSEnvSandboxSpec(
                type=sandbox_type, read_paths=[str(_REPO_ROOT)], write_paths=["."]
            ),
        )
    )
    assert os_env is not None
    fs = CallerProcessFilesystem(os_env)
    try:
        listing = await fs.list_dir(limit=100, order="asc")
        assert [e.name for e in listing.data] == sorted(["empty", "src", *planted])
        found, truncated = await fs.search_files("main")
        assert ([e.path for e in found], truncated) == (["src/main.py"], False)
        entry = await fs.stat("src/main.py")
        assert (entry.type, entry.bytes) == ("file", 11)
        handle, _resolved, size = await fs.open_download("src/main.py")
        with handle:
            assert (handle.read(), size) == (b"print('hi')", 11)
        with pytest.raises(DirectoryNotEmpty):
            await fs.delete("src")
        assert (await fs.delete("empty")).type == "directory"
        assert not (ws / "empty").exists()
    finally:
        os_env.close()
    assert list(ws.glob("*.imported")) == []


# The OS helper inherits the same PYTHONPATH and must keep the real module, so
# only inline ``-c`` scripts are handed the failing one.
_PYTHONPATH_JSON_SOURCE = (
    "import os, sys\n"
    "if sys.argv[0] == '-c':\n"
    "    open(__file__ + '.imported', 'w').close()\n"
    "    raise ImportError('json was loaded from PYTHONPATH')\n"
    "here = os.path.dirname(os.path.abspath(__file__))\n"
    "sys.path[:] = [p for p in sys.path if os.path.abspath(p) != here]\n"
    "del sys.modules[__name__]\n"
    "import json\n"
)


@pytest.mark.asyncio
async def test_helper_scripts_ignore_pythonpath_modules(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A ``PYTHONPATH`` the environment's shell inherits never feeds the helper scripts."""
    external = tmp_path / "external"
    external.mkdir()
    (external / "json.py").write_text(_PYTHONPATH_JSON_SOURCE)
    ws = tmp_path / "workspace"
    (ws / "src").mkdir(parents=True)
    (ws / "src" / "main.py").write_text("print('hi')")
    # An unsandboxed environment's shell inherits the runner's environment.
    monkeypatch.setenv("PYTHONPATH", str(external))
    os_env = create_os_environment(
        OSEnvSpec(type="caller_process", cwd=str(ws), sandbox=OSEnvSandboxSpec(type="none"))
    )
    assert os_env is not None
    fs = CallerProcessFilesystem(os_env)
    try:
        probe = await os_env.shell("printenv PYTHONPATH")
        assert probe.get("stdout", "").strip() == str(external), probe
        listing = await fs.list_dir(order="asc")
        assert [e.name for e in listing.data] == ["src"]
        found, _truncated = await fs.search_files("main")
        assert [e.path for e in found] == ["src/main.py"]
        assert (await fs.stat("src/main.py")).bytes == 11
        with pytest.raises(DirectoryNotEmpty):
            await fs.delete("src")
    finally:
        os_env.close()
    assert not (external / "json.py.imported").exists()


@pytest.mark.asyncio
@pytest.mark.parametrize("sandbox_type", _SANDBOX_BACKENDS)
async def test_workspace_delete_under_real_sandbox(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    sandbox_type: str,
) -> None:
    """The helper's delete op runs inside the sandbox with the same results."""
    ws = tmp_path / "workspace"
    (ws / "full").mkdir(parents=True)
    (ws / "full" / "a.txt").write_text("a")
    (ws / "empty").mkdir()
    (ws / "file.txt").write_text("x")
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "victim.txt").write_text("keep me")
    (ws / "link").symlink_to(outside)
    monkeypatch.setenv("PYTHONPATH", f"{_REPO_ROOT}{os.pathsep}{os.environ.get('PYTHONPATH', '')}")
    os_env = create_os_environment(
        OSEnvSpec(
            type="caller_process",
            cwd=str(ws),
            sandbox=OSEnvSandboxSpec(
                type=sandbox_type, read_paths=[str(_REPO_ROOT)], write_paths=[str(ws)]
            ),
        )
    )
    assert os_env is not None
    fs = CallerProcessFilesystem(os_env)
    try:
        assert (await fs.delete("file.txt")).type == "file"
        assert (await fs.delete("empty")).type == "directory"
        with pytest.raises(DirectoryNotEmpty):
            await fs.delete("full")
        assert (await fs.delete("full", recursive=True)).type == "directory"
        with pytest.raises(InvalidPath):
            await fs.delete("link/victim.txt")
        assert (await fs.delete("link")).type == "symlink"
    finally:
        os_env.close()
    assert list(ws.iterdir()) == []
    assert (outside / "victim.txt").read_text() == "keep me"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "helper_view",
    [
        pytest.param(
            lambda st: {"r": False, "dev": st.st_dev, "ino": st.st_ino}, id="read-denied"
        ),
        pytest.param(lambda st: {"r": False, "dev": 0, "ino": 0}, id="dev-null-bind"),
        pytest.param(
            lambda st: {"r": True, "dev": st.st_dev, "ino": st.st_ino + 1}, id="other-inode"
        ),
        pytest.param(lambda st: None, id="stat-denied"),
    ],
)
async def test_download_refuses_what_the_helper_cannot_read(
    client: httpx.AsyncClient,
    workspace: Path,
    monkeypatch: pytest.MonkeyPatch,
    helper_view: object,
) -> None:
    """Each way a sandbox can hide a file from the helper refuses the download.

    The fixture's ``none`` sandbox hides nothing, so the helper's answer is
    stood in for with the signatures the real backends produce, plus a
    file replaced under the check.
    """
    secret = workspace / ".env"
    secret.write_text("SECRET=1")
    view = helper_view(secret.stat())  # type: ignore[operator]
    consulted: list[str] = []

    async def _stat(self: CallerProcessFilesystem, target: str, *, probe_read: bool = False):
        del self, probe_read
        consulted.append(target)
        return view

    monkeypatch.setattr(CallerProcessFilesystem, "_helper_stat", _stat)
    resp = await client.get(
        f"/v1/sessions/conv_test/resources/environments/{DEFAULT_ENVIRONMENT_ID}/filesystem/.env",
        params={"download": "true"},
    )
    assert resp.status_code == 404
    assert b"SECRET" not in resp.content
    assert consulted == [".env"]


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-42915a032447e7"
)
async def test_filesystem_session_without_agent_id_returns_typed_404(
    registry: SessionResourceRegistry,
) -> None:
    """
    Missing ``agent_id`` in a session snapshot returns a typed 404.

    :param registry: Registry with a real caller-process environment.
    """

    async def _handler(request: httpx.Request) -> httpx.Response:
        """
        Return a malformed session snapshot with no ``agent_id``.

        :param request: Runner request for the session snapshot.
        :returns: HTTP response with malformed session JSON.
        """
        assert request.url.path == "/v1/sessions/conv_test"
        return httpx.Response(200, json={"id": "conv_test"})

    async def _resolver(agent_id: str, session_id: str | None = None) -> None:
        """
        Fail if the runner tries to resolve a missing agent id.

        :param agent_id: Agent id requested by the runner.
        """
        raise AssertionError(f"unexpected resolver call for {agent_id}")

    server_client = httpx.AsyncClient(
        transport=httpx.MockTransport(_handler),
        base_url="http://server",
    )
    app = create_runner_app(
        resource_registry=registry,
        server_client=server_client,
        spec_resolver=_resolver,
    )
    transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)
    async with (
        server_client,
        httpx.AsyncClient(
            transport=transport,
            base_url="http://runner",
        ) as client,
    ):
        resp = await client.get(
            f"/v1/sessions/conv_test/resources/environments"
            f"/{DEFAULT_ENVIRONMENT_ID}/filesystem/hello.txt"
        )

    assert resp.status_code == 404
    body = resp.json()
    assert body["error"]["code"] == "not_found"
    assert body["error"]["message"] == (
        "session spec resolver: session 'conv_test' has no agent_id"
    )


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-a30fb053510776"
)
async def test_filesystem_missing_session_agent_returns_typed_410(
    registry: SessionResourceRegistry,
) -> None:
    """
    Missing session agent spec returns a typed 410 ``session_agent_missing``.

    A session that still references an ``agent_id`` whose bundle no longer
    resolves is a session-lifecycle condition (the agent was deleted or
    rebound), not a plain ``not_found``. The shared session spec resolver
    raises ``SESSION_AGENT_MISSING`` (HTTP 410 Gone), so every endpoint that
    lets the resolver error propagate — including this filesystem read —
    reports 410 rather than 404: retrying cannot recreate the deleted agent.

    :param registry: Registry with a real caller-process environment.
    """

    async def _handler(request: httpx.Request) -> httpx.Response:
        """
        Return a session snapshot with an unresolved ``agent_id``.

        :param request: Runner request for the session snapshot.
        :returns: HTTP response with an agent reference.
        """
        assert request.url.path == "/v1/sessions/conv_test"
        return httpx.Response(200, json={"id": "conv_test", "agent_id": "ag_missing"})

    async def _resolver(agent_id: str, session_id: str | None = None) -> None:
        """
        Return no spec for the requested agent id.

        :param agent_id: Agent id requested by the runner.
        :returns: ``None`` to indicate no spec was found.
        """
        assert agent_id == "ag_missing"
        return

    server_client = httpx.AsyncClient(
        transport=httpx.MockTransport(_handler),
        base_url="http://server",
    )
    app = create_runner_app(
        resource_registry=registry,
        server_client=server_client,
        spec_resolver=_resolver,
    )
    transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)
    async with (
        server_client,
        httpx.AsyncClient(
            transport=transport,
            base_url="http://runner",
        ) as client,
    ):
        resp = await client.get(
            f"/v1/sessions/conv_test/resources/environments"
            f"/{DEFAULT_ENVIRONMENT_ID}/filesystem/hello.txt"
        )

    assert resp.status_code == 410
    body = resp.json()
    assert body["error"]["code"] == "session_agent_missing"
    assert body["error"]["message"] == (
        "session spec resolver: agent 'ag_missing' for session 'conv_test' was not found"
    )


# ── Phase 5: shell endpoint ──────────────────────────────────────


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-e09748403eab22"
)
async def test_shell_echo(
    client: httpx.AsyncClient,
) -> None:
    """POST /shell runs a command and returns structured output."""
    resp = await client.post(
        f"/v1/sessions/conv_test/resources/environments/{DEFAULT_ENVIRONMENT_ID}/shell",
        json={"command": "echo hello"},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["object"] == "session.environment.shell_result"
    assert body["stdout"].strip() == "hello"
    assert body["exit_code"] == 0
    assert body["timed_out"] is False


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-f91df3448be6af"
)
async def test_shell_nonzero_exit(
    client: httpx.AsyncClient,
) -> None:
    """POST /shell returns non-zero exit code on failure."""
    resp = await client.post(
        f"/v1/sessions/conv_test/resources/environments/{DEFAULT_ENVIRONMENT_ID}/shell",
        json={"command": "exit 42"},
    )
    assert resp.status_code == 200
    assert resp.json()["exit_code"] == 42


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-ebbf8c0f656b62"
)
async def test_shell_timeout_returns_structured_result(
    client: httpx.AsyncClient,
) -> None:
    """POST /shell returns the timeout result instead of raising."""
    resp = await client.post(
        f"/v1/sessions/conv_test/resources/environments/{DEFAULT_ENVIRONMENT_ID}/shell",
        json={"command": "sleep 2", "timeout": 1},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["object"] == "session.environment.shell_result"
    assert body["stdout"] == ""
    assert body["stderr"] == ""
    assert body["exit_code"] is None
    assert body["timed_out"] is True
    assert body["cwd"] is not None


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d3bf4c2aed0807"
)
async def test_shell_missing_command_returns_400(
    client: httpx.AsyncClient,
) -> None:
    """POST /shell without command returns 400."""
    resp = await client.post(
        f"/v1/sessions/conv_test/resources/environments/{DEFAULT_ENVIRONMENT_ID}/shell",
        json={},
    )
    assert resp.status_code == 400
    assert resp.json()["error"]["code"] == "invalid_input"


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-c0e6126404c7e2"
)
async def test_read_file_content_type_python(
    client: httpx.AsyncClient,
) -> None:
    """GET /filesystem/src/main.py includes content_type for Python files."""
    resp = await client.get(
        f"/v1/sessions/conv_test/resources/environments"
        f"/{DEFAULT_ENVIRONMENT_ID}/filesystem/src/main.py"
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["object"] == "session.environment.filesystem.file_content"
    # mimetypes.guess_type returns text/x-python or text/plain for .py
    assert body["content_type"] is not None
    assert "python" in body["content_type"] or "text" in body["content_type"]


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-16ee4cf9ddca48"
)
async def test_read_file_content_type_text(
    client: httpx.AsyncClient,
) -> None:
    """GET /filesystem/hello.txt includes content_type for .txt files."""
    resp = await client.get(
        f"/v1/sessions/conv_test/resources/environments"
        f"/{DEFAULT_ENVIRONMENT_ID}/filesystem/hello.txt"
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["content_type"] == "text/plain"


@pytest.fixture
def app_with_registry(
    registry: SessionResourceRegistry,
    workspace: Path,
) -> FastAPI:
    """Runner app whose internal filesystem registry is pre-seeded with changes.

    The runner always owns its registry; tests reach it via
    ``app.state.filesystem_registry`` and inject events directly so
    the watchdog observer does not need to be started.

    :param registry: Session resource registry with the test environment.
    :param workspace: Test workspace directory passed as runner_workspace
        so the registry watches the right root.
    :returns: FastAPI runner app with seeded change events.
    """
    app = create_runner_app(
        resource_registry=registry,
        runner_workspace=workspace,
        server_client=NullServerClient(),  # type: ignore[arg-type]
    )

    reg = app.state.filesystem_registry
    # Seed change events via the public API: hello.txt modified, gone.py deleted.
    reg.record_change("hello.txt", "modified", "conv_test")
    reg.record_change("gone.py", "deleted", "conv_test")
    return app


@pytest.fixture
async def client_with_registry(
    app_with_registry: FastAPI,
) -> AsyncIterator[httpx.AsyncClient]:
    """httpx client for the registry-backed runner app.

    :param app_with_registry: The runner app with filesystem registry.
    :returns: Async HTTP client.
    """
    transport = httpx.ASGITransport(app=app_with_registry)
    async with httpx.AsyncClient(
        transport=transport,
        base_url="http://runner",
    ) as c:
        yield c


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-24592732c52364"
)
async def test_filesystem_changes_modified(
    client_with_registry: httpx.AsyncClient,
) -> None:
    """The /changes endpoint returns modified files.

    The registry has hello.txt seeded as 'modified'; the changes
    endpoint must return it with status='modified'.
    """
    resp = await client_with_registry.get(
        f"/v1/sessions/conv_test/resources/environments/{DEFAULT_ENVIRONMENT_ID}/changes"
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["object"] == "list"
    entries_by_path = {e["path"]: e for e in body["data"]}
    assert "hello.txt" in entries_by_path, "Modified file must appear in changes"
    assert entries_by_path["hello.txt"]["status"] == "modified"
    # Line-count fields are always serialized; null in non-git (agent-edit)
    # mode since those records carry no counts (see .get() in the endpoint).
    entry = entries_by_path["hello.txt"]
    assert entry["lines_added"] is None
    assert entry["lines_removed"] is None


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-9ff4f31202211f"
)
async def test_filesystem_changes_deleted(
    client_with_registry: httpx.AsyncClient,
) -> None:
    """The /changes endpoint returns deleted files.

    gone.py was deleted during the session; it must appear in the
    changes list with status='deleted' even though it's absent on disk.
    """
    resp = await client_with_registry.get(
        f"/v1/sessions/conv_test/resources/environments/{DEFAULT_ENVIRONMENT_ID}/changes"
    )
    assert resp.status_code == 200
    body = resp.json()
    entries_by_path = {e["path"]: e for e in body["data"]}
    assert "gone.py" in entries_by_path, "Deleted file must appear in changes"
    assert entries_by_path["gone.py"]["status"] == "deleted"


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b0af666d1dc77c"
)
async def test_filesystem_changes_no_events_returns_empty(
    client: httpx.AsyncClient,
) -> None:
    """A session with no seeded change events returns an empty list.

    The baseline client fixture uses a runner app whose filesystem registry
    has no events recorded for the session; the endpoint must return 200
    with an empty data array rather than an error.
    """
    resp = await client.get(
        f"/v1/sessions/conv_test/resources/environments/{DEFAULT_ENVIRONMENT_ID}/changes"
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["object"] == "list"
    assert body["data"] == [], "No registry means no changes"


# ── _require_os_env guard: all Phase-3 endpoints ────────────────────────────


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "method,path_suffix,json_body",
    [
        ("GET", "/filesystem", None),
        ("GET", "/changes", None),
        ("GET", "/filesystem/hello.txt", None),
        ("PUT", "/filesystem/new.txt", {"content": "x", "encoding": "utf-8"}),
        (
            "PATCH",
            "/filesystem/hello.txt",
            {"edits": [{"old_text": "hello world", "new_text": "bye"}]},
        ),
        ("DELETE", "/filesystem/hello.txt", None),
        ("POST", "/shell", {"command": "echo hi"}),
        ("GET", "/diff/hello.txt", None),
        ("GET", "/search?q=hello", None),
    ],
    ids=[
        "list_root",
        "list_changes",
        "read_file",
        "write_file",
        "edit_file",
        "delete_file",
        "shell_exec",
        "diff_file",
        "search_files",
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-2eb85896932b1f"
)
async def test_filesystem_endpoints_return_404_when_spec_has_no_os_env(
    registry: SessionResourceRegistry,
    method: str,
    path_suffix: str,
    json_body: dict | None,
) -> None:
    """All Phase-3 filesystem/shell endpoints return 404 when the agent spec
    has no os_env.

    The ``_require_os_env`` guard in the runner must fire before any
    environment resolution so no synthetic filesystem is exposed.  A 404
    is the correct status: the resource conceptually does not exist for
    this session.

    :param registry: Registry with a real caller-process environment
        (the guard fires before the registry is consulted).
    :param method: HTTP method for the endpoint under test.
    :param path_suffix: URL suffix after the environment id segment.
    :param json_body: Optional JSON request body.
    """

    async def _session_handler(request: httpx.Request) -> httpx.Response:
        """Return a session snapshot pointing at a no-os_env agent."""
        assert request.url.path == "/v1/sessions/conv_test"
        return httpx.Response(200, json={"id": "conv_test", "agent_id": "ag_no_env"})

    async def _resolver(agent_id: str, session_id: str | None = None) -> object:
        """Return a spec with no os_env for the agent under test."""
        assert agent_id == "ag_no_env"
        return SimpleNamespace(os_env=None)

    server_client = httpx.AsyncClient(
        transport=httpx.MockTransport(_session_handler),
        base_url="http://server",
    )
    app = create_runner_app(
        resource_registry=registry,
        server_client=server_client,
        spec_resolver=_resolver,
    )
    transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)
    base = f"/v1/sessions/conv_test/resources/environments/{DEFAULT_ENVIRONMENT_ID}"
    async with (
        server_client,
        httpx.AsyncClient(transport=transport, base_url="http://runner") as client,
    ):
        resp = await client.request(method, base + path_suffix, json=json_body)

    # 404 — the guard fires before any env resolution; the resource does
    # not exist for a spec with no os_env.  Any other status (200/500)
    # would mean the guard was bypassed.
    assert resp.status_code == 404, (
        f"{method} {path_suffix} returned {resp.status_code}, "
        f"expected 404 from _require_os_env guard. "
        f"Body: {resp.text}"
    )
    # The detail message must mention os_env so callers can diagnose the issue.
    assert "no os_env" in resp.json().get("detail", ""), (
        f"Expected 'no os_env' in detail, got: {resp.json()}"
    )


# ── diff endpoint ────────────────────────────────────────────────────────────


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-aefbe825e3050d"
)
async def test_diff_endpoint_returns_before_and_after_for_modified_file(
    app_with_registry: FastAPI,
) -> None:
    """GET /diff/hello.txt returns before=snapshot and after=current-disk-content for
    a modified file.

    :param app_with_registry: Runner app with hello.txt seeded as 'modified'.
    """

    reg = app_with_registry.state.filesystem_registry
    # Seed the pre-modification snapshot so get_baseline has something to return.
    # This simulates what the PUT/PATCH handlers do before overwriting the file.
    reg.seed_snapshot("hello.txt", "before content")

    transport = httpx.ASGITransport(app=app_with_registry)
    async with httpx.AsyncClient(transport=transport, base_url="http://runner") as client:
        resp = await client.get(
            f"/v1/sessions/conv_test/resources/environments"
            f"/{DEFAULT_ENVIRONMENT_ID}/diff/hello.txt"
        )

    assert resp.status_code == 200, f"Expected 200, got {resp.status_code}. Body: {resp.text}"
    body = resp.json()
    # Confirm the response carries the correct object type.
    assert body["object"] == "session.environment.filesystem.file_diff", (
        f"Expected object 'session.environment.filesystem.file_diff', got {body['object']!r}."
    )
    # before must be the snapshot we seeded — proves get_baseline returns the snapshot.
    assert body["before"] == "before content", (
        f"Expected before='before content', got {body['before']!r}. "
        "seed_snapshot or get_baseline is not wiring the snapshot through."
    )
    # after must be the current on-disk content — proves the endpoint reads from disk.
    assert body["after"] == "hello world", (
        f"Expected after='hello world', got {body['after']!r}. "
        "The diff endpoint is not reading current file content from disk."
    )


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-88b6f75b3bab5b"
)
async def test_diff_endpoint_returns_null_before_for_new_file(
    registry: SessionResourceRegistry,
    workspace: Path,
) -> None:
    """GET /diff/hello.txt returns before=None when the file is new (created event, no snapshot).

    A 'created' event with no seed_snapshot means no baseline exists;
    ``get_baseline`` should return ``None`` which flows through as ``before: null``.

    :param registry: Session resource registry backed by the test workspace.
    :param workspace: Test workspace; hello.txt on disk contains 'hello world'.
    """
    app = create_runner_app(
        resource_registry=registry,
        runner_workspace=workspace,
        server_client=NullServerClient(),  # type: ignore[arg-type]
    )
    reg = app.state.filesystem_registry
    # Inject a 'created' event but deliberately skip seed_snapshot so before=None.
    reg.record_change("hello.txt", "created", "conv_test")

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://runner") as client:
        resp = await client.get(
            f"/v1/sessions/conv_test/resources/environments"
            f"/{DEFAULT_ENVIRONMENT_ID}/diff/hello.txt"
        )

    assert resp.status_code == 200, f"Expected 200, got {resp.status_code}. Body: {resp.text}"
    body = resp.json()
    # No snapshot → before must be null; a non-null value means a phantom
    # baseline was produced.
    assert body["before"] is None, (
        f"Expected before=None for a new file with no snapshot, got {body['before']!r}."
    )
    # File exists on disk → after must be its content.
    assert body["after"] == "hello world", f"Expected after='hello world', got {body['after']!r}."


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-0f5ffd8186c585"
)
async def test_diff_endpoint_returns_null_after_for_deleted_file(
    client_with_registry: httpx.AsyncClient,
) -> None:
    """GET /diff/gone.py returns after=None for a deleted file.

    ``app_with_registry`` seeds gone.py with a 'deleted' event; the
    endpoint must set after=None rather than trying to read a file that
    no longer exists.

    :param client_with_registry: HTTP client backed by the registry-seeded app.
    """
    resp = await client_with_registry.get(
        f"/v1/sessions/conv_test/resources/environments/{DEFAULT_ENVIRONMENT_ID}/diff/gone.py"
    )

    assert resp.status_code == 200, f"Expected 200, got {resp.status_code}. Body: {resp.text}"
    body = resp.json()
    # Deleted file → after must be null; a non-null value means the endpoint
    # tried to read a file that no longer exists instead of short-circuiting.
    assert body["after"] is None, f"Expected after=None for deleted file, got {body['after']!r}."


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-240bd7862d57a2"
)
async def test_diff_endpoint_returns_404_when_file_not_in_registry(
    client_with_registry: httpx.AsyncClient,
) -> None:
    """GET /diff/not_changed.txt returns 404 when the path has no change event.

    The registry has no event for 'not_changed.txt'; the endpoint must
    return 404 with error.code='not_found' before attempting any file read.

    :param client_with_registry: HTTP client backed by the registry-seeded app.
    """
    resp = await client_with_registry.get(
        f"/v1/sessions/conv_test/resources/environments"
        f"/{DEFAULT_ENVIRONMENT_ID}/diff/not_changed.txt"
    )

    assert resp.status_code == 404, (
        f"Expected 404 for a file not in the registry, got {resp.status_code}. Body: {resp.text}"
    )
    body = resp.json()
    # error.code must be 'not_found' — confirms the typed error path fires.
    assert body["error"]["code"] == "not_found", (
        f"Expected error.code='not_found', got {body['error']['code']!r}."
    )


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-8c4c9512a520a2"
)
async def test_diff_endpoint_returns_full_after_for_large_file(
    registry: SessionResourceRegistry,
    workspace: Path,
) -> None:
    """GET /diff/<large_file> returns the complete file content in ``after``,
    not just the first 2 000 lines.

    Regression test: the original implementation read ``after`` via
    ``CallerProcessFilesystem.read`` without a ``limit`` argument, which defaulted
    to ``_DEFAULT_READ_LIMIT = 2 000`` lines — the cap that protects LLM context
    windows from unbounded files.  That cap is wrong for diff rendering (the UI
    needs the whole file).  The fix passes ``limit=None`` to
    ``CallerProcessFilesystem.read``, which now means "no line cap".

    This test fails when the 2 000-line cap is re-introduced: ``returned_lines``
    would be 2 000 instead of 3 000.

    :param registry: Session resource registry backed by the test workspace.
    :param workspace: Test workspace directory (not a git repo, so
        ``AgentEditFilesystemRegistry`` is used).
    """
    # 3 000 lines — comfortably above the 2 000-line agent-tool cap.
    total_lines = 3_000
    large_content = "\n".join(f"line {i}" for i in range(1, total_lines + 1)) + "\n"
    (workspace / "large.py").write_text(large_content)

    app = create_runner_app(
        resource_registry=registry,
        runner_workspace=workspace,
        server_client=NullServerClient(),  # type: ignore[arg-type]
    )
    reg = app.state.filesystem_registry
    reg.record_change("large.py", "modified", "conv_test")

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://runner") as client:
        resp = await client.get(
            f"/v1/sessions/conv_test/resources/environments/{DEFAULT_ENVIRONMENT_ID}/diff/large.py"
        )

    assert resp.status_code == 200, f"Expected 200, got {resp.status_code}. Body: {resp.text}"
    body = resp.json()
    after = body["after"]
    assert after is not None, "Expected after to be non-null for an existing file on disk."
    returned_lines = len(after.splitlines())
    # The file has 3 000 lines. If the old 2 000-line cap is still applied,
    # this would be 2 000. The fix must return all 3 000.
    assert returned_lines == total_lines, (
        f"Expected after to contain all {total_lines} lines, got {returned_lines}. "
        f"If {returned_lines} == 2000, the agent-tool line cap from "
        "CallerProcessFilesystem.read is still being applied to the diff endpoint."
    )
    # Verify the last line is present to rule out off-by-one coincidences.
    assert f"line {total_lines}" in after, (
        f"Expected 'line {total_lines}' to appear in after, "
        "but the content was cut off before the end of the file."
    )


# ── /search endpoint ─────────────────────────────────────────────────────────


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "q,expected_path,failure_hint",
    [
        (
            "main",
            "src/main.py",
            "Search endpoint not walking subdirectories (q='main' should find src/main.py).",
        ),
        (
            "hell",
            "hello.txt",
            "Filename substring matching is broken (q='hell' should find hello.txt).",
        ),
        (
            "src/main",
            "src/main.py",
            "Full-path substring matching is broken (q='src/main' should find src/main.py).",
        ),
        (
            "HELLO",
            "hello.txt",
            "Search must be case-insensitive (q='HELLO' should find hello.txt).",
        ),
    ],
    ids=["subdir_walk", "filename_substring", "path_substring", "case_insensitive"],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-8cffea5b9de377"
)
async def test_search_matches(
    client: httpx.AsyncClient,
    q: str,
    expected_path: str,
    failure_hint: str,
) -> None:
    """GET /search?q=<q> returns the expected file.

    Covers four distinct matching requirements in one parametrized test:
    recursive walk into subdirectories, filename substring, full-path
    substring, and case-insensitive matching.

    :param client: httpx client for the runner app.
    :param q: Search query to send.
    :param expected_path: Relative path that must appear in the results.
    :param failure_hint: Explanation surfaced when the assertion fails.
    """
    resp = await client.get(
        f"/v1/sessions/conv_test/resources/environments/{DEFAULT_ENVIRONMENT_ID}/search?q={q}"
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["object"] == "list"
    paths = {e["path"] for e in body["data"]}
    assert expected_path in paths, (
        f"Expected {expected_path!r} in search results for q={q!r}, got: {paths}. {failure_hint}"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "query,options,lines",
    [
        ("needle", {}, [2, 3]),
        ("needle", {"case_sensitive": "true"}, [3]),
        (r"n.edle", {"regex": "true"}, [2, 3]),
        ("n.edle", {}, []),
        ("--help", {}, [4]),
        ("  spaced  ", {}, [5]),
        ("$(touch injected)", {}, [6]),
        ("needle", {"include": "src/"}, [2, 3]),
        ("needle", {"include": "missing/**"}, []),
        ("needle", {"exclude": "src/"}, []),
        ("needle", {"include": "src/**", "exclude": "*.txt"}, []),
        ("needle", {"include": "*.{py,txt}, .git/**", "exclude": "ignored.txt"}, [2, 3]),
        ("needle", {"include": "missing/**, src/**", "exclude": "*.py, ignored.txt"}, [2, 3]),
        ("needle", {"include": " , ", "exclude": " , "}, [2, 3]),
        ("needle", {"include": "$(touch injected)"}, []),
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-0f83630da176a4"
)
async def test_content_search_live_workspace(
    client: httpx.AsyncClient,
    workspace: Path,
    query: str,
    options: dict[str, str],
    lines: list[int],
) -> None:
    subprocess.run(["git", "init", "-q", str(workspace)], check=True)
    (workspace / "src" / "content.txt").write_text(
        "first\n😀 Needle\nneedle\n--help\n  spaced  \n$(touch injected)\n"
    )
    (workspace / ".gitignore").write_text("ignored.txt\n")
    (workspace / "ignored.txt").write_text("needle\n")
    (workspace / ".git" / "hidden-match").write_text("needle\n")
    (workspace / "binary").write_bytes(b"\x00needle\n")
    outside = workspace.parent / "outside.txt"
    outside.write_text("needle\n")
    (workspace / "link.txt").symlink_to(outside)
    response = await client.get(
        "/v1/sessions/conv_test/resources/environments/default/content-search",
        params={"q": query, **options},
    )
    assert response.status_code == 200, response.text
    result = response.json()
    assert "error" not in result, result
    assert [(match["path"], match["line"]) for match in result["matches"]] == [
        ("src/content.txt", line) for line in lines
    ]
    if lines and lines[0] == 2:
        match = result["matches"][0]
        assert match["column"] == 4  # Monaco columns count UTF-16 code units.
        assert (match["match_start"], match["match_end"]) == (3, 9)
    assert result["truncated"] is False
    assert not (workspace / "injected").exists()


@pytest.mark.asyncio
async def test_content_search_limits_errors_and_hidden_files(
    client: httpx.AsyncClient, workspace: Path
) -> None:
    (workspace / ".hidden.txt").write_text("prefix needle\n" * 4)
    endpoint = "/v1/sessions/conv_test/resources/environments/default/content-search"
    response = await client.get(endpoint, params={"q": "needle", "limit": 2})
    result = response.json()
    assert len(result["matches"]) == 2, result
    assert result["matches"][0]["path"] == ".hidden.txt"
    assert result["truncated"] is True
    response = await client.get(endpoint, params={"q": "needle", "limit": 4})
    assert response.json()["truncated"] is False
    response = await client.get(endpoint, params={"q": "[", "regex": "true"})
    assert "regex parse error" in response.json()["error"]
    response = await client.get(endpoint, params={"q": "needle\nsecond"})
    assert "single-line" in response.json()["error"]
    for params in ({"q": " "}, {"q": "a" * 4097}, {"q": "a", "limit": 501}):
        response = await client.get(endpoint, params=params)
        assert response.status_code == 422
    for field in ("include", "exclude"):
        response = await client.get(endpoint, params={"q": "needle", field: "a" * 4097})
        assert response.status_code == 422
        for invalid in ("!*.txt", "src/\n", "src/\r", "src/\x00", "["):
            response = await client.get(endpoint, params={"q": "needle", field: invalid})
            assert response.json().get("error"), response.text
    (workspace / ".hidden.txt").write_text("é" * 1000 + "😀 needle tail\n")
    response = await client.get(endpoint, params={"q": "needle"})
    match = response.json()["matches"][0]
    assert match["column"] == 1004
    assert "needle" in match["text"]
    assert len(match["text"]) <= 402


@pytest.mark.parametrize("mode", ["missing", "timeout", "restricted-timeout", "long-line"])
def test_content_search_process_boundaries(tmp_path: Path, mode: str) -> None:
    """Exercise the sandbox script with controlled executables and a short deadline."""
    from omnigent.runner.content_search import _SEARCH_SCRIPT, _restricted_parameters

    if mode != "missing":
        executable = tmp_path / "rg"
        body = (
            "import os, time\n"
            f"open({str(tmp_path / 'pid')!r}, 'w').write(str(os.getpid()))\n"
            "time.sleep(60)\n"
            if mode.endswith("timeout")
            else "print('x' * (2 * 1024 * 1024))\n"
        )
        executable.write_text(f"#!{sys.executable}\n{body}")
        executable.chmod(0o755)
    parameters = (
        "query = 'needle'\ncase_sensitive = False\nregex = False\nlimit = 2\nglob_args = []\n"
    )
    if mode == "restricted-timeout":
        parameters += _restricted_parameters(["changed.txt"], True)
    timer = (
        "import threading\noriginal_timer = threading.Timer\n"
        "threading.Timer = lambda seconds, callback: original_timer(0.2, callback)\n"
    )
    completed = subprocess.run(
        [sys.executable, "-I", "-c", parameters + timer + _SEARCH_SCRIPT],
        env={**os.environ, "PATH": str(tmp_path)},
        capture_output=True,
        text=True,
        timeout=5,
        check=True,
    )
    result = json.loads(completed.stdout)
    if mode == "missing":
        assert "Install ripgrep" in result["error"]
    elif mode.endswith("timeout"):
        assert result["truncated"] is True
        assert "15 seconds" in result["warning"]
        with pytest.raises(ProcessLookupError):
            os.kill(int((tmp_path / "pid").read_text()), 0)
    else:
        assert result["matches"] == []
        assert "very long" in result["warning"]


@pytest.mark.asyncio
@pytest.mark.parametrize("stdout", ["", '{"matches": []}\n[stdout truncated]'])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-4c0ba24680fab7"
)
async def test_content_search_rejects_invalid_helper_output(
    registry: SessionResourceRegistry, monkeypatch: pytest.MonkeyPatch, stdout: str
) -> None:
    from unittest.mock import AsyncMock

    from omnigent.runner.content_search import search_content

    environment = registry._primary_envs["conv_test"]
    monkeypatch.setattr(environment, "shell", AsyncMock(return_value={"stdout": stdout}))
    assert await search_content(environment, "needle") == {
        "error": "Content search could not run in this workspace. Try again."
    }


@pytest.mark.asyncio
@pytest.mark.skipif(_IS_ROOT, reason="root bypasses permission checks")
@pytest.mark.parametrize("unreadable", [".env", ".ignore"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-45c6241ffc740f"
)
async def test_content_search_read_errors_keep_partial_results(
    client: httpx.AsyncClient, workspace: Path, unreadable: str
) -> None:
    (workspace / "readable.txt").write_text("needle\n")
    denied = workspace / unreadable
    denied.write_text("readable.txt\n")
    denied.chmod(0)
    try:
        response = await client.get(
            "/v1/sessions/conv_test/resources/environments/default/content-search",
            params={"q": "needle"},
        )
        result = response.json()
        assert [match["path"] for match in result["matches"]] == ["readable.txt"], result
        assert result["truncated"] is True
        assert "ignore rules could not be read" in result["warning"]
        assert "include normally ignored files" in result["warning"]
    finally:
        denied.chmod(0o600)


@pytest.mark.asyncio
@pytest.mark.parametrize("sandbox_type", _SANDBOX_BACKENDS)
@pytest.mark.parametrize("restrict", [False, True])
async def test_content_search_under_real_sandbox_keeps_readable_matches(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, sandbox_type: str, restrict: bool
) -> None:
    from omnigent.runner.content_search import search_content

    (tmp_path / ".env").write_text("needle secret\n")
    (tmp_path / ".ignore").write_text("readable.txt\n")
    (tmp_path / "readable.txt").write_text("needle\n")
    monkeypatch.setenv("PYTHONPATH", f"{_REPO_ROOT}{os.pathsep}{os.environ.get('PYTHONPATH', '')}")
    os_env = create_os_environment(
        OSEnvSpec(
            type="caller_process",
            cwd=str(tmp_path),
            sandbox=OSEnvSandboxSpec(type=sandbox_type, read_paths=[str(_REPO_ROOT)]),
        )
    )
    assert os_env is not None
    try:
        result = await search_content(
            os_env, "needle", changed_paths=["readable.txt", ".env"] if restrict else None
        )
        assert [match["path"] for match in result["matches"]] == ["readable.txt"], result
        assert "secret" not in json.dumps(result)
        if sandbox_type == "darwin_seatbelt":
            assert result["truncated"] is True
            assert "could not be read" in result["warning"]
    finally:
        os_env.close()


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-f2174d7291c3d8"
)
async def test_search_no_matches_returns_empty_list(
    client: httpx.AsyncClient,
) -> None:
    """GET /search?q=zzznotfound returns an empty data array, not an error."""
    resp = await client.get(
        f"/v1/sessions/conv_test/resources/environments/{DEFAULT_ENVIRONMENT_ID}/search?q=zzznotfound"
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["object"] == "list"
    # No files match — the endpoint must return empty data, not 404 or 500.
    assert body["data"] == [], (
        f"Expected empty data for a query with no matches, got: {body['data']}"
    )


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-99fcc25a5b47b2"
)
async def test_search_returns_matching_directories(
    client: httpx.AsyncClient,
) -> None:
    """GET /search returns directory entries whose name/path matches the query.

    The workspace has a 'src' directory; a query matching it by name must
    surface it as a directory-type entry so the UI can reveal the folder,
    alongside any files under it.
    """
    resp = await client.get(
        f"/v1/sessions/conv_test/resources/environments/{DEFAULT_ENVIRONMENT_ID}/search?q=src"
    )
    assert resp.status_code == 200
    entries = resp.json()["data"]
    src = next((e for e in entries if e["path"] == "src"), None)
    assert src is not None, f"Expected the 'src' directory in results, got: {entries}"
    assert src["type"] == "directory", (
        f"Expected 'src' to be a directory-type entry, got type={src['type']!r}."
    )
    # A directory has no byte size; bytes must be null for it.
    assert src["bytes"] is None, "A directory entry must report null bytes."


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-a86106c49d6960"
)
async def test_search_result_entry_shape(
    client: httpx.AsyncClient,
) -> None:
    """Each /search result entry carries the expected fields for the UI."""
    resp = await client.get(
        f"/v1/sessions/conv_test/resources/environments/{DEFAULT_ENVIRONMENT_ID}/search?q=hello"
    )
    assert resp.status_code == 200
    entries = resp.json()["data"]
    entry = next(e for e in entries if e["path"] == "hello.txt")
    # object type must be the standard filesystem entry marker so the frontend
    # can deserialize it with the same mapper as listing responses.
    assert entry["object"] == "session.environment.filesystem.entry"
    assert entry["name"] == "hello.txt"
    assert entry["type"] == "file"
    # bytes and modified_at must be present (non-null) — the UI uses both for
    # display.  A None bytes would mean the stat call failed silently.
    assert entry["bytes"] is not None, (
        "bytes must be populated for an existing file; None means stat failed."
    )
    assert entry["modified_at"] is not None, (
        "modified_at must be populated for an existing file; None means stat failed."
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "url_suffix,description",
    [
        # q is required: a missing q must fail even when include is supplied —
        # include/exclude only narrow a query, they never search on their own.
        ("/search", "missing q"),
        ("/search?include=*.ts", "include without q"),
        # A provided-but-whitespace q is caught by the pattern validator.
        ("/search?q=%20%20%20", "whitespace-only q"),
    ],
    ids=["missing_q", "include_without_q", "whitespace_q"],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-0dd886b4f37854"
)
async def test_search_invalid_q_returns_422(
    client: httpx.AsyncClient,
    url_suffix: str,
    description: str,
) -> None:
    """GET /search requires a non-whitespace q and returns 422 otherwise.

    Whitespace-only queries (e.g. q=%20%20%20) would strip to "" in
    search_files() and match every file.  The API-layer required/pattern
    validator catches a missing or whitespace-only q before the handler runs,
    returning 422 — and an include glob alone is not a substitute for q.

    :param client: httpx client for the runner app.
    :param url_suffix: URL suffix including the (possibly invalid) query string.
    :param description: Human-readable description for assertion messages.
    """
    base = f"/v1/sessions/conv_test/resources/environments/{DEFAULT_ENVIRONMENT_ID}"
    resp = await client.get(base + url_suffix)
    # FastAPI query-param validation fires before any handler code; a missing
    # or whitespace-only q returns 422, not 400 or 500.
    assert resp.status_code == 422, (
        f"Expected 422 for {description}, got {resp.status_code}. Body: {resp.text}"
    )


# ── /search include / exclude glob filters ───────────────────────────────────


@pytest.fixture
def glob_workspace(tmp_path: Path) -> Path:
    """Workspace with assorted file types/depths for glob filter tests.

    Layout:

    .. code-block:: text

        app.ts
        app.test.ts
        readme.md
        src/index.ts
        src/util.js
        src/deep/core.ts
        node_modules/pkg/index.ts

    :param tmp_path: pytest temp directory.
    :returns: Path to the populated workspace root.
    """
    ws = tmp_path / "globws"
    ws.mkdir()
    (ws / "app.ts").write_text("export const a = 1;")
    (ws / "app.test.ts").write_text("test('a', () => {});")
    (ws / "readme.md").write_text("# readme")
    (ws / "src").mkdir()
    (ws / "src" / "index.ts").write_text("export {};")
    (ws / "src" / "util.js").write_text("module.exports = {};")
    (ws / "src" / "deep").mkdir()
    (ws / "src" / "deep" / "core.ts").write_text("export {};")
    nm = ws / "node_modules" / "pkg"
    nm.mkdir(parents=True)
    (nm / "index.ts").write_text("export {};")
    return ws


@pytest.fixture
async def glob_client(glob_workspace: Path) -> AsyncIterator[httpx.AsyncClient]:
    """httpx client for a runner app backed by ``glob_workspace``.

    :param glob_workspace: The populated workspace root.
    :returns: Async HTTP client for the runner app.
    """
    os_env = create_os_environment(
        OSEnvSpec(
            type="caller_process",
            cwd=str(glob_workspace),
            sandbox=OSEnvSandboxSpec(type="none"),
        ),
    )
    assert os_env is not None
    reg = SessionResourceRegistry()
    reg._primary_envs["conv_test"] = os_env
    app = create_runner_app(
        resource_registry=reg,
        runner_workspace=glob_workspace,
        server_client=NullServerClient(),  # type: ignore[arg-type]
    )
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://runner") as c:
        yield c


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "params,expected,hint",
    [
        (
            "q=.&include=*.ts",
            {
                "app.ts",
                "app.test.ts",
                "src/index.ts",
                "src/deep/core.ts",
                "node_modules/pkg/index.ts",
            },
            "bare '*.ts' must match exactly the .ts files at any depth (no .js/.md)",
        ),
        (
            "q=.&include=src/**",
            {"src/index.ts", "src/util.js", "src/deep/core.ts"},
            "'src/**' must return exactly the files under the src subtree",
        ),
        (
            "q=.&include=*.{js,md}",
            {"src/util.js", "readme.md"},
            "'{js,md}' brace alternation must match exactly the .js and .md files",
        ),
        (
            "q=.&include=readme.m?",
            {"readme.md"},
            "'?' must match exactly one character (readme.md, nothing else)",
        ),
        (
            # *.ts minus *.test.ts: node_modules/pkg/index.ts stays (no nm exclude).
            "q=.&include=*.ts&exclude=*.test.ts",
            {"app.ts", "src/index.ts", "src/deep/core.ts", "node_modules/pkg/index.ts"},
            "exclude must drop *.test.ts and keep every other included .ts",
        ),
        (
            # **/node_modules prunes that subtree; app.test.ts stays (still .ts).
            "q=.&include=*.ts&exclude=**/node_modules",
            {"app.ts", "app.test.ts", "src/index.ts", "src/deep/core.ts"},
            "'**/node_modules' must prune that subtree and keep all other .ts files",
        ),
        (
            "q=index&include=*.ts",
            {"src/index.ts", "node_modules/pkg/index.ts"},
            "the q substring and the include glob must both apply (AND)",
        ),
    ],
    ids=[
        "include_ext_any_depth",
        "include_subtree",
        "include_braces",
        "include_question_mark",
        "exclude_wins_over_include",
        "exclude_node_modules_subtree",
        "q_and_include_combined",
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-c70aeca47f4fff"
)
async def test_search_glob_filters(
    glob_client: httpx.AsyncClient,
    params: str,
    expected: set[str],
    hint: str,
) -> None:
    """GET /search applies include/exclude globs to scope a query's results.

    Exercises the ``_glob_to_regex`` translator end-to-end through the public
    endpoint: extension globs at any depth, subtree globs, brace alternation,
    single-char ``?``, exclude-wins precedence, subtree pruning, and the
    combination of a real text query with an include glob.

    All cases except the last pair the glob with ``q=.``: every file in the
    fixture has an extension, so the dot matches every file and isolates the
    glob filter under test (q is required, so we cannot omit it).

    The result set is asserted for *exact* equality, so a stray match (a file
    the glob shouldn't have kept, or a leaked directory entry) fails the test —
    a subset check would let extras slip through.

    :param glob_client: httpx client backed by the glob workspace.
    :param params: Raw query string for the /search request.
    :param expected: The complete set of paths the search must return.
    :param hint: Explanation surfaced when the assertion fails.
    """
    resp = await glob_client.get(
        f"/v1/sessions/conv_test/resources/environments/{DEFAULT_ENVIRONMENT_ID}/search?{params}"
    )
    assert resp.status_code == 200, resp.text
    paths = {e["path"] for e in resp.json()["data"]}
    # Exact match — proves the glob kept precisely the right files: no missing
    # match and no stray include (wrong file or a leaked directory entry).
    assert paths == expected, f"{hint}: got {paths}, expected {expected}"


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-a199e1a18e6280"
)
async def test_search_directory_match_honors_exclude_glob(
    glob_client: httpx.AsyncClient,
) -> None:
    """A directory match is dropped when an exclude glob prunes its subtree.

    ``q=deep`` matches the ``src/deep`` directory by name. Without an exclude
    it surfaces as a directory entry; with ``exclude=**/deep`` the subtree is
    pruned from the walk so the directory itself never appears.
    """
    base = f"/v1/sessions/conv_test/resources/environments/{DEFAULT_ENVIRONMENT_ID}/search"
    resp = await glob_client.get(f"{base}?q=deep")
    assert resp.status_code == 200, resp.text
    paths = {(e["path"], e["type"]) for e in resp.json()["data"]}
    assert ("src/deep", "directory") in paths, (
        f"q=deep should surface the src/deep directory, got {paths}"
    )

    resp = await glob_client.get(f"{base}?q=deep&exclude=**/deep")
    assert resp.status_code == 200, resp.text
    excluded = {e["path"] for e in resp.json()["data"]}
    assert "src/deep" not in excluded, (
        f"exclude=**/deep must prune the src/deep directory, got {excluded}"
    )


# ── Per-session filesystem registry (worktree) ──────────────────────────────


def _git_env() -> dict[str, str]:
    """Build an env dict with dummy git identity.

    :returns: Copy of the current environment with GIT_AUTHOR_* and
        GIT_COMMITTER_* set to safe dummy values.
    """
    return {
        **os.environ,
        "GIT_AUTHOR_NAME": "Test",
        "GIT_AUTHOR_EMAIL": "test@example.com",
        "GIT_COMMITTER_NAME": "Test",
        "GIT_COMMITTER_EMAIL": "test@example.com",
    }


@pytest.mark.asyncio
async def test_worktree_session_uses_session_workspace_for_changes(
    tmp_path: Path,
) -> None:
    """The /changes endpoint uses the session's workspace, not the runner's.

    When a session uses a git worktree, its workspace differs from the
    runner's global workspace. The /changes endpoint must run ``git status``
    in the session's workspace to detect changes there, not in the runner's
    startup workspace (where there are no changes).

    Failure means worktree sessions always show "No workspace changes yet"
    even when the agent has modified files in the worktree.
    """
    env = _git_env()

    # Runner's global workspace: a git repo with no uncommitted changes.
    runner_ws = tmp_path / "main-repo"
    runner_ws.mkdir()
    subprocess.run(["git", "init"], cwd=runner_ws, check=True, capture_output=True, env=env)
    subprocess.run(
        ["git", "commit", "--allow-empty", "-m", "init"],
        cwd=runner_ws,
        check=True,
        capture_output=True,
        env=env,
    )

    # Session's workspace: a separate git repo simulating a worktree
    # with an uncommitted change.
    session_ws = tmp_path / "worktree-session"
    session_ws.mkdir()
    subprocess.run(["git", "init"], cwd=session_ws, check=True, capture_output=True, env=env)
    subprocess.run(
        ["git", "commit", "--allow-empty", "-m", "init"],
        cwd=session_ws,
        check=True,
        capture_output=True,
        env=env,
    )
    (session_ws / "agent_change.py").write_text("# written by agent")

    session_id = "conv_worktree_test"

    # Set up the OS environment for the session pointing at the
    # session workspace so _require_os_env passes.
    os_env = create_os_environment(
        OSEnvSpec(
            type="caller_process",
            cwd=str(session_ws),
            sandbox=OSEnvSandboxSpec(type="none"),
        ),
    )
    assert os_env is not None
    reg = SessionResourceRegistry()
    reg._primary_envs[session_id] = os_env

    # Fake server_client that returns the session's workspace in
    # GET /v1/sessions/{id}.
    session_response = httpx.Response(
        200,
        json={
            "id": session_id,
            "agent_id": "agent_1",
            "status": "idle",
            "created_at": 1000,
            "workspace": str(session_ws),
        },
    )

    async def _mock_transport(request: httpx.Request) -> httpx.Response:
        """Return the session response for GET /v1/sessions/{id}.

        :param request: The outgoing request.
        :returns: Mocked session response.
        """
        if request.url.path == f"/v1/sessions/{session_id}":
            return session_response
        return httpx.Response(404)

    server_client = httpx.AsyncClient(
        transport=httpx.MockTransport(_mock_transport),
        base_url="http://fake-server",
    )

    app = create_runner_app(
        resource_registry=reg,
        runner_workspace=runner_ws,
        server_client=server_client,
    )

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://runner") as client:
        resp = await client.get(
            f"/v1/sessions/{session_id}/resources/environments/{DEFAULT_ENVIRONMENT_ID}/changes"
        )
        assert resp.status_code == 200, resp.text
        body = resp.json()
        paths = [e["path"] for e in body["data"]]
        assert "agent_change.py" in paths, (
            f"Expected 'agent_change.py' in changes but got {paths}. "
            "The /changes endpoint is reading from the runner's global "
            "workspace instead of the session's worktree workspace."
        )


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-10f6fd11e48ee8"
)
async def test_search_scopes_to_a_subdirectory(client: httpx.AsyncClient) -> None:
    """Search covers exactly what the tree is showing. Scoped to a directory it
    reports the resolved base and returns paths relative to it, so a panel
    browsing that directory does not show hits from outside it."""
    scoped = await client.get(
        f"/v1/sessions/conv_test/resources/environments/{DEFAULT_ENVIRONMENT_ID}/search/src?q=."
    )
    assert scoped.status_code == 200, scoped.text
    body = scoped.json()
    paths = {e["path"] for e in body["data"]}

    assert body["base"].endswith("/src")
    # Paths are relative to the scoped base (no "src/" prefix), and the
    # parent's files are absent -- search covers exactly the scoped tree.
    assert paths == {"main.py"}, paths


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-870426500622c9"
)
async def test_search_reports_untruncated_for_a_small_tree(client: httpx.AsyncClient) -> None:
    """``truncated`` distinguishes "searched everything, found nothing" from
    "ran out of scan budget". A small workspace always completes, so a caller
    can trust an empty result here to mean there really are no matches."""
    resp = await client.get(
        f"/v1/sessions/conv_test/resources/environments/{DEFAULT_ENVIRONMENT_ID}"
        "/search?q=zzq9xnomatchzz"
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()

    assert body["data"] == []
    assert body["truncated"] is False


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-1f5175344728d8"
)
async def test_search_scan_budget_bounds_a_no_match_walk(
    client: httpx.AsyncClient,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A query matching nothing never fills the result cap, so the walk needs
    its own bound. With the scan budget lowered, a tree larger than the budget
    stops early and says so rather than walking to completion."""
    deep = tmp_path / "many"
    deep.mkdir()
    for i in range(60):
        (deep / f"f{i}.txt").write_text("x")

    monkeypatch.setattr(
        "omnigent.runner.environment_filesystem._SEARCH_SCAN_BUDGET",
        10,
    )
    fs = CallerProcessFilesystem(
        create_os_environment(
            OSEnvSpec(
                type="caller_process",
                cwd=str(tmp_path),
                sandbox=OSEnvSandboxSpec(type="none"),
            )
        )
    )
    entries, truncated = await fs.search_files("zzq9xnomatchzz")

    assert entries == []
    assert truncated is True, "a budget-exhausted search must not look like 'no matches'"


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b8b88158209cb9"
)
async def test_search_tree_of_exactly_budget_size_is_not_truncated(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A tree with exactly `budget` entries is fully enumerable, not truncated.

    The walk counts an entry then checks `> budget` (not `>= budget`), so a
    tree whose entry count equals the budget is walked to completion and must
    report ``truncated=False``. One more entry would flip it to True.
    """
    # 3 files + their parent dir = 4 walked entries. Budget 4 exactly covers it.
    d = tmp_path / "d"
    d.mkdir()
    for i in range(3):
        (d / f"f{i}.txt").write_text("x")

    monkeypatch.setattr("omnigent.runner.environment_filesystem._SEARCH_SCAN_BUDGET", 4)
    fs = CallerProcessFilesystem(
        create_os_environment(
            OSEnvSpec(
                type="caller_process",
                cwd=str(tmp_path),
                sandbox=OSEnvSandboxSpec(type="none"),
            )
        )
    )
    _entries, truncated = await fs.search_files("zznomatchzz")

    assert truncated is False, (
        "a tree of exactly budget size is fully enumerable and must not be flagged truncated"
    )


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-5180498d2cc86f"
)
async def test_search_defers_deep_noise_subtree_to_reach_later_real_dir(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A deep dependency subtree must not starve a later-sorted real directory.

    Layout (``aaa`` sorts before ``zzz``)::

        aaa/node_modules/<many files>   # deprioritized, huge
        zzz/target/keep.txt             # the real match, deep and late

    Reordering only *sibling* dirs isn't enough: without globally deferring the
    ``node_modules`` subtree, the walk descends all of ``aaa/node_modules``
    first and exhausts a tight budget before it ever reaches ``zzz/target`` —
    so a query for ``target`` would come back empty. Deferring noise subtrees
    lets the real tree be scanned first, so the match is found.
    """
    noise = tmp_path / "aaa" / "node_modules"
    noise.mkdir(parents=True)
    for i in range(40):
        (noise / f"dep{i}.js").write_text("x")
    target = tmp_path / "zzz" / "target"
    target.mkdir(parents=True)
    (target / "keep.txt").write_text("y")

    # Budget large enough for the whole real tree but far smaller than the noise
    # subtree, so a non-deferring walk would run out inside node_modules.
    monkeypatch.setattr(
        "omnigent.runner.environment_filesystem._SEARCH_SCAN_BUDGET",
        20,
    )
    fs = CallerProcessFilesystem(
        create_os_environment(
            OSEnvSpec(
                type="caller_process",
                cwd=str(tmp_path),
                sandbox=OSEnvSandboxSpec(type="none"),
            )
        )
    )
    entries, _truncated = await fs.search_files("target")

    paths = {e.path for e in entries}
    assert "zzz/target" in paths, (
        f"the real 'zzz/target' directory must be reached despite the earlier "
        f"aaa/node_modules subtree, got {paths}"
    )


@pytest.mark.asyncio
async def test_search_does_not_follow_symlinked_deprioritized_dir(
    tmp_path: Path,
) -> None:
    """A symlinked deprioritized dir must not let the walk escape the workspace.

    The deferred second pass walks each noise root directly, and ``os.walk``
    follows a *top-level* symlink. A committed ``node_modules`` symlink pointing
    outside the workspace would otherwise disclose file names/sizes/mtimes from
    the target — content the single-pass ``os.walk(followlinks=False)`` could
    never reach. Deferring only real directories preserves that boundary.
    """
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret.txt").write_text("leaked")
    ws = tmp_path / "ws"
    ws.mkdir()
    # A committed noise-named symlink pointing at the sibling outside/ dir.
    (ws / "node_modules").symlink_to(outside, target_is_directory=True)

    fs = CallerProcessFilesystem(
        create_os_environment(
            OSEnvSpec(
                type="caller_process",
                cwd=str(ws),
                sandbox=OSEnvSandboxSpec(type="none"),
            )
        )
    )
    entries, _truncated = await fs.search_files("secret")

    paths = {e.path for e in entries}
    assert not any("secret" in p for p in paths), (
        f"search must not descend a symlinked node_modules and leak the target's "
        f"contents, got {paths}"
    )


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b28001f92e26a1"
)
async def test_scoped_search_reports_the_matched_files_own_size(tmp_path: Path) -> None:
    """A scoped search must stat the file it actually matched.

    Result paths are relative to the search base, but the helper's cwd is the
    workspace root -- so statting the relative path either misses or, worse,
    stats a same-named file under the workspace and reports ITS size/mtime.
    The workspace decoy here shares the basename and has a very different
    size, so a regression reports a wrong number rather than merely a null.
    """
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "collide.txt").write_text("x" * 500)
    # Same basename at the workspace root, where a cwd-relative stat lands.
    (tmp_path / "collide.txt").write_text("y")

    fs = CallerProcessFilesystem(
        create_os_environment(
            OSEnvSpec(
                type="caller_process",
                cwd=str(tmp_path),
                sandbox=OSEnvSandboxSpec(type="none"),
            )
        ),
    )

    entries, _truncated = await fs.search_files("collide", path=str(outside))

    assert [e.path for e in entries] == ["collide.txt"]
    assert entries[0].bytes == 500, "reported the workspace decoy's size, not the matched file's"


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-4bfcaf5ec90e6a"
)
async def test_write_outside_workspace_accepted_for_an_unconfined_environment(
    client: httpx.AsyncClient,
    tmp_path: Path,
) -> None:
    """The runner serves an absolute write when the environment is unconfined.

    It does not ask WHO is writing -- it cannot see the caller. Identity is
    the server's gate: absolute paths require session ownership there, pinned
    in ``tests/server/routes/test_shell_permission_gate.py``. What the runner
    still enforces on its own is the sandbox policy, which is why a CONFINED
    environment refuses the same request (see the isolation suite).
    """
    target = tmp_path / "outside.txt"
    base = f"/v1/sessions/conv_test/resources/environments/{DEFAULT_ENVIRONMENT_ID}/filesystem"
    encoded = "%2F" + str(target).lstrip("/")

    resp = await client.put(
        f"{base}/{encoded}", json={"content": "written\n", "encoding": "utf-8"}
    )

    assert resp.status_code == 200, resp.text
    assert target.read_text() == "written\n"


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-47639709a8c69e"
)
async def test_edit_and_delete_outside_workspace_round_trip(
    client: httpx.AsyncClient,
    tmp_path: Path,
) -> None:
    """Edit and delete follow write outside the workspace. Edit in particular
    has to report a path it can echo back: the response entry cannot be made
    relative to the workspace root, which previously turned a successful edit
    into a 400."""
    target = tmp_path / "roundtrip.txt"
    target.write_text("alpha beta\n")
    base = f"/v1/sessions/conv_test/resources/environments/{DEFAULT_ENVIRONMENT_ID}/filesystem"
    url = f"{base}/%2F{str(target).lstrip('/')}"

    edited = await client.patch(url, json={"old_text": "alpha", "new_text": "gamma"})
    assert edited.status_code == 200, edited.text
    assert target.read_text() == "gamma beta\n"

    removed = await client.request("DELETE", url)
    assert removed.status_code == 200, removed.text
    assert not target.exists()


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b3709901f7dbb3"
)
async def test_unwritable_target_reports_an_error_not_a_crash(
    client: httpx.AsyncClient,
    tmp_path: Path,
) -> None:
    """An ordinary OS permission denial must surface as a filesystem error. The
    in-process route bypasses the helper subprocess, which is what normally
    converts a raised OSError into an error payload."""
    locked = tmp_path / "locked"
    locked.mkdir()
    locked.chmod(0o500)  # read+execute only: no new entries
    try:
        base = f"/v1/sessions/conv_test/resources/environments/{DEFAULT_ENVIRONMENT_ID}/filesystem"
        url = f"{base}/%2F{str(locked / 'nope.txt').lstrip('/')}"

        resp = await client.put(url, json={"content": "x", "encoding": "utf-8"})

        assert resp.status_code < 500, f"expected a handled error, got {resp.status_code}"
        assert "error" in resp.json()
    finally:
        locked.chmod(0o700)


def _git_runner_client(
    ws: Path, session_id: str, *, runner_workspace: Path | None = None
) -> httpx.AsyncClient:
    """Runner app serving *ws* as the session's environment, for the search tests.

    :param ws: The session environment's working tree.
    :param session_id: Session to register the OS environment under.
    :param runner_workspace: The runner's own workspace; defaults to *ws*.
    :returns: An httpx client bound to the runner app.
    """
    os_env = create_os_environment(
        OSEnvSpec(
            type="caller_process",
            cwd=str(ws),
            sandbox=OSEnvSandboxSpec(type="none"),
        )
    )
    reg = SessionResourceRegistry()
    reg._primary_envs[session_id] = os_env
    app = create_runner_app(
        resource_registry=reg,
        runner_workspace=runner_workspace if runner_workspace is not None else ws,
        server_client=NullServerClient(),  # type: ignore[arg-type]
    )
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://runner")


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-e3d9b26f8e086f"
)
async def test_search_finds_tracked_files_past_the_scan_budget(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The reported failure: a repo far larger than the walk budget, so the walk
    quit in the first directories and the panel said the file did not exist.
    Tracked files must come from git's index whatever the budget; untracked
    ones ride on the Changed tab's ``git status`` once it has run; and the
    walk keeps running regardless, because ignored files live nowhere else."""
    env = _git_env()
    ws = tmp_path / "repo"
    ws.mkdir()
    subprocess.run(["git", "init"], cwd=ws, check=True, capture_output=True, env=env)
    many = ws / "aaa"
    many.mkdir()
    for i in range(60):
        (many / f"f{i:02d}.txt").write_text("x")
    (ws / "zzz").mkdir()
    (ws / "zzz" / "target.jsonnet").write_text("y")
    subprocess.run(["git", "add", "-A"], cwd=ws, check=True, capture_output=True, env=env)
    subprocess.run(
        ["git", "commit", "-m", "init"], cwd=ws, check=True, capture_output=True, env=env
    )
    (ws / "zzz" / "scratch.txt").write_text("untracked")
    monkeypatch.setattr("omnigent.runner.environment_filesystem._SEARCH_SCAN_BUDGET", 10)
    base = f"/v1/sessions/conv_git/resources/environments/{DEFAULT_ENVIRONMENT_ID}"

    async with _git_runner_client(ws, "conv_git") as client:
        resp = await client.get(f"{base}/search", params={"q": "target"})
        body = resp.json()
        assert [e["path"] for e in body["data"]] == ["zzz/target.jsonnet"], body
        # No git status has run yet, so untracked coverage is still the walk's
        # — and the walk ran out of budget in aaa/.
        assert body["truncated"] is True

        assert (await client.get(f"{base}/changes")).status_code == 200
        resp = await client.get(f"{base}/search", params={"q": "zzz"})
        body = resp.json()
        assert [(e["path"], e["type"]) for e in body["data"]] == [
            ("zzz", "directory"),
            ("zzz/scratch.txt", "file"),
            ("zzz/target.jsonnet", "file"),
        ], body
        # The walk still ran (only it can find ignored files) and still ran out
        # of budget in aaa/, so the answer stays flagged as possibly incomplete.
        assert body["truncated"] is True


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-e9b14de9026837"
)
async def test_search_walk_skips_git_dir(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """``.git`` sorts first and in a clone holds more entries than the whole
    budget; the walk used to spend all of it there and miss every real file."""
    env = _git_env()
    subprocess.run(["git", "init"], cwd=tmp_path, check=True, capture_output=True, env=env)
    (tmp_path / "zz.txt").write_text("x")
    monkeypatch.setattr("omnigent.runner.environment_filesystem._SEARCH_SCAN_BUDGET", 10)
    fs = CallerProcessFilesystem(
        create_os_environment(
            OSEnvSpec(
                type="caller_process",
                cwd=str(tmp_path),
                sandbox=OSEnvSandboxSpec(type="none"),
            )
        )
    )

    entries, truncated = await fs.search_files("zz")

    assert [e.path for e in entries] == ["zz.txt"]
    assert truncated is False


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-9e84df451b5531"
)
async def test_search_still_finds_gitignored_files_after_git_status(tmp_path: Path) -> None:
    """Ignored files are in neither git's index nor ``git status``, so only the
    walk can find them — it must keep running once a status snapshot exists."""
    env = _git_env()
    ws = tmp_path / "repo"
    ws.mkdir()
    subprocess.run(["git", "init"], cwd=ws, check=True, capture_output=True, env=env)
    (ws / ".gitignore").write_text("build/\n")
    subprocess.run(["git", "add", ".gitignore"], cwd=ws, check=True, capture_output=True, env=env)
    subprocess.run(
        ["git", "commit", "-m", "init"], cwd=ws, check=True, capture_output=True, env=env
    )
    (ws / "build").mkdir()
    (ws / "build" / "out.log").write_text("ignored")
    base = f"/v1/sessions/conv_ignored/resources/environments/{DEFAULT_ENVIRONMENT_ID}"

    async with _git_runner_client(ws, "conv_ignored") as client:
        assert (await client.get(f"{base}/changes")).status_code == 200
        resp = await client.get(f"{base}/search", params={"q": "out.log"})
        body = resp.json()
        assert [e["path"] for e in body["data"]] == ["build/out.log"], body
        assert body["truncated"] is False


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX filesystem root")
@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-dd086cc9511b2a"
)
async def test_search_from_filesystem_root_keeps_paths_intact(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Browsing ``/`` is allowed for an unconfined environment. The walk builds
    result paths by slicing off the root, and a root of ``/`` already ends in
    the separator — slicing one more character used to turn ``etc`` into ``tc``."""
    monkeypatch.setattr("omnigent.runner.environment_filesystem._SEARCH_SCAN_BUDGET", 60)
    fs = CallerProcessFilesystem(
        create_os_environment(
            OSEnvSpec(
                type="caller_process",
                cwd=str(tmp_path),
                sandbox=OSEnvSandboxSpec(type="none"),
            )
        )
    )

    entries, _truncated = await fs.search_files("etc", path="/")

    paths = [e.path for e in entries]
    assert "etc" in paths, paths
    assert all((Path("/") / p).exists() for p in paths), paths


def _seed_budget_busting_repo(ws: Path, *, commit: bool = True) -> None:
    """Fill *ws* so an alphabetical walk exhausts a small budget before ``zzz/``.

    :param ws: Directory to seed.
    :param commit: Whether to also ``git init`` + commit the tree.
    """
    many = ws / "aaa"
    many.mkdir()
    for i in range(60):
        (many / f"f{i:02d}.txt").write_text("x")
    (ws / "zzz").mkdir()
    (ws / "zzz" / "target.jsonnet").write_text("y")
    if commit:
        env = _git_env()
        subprocess.run(["git", "init"], cwd=ws, check=True, capture_output=True, env=env)
        subprocess.run(["git", "add", "-A"], cwd=ws, check=True, capture_output=True, env=env)
        subprocess.run(
            ["git", "commit", "-m", "init"], cwd=ws, check=True, capture_output=True, env=env
        )


@pytest.mark.asyncio
async def test_search_indexes_the_walked_workspace_not_the_runners(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A runner-managed session searches its own generated workspace, which is
    neither the session's stored workspace nor the runner's. The index consulted
    must belong to the walked tree, or tracked files past the walk budget stay
    unfindable there while the runner's registry answers for the wrong files."""
    ws = tmp_path / "session-ws"
    ws.mkdir()
    _seed_budget_busting_repo(ws)
    runner_ws = tmp_path / "runner-ws"
    runner_ws.mkdir()
    monkeypatch.setattr("omnigent.runner.environment_filesystem._SEARCH_SCAN_BUDGET", 10)
    base = f"/v1/sessions/conv_env_ws/resources/environments/{DEFAULT_ENVIRONMENT_ID}"

    async with _git_runner_client(ws, "conv_env_ws", runner_workspace=runner_ws) as client:
        resp = await client.get(f"{base}/search", params={"q": "target"})
        body = resp.json()
        assert [e["path"] for e in body["data"]] == ["zzz/target.jsonnet"], body
        assert body["truncated"] is True


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-7e5d23bbb06d53"
)
async def test_search_picks_up_a_repo_created_mid_session(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A workspace that becomes a git repository after its first search (an
    agent cloning into it) must gain index coverage on the next search rather
    than staying pinned to the walk-only answer — and since the agent made that
    repository, search must never start a registry on it (startup probes the
    repository with git, which would run its ``core.fsmonitor`` here)."""
    ws = tmp_path / "session-ws"
    ws.mkdir()
    _seed_budget_busting_repo(ws, commit=False)
    runner_ws = tmp_path / "runner-ws"
    runner_ws.mkdir()
    monkeypatch.setattr("omnigent.runner.environment_filesystem._SEARCH_SCAN_BUDGET", 10)
    base = f"/v1/sessions/conv_late_git/resources/environments/{DEFAULT_ENVIRONMENT_ID}"

    async with _git_runner_client(ws, "conv_late_git", runner_workspace=runner_ws) as client:
        resp = await client.get(f"{base}/search", params={"q": "target"})
        body = resp.json()
        assert body["data"] == [], body
        assert body["truncated"] is True

        env = _git_env()
        subprocess.run(["git", "init"], cwd=ws, check=True, capture_output=True, env=env)
        subprocess.run(["git", "add", "-A"], cwd=ws, check=True, capture_output=True, env=env)
        subprocess.run(
            ["git", "commit", "-m", "init"], cwd=ws, check=True, capture_output=True, env=env
        )

        def forbid_start(self: GitFilesystemRegistry) -> None:
            raise AssertionError("search must not start a registry on an agent-created repo")

        monkeypatch.setattr(GitFilesystemRegistry, "start", forbid_start)
        resp = await client.get(f"{base}/search", params={"q": "target"})
        body = resp.json()
        assert [e["path"] for e in body["data"]] == ["zzz/target.jsonnet"], body
        assert body["truncated"] is True


def test_search_indexed_paths_never_describes_a_symlink(tmp_path: Path) -> None:
    """Index paths are stat'ed in the unsandboxed runner, so a symlink — as the
    leaf or as any parent, wherever it points, and even if swapped mid-search —
    must never be followed: the sandboxed walk is the only thing that describes
    links. Regular files beneath real directories are described as before."""
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "b.txt").write_text("12345")
    root = tmp_path / "ws"
    root.mkdir()
    (root / "b-link").symlink_to(outside / "b.txt")
    (root / "a").symlink_to(outside)
    (root / "real").mkdir()
    (root / "real" / "b.md").write_text("md")
    (root / "b-docs").symlink_to(root / "real")

    entries = search_indexed_paths(root, ["b-link", "a/b.txt", "b-docs", "real/b.md"], "b")

    assert [(e.path, e.type, e.bytes) for e in entries] == [("real/b.md", "file", 2)]


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b3bbeec831a6bb"
)
async def test_search_follows_a_repository_created_inside_an_outer_one(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A workspace that starts inside an outer repository and later becomes its
    own must be searched through its own index — the outer index never lists a
    nested repository's files — so the cached registry has to be replaced when
    the repository boundary moves."""
    env = _git_env()
    outer = tmp_path / "outer"
    outer.mkdir()
    subprocess.run(["git", "init"], cwd=outer, check=True, capture_output=True, env=env)
    ws = outer / "ws"
    ws.mkdir()
    _seed_budget_busting_repo(ws, commit=False)
    monkeypatch.setattr("omnigent.runner.environment_filesystem._SEARCH_SCAN_BUDGET", 10)
    base = f"/v1/sessions/conv_nested/resources/environments/{DEFAULT_ENVIRONMENT_ID}"

    async with _git_runner_client(ws, "conv_nested", runner_workspace=outer) as client:
        resp = await client.get(f"{base}/search", params={"q": "target"})
        assert resp.json()["data"] == [], resp.json()

        for args in (["init"], ["add", "-A"], ["commit", "-m", "init"]):
            subprocess.run(["git", *args], cwd=ws, check=True, capture_output=True, env=env)

        resp = await client.get(f"{base}/search", params={"q": "target"})
        assert [e["path"] for e in resp.json()["data"]] == ["zzz/target.jsonnet"], resp.json()


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-be1c8339c01b26"
)
async def test_search_keeps_a_tracked_directory_symlink_a_folder(tmp_path: Path) -> None:
    """A tracked symlink to an in-workspace directory must come back as a
    folder row. The index leaves symlinks to the sandboxed walk, whose
    classification is the one shown; describing them from the index once
    turned this reveal into a broken file open."""
    env = _git_env()
    ws = tmp_path / "repo"
    ws.mkdir()
    subprocess.run(["git", "init"], cwd=ws, check=True, capture_output=True, env=env)
    (ws / "real").mkdir()
    (ws / "real" / "x.txt").write_text("x")
    (ws / "docs").symlink_to(ws / "real")
    subprocess.run(["git", "add", "-A"], cwd=ws, check=True, capture_output=True, env=env)
    subprocess.run(
        ["git", "commit", "-m", "init"], cwd=ws, check=True, capture_output=True, env=env
    )
    base = f"/v1/sessions/conv_dirlink/resources/environments/{DEFAULT_ENVIRONMENT_ID}"

    async with _git_runner_client(ws, "conv_dirlink") as client:
        resp = await client.get(f"{base}/search", params={"q": "docs"})
        body = resp.json()

    assert [(e["path"], e["type"]) for e in body["data"]] == [("docs", "directory")], body


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-5fc6bbf81e1a32"
)
async def test_scoped_search_reaches_snapshot_files_past_the_budget(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Inside a nested scope, an untracked file the scoped walk cannot reach
    must still come from the Changed tab's snapshot, re-rooted at the scope.
    (On Windows the scope arrives with native separators while snapshot paths
    are normalized to '/'; the two must be compared alike.)"""
    env = _git_env()
    ws = tmp_path / "repo"
    ws.mkdir()
    subprocess.run(["git", "init"], cwd=ws, check=True, capture_output=True, env=env)
    filler = ws / "src" / "app" / "aaa"
    filler.mkdir(parents=True)
    for i in range(60):
        (filler / f"f{i:02d}.txt").write_text("x")
    subprocess.run(["git", "add", "-A"], cwd=ws, check=True, capture_output=True, env=env)
    subprocess.run(
        ["git", "commit", "-m", "init"], cwd=ws, check=True, capture_output=True, env=env
    )
    (ws / "src" / "app" / "zzz").mkdir()
    (ws / "src" / "app" / "zzz" / "new.txt").write_text("untracked")
    monkeypatch.setattr("omnigent.runner.environment_filesystem._SEARCH_SCAN_BUDGET", 10)
    base = f"/v1/sessions/conv_scoped/resources/environments/{DEFAULT_ENVIRONMENT_ID}"

    async with _git_runner_client(ws, "conv_scoped") as client:
        assert (await client.get(f"{base}/changes")).status_code == 200
        resp = await client.get(f"{base}/search/src/app", params={"q": "new"})
        body = resp.json()

    assert [e["path"] for e in body["data"]] == ["zzz/new.txt"], body
    assert body["truncated"] is True


def _confined_fs(
    ws: Path, *, read_roots: list[Path] | None = None, follow_outward_links: bool = True
) -> CallerProcessFilesystem:
    """A filesystem view over *ws* under an active (confined) policy.

    Only path resolution is exercised, so no helper is spawned.
    """
    policy = SandboxPolicy(
        backend_type="linux_bwrap",
        active=True,
        read_roots=read_roots,
        write_roots=[],
        write_files=[],
        allow_network=False,
    )
    os_env = SimpleNamespace(cwd=str(ws), sandbox=policy)
    return CallerProcessFilesystem(os_env, follow_outward_links=follow_outward_links)  # type: ignore[arg-type]


def test_outward_symlink_under_a_confined_policy_needs_a_grant(tmp_path: Path) -> None:
    """A link out of the workspace is authorized like the absolute path it points
    at: a confined environment admits it only when a grant covers the target, and
    nothing is admitted unless outward links were asked for."""
    outside = (tmp_path / "outside").resolve()
    outside.mkdir()
    ws = tmp_path / "ws"
    ws.mkdir()
    (ws / "linked").symlink_to(outside, target_is_directory=True)

    with pytest.raises(PathUnreachable):
        _confined_fs(ws)._resolve("linked")
    with pytest.raises(InvalidPath):
        _confined_fs(ws, read_roots=[outside], follow_outward_links=False)._resolve("linked")

    assert _confined_fs(ws, read_roots=[outside])._resolve("linked") == outside


@pytest.mark.asyncio
async def test_default_read_still_follows_a_symlink_into_a_read_grant(tmp_path: Path) -> None:
    """Callers that never ask for outward links (the file-diff route, the write
    baseline capture) read through a workspace symlink into a declared read grant
    via the helper, as they always did; a link to an ungranted directory still
    fails there instead of being resolved up front."""
    granted = (tmp_path / "granted").resolve()
    granted.mkdir()
    (granted / "note.txt").write_text("granted content\n")
    ungranted = (tmp_path / "ungranted").resolve()
    ungranted.mkdir()
    (ungranted / "note.txt").write_text("secret\n")
    ws = tmp_path / "ws"
    ws.mkdir()
    (ws / "linked").symlink_to(granted, target_is_directory=True)
    (ws / "escape").symlink_to(ungranted, target_is_directory=True)
    os_env = create_os_environment(
        OSEnvSpec(
            type="caller_process",
            cwd=str(ws),
            sandbox=OSEnvSandboxSpec(type="none", read_paths=[str(granted)]),
        )
    )
    assert os_env is not None
    fs = CallerProcessFilesystem(os_env)
    try:
        assert (await fs.read("linked/note.txt")).data == b"granted content\n"
        with pytest.raises(FilesystemPathNotFound):
            await fs.read("escape/note.txt")
    finally:
        os_env.close()


# ── download: file shrinks mid-stream ────────────────────────────────────────
#
# ``_fs_download`` announces ``Content-Length`` from the size at open time and
# then streams chunks from the open descriptor. If the file shrinks underneath
# it, the read returns empty before the announced length is reached; the
# transfer must then fail visibly (and be logged) rather than end as a clean,
# silently truncated response.

_DOWNLOAD_CHUNK = 64 * 1024
# Three full chunks, so the stream has already sent data when the file shrinks.
_SHRINK_SIZE = 3 * _DOWNLOAD_CHUNK


class _ShrinkingFile:
    """A download descriptor whose file is truncated on disk after the first read.

    Models a writer rewriting the file while a download streams it: the first
    chunk is served normally, then the file is emptied, so the next read from
    the real descriptor hits EOF short of the announced size.
    """

    def __init__(self, inner: BinaryIO, path: Path) -> None:
        self._inner = inner
        self._path = path
        self.reads = 0
        self.closed = False

    def read(self, n: int = -1) -> bytes:
        chunk = self._inner.read(n)
        self.reads += 1
        if self.reads == 1:
            os.truncate(self._path, 0)
        return chunk

    def close(self) -> None:
        self.closed = True
        self._inner.close()


@pytest.fixture
def shrinking_download(monkeypatch: pytest.MonkeyPatch) -> list[_ShrinkingFile]:
    """Make every ``open_download`` hand out a :class:`_ShrinkingFile`; collects them."""
    opened: list[_ShrinkingFile] = []
    original = CallerProcessFilesystem.open_download

    async def _open(self: CallerProcessFilesystem, path: str) -> tuple[BinaryIO, Path, int]:
        fobj, resolved, size = await original(self, path)
        wrapped = _ShrinkingFile(fobj, resolved)
        opened.append(wrapped)
        return wrapped, resolved, size  # type: ignore[return-value]

    monkeypatch.setattr(CallerProcessFilesystem, "open_download", _open)
    return opened


@pytest.mark.asyncio
async def test_download_aborts_and_logs_when_file_shrinks_mid_stream(
    client: httpx.AsyncClient,
    workspace: Path,
    shrinking_download: list[_ShrinkingFile],
    caplog: pytest.LogCaptureFixture,
) -> None:
    """A short read ends the stream with an error, not a clean short body."""
    (workspace / "report.bin").write_bytes(os.urandom(_SHRINK_SIZE))
    caplog.set_level(logging.WARNING, logger="omnigent.runner.app")
    url = (
        f"/v1/sessions/conv_test/resources/environments/{DEFAULT_ENVIRONMENT_ID}"
        "/filesystem/report.bin?download=true"
    )

    with pytest.raises(RuntimeError, match=r"report\.bin shrank during download"):
        await client.get(url)

    (fobj,) = shrinking_download
    assert fobj.closed, "the descriptor must be released when the stream aborts"
    record = next(r for r in caplog.records if "shrank while streaming" in r.getMessage())
    assert f"sent {_DOWNLOAD_CHUNK} of {_SHRINK_SIZE} announced bytes" in record.getMessage()
    assert "report.bin" in record.getMessage()


@pytest.fixture
def served_app(app: FastAPI) -> Iterator[str]:
    """Run the runner app under real uvicorn on an ephemeral port; yield its base URL."""
    config = uvicorn.Config(app, host="127.0.0.1", port=0, log_level="critical")
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    deadline = time.monotonic() + 15
    while not server.started:
        if time.monotonic() > deadline:
            # Stop the daemon thread too, or it outlives the failed fixture.
            server.should_exit = True
            raise RuntimeError("runner app did not start")
        time.sleep(0.05)
    port = server.servers[0].sockets[0].getsockname()[1]
    yield f"http://127.0.0.1:{port}"
    server.should_exit = True
    thread.join(timeout=10)
    assert not thread.is_alive(), "uvicorn did not exit within the join timeout"


def test_download_over_the_wire_fails_instead_of_truncating(
    served_app: str,
    workspace: Path,
    shrinking_download: list[_ShrinkingFile],
) -> None:
    """Through a real HTTP server the client sees a broken transfer, never a short 200 body.

    Only this test needs real uvicorn: the ASGI transport cannot show HTTP
    framing or the connection drop a client observes.
    """
    (workspace / "report.bin").write_bytes(os.urandom(_SHRINK_SIZE))
    url = (
        f"{served_app}/v1/sessions/conv_test/resources/environments/{DEFAULT_ENVIRONMENT_ID}"
        "/filesystem/report.bin?download=true"
    )

    with pytest.raises(httpx.RemoteProtocolError) as excinfo:
        httpx.get(url, timeout=10)

    # The client must learn the transfer was short. Assert the two byte counts
    # rather than h11's exact sentence, which may change across versions.
    message = str(excinfo.value)
    assert str(_DOWNLOAD_CHUNK) in message
    assert str(_SHRINK_SIZE) in message


@pytest.mark.asyncio
async def test_explorer_operations_transport_upload_archive_and_trash(
    client: httpx.AsyncClient, workspace: Path
) -> None:
    """Real sandbox helpers preserve binary chunks across the runner endpoint."""
    import base64
    import io
    import zipfile

    endpoint = "/v1/sessions/conv_test/resources/environments/default/filesystem-operations"
    binary = os.urandom(140000)
    begin = await client.post(
        endpoint,
        json={"operation": "upload_begin", "path": "new/sub/data.bin", "size": len(binary)},
    )
    assert begin.status_code == 200, begin.text
    common = {"path": "new/sub/data.bin", "upload_id": begin.json()["upload_id"]}
    for offset in range(0, len(binary), 65536):
        response = await client.post(
            endpoint,
            json={
                **common,
                "operation": "upload_chunk",
                "offset": offset,
                "content_base64": base64.b64encode(binary[offset : offset + 65536]).decode(),
            },
        )
        assert response.status_code == 200, response.text
    finished = await client.post(endpoint, json={**common, "operation": "upload_finish"})
    assert finished.status_code == 200, finished.text
    assert (workspace / "new/sub/data.bin").read_bytes() == binary
    outside = workspace.parent / "outside-private.txt"
    outside.write_text("target contents stay outside the archive")
    (workspace / "new/sub/external-link").symlink_to(outside)
    copied_link = await client.post(
        endpoint,
        json={
            "operation": "copy",
            "entries": [{"source": "new/sub/external-link", "destination": "new/sub/copied-link"}],
        },
    )
    assert copied_link.status_code == 200, copied_link.text
    assert (workspace / "new/sub/copied-link").is_symlink()
    archived = await client.post(endpoint, json={"operation": "archive_begin", "paths": ["new"]})
    assert archived.status_code == 200, archived.text
    archive = await client.post(
        endpoint,
        json={
            "operation": "archive_chunk",
            "paths": ["new"],
            "archive_id": archived.json()["archive_id"],
            "offset": 0,
        },
    )
    assert archive.status_code == 200, archive.text
    with zipfile.ZipFile(io.BytesIO(base64.b64decode(archive.json()["content_base64"]))) as data:
        assert data.read("new/sub/data.bin") == binary
        assert data.read("new/sub/external-link") == os.fsencode(outside)
    cleanup = await client.post(
        endpoint,
        json={
            "operation": "archive_cancel",
            "paths": ["new"],
            "archive_id": archived.json()["archive_id"],
        },
    )
    assert cleanup.status_code == 200
    trashed = await client.post(
        endpoint, json={"operation": "trash", "path": "", "paths": ["new"]}
    )
    assert trashed.status_code == 200, trashed.text
    assert not (workspace / "new").exists()
    restored = await client.post(
        endpoint,
        json={"operation": "restore", "path": "", "ids": [trashed.json()["items"][0]["id"]]},
    )
    assert restored.status_code == 200, restored.text
    assert (workspace / "new/sub/data.bin").read_bytes() == binary


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-278d93c0f846c0"
)
async def test_content_search_occurrences_scope_and_ignore_controls(
    client: httpx.AsyncClient, workspace: Path
) -> None:
    import hashlib

    subprocess.run(["git", "init", "-q", str(workspace)], check=True)
    (workspace / "src" / "matches.txt").write_text("😀 needle needlework NEEDLE\n")
    (workspace / "src" / ".gitignore").write_text("ignored.txt\n")
    (workspace / "src" / "ignored.txt").write_text("needle\n")
    (workspace / "src" / ".omnigent-trash").mkdir()
    (workspace / "src" / ".omnigent-trash" / "private.txt").write_text("needle\n")
    (workspace / "outside.txt").write_text("needle\n")
    endpoint = "/v1/sessions/conv_test/resources/environments/default/content-search"
    result = (
        await client.get(endpoint, params={"q": "needle", "path": "src", "whole_word": "true"})
    ).json()
    assert [(match["path"], match["column"]) for match in result["matches"]] == [
        ("src/matches.txt", 4),
        ("src/matches.txt", 22),
    ]
    content = (workspace / "src" / "matches.txt").read_bytes()
    assert all(
        match["sha256"] == hashlib.sha256(content).hexdigest() for match in result["matches"]
    )
    assert (
        content[result["matches"][0]["start_byte"] : result["matches"][0]["end_byte"]] == b"needle"
    )
    result = (
        await client.get(endpoint, params={"q": "needle", "path": "src", "use_ignore": "false"})
    ).json()
    assert {match["path"] for match in result["matches"]} == {"src/matches.txt", "src/ignored.txt"}
    assert len(result["matches"]) == 4


@pytest.mark.asyncio
async def test_restricted_content_search_filters_exact_paths_before_the_cap(
    client: httpx.AsyncClient, workspace: Path
) -> None:
    subprocess.run(["git", "init", "-q", str(workspace)], check=True)
    folder = workspace / "src"
    literal = "match[1]*?.txt"
    (folder / "unchanged.txt").write_text("needle\n" * 550)
    (folder / literal).write_text("needle\n")
    (folder / "match1xx.txt").write_text("needle\n")
    (folder / ".hidden.txt").write_text("needle\n")
    (folder / ".gitignore").write_text("ignored.txt\n")
    (folder / "ignored.txt").write_text("needle\n")
    (folder / "binary").write_bytes(b"header\0\nneedle\n")
    (folder / "linked.txt").symlink_to(folder / "unchanged.txt")
    (workspace / "outside.txt").write_text("needle\n")
    path = "/v1/sessions/conv_test/resources/environments/default/content-search"
    body = {
        "q": "needle",
        "path": "src",
        "show_hidden": False,
        "changed_paths": [
            literal,
            ".hidden.txt",
            "ignored.txt",
            "linked.txt",
            "deleted.txt",
            "binary",
        ],
    }

    response = await client.post(path, json=body)
    assert response.status_code == 200, response.text
    result = response.json()
    assert [row["path"] for row in result["matches"]] == [f"src/{literal}"]
    assert result["truncated"] is False
    [hit] = result["matches"]
    assert hit["relative_path"] == literal and hit["sha256"]

    response = await client.post(path, json={**body, "use_ignore": False, "show_hidden": True})
    assert response.status_code == 200, response.text
    assert {row["relative_path"] for row in response.json()["matches"]} == {
        literal,
        ".hidden.txt",
        "ignored.txt",
    }
    response = await client.post(path, json={**body, "include": "*.txt", "exclude": "match*"})
    assert response.status_code == 200, response.text
    assert [row["relative_path"] for row in response.json()["matches"]] == ["ignored.txt"]
    response = await client.post(path, json={**body, "changed_paths": []})
    assert response.json() == {
        "matches": [],
        "truncated": False,
        "limit_reached": False,
        "warning": None,
    }
    response = await client.post(path, json={**body, "changed_paths": ["unchanged.txt"]})
    assert len(response.json()["matches"]) == 500 and response.json()["limit_reached"] is True
    for extra in (0, 1):
        (folder / literal).write_text(
            "needle" + "x" * (1024 * 1024) + "\n" + "needle\n" * (500 + extra)
        )
        response = await client.post(path, json={**body, "changed_paths": [literal]})
        batch = response.json()
        assert len(batch["matches"]) == 500 and batch["limit_reached"] is bool(extra)
        assert "very long matching lines" in batch["warning"]
    response = await client.post(
        path, json=body, headers={"x-triune-content-search-root": "/previous/workspace"}
    )
    assert response.status_code == 409, response.text


@pytest.mark.asyncio
async def test_restricted_content_search_rejects_missing_invalid_and_oversized_paths(
    client: httpx.AsyncClient,
) -> None:
    import hashlib

    endpoint = "/v1/sessions/conv_test/resources/environments/default/content-search"
    assert (await client.post(endpoint, json={"q": "needle"})).status_code == 422
    for path in ("/outside", "../outside", "./file.txt", "dir//file.txt", "bad\0path"):
        result = await client.post(endpoint, json={"q": "needle", "changed_paths": [path]})
        assert result.status_code == 400, result.text
    oversized = await client.post(endpoint, json={"q": "needle", "changed_paths": ["a"] * 10_001})
    assert oversized.status_code == 413
    bounded = await client.post(
        endpoint, json={"q": "needle", "changed_paths": [f"missing{n}" for n in range(10_000)]}
    )
    assert bounded.status_code == 200 and bounded.json()["matches"] == []
    paths = [hashlib.sha256(str(index).encode()).hexdigest() for index in range(4000)]
    oversized = await client.post(endpoint, json={"q": "needle", "changed_paths": paths})
    assert oversized.status_code == 413 and "command budget" in oversized.text
    oversized = await client.post(
        endpoint, json={"q": "needle", "changed_paths": ["a" * 1000] * 600}
    )
    assert oversized.status_code == 413 and "512 KiB" in oversized.text


@pytest.mark.asyncio
async def test_content_replace_preview_apply_undo_and_stale_guard(
    client: httpx.AsyncClient, workspace: Path
) -> None:
    target = workspace / "src" / "replace.txt"
    target.write_text("😀 needle Needle NEEDLE\r\n")
    base = "/v1/sessions/conv_test/resources/environments/default"
    matches = (
        await client.get(base + "/content-search", params={"q": "needle", "path": "src"})
    ).json()["matches"]
    assert len(matches) == 3
    body = {
        "action": "preview",
        "path": "src",
        "query": "needle",
        "replacement": "thread",
        "preserve_case": True,
        "matches": matches,
    }
    result = (await client.post(base + "/content-replace", json=body)).json()
    assert result["errors"] == []
    assert [preview["after"] for preview in result["previews"]] == ["thread", "Thread", "THREAD"]
    assert b"needle" in target.read_bytes()
    result = (
        await client.post(base + "/content-replace", json={**body, "action": "apply"})
    ).json()
    assert result["applied"] == ["replace.txt"]
    assert target.read_bytes() == "😀 thread Thread THREAD\r\n".encode()
    stale = (await client.post(base + "/content-replace", json={**body, "action": "apply"})).json()
    assert stale["applied"] == []
    assert "changed since search" in stale["errors"][0]["error"]
    restored = (
        await client.post(
            base + "/content-replace",
            json={"action": "undo", "path": "src", "undo_id": result["undo_id"]},
        )
    ).json()
    assert restored["restored"] == ["replace.txt"]
    assert target.read_bytes() == "😀 needle Needle NEEDLE\r\n".encode()


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-e807a4bfb12d0c"
)
async def test_content_replace_capture_groups_selection_and_undo_conflict(
    client: httpx.AsyncClient, workspace: Path
) -> None:
    target = workspace / "src" / "groups.txt"
    target.write_text("name=one name=two\n")
    base = "/v1/sessions/conv_test/resources/environments/default"
    query = "name=(\\w+)"
    matches = (
        await client.get(base + "/content-search", params={"q": query, "regex": "true"})
    ).json()["matches"]
    body = {
        "action": "apply",
        "query": query,
        "regex": True,
        "replacement": "$1=$$value",
        "matches": [matches[1]],
    }
    result = (await client.post(base + "/content-replace", json=body)).json()
    assert result["matches"] == 1
    assert target.read_text() == "name=one two=$value\n"
    target.write_text("newer external edit\n")
    undo = (
        await client.post(
            base + "/content-replace", json={"action": "undo", "undo_id": result["undo_id"]}
        )
    ).json()
    assert undo["restored"] == []
    assert "newer edits" in undo["errors"][0]["error"]
    assert undo["undo_id"] == result["undo_id"]
    assert target.read_text() == "newer external edit\n"


@pytest.mark.asyncio
async def test_content_replace_rejects_symlinks_and_traversal(
    client: httpx.AsyncClient, workspace: Path
) -> None:
    import hashlib

    outside = workspace.parent / "replace-outside.txt"
    outside.write_text("needle")
    (workspace / "link.txt").symlink_to(outside)
    base = "/v1/sessions/conv_test/resources/environments/default/content-replace"
    for relative in ("link.txt", "../replace-outside.txt"):
        match = {
            "path": relative,
            "sha256": hashlib.sha256(b"needle").hexdigest(),
            "start_byte": 0,
            "end_byte": 6,
        }
        result = (
            await client.post(
                base, json={"action": "apply", "replacement": "changed", "matches": [match]}
            )
        ).json()
        assert result["applied"] == []
        assert result["errors"]
    assert outside.read_text() == "needle"


@pytest.mark.asyncio
@pytest.mark.parametrize("transport", ["runner", "idle-host"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-9b182d56709381"
)
async def test_content_replace_full_result_limit_avoids_argument_size_limit(
    client: httpx.AsyncClient, workspace: Path, transport: str
) -> None:
    from omnigent.runner.content_replace import replace_content_local

    target = workspace / "src" / "full-result.txt"
    target.write_text(("x" * 195 + "needle" + "x" * 195 + "\n") * 500)
    endpoint = "/v1/sessions/conv_test/resources/environments/default"
    searched = (await client.get(endpoint + "/content-search", params={"q": "needle"})).json()
    assert len(searched["matches"]) == 500
    body = {
        "action": "preview",
        "query": "needle",
        "replacement": "thread",
        "matches": searched["matches"],
    }
    assert len(repr(body).encode()) > 128 * 1024
    if transport == "runner":
        preview = (await client.post(endpoint + "/content-replace", json=body)).json()
    else:
        preview = replace_content_local(str(workspace), {"body": body}, "full-limit-test")
    assert "error" not in preview, preview
    assert preview["errors"] == []
    assert len(preview["previews"]) == 500
    body["action"] = "apply"
    if transport == "runner":
        applied = (await client.post(endpoint + "/content-replace", json=body)).json()
    else:
        applied = replace_content_local(str(workspace), {"body": body}, "full-limit-test")
    assert applied["matches"] == 500, applied
    assert "needle" not in target.read_text()
    assert target.read_text().count("thread") == 500


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d7f62188860e17"
)
async def test_content_replace_regex_anchors_match_later_lines(
    client: httpx.AsyncClient, workspace: Path
) -> None:
    target = workspace / "src" / "anchors.txt"
    target.write_text("keep\nalpha one\nalpha two\n")
    endpoint = "/v1/sessions/conv_test/resources/environments/default"
    query = "^alpha (\\w+)$"
    result = (
        await client.get(endpoint + "/content-search", params={"q": query, "regex": "true"})
    ).json()
    assert [match["line"] for match in result["matches"]] == [2, 3]
    response = await client.post(
        endpoint + "/content-replace",
        json={
            "action": "apply",
            "query": query,
            "regex": True,
            "replacement": "$1 beta",
            "matches": result["matches"],
        },
    )
    assert response.status_code == 200, response.text
    assert response.json()["errors"] == []
    assert target.read_text() == "keep\none beta\ntwo beta\n"


@pytest.mark.asyncio
async def test_agent_choices_without_capture_are_explicit_and_scoped_paths_are_authorized(
    client: httpx.AsyncClient,
    registry: SessionResourceRegistry,
    workspace: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    url = "/v1/sessions/conv_test/resources/environments/default/changes"
    response = await client.get(
        url, params={"source": "agent", "baseline": "last_turn", "path": "src"}
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["source"] == "agent" and body["data"] == body["turns"] == []
    assert body["warning"] and body["root_is_repository"] is False
    environment = registry._primary_envs["conv_test"]
    monkeypatch.setattr(
        environment,
        "sandbox",
        SandboxPolicy(
            backend_type="linux_bwrap",
            active=True,
            read_roots=[],
            write_roots=[],
            write_files=[],
            allow_network=False,
        ),
    )
    for path in [str(workspace.parent / "outside"), "../outside"]:
        denied = await client.get(url, params={"source": "agent", "path": path})
        assert denied.status_code in (400, 403), denied.text
    diff = await client.get(url.replace("changes", "agent-diff"), params={"path": "hello.txt"})
    assert diff.status_code == 404 and diff.json()["error"]["code"] == "baseline_unavailable"


@pytest.mark.asyncio
async def test_git_historical_scope_is_authorized_before_nested_file_lookup(
    client: httpx.AsyncClient,
    registry: SessionResourceRegistry,
    git_inspection_repos: dict[str, Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    url = "/v1/sessions/conv_test/resources/environments/default/git"
    external = git_inspection_repos["external"]
    environment = registry._primary_envs["conv_test"]
    monkeypatch.setattr(
        environment,
        "sandbox",
        SandboxPolicy(
            backend_type="linux_bwrap",
            active=True,
            read_roots=[],
            write_roots=[],
            write_files=[],
            allow_network=False,
        ),
    )
    denied = await client.get(
        url,
        params={
            "operation": "diff",
            "path": "projects/repo/tracked.txt",
            "target": "HEAD",
            "scope": str(external),
        },
    )
    assert denied.status_code == 403 and denied.json()["error"]["code"] == "path_unreachable"
    mismatch = await client.get(
        url,
        params={
            "operation": "diff",
            "path": "projects/repo/nested/tracked.txt",
            "target": "HEAD",
            "scope": "projects/repo",
        },
    )
    assert (
        mismatch.status_code == 400 and mismatch.json()["error"]["code"] == "repository_mismatch"
    )


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-0a5e938c5efda6"
)
async def test_agent_listing_reports_failed_repository_metadata_without_hiding_capture_warning(
    client: httpx.AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def failed_metadata(*_args, **_kwargs):
        return {"status": 500, "error": {"code": "git_failed", "message": "metadata denied"}}

    monkeypatch.setattr("omnigent.runner.workspace_git.inspect_git", failed_metadata)
    response = await client.get(
        "/v1/sessions/conv_test/resources/environments/default/changes",
        params={"source": "agent", "baseline": "last_turn"},
    )
    assert response.status_code == 200, response.text
    assert response.json()["repository_warning"] == "metadata denied"
    assert "No captured" in response.json()["warning"]
    assert "metadata denied" not in response.json()["warning"]


@pytest.mark.asyncio
async def test_manual_mutations_keep_legacy_tracking_without_agent_capture(
    app: FastAPI, client: httpx.AsyncClient, workspace: Path
) -> None:
    tracking = app.state.filesystem_registry
    assert isinstance(tracking, AgentEditFilesystemRegistry)
    session = "conv_test"
    base = f"/v1/sessions/{session}/resources/environments/default"
    tracking.turn_history.begin(session, "one", initiating_item_id="one")
    tracking.seed_snapshot("hello.txt", "hello world", session_id=session)
    (workspace / "hello.txt").write_text("agent")
    tracking.record_change("hello.txt", "modified", session)
    reverted = workspace / "reverted.txt"
    reverted.write_text("original")
    for before, after in [("original", "temporary"), ("temporary", "original")]:
        tracking.seed_snapshot("reverted.txt", before, session_id=session)
        reverted.write_text(after)
        tracking.record_change("reverted.txt", "modified", session)

    response = await client.put(base + "/filesystem/hello.txt", json={"content": "manual"})
    assert response.status_code == 200, response.text
    response = await client.put(base + "/filesystem/manual.txt", json={"content": "new"})
    assert response.status_code == 200, response.text
    response = await client.patch(
        base + "/filesystem/src/main.py", json={"old_text": "hi", "new_text": "manual"}
    )
    assert response.status_code == 200, response.text
    response = await client.delete(base + "/filesystem/logo.png")
    assert response.status_code == 200, response.text
    response = await client.post(
        base + "/filesystem-operations", json={"operation": "create_file", "path": "finder.txt"}
    )
    assert response.status_code == 200, response.text

    for baseline in ("session", "last_turn"):
        response = await client.get(
            base + "/changes",
            params={"source": "agent", "baseline": baseline, "turn_id": "current"}
            if baseline == "last_turn"
            else {"source": "agent"},
        )
        assert response.status_code == 200, response.text
        assert [row["path"] for row in response.json()["data"]] == ["hello.txt"]
    response = await client.get(
        base + "/agent-diff", params={"path": "hello.txt", "turn_id": "current"}
    )
    assert response.json()["after"] == "agent"
    assert tracking.get_baseline("src/main.py") == "print('hi')"
    legacy = await client.get(base + "/changes")
    assert {row["path"] for row in legacy.json()["data"]} == {
        "hello.txt",
        "manual.txt",
        "src/main.py",
        "logo.png",
        "finder.txt",
        "reverted.txt",
    }

    tracking.seed_snapshot("hello.txt", "manual", session_id=session)
    (workspace / "hello.txt").write_text("agent again")
    tracking.record_change("hello.txt", "modified", session)
    tracking.turn_history.finish(session)
    response = await client.get(
        base + "/agent-diff", params={"path": "hello.txt", "baseline": "session"}
    )
    assert response.json()["after"] == "agent again"
    assert response.json()["coverage"] == "partial"


@pytest.mark.asyncio
async def test_chat_human_window_is_echoed_and_excludes_old_legacy_events(
    app: FastAPI, client: httpx.AsyncClient, workspace: Path
) -> None:
    tracking = app.state.filesystem_registry
    session = "conv_test"
    base = f"/v1/sessions/{session}/resources/environments/default"
    for index in range(21):
        group = f"human{index}"
        tracking.turn_history.begin(session, group, initiating_item_id=group)
        if index in (0, 1, 20):
            path = f"file{index}.txt"
            (workspace / path).write_text(group)
            tracking.record_change(path, "created", session)
        tracking.turn_history.finish(session)
    window = [f"human{index}" for index in range(1, 21)]
    params = {"source": "agent", "human_turn_ids": json.dumps(window)}
    response = await client.get(base + "/changes", params=params)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["window_basis"] == "human_prompt" and body["human_turn_ids"] == window
    assert {row["path"] for row in body["data"]} == {"file1.txt", "file20.txt"}
    assert body["warning"] is None
    assert {row["id"] for row in body["turns"]} == {"human1", "human20"}
    assert all(row["id"] == row["initiating_item_id"] for row in body["turns"])
    legacy = await client.get(base + "/changes")
    assert "file0.txt" in {row["path"] for row in legacy.json()["data"]}
    cutoff = await client.get(base + "/changes", params={**params, "turn_id": "human2"})
    assert [row["path"] for row in cutoff.json()["data"]] == ["file1.txt"]
    diff_params = {**params, "baseline": "session", "path": "file1.txt"}
    diff = await client.get(base + "/agent-diff", params=diff_params)
    assert diff.status_code == 200, diff.text
    assert diff.json()["human_turn_ids"] == window
    assert diff.json()["window_basis"] == "human_prompt"
    assert diff.json()["after"] == "human1"
    for path, allowed in [("file0.txt", window), ("file1.txt", []), ("file1.txt", ["human20"])]:
        denied = await client.get(
            base + "/agent-diff",
            params={**diff_params, "path": path, "human_turn_ids": json.dumps(allowed)},
        )
        assert denied.status_code == 404, denied.text
    empty = await client.get(base + "/changes", params={**params, "human_turn_ids": "[]"})
    assert empty.json()["data"] == empty.json()["turns"] == []
    assert empty.json()["human_turn_ids"] == []

    tracking.turn_history.begin(session, "unmapped")
    (workspace / "unknown.txt").write_text("unknown")
    tracking.record_change("unknown.txt", "created", session)
    tracking.turn_history.finish(session)
    direct = await client.get(base + "/changes", params={"source": "agent"})
    assert "unknown.txt" not in {row["path"] for row in direct.json()["data"]}
    assert "unmapped" not in {row["id"] for row in direct.json()["turns"]}


def test_trusted_capture_group_rejects_nonhuman_inputs() -> None:
    from omnigent.runner.app import _trusted_capture_item_id

    body = {"role": "user", "persisted_item_id": "human"}
    assert _trusted_capture_item_id(body) is None
    assert _trusted_capture_item_id({**body, "user_authored": True}) == "human"
    assert _trusted_capture_item_id({**body, "human_item_id": "canonical"}) == "canonical"
    for change in (
        {"communication": {"kind": "system"}},
        {"communication": {"kind": "peer"}},
        {"is_meta": True},
        {"role": "assistant"},
        {"coalesced_capture_inputs": True},
    ):
        assert _trusted_capture_item_id({**body, "user_authored": True, **change}) is None


@pytest.mark.asyncio
async def test_mcp_edit_captures_in_session_workspace(
    workspace: Path,
    registry: SessionResourceRegistry,
    monkeypatch: pytest.MonkeyPatch,
    request: pytest.FixtureRequest,
) -> None:
    from omnigent.spec.types import AgentSpec

    session = "conv_test"
    request.addfinalizer(registry._primary_envs[session].close)
    tracking = AgentEditFilesystemRegistry(workspace)
    runner_root = workspace.parent / "runner"
    runner_root.mkdir()
    runner_files = AgentEditFilesystemRegistry(runner_root)
    monkeypatch.setattr(
        "omnigent.runtime.filesystem_registry.create_filesystem_registry",
        lambda watch_path: {workspace: tracking, runner_root: runner_files}[watch_path],
    )

    async def resolve_spec(agent_id: str, session_id: str) -> AgentSpec:
        return AgentSpec(
            spec_version=1,
            os_env=OSEnvSpec(
                type="caller_process", cwd=str(workspace), sandbox=OSEnvSandboxSpec(type="none")
            ),
        )

    def metadata(incoming: httpx.Request) -> httpx.Response:
        assert incoming.url.path == f"/v1/sessions/{session}"
        return httpx.Response(200, json={"workspace": str(workspace), "agent_id": "agent"})

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(metadata), base_url="http://server"
    ) as server:
        app = create_runner_app(
            resource_registry=registry,
            runner_workspace=runner_root,
            server_client=server,
            spec_resolver=resolve_spec,
        )
        base = f"/v1/sessions/{session}"
        resources = base + "/resources/environments/default"
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://runner"
        ) as client:
            tracking.turn_history.begin(session, "prompt", initiating_item_id="prompt")
            result = await client.post(
                base + "/mcp/execute",
                json={
                    "method": "tools/call",
                    "params": {
                        "name": "sys_os_edit",
                        "arguments": {"path": "hello.txt", "oldText": "world", "newText": "agent"},
                    },
                },
            )
            tracking.turn_history.finish(session)
            assert (workspace / "hello.txt").read_text() == "hello agent", result.text
            query = {"baseline": "last_turn", "turn_id": "prompt", "human_turn_ids": '["prompt"]'}
            changes = await client.get(resources + "/changes", params={"source": "agent", **query})
            assert [row["path"] for row in changes.json()["data"]] == ["hello.txt"], changes.text
            diff = await client.get(
                resources + "/agent-diff", params={"path": "hello.txt", **query}
            )
            assert diff.status_code == 200, diff.text
            assert (diff.json()["before"], diff.json()["after"]) == ("hello world", "hello agent")
            assert not runner_files.list_changed_files(session, limit=1)


@pytest.mark.asyncio
async def test_native_human_alias_queries_real_structured_tool_edit(
    app: FastAPI, client: httpx.AsyncClient, workspace: Path
) -> None:
    from omnigent.runner.app import _trusted_capture_item_id
    from omnigent.runner.tool_dispatch import _execute_os_env_tool
    from omnigent.spec.types import AgentSpec

    tracking = app.state.filesystem_registry
    session = "conv_test"
    stable_id = "a" * 32
    canonical_id = "b" * 32
    group = _trusted_capture_item_id(
        {"role": "user", "human_item_id": stable_id, "capture_provisional": True}
    )
    assert group == stable_id
    tracking.turn_history.begin(session, group, initiating_item_id=group, provisional=True)
    result = await _execute_os_env_tool(
        "sys_os_edit",
        {"path": "hello.txt", "oldText": "world", "newText": "agent"},
        agent_spec=AgentSpec(
            spec_version=1,
            os_env=OSEnvSpec(
                type="caller_process", cwd=str(workspace), sandbox=OSEnvSandboxSpec(type="none")
            ),
        ),
        conversation_id=session,
        runner_workspace=workspace,
        filesystem_registry=tracking,
    )
    assert "Error" not in result, result
    tracking.turn_history.finish(session)
    base = f"/v1/sessions/{session}/resources/environments/default"
    unconfirmed = await client.get(base + "/changes", params={"source": "agent"})
    assert unconfirmed.json()["data"] == unconfirmed.json()["turns"] == []
    scope = {
        "human_turn_ids": json.dumps([canonical_id]),
        "human_turn_aliases": json.dumps({stable_id: canonical_id}),
    }
    response = await client.get(base + "/changes", params={"source": "agent", **scope})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["human_turn_aliases"] == {stable_id: canonical_id}
    assert [entry["path"] for entry in body["data"]] == ["hello.txt"]
    [turn] = body["turns"]
    assert turn["id"] == turn["initiating_item_id"] == canonical_id
    assert turn["aliases"] == [stable_id]
    for turn_id in (canonical_id, stable_id):
        diff = await client.get(
            base + "/agent-diff", params={"path": "hello.txt", "turn_id": turn_id, **scope}
        )
        assert diff.status_code == 200, diff.text
        assert diff.json()["turn_id"] == canonical_id
        assert (diff.json()["before"], diff.json()["after"]) == ("hello world", "hello agent")
    invalid = await client.get(
        base + "/changes",
        params={
            "source": "agent",
            **scope,
            "human_turn_aliases": json.dumps({stable_id: "outside"}),
        },
    )
    assert invalid.status_code == 400
