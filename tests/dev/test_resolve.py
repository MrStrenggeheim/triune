# Modified for Triune; inherited notices remain applicable.
"""Tests for the resolve-agent driver's pure helpers (``dev/resolve.py``).

These cover the input-normalization and branch-slug logic that ``dev/resolve.py``
uses before it launches the agent — the parts worth pinning because a wrong parse
silently feeds the agent the wrong reproduction. The subprocess / git plumbing
(``main``) is exercised manually, not here.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

import dev.resolve as resolve
import triune.host.git_worktree as git_worktree
from dev.resolve import (
    _unique_branch,
    branch_slug,
    build_payload,
    parse_ci_run_url,
    parse_session_ref,
    ticket_slug,
)


@pytest.mark.parametrize(
    ("ref", "expected"),
    [
        ("http://localhost:6767/c/dc59e331-abc", "dc59e331-abc"),
        ("https://triune.example.com/c/dc59e331-abc/", "dc59e331-abc"),
        ("http://host:6767/sessions/dc59e331-abc", "dc59e331-abc"),
        ("dc59e331-abc", "dc59e331-abc"),
        ("http://localhost:6767/c/abc?foo=1#frag", "abc"),
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-2047cb7ce3ea66"
)
def test_parse_session_ref(ref: str, expected: str) -> None:
    assert parse_session_ref(ref) == expected


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-948e9e1acb428d"
)
def test_parse_session_ref_rejects_empty() -> None:
    with pytest.raises(ValueError):
        parse_session_ref("   ")


@pytest.mark.parametrize(
    ("url", "expected"),
    [
        (
            "https://github.com/example-org/example-repo/actions/runs/12345678901",
            {"org": "example-org", "repo": "example-repo", "run_id": "12345678901"},
        ),
        (
            "https://github.com/o/r/actions/runs/123/job/456",
            {"org": "o", "repo": "r", "run_id": "123"},
        ),
        (
            "https://github.com/o/r/actions/runs/123/attempts/2",
            {"org": "o", "repo": "r", "run_id": "123"},
        ),
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-35fcf1a3fc331f"
)
def test_parse_ci_run_url(url: str, expected: dict[str, str]) -> None:
    assert parse_ci_run_url(url) == expected


@pytest.mark.parametrize(
    "url",
    [
        "https://github.com/MrStrenggeheim/triune/pull/4099",
        "https://github.com/MrStrenggeheim/triune/actions",
        "not a url",
        "",
        # A different host that merely contains the run path — the old
        # unanchored regex would have wrongly accepted this.
        "https://evil.example.com/github.com/o/r/actions/runs/123",
        # Trailing extra path beyond the recognized job/attempts suffixes.
        "https://github.com/o/r/actions/runs/123/steps/9",
        # Non-http scheme.
        "ftp://github.com/o/r/actions/runs/123",
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b6960b160c0237"
)
def test_parse_ci_run_url_rejects_non_run_urls(url: str) -> None:
    assert parse_ci_run_url(url) is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-6a89112d4378e2"
)
def test_build_payload_session() -> None:
    payload = json.loads(build_payload(session="http://h:6767/c/abc", ci_link=None))
    assert payload == {"session": "abc"}


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-0276f463a276de"
)
def test_build_payload_ci_link() -> None:
    url = "https://github.com/o/r/actions/runs/123"
    payload = json.loads(build_payload(session=None, ci_link=url))
    assert payload == {"ci_link": url}


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-8dd2f9cf2eee70"
)
def test_build_payload_skip_push_added_only_when_true() -> None:
    # Off by default: key absent entirely.
    assert "skip_push" not in json.loads(build_payload(session="abc", ci_link=None))
    assert "skip_push" not in json.loads(
        build_payload(session="abc", ci_link=None, skip_push=False)
    )
    # On: key present and true.
    payload = json.loads(build_payload(session="abc", ci_link=None, skip_push=True))
    assert payload == {"session": "abc", "skip_push": True}


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-eb4d98dd3204ca"
)
def test_build_payload_requires_exactly_one() -> None:
    with pytest.raises(ValueError):
        build_payload(session=None, ci_link=None)
    with pytest.raises(ValueError):
        build_payload(session="abc", ci_link="https://github.com/o/r/actions/runs/1")


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-99537c84d8a668"
)
def test_build_payload_rejects_bad_ci_link() -> None:
    with pytest.raises(ValueError):
        build_payload(session=None, ci_link="https://github.com/o/r/pull/1")


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-88b994c5a0d313"
)
def test_branch_slug_ci_link_is_run_id() -> None:
    assert branch_slug(
        session=None, ci_link="https://github.com/o/r/actions/runs/12345678901"
    ) == ("12345678901")


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-f1cb331194207b"
)
def test_branch_slug_session_uses_leading_id_segment() -> None:
    # The slug comes from the session pointer the caller passed — never from a
    # guessed repro worktree — so it can't show an unrelated bug's number.
    assert branch_slug(session="http://h:6767/c/dc59e331-abcd-ef01", ci_link=None) == "dc59e331"
    assert branch_slug(session="dc59e331-abcd", ci_link=None) == "dc59e331"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-f29f0f3b6b8f66"
)
def test_branch_slug_session_sanitizes_and_bounds_length() -> None:
    slug = branch_slug(session="weird id/with*chars", ci_link=None)
    assert re.fullmatch(r"[A-Za-z0-9._-]+", slug)
    assert len(slug) <= 16


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-bfef76f2c620e2"
)
def test_branch_slug_fallback() -> None:
    assert branch_slug(session=None, ci_link=None) == "bug"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-41b75f8e26dbe5"
)
def test_build_payload_ticket_only_and_target_repo() -> None:
    payload = json.loads(
        build_payload(
            session=None,
            ci_link=None,
            bug_url="https://linear.app/example/issue/ENG-6145/x",
            target_repo="example-org/example-repo",
        )
    )
    assert payload == {
        "bug_url": "https://linear.app/example/issue/ENG-6145/x",
        "target_repo": "example-org/example-repo",
    }
    assert "target_repo" not in json.loads(
        build_payload(session="abc", ci_link=None, target_repo="")
    )


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-0a0d4a0f7ca1b1"
)
def test_build_payload_rejects_both_pointers_and_no_pointer() -> None:
    with pytest.raises(ValueError):
        build_payload(session="abc", ci_link="https://github.com/o/r/actions/runs/1", bug_url="x")
    with pytest.raises(ValueError):
        build_payload(session=None, ci_link=None, bug_url="   ")


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-4e7d564059b1e9"
)
def test_branch_slug_ticket_only() -> None:
    assert ticket_slug("https://linear.app/example/issue/ENG-6145/slug") == "eng-6145"
    assert ticket_slug("https://github.com/MrStrenggeheim/triune/issues/1234") == "issue-1234"
    assert ticket_slug("https://example.com/") == "bug"
    assert (
        branch_slug(
            session=None, ci_link=None, bug_url="https://linear.app/example/issue/ENG-6145/x"
        )
        == "eng-6145"
    )
    assert (
        branch_slug(
            session="dc59e331-abcd",
            ci_link=None,
            bug_url="https://linear.app/example/issue/ENG-1/x",
        )
        == "dc59e331"
    )


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-2267b894091ed1"
)
def test_unique_branch_skips_local_branches_under_each_prefix(tmp_path: Path) -> None:
    def git(*args: str) -> None:
        subprocess.run(["git", "-C", str(tmp_path), *args], check=True, capture_output=True)

    git("init", "-q", "-b", "main")
    git(
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "base",
    )
    for branch in ("fix/eng-1", "feat/eng-1", "feat/eng-1-2"):
        git("branch", branch)

    assert _unique_branch("eng-1", tmp_path) == "fix/eng-1-2"
    assert _unique_branch("eng-1", tmp_path, prefix="feat") == "feat/eng-1-3"
    assert _unique_branch("eng-2", tmp_path, prefix="feat") == "feat/eng-2"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-c434537027f4bf"
)
def test_ticket_only_launch_forwards_the_linear_key_to_the_runner(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    launched: dict[str, object] = {}

    def run(cmd: list[str], cwd: str, env: dict[str, str], check: bool) -> object:
        launched["env"] = env
        return subprocess.CompletedProcess(cmd, 0)

    monkeypatch.setattr(resolve, "_resolve_base_ref", lambda root: "a" * 40)
    monkeypatch.setattr(resolve, "_unique_branch", lambda slug, root: f"fix/{slug}")
    monkeypatch.setattr(resolve, "_confirm_launch", lambda *args, **kwargs: None)
    monkeypatch.setattr(
        git_worktree,
        "create_worktree",
        lambda **kwargs: SimpleNamespace(
            worktree_path=str(tmp_path), branch=kwargs["branch_name"]
        ),
    )
    monkeypatch.setattr(resolve.subprocess, "run", run)
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "dev/resolve.py",
            "--bug-url",
            "https://linear.app/example/issue/ENG-7",
            "--server",
            "s",
        ],
    )
    monkeypatch.setenv("LINEAR_API_KEY", "lin-key")
    monkeypatch.delenv("DATABRICKS_LINEAR_API_KEY", raising=False)
    monkeypatch.delenv("DATABRICKS_REPRO_LINEAR_TOKEN", raising=False)
    monkeypatch.delenv("TRIUNE_RUNNER_ENV_PASSTHROUGH", raising=False)

    with pytest.raises(SystemExit):
        resolve.main()

    # The daemon drops LINEAR_API_KEY and the runner drops unnamed DATABRICKS_ vars.
    env = launched["env"]
    assert env["DATABRICKS_LINEAR_API_KEY"] == "lin-key"
    assert env["TRIUNE_RUNNER_ENV_PASSTHROUGH"] == "DATABRICKS_LINEAR_API_KEY"
