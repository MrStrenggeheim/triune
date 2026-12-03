"""Filename matching shared by host reads and sandboxed runner walks."""

from collections.abc import Iterable, Iterator, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from omnigent.runtime.git_ignore import git_ignored_paths


@dataclass
class FilenameSearchOptions:
    case_sensitive: bool = False
    whole_word: bool = False
    regex: bool = False
    use_ignore: bool = False
    show_hidden: bool = True


def matching_paths(
    root: str | Path, paths: Iterable[str], query: str, options: dict[str, bool]
) -> Iterator[str]:
    """Filter relative paths in bounded batches before applying any result cap."""
    import itertools
    import os
    import subprocess
    import time

    deadline = time.monotonic() + 8
    command = None
    if options["regex"] or options["whole_word"]:
        command = ["rg", "--no-config", "--engine=default", "--color=never", "--null-data"]
        command.append("--case-sensitive" if options["case_sensitive"] else "--ignore-case")
        if options["whole_word"]:
            command.append("--word-regexp")
        if not options["regex"]:
            command.append("--fixed-strings")
        command.extend(["--", query, "-"])

    def match_batch(batch: list[str]) -> list[str]:
        if command is None:
            if options["case_sensitive"]:
                return [p for p in batch if query in p]
            folded = query.lower()
            return [p for p in batch if folded in p.lower()]
        try:
            proc = subprocess.run(
                command,
                input=b"".join(os.fsencode(p) + b"\0" for p in batch),
                capture_output=True,
                timeout=3,
            )
        except FileNotFoundError as exc:
            raise ValueError("Install ripgrep (rg) to use filename match options.") from exc
        except subprocess.TimeoutExpired as exc:
            raise ValueError("Filename match timed out.") from exc
        if proc.returncode not in (0, 1):
            raise ValueError(proc.stderr.decode(errors="replace").strip())
        return [os.fsdecode(p) for p in proc.stdout.split(b"\0") if p]

    if options["regex"]:
        match_batch([])  # Reject invalid expressions before scanning the directory.
    if not options["show_hidden"]:
        paths = (p for p in paths if not any(part.startswith(".") for part in p.split("/")))
    iterator = iter(paths)
    while True:
        batch = list(itertools.islice(iterator, 512))
        if time.monotonic() >= deadline:
            raise ValueError("Filename search timed out. Narrow the search folder or query.")
        if not batch:
            break
        matches = match_batch(batch)
        if options["use_ignore"] and matches:
            ignored = git_ignored_paths([os.path.join(root, p) for p in matches], strict=True)
            matches = [p for p in matches if not ignored.get(os.path.join(root, p))]
        yield from matches
        if len(batch) < 512:
            break


def walk_filenames(
    root: str | Path,
    query: str,
    options: dict[str, bool],
    include: Sequence[str],
    exclude: Sequence[str],
    limit: int,
    budget: int,
    deprioritized: Iterable[str],
) -> dict[str, Any]:
    """Walk source directories first, with independent scan and match limits."""
    import os
    import re
    import stat
    from collections import deque

    root = os.path.abspath(root)
    if not os.path.isdir(root):
        raise FileNotFoundError(root)
    inc = [re.compile(p, re.IGNORECASE) for p in include]
    exc = [re.compile(p, re.IGNORECASE) for p in exclude]
    deferred = deque([(root, True)])
    deprioritized = set(deprioritized)
    scanned = 0
    truncated = False

    def candidates():
        nonlocal scanned, truncated
        while deferred:
            start, defer = deferred.popleft()
            for directory, dirs, files in os.walk(start):
                prefix = os.path.relpath(directory, root).replace(os.sep, "/")
                prefix = "" if prefix == "." else prefix + "/"
                kept = []
                for names, is_dir in ((dirs, True), (files, False)):
                    for name in sorted(names):
                        if name == ".git" or (not options["show_hidden"] and name.startswith(".")):
                            continue
                        rel = prefix + name
                        if any(r.match(rel) for r in exc):
                            continue
                        scanned += 1
                        if scanned > budget:
                            truncated = True
                            return
                        if is_dir:
                            if defer and name in deprioritized:
                                full = os.path.join(directory, name)
                                if not os.path.islink(full):
                                    deferred.append((full, False))
                            else:
                                kept.append(name)
                        if not inc or any(r.match(rel) for r in inc):
                            yield rel
                dirs[:] = kept

    results = []
    for path in matching_paths(root, candidates(), query, options):
        full = os.path.join(root, path)
        try:
            st = os.stat(full)
        except OSError:
            continue
        directory = stat.S_ISDIR(st.st_mode)
        results.append(
            {
                "p": path,
                "n": os.path.basename(path),
                "d": directory,
                "s": None if directory else st.st_size,
                "m": int(st.st_mtime),
            }
        )
        if len(results) >= limit:
            break
    return {"r": results, "t": truncated}
