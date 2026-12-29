"""Audit inherited notices against the Apache baseline and the current working tree.

Run from the checkout root. The default check is read-only. --propose creates a
review patch and a path report, never applies changes or stages files.
"""

from __future__ import annotations

import argparse
import difflib
import hashlib
import io
import json
import os
import re
import stat
import subprocess
import tempfile
import tomllib
from collections import Counter
from collections.abc import Iterator
from functools import cache
from pathlib import Path

BASE = "4646d0bbd9492eed3bff0e95d39f8ac85d1b1eb8"
BEFORE_RENAME = "e324ad67e7d34d0709732ce065f78df890bc24e0"
REQUIRED = (
    b"Required Notice: Copyright 2026 MrStrenggeheim. Triune "
    b"(https://github.com/MrStrenggeheim/triune)."
)
APACHE = "LICENSES/Apache-2.0.txt"
POLYFORM = "LICENSES/PolyForm-Noncommercial-1.0.0.txt"
MANIFEST = "LICENSES/Triune-changes.txt"
THIRD_PARTY = "LICENSES/Bundled-notices.txt"
PACKAGE_FILES = (
    "LICENSE",
    "NOTICE",
    "LICENSING.md",
    "MODIFICATIONS.md",
    APACHE,
    POLYFORM,
    THIRD_PARTY,
    MANIFEST,
)
OUTPUT = Path("artifacts/distribution-086/attribution")
IOS_CREDIT = "web/ios/fastlane/metadata/copyright.txt"
LEGAL = re.compile(
    rb"\b(?:copyright|patents?|trademarks?|all rights reserved|licensed under|"
    rb"SPDX-(?:License-Identifier|FileCopyrightText)|required notice|"
    rb"(?:ported|adapted) from (?:mlflow|@xterm|python-dateutil))\b|"
    rb"\xc2\xa9\s*(?:[0-9]{4}|\(c\))|^\s*(?:[#/*]+\s*)?attribution:",
    re.I,
)
MARK = re.compile(
    rb'^(?:#|//|/\*!?|<!--|""")\s*(?:Modified for Triune\b|Triune modification:|'
    rb"Triune additions:|(?:Footer logic .*?; )?Triune changes follow LICENSING\.md)"
)


def git(*args: str, data: bytes = b"") -> bytes:
    return subprocess.run(
        ["git", "--no-optional-locks", *args],
        input=data,
        stdout=subprocess.PIPE,
        check=True,
    ).stdout


def baseline() -> Iterator[tuple[str, bytes, bytes]]:
    """Fetch Git blobs in batches, including binary assets and symlink targets."""
    records = git("ls-tree", "-rz", BASE).rstrip(b"\0").split(b"\0")
    for start in range(0, len(records), 128):
        entries = [record.split(b"\t", 1) for record in records[start : start + 128]]
        ids = b"".join(meta.split()[2] + b"\n" for meta, _ in entries)
        blobs = io.BytesIO(git("cat-file", "--batch", data=ids))
        for meta, raw_path in entries:
            oid, kind, size = blobs.readline().split()
            if kind != b"blob" or oid != meta.split()[2]:
                raise ValueError(f"Unexpected baseline entry {raw_path!r}")
            body = blobs.read(int(size))
            if blobs.read(1) != b"\n":
                raise ValueError(f"Incomplete baseline entry {raw_path!r}")
            yield os.fsdecode(raw_path), meta.split()[0], body


@cache
def baseline_package() -> str:
    """Use the distribution name recorded in the original source tree."""
    project = tomllib.loads(git("show", f"{BASE}:pyproject.toml").decode())["project"]
    return project["name"]


def renamed(path: str) -> str:
    """Resolve rewritten files even when Git reports a deletion and an addition."""

    def replacement(match: re.Match[str]) -> str:
        name = match[0]
        if name.isupper():
            return "TRIUNE"
        return "Triune" if name[0].isupper() else "triune"

    original = re.escape(baseline_package())
    pattern = rf"{original}s(?=[_-]logo)|{original}|omni(?=dev|[-_])"
    return re.sub(pattern, replacement, path, flags=re.I)


def paths() -> tuple[set[str], dict[str, str]]:
    names = git("ls-files", "-z", "--cached", "--others", "--exclude-standard")
    present = {os.fsdecode(name) for name in names.split(b"\0") if name and os.path.lexists(name)}
    moves = git(
        "diff",
        "-M",
        "-l4000",
        "--no-ext-diff",
        "--no-textconv",
        "--diff-filter=R",
        "--name-status",
        "-z",
        BASE,
        "--",
    ).split(b"\0")[:-1]
    return present, dict(
        zip(map(os.fsdecode, moves[1::3]), map(os.fsdecode, moves[2::3]), strict=True)
    )


def destination(old: str, present: set[str], moves: dict[str, str]) -> str | None:
    canonical = renamed(old)
    android = canonical.replace("/java/ai/triune/", "/java/io/github/mrstrenggeheim/triune/")
    return next((p for p in (old, canonical, android, moves.get(old)) if p in present), None)


def read(path: str) -> bytes:
    file = Path(path)
    if file.parent.resolve() != file.absolute().parent:
        raise ValueError(f"Refusing symlinked directory for {path}")
    if file.is_symlink():
        return os.fsencode(file.readlink())
    if not file.is_file():
        raise ValueError(f"Expected a regular file at {path}")
    return file.read_bytes()


def missing_lines(old: bytes, new: bytes) -> list[int]:
    """Report line numbers only. Never copy private source into audit diagnostics."""
    if b"\0" in old:
        # Report candidate metadata changes without decoding binary payloads.
        return [
            i
            for i, line in enumerate(old.split(b"\0"), 1)
            if LEGAL.search(line) and line not in new
        ]
    lines = {line.removeprefix(b"> ") for line in new.splitlines()}
    return [
        number
        for number, line in enumerate(old.splitlines(), 1)
        if line.removeprefix(b"> ") not in lines and LEGAL.search(line)
    ]


def legal_checks(
    originals: dict[str, bytes], present: set[str], moves: dict[str, str]
) -> list[str]:
    errors = []
    for path in (
        APACHE,
        "editors/vscode/LICENSE",
        "integrations/slack/LICENSE",
        "sdks/ui/LICENSE",
        "sdks/python-client/LICENSE",
    ):
        if path not in present or read(path) != originals["LICENSE"]:
            errors.append(f"{path} differs from the original Apache license")
    for path in (
        "NOTICE",
        "integrations/slack/NOTICE",
        "sdks/ui/NOTICE",
        "sdks/python-client/NOTICE",
    ):
        if path not in present or not read(path).startswith(originals["NOTICE"]):
            errors.append(f"{path} lost or changed inherited NOTICE text")
    if POLYFORM not in present or hashlib.sha256(read(POLYFORM)).hexdigest() != (
        "c0ea4a896d2c8c394b29f9427589996db826cd501c512279ff0ed3ef48fabbe5"
    ):
        errors.append(f"{POLYFORM} differs from the reviewed license")
    for path in ("LICENSE", "NOTICE", "LICENSING.md"):
        if path not in present or REQUIRED not in read(path).splitlines():
            errors.append(f"{path} lacks the exact plain-text Required Notice")
    if IOS_CREDIT in present:
        errors.append("Use the confirmed rights holder at release time, not copied metadata")
    if (
        "NOTICE" not in present
        or git("show", f"{BASE}:{IOS_CREDIT}").strip() not in read("NOTICE").splitlines()
    ):
        errors.append("NOTICE lost the inherited iOS credit")
    if THIRD_PARTY not in present or hashlib.sha256(read(THIRD_PARTY)).hexdigest() != (
        "21b0c37a5ead1effb21d741f69437987a9772aa99f1402089ca7359200fb3cb6"
    ):
        errors.append(f"{THIRD_PARTY} differs from reviewed third-party texts")
    prior = git("grep", "-IzlF", "-e", REQUIRED.decode(), BEFORE_RENAME, "--")
    for path in sorted(os.fsdecode(p.split(b":", 1)[1]) for p in prior.split(b"\0") if p):
        target = destination(path, present, moves)
        # The deleted compatibility wrapper delegated to this separate existing program.
        if (
            path == f"deploy/local/{baseline_package()}-stable-update"
            and target == "deploy/local/triune-stable-update"
        ):
            continue
        if target and REQUIRED not in read(target):
            errors.append(f"{target} lost its Required Notice")
    return errors


def sidecar(path: str, present: set[str]) -> bool:
    for candidate in (path, path.replace("/main/res/", "/main/licenses/res/")):
        name = candidate + ".license"
        if name in present and read(name).startswith(b"Modified for Triune by MrStrenggeheim,"):
            return True
    return False


def notice(path: str, body: bytes) -> str:
    """Keep syntax-sensitive files and generated outputs in one companion record."""
    file = Path(path)
    if (
        file.is_symlink()
        or b"\0" in body
        or not body.endswith(b"\n")
        or body.startswith(b"\xef\xbb\xbf")
    ):
        return ""
    if (
        ".generated." in path
        or "/dist/" in path
        or path.endswith(("_pb2.py", "_pb2.pyi"))
        or file.name in {"pnpm-lock.yaml", "Cargo.lock", "uv.lock"}
        or re.search(
            rb"(?im)^(?:#|//|/\*)[^\n]*(?:do not edit|automatically generated)", body[:400]
        )
    ):
        return ""
    if file.suffix in {
        ".js",
        ".jsx",
        ".cjs",
        ".mjs",
        ".ts",
        ".tsx",
        ".mts",
        ".rs",
        ".kt",
        ".kts",
        ".swift",
        ".proto",
    }:
        return "// Modified for Triune."
    if file.suffix == ".css":
        return "/* Modified for Triune. */"
    if file.suffix in {".md", ".html", ".xml", ".svg", ".plist", ".entitlements"}:
        return "<!-- Modified for Triune. -->"
    if (
        file.suffix in {".py", ".pyi", ".rb", ".sh", ".toml", ".yaml", ".yml", ".ini"}
        or file.name.startswith("Dockerfile")
        or file.name in {"justfile", "Fastfile", "Appfile", "Snapfile", "Gemfile"}
        or body.startswith(b"#!")
    ):
        return "# Modified for Triune."
    return ""


def propose(path: str, body: bytes, marker: str) -> str:
    if (
        not re.fullmatch(r"[-a-zA-Z0-9_./@+ ()\[\]]+", path)
        or Path(path).is_absolute()
        or ".." in Path(path).parts
    ):
        raise ValueError(f"Review patch path manually: {path!r}")
    lines = body.decode("utf-8").splitlines(keepends=True)
    updated = lines.copy()
    offset = 0
    if path.endswith(".md") and lines[0].strip() == "---":
        offset = next(i for i, line in enumerate(lines[1:], 2) if line.strip() == "---")
    elif (path.endswith(".md") and lines[0].startswith("# ")) or lines[0].startswith(
        ("#!", "<?xml", "<!DOCTYPE", "<!doctype", "# syntax=", "# syntax =")
    ):
        offset = 1
    if path.endswith((".py", ".pyi")):
        for i, line in enumerate(lines[:2]):
            if re.match(r"^#.*coding[:=]", line):
                offset = i + 1
    newline = "\r\n" if lines[0].endswith("\r\n") else "\n"
    if (
        path
        in {
            "pyproject.toml",
            "web/src/components/chat/Transcript.tsx",
            "web/src/components/chat/chatBubbleParts.tsx",
        }
        and marker + newline in updated
    ):
        updated.remove(marker + newline)
    updated.insert(offset, marker + newline)
    if not has_header(path, "".join(updated).encode()):
        raise ValueError(f"Proposed marker is outside the header in {path}")
    return "".join(difflib.unified_diff(lines, updated, f"a/{path}", f"b/{path}"))


def manifest(entries: list[str]) -> bytes:
    return (
        "Files modified for Triune by MrStrenggeheim\n"
        f"Apache baseline {BASE}\n\n"
        "The following inherited files changed in Triune.\n"
        "Keep this record with binary assets, generated outputs and format-sensitive files.\n"
        "Original rights and notices remain applicable.\n\n"
        + "".join(f"{p}\n" for p in sorted(entries))
    ).encode()


def has_header(path: str, body: bytes) -> bool:
    if path.endswith(".md") and body.startswith((b"---\n", b"---\r\n")):
        body = re.split(rb"(?m)^---\r?\n", body, maxsplit=2)[-1]
    header = body.split(b"\n", 12)[:12]
    if any(MARK.match(line) for line in header):
        return True
    if re.search(rb"<!--\s*Modified for Triune\.", b"\n".join(header)):
        return True
    if path == "deploy/cloudflare/package.json":
        return b"Deployment tooling modified for Triune." in body
    # Existing Python notices often immediately follow the module docstring.
    if path.endswith(".py") and body.startswith(b'"""'):
        closing = body.find(b'"""', 3)
        return closing >= 0 and body[closing + 3 :].lstrip().startswith(b"# Modified for Triune.")
    return False


def audit() -> tuple[dict, str, bytes]:
    present, moves = paths()
    originals = {}
    counts = Counter()
    rows = []
    errors = []
    patches = []
    companions = []
    for old, mode, original in baseline():
        counts["baseline"] += 1
        if old in {"LICENSE", "NOTICE"}:
            originals[old] = original
            continue
        path = destination(old, present, moves)
        if not path:
            counts["absent"] += 1
            rows.append({"original": old, "status": "absent"})
            if missing_lines(original, b""):
                counts["absent_with_credit"] += 1
                rows[-1]["status"] = "absent_with_credit"
                # Both the MLflow-derived script and the disk image with
                # an HP color profile were removed in full. Keep them on
                # the audit report so neither can return silently.
                if old not in {
                    ".github/workflows/duplicate-prs.js",
                    "web/electron/dmg/background.tiff",
                }:
                    errors.append(f"{old} missing with potential attribution")
            continue
        current = read(path)
        if old != path:
            counts["moved"] += 1
            if moves.get(old) != path:
                counts["resolved_by_path"] += 1
        physical = Path(path).lstat().st_mode
        # Git records symlinks as 120000 even on hosts reporting permissions 0777.
        same_mode = (
            stat.S_ISLNK(physical)
            if mode == b"120000"
            else stat.S_ISREG(physical) and bool(physical & stat.S_IXUSR) == (mode == b"100755")
        )
        if original == current and same_mode:
            counts["moved_unchanged" if old != path else "unchanged"] += 1
            continue
        counts["changed"] += 1
        missing = missing_lines(original, current)
        if missing:
            errors.append(f"{old} -> {path} check original credit lines {missing}")
        if has_header(path, current):
            status = "inline"
        elif sidecar(path, present):
            status = "sidecar"
        elif marker := notice(path, current):
            late = any(MARK.match(line) for line in current.splitlines())
            status = "late" if late else "missing"
            patches.append(propose(path, current, marker))
        else:
            status = "companion"
            companions.append(path)
        counts[status] += 1
        rows.append({"original": old, "path": path, "status": status})
    errors.extend(legal_checks(originals, present, moves))
    return (
        {"counts": counts, "errors": errors, "files": rows},
        "".join(patches),
        manifest(companions),
    )


def write_generated(file: Path, data: bytes) -> None:
    if file.is_symlink() or file.parent.resolve() != file.absolute().parent:
        raise ValueError(f"Refusing symlinked output {file}")
    file.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=file.parent, delete=False) as temp:
        temp.write(data)
    Path(temp.name).chmod(0o644)
    os.replace(temp.name, file)


def package_errors(directory: Path) -> list[str]:
    """Compare an unpacked legal directory or a flat native resources folder."""
    errors = []
    for name in PACKAGE_FILES:
        target = directory / name
        if not target.exists():
            target = directory / Path(name).name
        if not target.is_file() or target.is_symlink() or read(str(target)) != read(name):
            errors.append(f"Missing or different packaged {name} in {directory}")
    return errors


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--propose", action="store_true", help=f"write review files to {OUTPUT}")
    parser.add_argument("--refresh-manifest", action="store_true", help=f"regenerate {MANIFEST}")
    parser.add_argument("--check-package", type=Path, help="check an unpacked legal directory")
    args = parser.parse_args()
    if args.check_package:
        errors = package_errors(args.check_package)
        for error in errors:
            print(error)
        return int(bool(errors))
    report, patch, record = audit()
    if args.refresh_manifest:
        write_generated(Path(MANIFEST), record)
    if not Path(MANIFEST).is_file() or read(MANIFEST) != record:
        report["errors"].append(f"Missing or stale {MANIFEST}")
    if args.propose:
        write_generated(OUTPUT / "audit.json", (json.dumps(report, indent=2) + "\n").encode())
        write_generated(OUTPUT / "headers.patch", patch.encode())
    print(json.dumps(report["counts"], sort_keys=True))
    for row in report["files"]:
        if row["status"] == "absent_with_credit":
            print(f"Review removed file with prior credit: {row['original']}")
    for error in report["errors"]:
        print(error)
    if patch:
        print(f"Review missing or late notices with --propose in {OUTPUT}")
    return int(bool(report["errors"] or patch))


if __name__ == "__main__":
    raise SystemExit(main())
