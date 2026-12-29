"""Cover the attribution reviewer's file boundaries without modifying a checkout."""

import shutil
import subprocess
from pathlib import Path

import pytest

from scripts import attribution


@pytest.fixture(autouse=True)
def original_package(monkeypatch):
    """Keep miniature baseline fixtures independent of the checkout history."""
    monkeypatch.setattr(attribution, "baseline_package", lambda: "upstream")


def test_rewrite_takes_priority_over_gits_matching_empty_files() -> None:
    old = "upstream/tools/__init__.py"
    present = {"triune/tools/__init__.py", "triune/other/__init__.py"}
    moves = {old: "triune/other/__init__.py"}
    assert attribution.destination(old, present, moves) == "triune/tools/__init__.py"
    assert attribution.destination(old, set(), moves) is None
    assert attribution.destination("other", present, {"other": "triune/other/__init__.py"}) == (
        "triune/other/__init__.py"
    )


@pytest.mark.parametrize(
    ("old", "new"),
    [
        ("web/ios/Upstream/A.swift", "web/ios/Triune/A.swift"),
        (
            "web/android/java/ai/upstream/android/A.kt",
            "web/android/java/io/github/mrstrenggeheim/triune/android/A.kt",
        ),
        ("web/assets/upstreams-logo.svg", "web/assets/triune-logo.svg"),
        ("dev/omnidev/src/upstream_cmd.rs", "dev/triunedev/src/triune_cmd.rs"),
        ("deploy/local/omni-ctl", "deploy/local/triune-ctl"),
    ],
)
def test_rename_without_similarity(old: str, new: str) -> None:
    assert attribution.destination(old, {new}, {}) == new


def test_credit_comparison_retains_third_party_lines() -> None:
    source = (
        b"// Copyright 2023 Example\n// SPDX-License-Identifier: MIT\n"
        b"// Patent 123\n// Trademark of Example\n// Attribution: Example\nold\n"
    )
    assert attribution.missing_lines(source, source.replace(b"old", b"new")) == []
    assert attribution.missing_lines(source, b"// Copyright 2023 Triune\n") == [1, 2, 3, 4, 5]
    assert attribution.missing_lines(b"\0Copyright Example\0", b"new\0") == [2]
    assert attribution.missing_lines(b"\0\xc2\xa92026 Example\0", b"new\0") == [2]
    assert not attribution.missing_lines(b"\0\xc2\xa98\x9a\0", b"new\0")
    assert not attribution.missing_lines(b"Licensed under MIT", b"> Licensed under MIT")


@pytest.mark.parametrize(
    ("path", "prefix", "body"),
    [
        ("run.py", "#!/usr/bin/python3\n# coding: utf-8\n", "print(1)\n"),
        ("run.sh", "#!/bin/sh\n", "exit 0\n"),
        ("App.swift", "", "import UIKit\n"),
        ("App.kt", "", "package example\n"),
        ("doc.md", "---\ntitle: a\n---\n", "Body\n"),
        ("feature-map.md", "# Heading\n", "Body\n"),
        ("config.xml", '<?xml version="1.0"?>\n', "<item/>\n"),
        ("module.ts", "", '"use strict";\r\n'),
    ],
)
def test_review_patch_preserves_first_lines(
    tmp_path: Path,
    path: str,
    prefix: str,
    body: str,
) -> None:
    raw = (prefix + body).encode()
    file = tmp_path / path
    file.write_bytes(raw)
    marker = attribution.notice(path, raw)
    patch = attribution.propose(path, raw, marker)
    assert marker and file.read_bytes() == raw
    subprocess.run(["git", "apply", "-"], cwd=tmp_path, input=patch.encode(), check=True)
    newline = "\r\n" if body.endswith("\r\n") else "\n"
    assert file.read_bytes() == (prefix + marker + newline + body).encode()


def test_noncode_and_generated_files_have_one_companion(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.chdir(tmp_path)
    Path("link.ts").symlink_to("missing")
    for path in ["manifest.json", "generated_pb2.py", "style.generated.css", "link.ts", "uv.lock"]:
        assert not attribution.notice(path, b"data\n")
    assert not attribution.notice("binary.py", b"\0\n")
    assert attribution.read("link.ts") == b"missing"
    assert attribution.manifest(["b.png", "a.json"]).endswith(b"a.json\nb.png\n")


def test_android_sidecar_requires_a_real_notice(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.chdir(tmp_path)
    name = "src/main/licenses/res/icon.xml.license"
    file = Path(name)
    file.parent.mkdir(parents=True)
    file.write_text("placeholder")
    assert not attribution.sidecar("src/main/res/icon.xml", {name})
    file.write_text("Modified for Triune by MrStrenggeheim, 2026.\n")
    assert attribution.sidecar("src/main/res/icon.xml", {name})


def test_header_allows_module_docs_and_rejects_late_mentions() -> None:
    docs = b'"""Title\n' + b"Explanation\n" * 20 + b'"""\n\n'
    assert attribution.has_header("a.py", docs + b"# Modified for Triune.\n")
    assert not attribution.has_header("a.py", b"pass\n" * 40 + b"# Modified for Triune.\n")
    assert not attribution.has_header("a.py", b'example = "Modified for Triune."\n')
    assert attribution.has_header("a.xml", b"<!--\n  Modified for Triune.\n-->")
    assert attribution.has_header("dist/a.js", b"/*! Modified for Triune. */\n")
    frontmatter = b"---\n" + b"- value\n" * 24 + b"---\n"
    assert attribution.has_header("a.md", frontmatter + b"<!-- Modified for Triune. -->")


def test_audit_changed_and_unchanged_moves(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.chdir(tmp_path)
    inherited = [
        ("upstream/a.py", b"100644", b"# Copyright A\npass\n"),
        ("upstream/b.py", b"100644", b"pass\n"),
        ("icon.png", b"100644", b"\0old"),
    ]
    Path("triune").mkdir()
    Path("triune/a.py").write_bytes(b"pass\n")
    Path("triune/b.py").write_bytes(b"pass\n")
    Path("icon.png").write_bytes(b"\0new")
    monkeypatch.setattr(attribution, "baseline", lambda: iter(inherited))
    monkeypatch.setattr(
        attribution, "paths", lambda: ({"triune/a.py", "triune/b.py", "icon.png"}, {})
    )
    monkeypatch.setattr(attribution, "legal_checks", lambda *_: [])
    report, patch, record = attribution.audit()
    assert report["counts"]["moved_unchanged"] == 1
    assert report["counts"]["changed"] == 2
    assert report["errors"] == ["upstream/a.py -> triune/a.py check original credit lines [1]"]
    assert "triune/a.py" in patch and "triune/b.py" not in patch
    assert b"icon.png" in record
    assert Path("triune/a.py").read_bytes() == b"pass\n"


def test_reject_symlinked_output(tmp_path: Path) -> None:
    file = tmp_path / "report"
    file.symlink_to("another")
    with pytest.raises(ValueError, match="symlinked output"):
        attribution.write_generated(file, b"report")
    assert not (tmp_path / "another").exists()


@pytest.mark.parametrize("flat", [True, False])
def test_unpackaged_notices_must_match_verbatim(tmp_path: Path, flat: bool) -> None:
    for name in attribution.PACKAGE_FILES:
        target = tmp_path / (Path(name).name if flat else name)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(name, target)
    assert not attribution.package_errors(tmp_path)
    (tmp_path / "NOTICE").write_text("Triune\n")
    (tmp_path / "LICENSE").unlink()
    errors = attribution.package_errors(tmp_path)
    assert len(errors) == 2
    assert "LICENSE" in errors[0] and "NOTICE" in errors[1]
