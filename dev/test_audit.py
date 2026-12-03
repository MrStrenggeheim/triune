"""Inspect or toggle the temporary December 2026 test audit in this Git checkout."""

from __future__ import annotations

import argparse
import difflib
import hashlib
import os
import re
import subprocess
from collections import Counter
from pathlib import Path

# SHA-256 of sorted repository-relative path, tab, audit marker, newline.
INVENTORY = "553700169ae68c47b9f74787351ecd93395df0ead7d05a6e72be06d7a0922ad5"
MARKER = r"TRIUNE-(?:AUDIT-20261203-\d{3}|FULL-AUDIT-[0-9a-f]{14})(?![\w-])"
ID = rf"(?P<marker>{MARKER})"
PYTHON_SKIP = re.compile(
    r"@(?P<runner>pytest\.mark\.skipif|unittest\.skipUnless)\(\s*"
    r'os\.getenv\(\s*"TRIUNE_RUN_REVIEWED_TESTS"\s*,?\s*\)\s*'
    r'(?P<predicate>(?:==|!=)\s*"[01]")\s*,\s*(?:reason\s*=\s*)?'
    rf'"{ID}"\s*,?\s*\)'
)
JS_SKIP = re.compile(
    rf"^[ \t]*//[ \t]+{ID}[ \t]*\r?\n[ \t]*(?:it|test)(?P<switch>\.skip)?(?=\s*[.(])",
    re.MULTILINE,
)
SWIFT_SKIP = re.compile(rf'try\s+XCTSkipIf\(\s*(?P<switch>true|false)\s*,\s*"{ID}"\s*\)')
LINE_SKIP = {
    ".kt": ("// ", rf'@(?:org\.junit\.)?Ignore\("{ID}"\)'),
    ".rs": ("// ", rf'#\[ignore\s*=\s*"{ID}"\]'),
    ".rb": ("# ", rf'skip\s+"{ID}"'),
}


def scan_file(path: Path, source: str, enable: bool | None):
    """Return marker states and an optional edit for each matched native registration."""
    suffix = path.suffix
    states: dict[str, bool] = {}
    edits: list[tuple[int, int, str]] = []
    if suffix == ".py":
        pattern = PYTHON_SKIP
    elif suffix == ".swift":
        pattern = SWIFT_SKIP
    elif suffix in LINE_SKIP:
        comment, body = LINE_SKIP[suffix]
        pattern = re.compile(
            rf"^[ \t]*(?P<switch>{re.escape(comment)})?(?P<body>{body})[ \t]*\r?$", re.MULTILINE
        )
    else:
        pattern = JS_SKIP
    for match in pattern.finditer(source):
        if suffix == ".py":
            # Default-enabled predicates also honor the existing Python opt-in value "1".
            pytest = match["runner"] == "pytest.mark.skipif"
            disabled_form = '!= "1"' if pytest else '== "1"'
            enabled_form = '== "0"' if pytest else '!= "0"'
            predicate = " ".join(match["predicate"].split())
            if predicate not in (disabled_form, enabled_form):
                raise ValueError(f"{path}: unexpected predicate on {match['marker']}")
            disabled = predicate == disabled_form
            start, end = match.span("predicate")
            value = enabled_form if enable else disabled_form
        elif suffix == ".swift":
            disabled = match["switch"] == "true"
            start, end = match.span("switch")
            value = "false" if enable else "true"
        elif suffix in LINE_SKIP:
            disabled = match["switch"] is None
            end = match.start("body")
            start = end if disabled else match.start("switch")
            value = LINE_SKIP[suffix][0] if enable else ""
        else:
            disabled = bool(match["switch"])
            start, end = match.span("switch") if disabled else (match.end(), match.end())
            value = "" if enable else ".skip"
        marker = match["marker"]
        if marker in states:
            raise ValueError(f"{path}: duplicate {marker}")
        states[marker] = disabled
        if enable is not None and enable == disabled:
            edits.append((start, end, value))
    if Counter(re.findall(MARKER, source)) != Counter(states.keys()):
        raise ValueError(f"{path}: unrecognized or duplicate audit marker")
    for start, end, value in reversed(edits):
        source = source[:start] + value + source[end:]
    return states, source


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "action", choices=("status", "enable", "disable"), default="status", nargs="?"
    )
    args = parser.parse_args()
    enable = {"enable": True, "disable": False, "status": None}[args.action]
    root = Path(__file__).resolve().parents[1]
    paths = subprocess.check_output(
        ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], cwd=root
    )
    inventory = []
    patch = []
    files = 0
    disabled = 0
    for entry in paths.split(b"\0"):
        if not entry:
            continue
        path = Path(os.fsdecode(entry))
        if path.suffix not in {".js", ".mjs", ".ts", ".tsx", ".py", ".rb", ".kt", ".swift", ".rs"}:
            continue
        if path.suffix != ".rs" and not re.search(r"test|spec|\.e2e\.", path.name, re.IGNORECASE):
            continue
        file = root / path
        if not file.is_file() or file.is_symlink():
            continue
        raw = file.read_bytes()
        if b"TRIUNE-" not in raw:
            continue
        source = raw.decode()
        if not re.search(MARKER, source):
            continue
        states, result = scan_file(path, source, enable)
        inventory.extend(f"{path.as_posix()}\t{marker}\n" for marker in states)
        files += 1
        disabled += sum(states.values())
        if result != source:
            for line in difflib.unified_diff(
                source.splitlines(True),
                result.splitlines(True),
                f"a/{path.as_posix()}",
                f"b/{path.as_posix()}",
            ):
                patch.append(
                    line if line.endswith("\n") else line + "\n\\ No newline at end of file\n"
                )
    if hashlib.sha256("".join(sorted(inventory)).encode()).hexdigest() != INVENTORY:
        raise SystemExit(f"Audit inventory mismatch: {len(inventory)} markers in {files} files.")
    if patch:
        data = "".join(patch).encode()
        for options in (["--check"], []):
            subprocess.run(["git", "apply", *options, "-"], input=data, cwd=root, check=True)
        disabled = 0 if enable else len(inventory)
    print(
        f"{disabled:,} audit skips installed; "
        f"{len(inventory):,} marked declarations in {files:,} files."
    )
    if disabled and os.getenv("TRIUNE_RUN_REVIEWED_TESTS") == "1":
        print("Python audit skips are overridden in this environment.")


if __name__ == "__main__":
    main()
