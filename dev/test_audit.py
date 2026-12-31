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
INVENTORY = "591a22ec5c1fa7ad0103c51e53251f09e18b13d35ab934ec96b68df1c37a9f10"

# Keep the prefix separate so the scanner ignores this list of marker IDs.
DEFAULT_ENABLED = frozenset(
    f"TRIUNE-{name}"
    for name in (
        # test_openapi_drift.py
        "FULL-AUDIT-b42cb0a6dfacd8",
        "FULL-AUDIT-9ce27379b73e9e",
        "FULL-AUDIT-76ca95bda630ac",
        # KeyboardViewportTests.swift
        "FULL-AUDIT-d75679a191f787",
        "FULL-AUDIT-1c727498138195",
        "FULL-AUDIT-8a424a9ae74c69",
        "FULL-AUDIT-0bddf267f5a4e6",
        "FULL-AUDIT-297de3876c0613",
        "FULL-AUDIT-5705d8285f239b",
        "FULL-AUDIT-f19641b9102544",
        "AUDIT-20261203-186",
        # nativeBridge.test.ts
        "FULL-AUDIT-8bd61a609ee783",
        "FULL-AUDIT-1f91b14cda5d1c",
        "FULL-AUDIT-aa2e3e5e04d09c",
        "FULL-AUDIT-7f91c6d1f55846",
        # Sidebar.branches.test.tsx
        "FULL-AUDIT-b90346c76c2b47",
        "FULL-AUDIT-0f4916130481a4",
        "FULL-AUDIT-615884620c81f6",
        "FULL-AUDIT-c14ecba25bb02c",
        "FULL-AUDIT-7699c221dce350",
        # chatStore.test.ts
        "FULL-AUDIT-4f9e3add46b35b",
        "FULL-AUDIT-fcd86bb16e5bce",
        # ImageLightbox.test.tsx
        "FULL-AUDIT-d565627b877d96",
        # imageGallery.test.ts
        "FULL-AUDIT-29ca3b9960dbd3",
        # agentPreferences.test.ts
        "FULL-AUDIT-4aba49e4bcf551",
        # SettingsPage.test.tsx
        "FULL-AUDIT-61e8a4daca8c70",
        "FULL-AUDIT-f51f6442d4bcdf",
        # DefaultModelSettings.test.tsx
        "FULL-AUDIT-0e40d15972792f",
        "FULL-AUDIT-9b1007a71df0c9",
        # SettingsHarnessesSection.test.tsx
        "FULL-AUDIT-52bb3510ee1148",
        "FULL-AUDIT-0732a388387f4a",
        "FULL-AUDIT-d6693d212779ff",
        "FULL-AUDIT-a148d8104ead97",
        "FULL-AUDIT-aac54df22ef4e7",
        "FULL-AUDIT-f5112ab13e4a37",
        "FULL-AUDIT-6630a8daa9487b",
        "FULL-AUDIT-3b0671e816a0fa",
        "FULL-AUDIT-796799136d6bb0",
        "FULL-AUDIT-c1acc11c124e35",
        "FULL-AUDIT-e5778a19fcb21d",
        "FULL-AUDIT-c44b96094ece24",
        "AUDIT-20261203-168",
        # ChatActivityPanel.test.tsx
        "FULL-AUDIT-57e414c85ef8df",
        # CodeViewer.test.tsx
        "FULL-AUDIT-87434733c08a82",
        # DiffComparisonControls.test.tsx
        "FULL-AUDIT-4e96f52d4fa596",
        "FULL-AUDIT-1bfd1b44244f3f",
        "FULL-AUDIT-c8491fcb0ed077",
        "FULL-AUDIT-3ac27c6ee472ba",
        "FULL-AUDIT-a6c53e49c1aa68",
        "FULL-AUDIT-52711ef99b139f",
        # ExplorerActions.test.tsx
        "FULL-AUDIT-bbc8d56c220008",
        # FilesPanel.test.tsx
        "FULL-AUDIT-a692ec504772ff",
        # MarkdownRichTextViewer.integration.test.tsx
        "FULL-AUDIT-f27a7c4d180e14",
        "FULL-AUDIT-9bbb13177d8fcf",
        # NewChatDialog.projectPrefill.test.tsx
        "FULL-AUDIT-25ab188255c048",
        "FULL-AUDIT-0455e6bb8625b9",
        "FULL-AUDIT-f29dc3b1df8268",
        "FULL-AUDIT-c5467eacda8bf8",
        "FULL-AUDIT-742b1234e22ea8",
        "FULL-AUDIT-b44b230757a7b4",
        "FULL-AUDIT-242c18e1eebbe0",
        "FULL-AUDIT-10d8b9f2bca211",
        "FULL-AUDIT-679884179b9383",
        "FULL-AUDIT-a6a64d66821478",
        # NewChatDialog.test.tsx
        "FULL-AUDIT-a4335bfd26c6f4",
        # PdfViewer.test.tsx
        "FULL-AUDIT-d2d14b88004d59",
        "FULL-AUDIT-d9fcf279458445",
        # SwitchHostDialog.test.tsx
        "FULL-AUDIT-858f657642990c",
        "FULL-AUDIT-e485250f0c2dde",
        "FULL-AUDIT-2b3d63910d2227",
        # settingsNav.test.tsx
        "FULL-AUDIT-9b50dea5408b07",
        "FULL-AUDIT-10f44aed9674f3",
        "FULL-AUDIT-9afa26f7978cd3",
        "FULL-AUDIT-42b032fa973698",
        # paletteCommands.test.ts
        "FULL-AUDIT-e1930d373897cd",
        "FULL-AUDIT-67c89504da59b2",
        # History paging, historical links and hidden transcript restoration
        "FULL-AUDIT-2cbdb3629e4845",
        "FULL-AUDIT-6caa6838e4c479",
        "FULL-AUDIT-9bf608552d08d5",
        # useDockLayout.drafts.test.tsx
        "FULL-AUDIT-1651f6f029b5dd",
        "FULL-AUDIT-30d824ba79e541",
        "FULL-AUDIT-a9e97320ef09b8",
        "FULL-AUDIT-84521a8353f4e2",
        "FULL-AUDIT-98535f7768220b",
    )
)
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
        if marker in DEFAULT_ENABLED:
            if disabled:
                raise ValueError(f"{path}: default-enabled marker is skipped: {marker}")
            continue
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
    inventory: dict[str, Path] = {}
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
        try:
            states, result = scan_file(path, source, enable)
        except ValueError as exc:
            raise SystemExit(str(exc)) from exc
        for marker in states:
            if marker in inventory:
                raise SystemExit(f"Duplicate {marker} in {inventory[marker]} and {path}.")
            inventory[marker] = path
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
    if missing := DEFAULT_ENABLED.difference(inventory):
        raise SystemExit(f"Unknown default-enabled markers: {sorted(missing)}")
    rows = sorted(f"{path.as_posix()}\t{marker}\n" for marker, path in inventory.items())
    if hashlib.sha256("".join(rows).encode()).hexdigest() != INVENTORY:
        raise SystemExit(f"Audit inventory mismatch: {len(inventory)} markers in {files} files.")
    default_skips = len(inventory) - len(DEFAULT_ENABLED)
    if disabled not in (0, default_skips):
        raise SystemExit(
            f"Unexpected audit state: {disabled:,} skips, expected 0 or {default_skips:,}."
        )
    if patch:
        data = "".join(patch).encode()
        for options in (["--check"], []):
            subprocess.run(["git", "apply", *options, "-"], input=data, cwd=root, check=True)
        disabled = 0 if enable else default_skips
    print(
        f"{disabled:,} audit skips installed; "
        f"{len(inventory):,} marked declarations in {files:,} files; "
        f"{len(DEFAULT_ENABLED):,} enabled by default."
    )
    if disabled and os.getenv("TRIUNE_RUN_REVIEWED_TESTS") == "1":
        print("Python audit skips are overridden in this environment.")


if __name__ == "__main__":
    main()
