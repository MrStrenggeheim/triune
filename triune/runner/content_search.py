# Modified for Triune.
"""Bounded ripgrep searches executed inside the session's OS environment."""

from __future__ import annotations

import base64
import json
import subprocess
import zlib
from typing import TYPE_CHECKING, Any

from fastapi import HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from triune.runner.environment_filesystem import _python_script_command, split_glob_list

if TYPE_CHECKING:
    from triune.inner.os_env import OSEnvironment

RESTRICTED_SEARCH_OP = "content_search_restricted"
RESTRICTED_SEARCH_UNSUPPORTED = "Restricted content search is unavailable on this target"
PINNED_SEARCH_ROOT_HEADER = "x-triune-content-search-root"
MAX_RESTRICTED_SEARCH_BYTES = 512 * 1024
_MAX_HELPER_COMMAND_BYTES = 80 * 1024


class RestrictedContentSearch(BaseModel):
    model_config = ConfigDict(extra="forbid")

    q: str = Field(min_length=1, max_length=4096, pattern=r".*\S.*")
    path: str = Field(default="", max_length=4096)
    case_sensitive: bool = False
    whole_word: bool = False
    regex: bool = False
    show_hidden: bool = True
    use_ignore: bool = True
    include: str = Field(default="", max_length=4096)
    exclude: str = Field(default="", max_length=4096)
    limit: int = Field(default=500, ge=1, le=500)
    changed_paths: list[str]


def parse_restricted_search(payload: object) -> RestrictedContentSearch:
    try:
        body = RestrictedContentSearch.model_validate(payload)
    except ValidationError as exc:
        raise HTTPException(422, "Invalid restricted content search request") from exc
    if len(body.changed_paths) > 10_000:
        raise HTTPException(413, "Restricted content search supports at most 10,000 paths")
    path_bytes = 0
    try:
        for path in body.changed_paths:
            size = len(path.encode("utf-8"))
            if (
                size > 4096
                or "\x00" in path
                or any(part in {"", ".", ".."} for part in path.split("/"))
                or (len(path) >= 3 and path[1] == ":" and path[2] in "/\\")
            ):
                raise HTTPException(400, "Changed paths must be literal relative file paths")
            path_bytes += size
            if path_bytes > MAX_RESTRICTED_SEARCH_BYTES:
                raise HTTPException(
                    413, "Changed paths exceed the content search transport budget"
                )
        if "\x00" in body.path or ".." in body.path.split("/"):
            raise HTTPException(400, "Invalid content search folder")
    except UnicodeEncodeError as exc:
        raise HTTPException(400, "Changed paths must be valid UTF-8") from exc
    return body


async def read_restricted_search(request: Request) -> RestrictedContentSearch:
    if request.headers.get("content-type", "").split(";", 1)[0].strip() != "application/json":
        raise HTTPException(415, "Expected application/json")
    raw = bytearray()
    async for chunk in request.stream():
        if len(raw) + len(chunk) > MAX_RESTRICTED_SEARCH_BYTES:
            raise HTTPException(413, "Restricted content search request exceeds 512 KiB")
        raw.extend(chunk)
    try:
        payload = json.loads(raw)
    except ValueError as exc:
        raise HTTPException(400, "Expected a JSON object") from exc
    return parse_restricted_search(payload)


def restricted_runner_unsupported(status: int, payload: object) -> bool:
    return (status == 405 and payload == {"detail": "Method Not Allowed"}) or (
        status == 404 and payload == {"detail": "Not Found"}
    )


# This stdlib-only script runs in the environment helper, including its sandbox.
_SEARCH_SCRIPT = r"""
import base64
import json
import subprocess
import tempfile
import threading
import hashlib
import os
import stat
import time
import zlib
from contextlib import ExitStack
from pathlib import Path

whole_word = globals().get("whole_word", False)
use_ignore = globals().get("use_ignore", True)
path_prefix = globals().get("path_prefix", "")
packed_paths = globals().get("packed_paths")
changed_paths = (
    json.loads(zlib.decompress(base64.b64decode(packed_paths)))
    if packed_paths is not None else None
)
walk_flags = [
    "--no-config",
    *(["--hidden"] if globals().get("show_hidden", True) else []),
    *glob_args,
    "--glob=!.git",
    "--glob=!.triune-*",
]
if not use_ignore:
    walk_flags.insert(0, "--no-ignore")
search_flags = [
    "--json", "--color=never",
    "--case-sensitive" if case_sensitive else "--ignore-case",
    "--multiline" if regex else "--fixed-strings",
]
if whole_word:
    search_flags.append("--word-regexp")
matches = []
truncated = False
limit_reached = False
warning = None
snapshots = {}
deadline = time.monotonic() + 15
expired = threading.Event()


def fail(message, status=400):
    payload = {"error": message}
    if changed_paths is not None:
        payload["status"] = status
    print(json.dumps(payload))
    raise SystemExit


root = globals().get("root", ".")
if changed_paths is not None and (
    not hasattr(os, "O_NOFOLLOW")
    or not hasattr(os, "O_DIRECTORY")
    or (changed_paths and not os.path.isdir("/dev/fd"))
):
    fail("Restricted content search requires file descriptor access on this target.", 503)
root_descriptor = os.open("/", os.O_RDONLY | os.O_DIRECTORY)
try:
    for part in Path(os.path.abspath(root)).parts[1:]:
        child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=root_descriptor)
        os.close(root_descriptor)
        root_descriptor = child
    os.fchdir(root_descriptor)
except OSError:
    if changed_paths is None:
        raise
    fail("Content search folder is unavailable or traverses a symlink.")
finally:
    os.close(root_descriptor)


def start_process(args, errors, pass_fds=()):
    try:
        process = subprocess.Popen(
            args, stdout=subprocess.PIPE, stderr=errors,
            stdin=subprocess.DEVNULL, pass_fds=pass_fds,
        )
    except FileNotFoundError:
        fail("Install ripgrep (rg) on the runner host to search contents.", 503)

    def expire():
        expired.set()
        process.kill()

    timer = threading.Timer(max(0, deadline - time.monotonic()), expire)
    timer.start()
    return process, timer


def finish_process(process, timer):
    if process.poll() is None:
        process.kill()
    process.wait()
    timer.cancel()
    timer.join()
    process.stdout.close()


def eligible_paths():
    # Explicit file operands bypass ignore rules. Let the usual rg walker
    # establish eligibility before opening any selected file.
    remaining = {
        os.fsencode(path) for path in changed_paths
        if globals().get("show_hidden", True)
        or not any(part.startswith(".") for part in path.split("/"))
    }
    if not remaining:
        return []
    selected = []
    pending = b""
    with tempfile.TemporaryFile() as errors:
        process, timer = start_process(["rg", "--files", "--null", *walk_flags, "--", "."], errors)
        try:
            while remaining and (chunk := process.stdout.read1(65536)):
                *paths, pending = (pending + chunk).split(b"\x00")
                for path in paths:
                    relative = path[2:] if path.startswith(b"./") else path
                    if relative in remaining:
                        remaining.remove(relative)
                        selected.append(os.fsdecode(relative))
            if remaining:
                process.wait()
        finally:
            finish_process(process, timer)
        if remaining and process.returncode not in (0, 1) and not expired.is_set():
            fail(
                "Could not establish which changed files are searchable with the current filters."
            )
    return selected


def open_selected(relative):
    directory = os.open(".", os.O_RDONLY | os.O_DIRECTORY)
    try:
        parts = relative.split("/")
        for part in parts[:-1]:
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory)
            os.close(directory)
            directory = child
        fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        if stat.S_ISREG(os.fstat(fd).st_mode):
            return fd
        os.close(fd)
    finally:
        os.close(directory)


def decode(value):
    if "text" in value:
        return value["text"]
    return base64.b64decode(value["bytes"]).decode("utf-8", "replace")


def utf16_length(value):
    return len(value.encode("utf-16-le")) // 2


def scan_batch(args, errors, descriptor_paths=None):
    global truncated, limit_reached, warning
    process, timer = start_process(args, errors, tuple(descriptor_paths or ()))
    aliases = {"/dev/fd/" + str(fd): path for fd, path in (descriptor_paths or {}).items()}
    # Explicit file operands report matches even for binary files. Hold each
    # file's bounded prefix until rg confirms it did not encounter a NUL.
    pending_matches = []
    reached_end = False
    searched = False
    try:
        while True:
            # Bound even a single JSON record from a generated/minified file.
            record = process.stdout.readline(1024 * 1024)
            if not record:
                reached_end = True
                break
            if not record.endswith(b"\n"):
                warning = "Some very long matching lines were omitted."
                while record and not record.endswith(b"\n"):
                    record = process.stdout.readline(1024 * 1024)
                continue
            event = json.loads(record)
            if event["type"] == "summary":
                searched = True
            if descriptor_paths is not None and event["type"] == "end":
                if event["data"].get("binary_offset") is None:
                    room = limit - len(matches)
                    matches.extend(pending_matches[:room])
                    if len(pending_matches) > room:
                        limit_reached = truncated = True
                pending_matches.clear()
                if truncated:
                    break
            if event["type"] != "match":
                continue
            if descriptor_paths is None and len(matches) == limit:
                limit_reached = truncated = True
                break
            data = event["data"]
            path = decode(data["path"])
            content = data["lines"]
            raw = (
                content["text"].encode("utf-8")
                if "text" in content
                else base64.b64decode(content["bytes"])
            )
            line = raw.decode("utf-8", "replace")
            if descriptor_paths is not None:
                relative = aliases.get(path)
                if relative is None or b"\x00" in raw:
                    continue
                target_matches = pending_matches
                target_limit = limit - len(matches) + 1
                if len(target_matches) >= target_limit:
                    continue
            else:
                relative = path[2:] if path.startswith("./") else path
                target_matches = matches
                target_limit = limit
            digest = None
            descriptor = os.open(".", os.O_RDONLY | os.O_DIRECTORY)
            stream_descriptor = None
            try:
                parts = Path(relative).parts
                if Path(relative).is_absolute() or ".." in parts:
                    raise OSError("Invalid search result path")
                for part in parts[:-1]:
                    child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
                                    dir_fd=descriptor)
                    os.close(descriptor)
                    descriptor = child
                stream_descriptor = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
                                            dir_fd=descriptor)
                info = os.fstat(stream_descriptor)
                if stat.S_ISREG(info.st_mode) and info.st_size <= 10 * 1024 * 1024:
                    with os.fdopen(os.dup(stream_descriptor), "rb") as stream:
                        if relative not in snapshots:
                            snapshot_bytes = stream.read(10 * 1024 * 1024 + 1)
                            snapshots[relative] = (
                                hashlib.sha256(snapshot_bytes).hexdigest()
                                if len(snapshot_bytes) <= 10 * 1024 * 1024 else None
                            )
                        stream.seek(data["absolute_offset"])
                        if stream.read(len(raw)) == raw:
                            digest = snapshots[relative]
            except OSError:
                warning = "Some file snapshots are unreadable and cannot be replaced."
            finally:
                if stream_descriptor is not None:
                    os.close(stream_descriptor)
                os.close(descriptor)
            for submatch in data["submatches"]:
                if len(target_matches) == target_limit:
                    if descriptor_paths is None:
                        limit_reached = truncated = True
                    break
                start = len(raw[: submatch["start"]].decode("utf-8", "replace"))
                end = len(raw[: submatch["end"]].decode("utf-8", "replace"))
                line_start = line.rfind("\n", 0, start) + 1
                line_end = line.find("\n", max(start, end - 1))
                if line_end < 0:
                    line_end = len(line)
                if line_end > start and line[line_end - 1] == "\r":
                    line_end -= 1
                left = max(line_start, start - 80)
                right = min(line_end, left + 400)
                prefix = "…" if left > line_start else ""
                text = prefix + line[left:right] + ("…" if right < line_end else "")
                start_byte = data["absolute_offset"] + submatch["start"]
                end_byte = data["absolute_offset"] + submatch["end"]
                result_path = (
                    (path_prefix.rstrip("/") + "/" + relative) if path_prefix else relative
                )
                target_matches.append(
                    {
                        "id": relative + ":" + str(start_byte) + ":" + str(end_byte),
                        "path": result_path,
                        "relative_path": relative,
                        "line": data["line_number"] + raw[:submatch["start"]].count(b"\n"),
                        "column": utf16_length(line[line_start:start]) + 1,
                        "text": text,
                        "match_start": utf16_length(prefix + line[left:start]),
                        "match_end": utf16_length(prefix + line[left : min(end, right)]),
                        "start_byte": start_byte,
                        "end_byte": end_byte,
                        "sha256": digest,
                    }
                )
            if truncated:
                break
    finally:
        if reached_end:
            process.wait()
        finish_process(process, timer)
    errors.seek(0)
    error = errors.read(4096).decode("utf-8", "replace").strip()
    if expired.is_set():
        warning = "Search stopped after 15 seconds. Narrow your query and try again."
        truncated = True
    # A summary distinguishes a search with read errors from an invalid pattern.
    if (process.returncode == 2 and searched) or (error and truncated):
        truncated = True
        warning = ((warning + " ") if warning else "") + (
            "Some files or ignore rules could not be read. "
            "Results may be incomplete or include normally ignored files."
        )
    if process.returncode not in (0, 1) and not truncated:
        fail(error or "ripgrep could not complete the search. Check workspace access.")


if changed_paths is None:
    with tempfile.TemporaryFile() as errors:
        scan_batch(["rg", *search_flags, *walk_flags, "--", query, "."], errors)
else:
    selected = eligible_paths()
    for start in range(0, len(selected), 64):
        if expired.is_set() or time.monotonic() >= deadline or truncated:
            break
        with ExitStack() as stack, tempfile.TemporaryFile() as errors:
            descriptors = {}
            for path in selected[start:start + 64]:
                try:
                    fd = open_selected(path)
                except OSError:
                    continue  # Disappeared or became a symlink after discovery.
                if fd is not None:
                    stack.callback(os.close, fd)
                    descriptors[fd] = path
            if descriptors:
                args = [
                    "rg", *search_flags, "--no-config", "--threads=1",
                    # A matching line can be omitted from the preview (e.g. an oversized
                    # JSON record). Count accepted submatches, not rg's matching lines.
                    "--", query,
                ]
                args.extend("/dev/fd/" + str(fd) for fd in descriptors)
                scan_batch(args, errors, descriptors)
    if expired.is_set() or (selected and time.monotonic() >= deadline):
        warning = "Search stopped after 15 seconds. Narrow your query and try again."
        truncated = True
print(
    json.dumps(
        {
            "matches": matches,
            "truncated": truncated,
            "limit_reached": limit_reached,
            "warning": warning,
        },
        ensure_ascii=False,
    )
)
"""


def _restricted_parameters(changed_paths: list[str] | None, show_hidden: bool) -> str:
    if changed_paths is None:
        return ""
    raw = json.dumps(changed_paths, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    if len(raw) > MAX_RESTRICTED_SEARCH_BYTES:
        raise HTTPException(413, "Changed paths exceed the content search transport budget")
    packed = base64.b64encode(zlib.compress(raw)).decode("ascii")
    return f"packed_paths = {packed!r}\nshow_hidden = {show_hidden!r}\n"


def _check_helper_command(command: str, changed_paths: list[str] | None) -> None:
    if changed_paths is not None and len(command.encode("utf-8")) > _MAX_HELPER_COMMAND_BYTES:
        raise HTTPException(413, "Changed paths exceed the content search helper command budget")


async def search_content(
    environment: OSEnvironment,
    query: str,
    *,
    case_sensitive: bool = False,
    regex: bool = False,
    include: str = "",
    exclude: str = "",
    limit: int = 500,
    whole_word: bool = False,
    use_ignore: bool = True,
    path: str = "",
    show_hidden: bool = True,
    changed_paths: list[str] | None = None,
    pinned_root: str | None = None,
) -> dict[str, Any]:
    """Search on-disk workspace text without bypassing the environment sandbox.

    :param environment: The session environment whose cwd is searched.
    :param query: A single-line literal or ripgrep regular expression.
    :param case_sensitive: Whether letter case must match.
    :param regex: Interpret the query as a regular expression.
    :param include: Comma-separated ripgrep globs; explicit includes override ignore rules.
    :param exclude: Comma-separated ripgrep globs to exclude, taking precedence over includes.
    :param limit: Maximum matching lines returned, from 1 to 500.
    :returns: Matches and partial-result metadata, or a user-facing error.
    """
    if not query.strip() or len(query) > 4096 or any(c in query for c in "\x00\r\n"):
        return {"error": "Enter a single-line search query of 1–4096 characters."}
    if not 1 <= limit <= 500:
        return {"error": "Search limit must be between 1 and 500."}
    from triune.runner.environment_filesystem import CallerProcessFilesystem

    filesystem = CallerProcessFilesystem(environment)
    if pinned_root is not None and str(filesystem._root) != pinned_root:
        raise HTTPException(409, "Workspace source filesystem changed; resolve again")
    root = filesystem._resolve(path)
    if pinned_root is not None and not root.is_relative_to(filesystem._root):
        raise HTTPException(403, "Restricted content search folder is outside the workspace")
    glob_args = []
    for raw, prefix in ((include, ""), (exclude, "!")):
        if len(raw) > 4096 or any(c in raw for c in "\x00\r\n"):
            return {"error": "Enter single-line file filters of at most 4096 characters."}
        for pattern in split_glob_list(raw):
            if pattern.startswith("!"):
                return {"error": "Use the Include and Exclude fields instead of ! prefixes."}
            if pattern.endswith("/"):
                pattern += "**"
            glob_args.append(f"--glob={prefix}{pattern}")
    parameters = (
        f"query = {query!r}\ncase_sensitive = {case_sensitive!r}\n"
        f"regex = {regex!r}\nlimit = {limit!r}\nglob_args = {glob_args!r}\n"
        f"whole_word = {whole_word!r}\nuse_ignore = {use_ignore!r}\n"
        f"root = {str(root)!r}\npath_prefix = {path!r}\n"
    )
    # ponytail: one capped response; stream batches if large-workspace latency warrants it.
    command = _python_script_command(
        parameters + _restricted_parameters(changed_paths, show_hidden) + _SEARCH_SCRIPT
    )
    _check_helper_command(command, changed_paths)
    result = await environment.shell(command, timeout=20, max_output=4 * 1024 * 1024)
    if result.get("error") or result.get("exit_code"):
        return {"error": "Content search could not run in this workspace. Try again."}
    try:
        return json.loads(result.get("stdout", ""))
    except json.JSONDecodeError:
        return {"error": "Content search could not run in this workspace. Try again."}


def search_content_local(
    workspace: str, params: dict[str, Any], *, changed_paths: list[str] | None = None
) -> dict[str, Any]:
    """Run the same bounded search on an already authorized idle-host root."""
    from triune.runner.environment_filesystem import split_glob_list

    query = params.get("query", params.get("q", ""))
    if (
        not isinstance(query, str)
        or not query.strip()
        or len(query) > 4096
        or any(c in query for c in "\x00\r\n")
    ):
        return {"error": "Enter a single-line search query of 1–4096 characters."}
    glob_args = []
    for field, prefix in (("include", ""), ("exclude", "!")):
        value = params.get(field, "")
        if not isinstance(value, str) or len(value) > 4096 or any(c in value for c in "\x00\r\n"):
            return {"error": "Invalid file filters."}
        for pattern in split_glob_list(value):
            if pattern.startswith("!"):
                return {"error": "Use the Include and Exclude fields instead of ! prefixes."}
            glob_args.append(
                "--glob=" + prefix + pattern + ("**" if pattern.endswith("/") else "")
            )
    values = {
        "query": query,
        "case_sensitive": bool(params.get("case_sensitive", False)),
        "regex": bool(params.get("regex", False)),
        "limit": min(500, max(1, int(params.get("limit", 500)))),
        "whole_word": bool(params.get("whole_word", False)),
        "use_ignore": bool(params.get("use_ignore", True)),
        "root": workspace,
        "path_prefix": params.get("path_prefix", ""),
        "glob_args": glob_args,
    }
    script = (
        "\n".join(f"{key} = {value!r}" for key, value in values.items())
        + "\n"
        + _restricted_parameters(changed_paths, bool(params.get("show_hidden", True)))
        + _SEARCH_SCRIPT
    )
    _check_helper_command(_python_script_command(script), changed_paths)
    try:
        result = subprocess.run(
            ["python3", "-I", "-c", script],
            capture_output=True,
            text=True,
            timeout=20,
            check=False,
        )
        return json.loads(result.stdout)
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return {"error": "Content search could not run on this host. Try again."}
