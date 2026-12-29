# Modified for Triune.
"""Tests for the ``@``-mention file completer and extraction helpers.

Covers trigger detection, fuzzy matching, recursive file scanning,
attachment extraction, and text stripping — all using temporary
directories so no real filesystem state leaks.
"""

from __future__ import annotations

import os
import pathlib

import pytest
from prompt_toolkit.completion import CompleteEvent
from prompt_toolkit.document import Document
from triune_ui_sdk.terminal._completer import (
    FileMentionCompleter,
    _find_at_mention,
    _fuzzy_score,
    _is_hidden,
    _list_files,
    _walk_files,
    extract_at_mentions,
    strip_at_mentions,
)
from triune_ui_sdk.terminal._host import PendingAttachment

# ---------------------------------------------------------------------------
# _find_at_mention
# ---------------------------------------------------------------------------


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-eaedfab762fe7d"
)
def test_find_at_mention_start_of_line():
    """Bare ``@query`` at position 0 triggers."""
    result = _find_at_mention("@host")
    assert result is not None
    query, start = result
    assert query == "host"
    assert start == -5  # len("@host")


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-65e588c4516ba1"
)
def test_find_at_mention_mid_line():
    """``@`` preceded by a space triggers."""
    result = _find_at_mention("check @main")
    assert result is not None
    query, start = result
    assert query == "main"
    assert start == -5


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-3c246a62bf3db4"
)
def test_find_at_mention_bare_at():
    """Bare ``@`` with no query text triggers (lists all files)."""
    result = _find_at_mention("look @")
    assert result is not None
    query, start = result
    assert query == ""
    assert start == -1


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-a93478e583793d"
)
def test_find_at_mention_email_no_trigger():
    """``@`` inside a word (email) does NOT trigger."""
    assert _find_at_mention("user@domain.com") is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-49fb39050f5043"
)
def test_find_at_mention_no_at():
    """No ``@`` at all returns ``None``."""
    assert _find_at_mention("plain text") is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-7ed20654dc4381"
)
def test_find_at_mention_at_with_space_after():
    """``@`` followed by whitespace does NOT trigger (query has spaces)."""
    assert _find_at_mention("@ foo") is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-247a302d320696"
)
def test_find_at_mention_start_bare():
    """Bare ``@`` at start of line triggers."""
    result = _find_at_mention("@")
    assert result is not None
    query, start = result
    assert query == ""
    assert start == -1


# ---------------------------------------------------------------------------
# _fuzzy_score
# ---------------------------------------------------------------------------


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-c3efac886363a7"
)
def test_fuzzy_score_exact_prefix():
    """Exact prefix match returns a positive score."""
    score = _fuzzy_score("host", "_host.py")
    assert score is not None
    assert score > 0


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-2c19133bf7911a"
)
def test_fuzzy_score_scattered_chars():
    """Characters scattered across candidate still match."""
    score = _fuzzy_score("hp", "_host.py")
    assert score is not None
    assert score > 0


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-780bc5173ece14"
)
def test_fuzzy_score_no_match():
    """Non-matching query returns ``None``."""
    assert _fuzzy_score("xyz", "_host.py") is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-937049efd4c5af"
)
def test_fuzzy_score_empty_query():
    """Empty query matches everything with score 0."""
    assert _fuzzy_score("", "anything.py") == 0


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-993ac56f4abf54"
)
def test_fuzzy_score_case_insensitive():
    """Matching is case-insensitive."""
    score = _fuzzy_score("HOST", "_host.py")
    assert score is not None
    assert score > 0


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-5e671b0118b660"
)
def test_fuzzy_score_consecutive_beats_scattered():
    """Consecutive character matches score higher than scattered ones."""
    consecutive = _fuzzy_score("main", "main.py")
    scattered = _fuzzy_score("main", "m_a_i_n.py")
    assert consecutive is not None
    assert scattered is not None
    assert consecutive > scattered


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-1e22fd69bc2d95"
)
def test_fuzzy_score_boundary_bonus():
    """Matching at word boundaries (after ``/``, ``_``, ``.``) scores higher."""
    # "mp" in "main.py" hits the 'm' at pos 0 (boundary) and 'p' after '.'
    boundary = _fuzzy_score("mp", "main.py")
    # "mp" in "lamp.txt" — 'm' is mid-word, 'p' is consecutive but not boundary
    mid_word = _fuzzy_score("mp", "lamp.txt")
    assert boundary is not None
    assert mid_word is not None
    assert boundary > mid_word


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-784296f2cefb9c"
)
def test_fuzzy_score_case_exact_bonus():
    """Exact-case match gets a small bonus over case-insensitive match."""
    exact = _fuzzy_score("Host", "Host.py")
    inexact = _fuzzy_score("host", "Host.py")
    assert exact is not None
    assert inexact is not None
    assert exact > inexact


# ---------------------------------------------------------------------------
# _walk_files
# ---------------------------------------------------------------------------


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-4342bfae51e9f9"
)
def test_walk_files_basic(tmp_path: pathlib.Path):
    """Direct children are returned."""
    (tmp_path / "main.py").touch()
    (tmp_path / "readme.md").touch()
    files = _walk_files(str(tmp_path))
    assert sorted(files) == ["main.py", "readme.md"]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-69147be5832a0d"
)
def test_walk_files_subdirectory(tmp_path: pathlib.Path):
    """Files in subdirectories include the relative path."""
    sub = tmp_path / "src"
    sub.mkdir()
    (sub / "utils.py").touch()
    files = _walk_files(str(tmp_path))
    assert "src/utils.py" in files


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-5027f5af9f8bef"
)
def test_walk_files_hidden_excluded(tmp_path: pathlib.Path):
    """Hidden files and directories are excluded."""
    (tmp_path / ".hidden_file").touch()
    hidden_dir = tmp_path / ".git"
    hidden_dir.mkdir()
    (hidden_dir / "config").touch()
    (tmp_path / "visible.py").touch()
    files = _walk_files(str(tmp_path))
    assert files == ["visible.py"]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-5e6c189e1ba294"
)
def test_walk_files_deep_nesting(tmp_path: pathlib.Path):
    """Deeply nested files are included (no depth limit)."""
    deep = tmp_path / "a" / "b" / "c" / "d"
    deep.mkdir(parents=True)
    (deep / "deep.py").touch()
    files = _walk_files(str(tmp_path))
    assert "a/b/c/d/deep.py" in files


# ---------------------------------------------------------------------------
# _is_hidden
# ---------------------------------------------------------------------------


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d89bf2806ba479"
)
def test_is_hidden_dotfile():
    """A path with a dot-prefixed component is hidden."""
    assert _is_hidden(".git/config") is True
    assert _is_hidden("src/.env") is True


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-f2eddbcf24056d"
)
def test_is_hidden_normal():
    """A path with no dot-prefixed components is not hidden."""
    assert _is_hidden("src/main.py") is False


# ---------------------------------------------------------------------------
# _list_files (git ls-files integration)
# ---------------------------------------------------------------------------


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-8cf678f5dbcd23"
)
def test_list_files_respects_gitignore(tmp_path: pathlib.Path):
    """Files matched by ``.gitignore`` are excluded from git-based listing."""
    import subprocess

    subprocess.run(["git", "init"], cwd=tmp_path, capture_output=True, check=True)
    subprocess.run(
        ["git", "config", "user.email", "test@test.com"],
        cwd=tmp_path,
        capture_output=True,
        check=True,
    )
    subprocess.run(
        ["git", "config", "user.name", "Test"],
        cwd=tmp_path,
        capture_output=True,
        check=True,
    )
    (tmp_path / ".gitignore").write_text("build/\n*.log\n")
    (tmp_path / "main.py").touch()
    build_dir = tmp_path / "build"
    build_dir.mkdir()
    (build_dir / "output.js").touch()
    (tmp_path / "debug.log").touch()
    # Stage tracked files so git ls-files --cached returns them.
    subprocess.run(
        ["git", "add", "main.py", ".gitignore"],
        cwd=tmp_path,
        capture_output=True,
        check=True,
    )
    files = _list_files(str(tmp_path))
    assert "main.py" in files
    assert "build/output.js" not in files
    assert "debug.log" not in files


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-dbb36b37da4315"
)
def test_list_files_falls_back_to_walk(tmp_path: pathlib.Path):
    """Non-git directories fall back to ``_walk_files``."""
    (tmp_path / "hello.py").touch()
    # tmp_path is not a git repo, so _list_files should fall back.
    files = _list_files(str(tmp_path))
    assert "hello.py" in files


# ---------------------------------------------------------------------------
# FileMentionCompleter.get_completions
# ---------------------------------------------------------------------------


def _completions_for(text: str, cwd: str) -> list[str]:
    """Helper: run the completer and return display texts as plain strings."""
    completer = FileMentionCompleter(cwd=cwd)
    doc = Document(text, cursor_position=len(text))
    event = CompleteEvent(text_inserted=False, completion_requested=False)
    results: list[str] = []
    for c in completer.get_completions(doc, event):
        # ``Completion.display`` may be ``FormattedText`` or ``str``.
        display = c.display
        if isinstance(display, str):
            results.append(display)
        else:
            # FormattedText is a list of (style, text) tuples.
            results.append("".join(t for _, t in display))
    return results


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-4422a6da65ab0c"
)
def test_completer_exact_prefix(tmp_path: pathlib.Path):
    """Prefix query returns matching files."""
    (tmp_path / "main.py").touch()
    (tmp_path / "readme.md").touch()
    results = _completions_for("@main", str(tmp_path))
    assert "main.py" in results
    # "readme.md" does not match "main" as fuzzy (r doesn't precede m)
    # but actually "main" in "readme" won't match because 'a' comes
    # before 'i' — let's just check main.py is there
    assert "main.py" in results


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-91c95bb77c4961"
)
def test_completer_fuzzy_match(tmp_path: pathlib.Path):
    """Fuzzy query ``hostp`` matches ``_host.py``."""
    (tmp_path / "_host.py").touch()
    results = _completions_for("@hostp", str(tmp_path))
    assert "_host.py" in results


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-0622bd93a39690"
)
def test_completer_bare_at_lists_all(tmp_path: pathlib.Path):
    """Bare ``@`` lists all files."""
    (tmp_path / "a.py").touch()
    (tmp_path / "b.txt").touch()
    results = _completions_for("@", str(tmp_path))
    assert sorted(results) == ["a.py", "b.txt"]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-24afa6517d896c"
)
def test_completer_no_match(tmp_path: pathlib.Path):
    """Query with no matches yields nothing."""
    (tmp_path / "main.py").touch()
    results = _completions_for("@zzz", str(tmp_path))
    assert results == []


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-ed073d9afde556"
)
def test_completer_email_no_trigger(tmp_path: pathlib.Path):
    """Email-like text does not trigger completions."""
    (tmp_path / "main.py").touch()
    results = _completions_for("user@main", str(tmp_path))
    assert results == []


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-eb85aef8252968"
)
def test_completer_subdirectory_files(tmp_path: pathlib.Path):
    """Files in subdirectories are listed with relative paths."""
    sub = tmp_path / "src"
    sub.mkdir()
    (sub / "app.py").touch()
    results = _completions_for("@src", str(tmp_path))
    assert "src/app.py" in results


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-1d6d720fad1f19"
)
def test_completer_inserts_at_prefix(tmp_path: pathlib.Path):
    """Completion text includes the ``@`` prefix."""
    (tmp_path / "main.py").touch()
    completer = FileMentionCompleter(cwd=str(tmp_path))
    doc = Document("@main", cursor_position=5)
    event = CompleteEvent(text_inserted=False, completion_requested=False)
    completions = list(completer.get_completions(doc, event))
    assert any(c.text == "@main.py" for c in completions)


# ---------------------------------------------------------------------------
# extract_at_mentions
# ---------------------------------------------------------------------------


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-df0aca86d2d057"
)
def test_extract_existing_file(tmp_path: pathlib.Path):
    """``@filename`` for an existing file returns a PendingAttachment."""
    (tmp_path / "data.csv").touch()
    result = extract_at_mentions("check @data.csv", cwd=str(tmp_path))
    assert len(result) == 1
    assert result[0].path == str((tmp_path / "data.csv").resolve())
    assert result[0].is_image is False


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b02ac977a2e35c"
)
def test_extract_nonexistent_file(tmp_path: pathlib.Path):
    """``@filename`` for a nonexistent file returns empty list."""
    result = extract_at_mentions("check @missing.txt", cwd=str(tmp_path))
    assert result == []


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-2ed8012906a18a"
)
def test_extract_image_detection(tmp_path: pathlib.Path):
    """Image files are detected via extension."""
    (tmp_path / "screenshot.png").touch()
    result = extract_at_mentions("look @screenshot.png", cwd=str(tmp_path))
    assert len(result) == 1
    assert result[0].is_image is True


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-16c1b7e63d574b"
)
def test_extract_subdirectory(tmp_path: pathlib.Path):
    """Relative paths in subdirectories resolve correctly."""
    sub = tmp_path / "src"
    sub.mkdir()
    (sub / "main.py").touch()
    result = extract_at_mentions("@src/main.py", cwd=str(tmp_path))
    assert len(result) == 1
    assert result[0].path == str((sub / "main.py").resolve())


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-388429fc18f2e1"
)
def test_extract_bare_at_ignored():
    """Bare ``@`` without a filename produces no attachments."""
    result = extract_at_mentions("@ something")
    assert result == []


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b36693764e8250"
)
def test_extract_multiple_mentions(tmp_path: pathlib.Path):
    """Multiple ``@filename`` tokens in one line all resolve."""
    (tmp_path / "a.py").touch()
    (tmp_path / "b.py").touch()
    result = extract_at_mentions("@a.py and @b.py", cwd=str(tmp_path))
    assert len(result) == 2


# ---------------------------------------------------------------------------
# strip_at_mentions
# ---------------------------------------------------------------------------


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d88f6d99436ccd"
)
def test_strip_removes_resolved_tokens(tmp_path: pathlib.Path):
    """Resolved ``@filename`` tokens are removed from display text."""
    (tmp_path / "data.csv").touch()
    attachments = [
        PendingAttachment(
            path=str((tmp_path / "data.csv").resolve()),
            is_image=False,
        )
    ]
    old_cwd = os.getcwd()
    try:
        os.chdir(tmp_path)
        result = strip_at_mentions("check @data.csv for bugs", attachments)
    finally:
        os.chdir(old_cwd)
    assert "@data.csv" not in result
    assert "data.csv" not in result
    assert "check" in result
    assert "bugs" in result


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-5e90ebda2d21a5"
)
def test_strip_preserves_non_at_tokens(tmp_path: pathlib.Path):
    """Non-``@`` tokens are preserved."""
    attachments: list[PendingAttachment] = []
    old_cwd = os.getcwd()
    try:
        os.chdir(tmp_path)
        result = strip_at_mentions("hello world", attachments)
    finally:
        os.chdir(old_cwd)
    assert result == "hello world"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b59bc13b6f2807"
)
def test_strip_preserves_unresolved_at_tokens(tmp_path: pathlib.Path):
    """``@filename`` tokens not in attachments are preserved."""
    attachments: list[PendingAttachment] = []
    old_cwd = os.getcwd()
    try:
        os.chdir(tmp_path)
        result = strip_at_mentions("check @missing.txt", attachments)
    finally:
        os.chdir(old_cwd)
    assert "@missing.txt" in result
