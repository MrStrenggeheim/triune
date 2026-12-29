# Modified for Triune.
"""Read bounded persisted turn patches without inventing full historical files."""

from __future__ import annotations

import ast
import contextlib
import hashlib
import json
import os
import uuid
from collections.abc import Iterable, Iterator
from pathlib import Path
from typing import TYPE_CHECKING, Any

from triune.entities import ConversationItem, FunctionCallData, MessageData
from triune.server.agent_chat_diff import RecordedChatFile

if TYPE_CHECKING:
    from triune.server.agent_user_turns import RecordedUserTurns


def with_turn_initiating_messages(
    turns: list[dict[str, Any]], items: list[ConversationItem], session_id: str
) -> list[dict[str, Any]]:
    """Resolve capture links within the same authorized and workspace-bounded transcript."""
    if not turns:
        return []
    messages = {
        item.id: item
        for item in items
        if isinstance(item.data, MessageData)
        and item.data.role == "user"
        and not item.data.is_meta
        and (item.data.communication is None or item.data.communication.kind != "system")
    }
    native_turn_ids = {turn["id"] for turn in turns if turn["id"].startswith("codex_")}
    native_inputs = {}
    for item in items:
        if (
            item.response_id not in native_turn_ids
            or not isinstance(item.data, FunctionCallData)
            or item.data.name != "turn_diff"
            or item.data.agent != "codex-native-ui"
        ):
            continue
        arguments = item.data.arguments
        if len(arguments) > 1024:
            continue
        try:
            pointer = json.loads(arguments)
        except (ValueError, RecursionError):
            continue
        if not isinstance(pointer, dict):
            continue
        source_id = pointer.get("initiating_source_id")
        if not isinstance(source_id, str) or not 0 < len(source_id) <= 256:
            continue
        # The external-item POST derives its stored ID from the same source identity.
        source_item = messages.get(
            uuid.uuid5(uuid.NAMESPACE_URL, f"triune-external-item:{session_id}:{source_id}").hex
        )
        if source_item is not None and source_item.response_id == item.response_id:
            native_inputs[item.response_id] = source_item

    enriched = []
    for turn in turns:
        row = dict(turn)
        item_id = row.pop("initiating_item_id", None)
        message = messages.get(item_id) if isinstance(item_id, str) else None
        message = message or native_inputs.get(row["id"])
        if message is not None and isinstance(message.data, MessageData):
            excerpt = next(
                (
                    " ".join(text.split())
                    for block in message.data.content
                    if block.get("type") == "input_text"
                    and isinstance(text := block.get("text"), str)
                    and text.strip()
                ),
                "",
            )
            if excerpt:
                row["initiating_message"] = {
                    "item_id": message.id,
                    "excerpt": excerpt[:159].rstrip() + "…" if len(excerpt) > 160 else excerpt,
                }
        enriched.append(row)
    return enriched


def _native_edit_paths(
    items: list[ConversationItem], response_ids: set[str]
) -> dict[str, set[str]]:
    """Absolute file identities from native edits belonging to the selected responses."""
    paths: dict[str, set[str]] = {}
    for item in items:
        if (
            item.response_id not in response_ids
            or item.status != "completed"
            or not isinstance(item.data, FunctionCallData)
            or item.data.agent != "codex-native-ui"
            or item.data.name != "apply_patch"
            or len(item.data.arguments) > 16 * 1024 * 1024
        ):
            continue
        try:
            args = json.loads(item.data.arguments)
        except (ValueError, RecursionError):
            continue
        changes = args.get("changes") if isinstance(args, dict) else None
        if not isinstance(changes, list):
            continue
        for change in changes[:10_000]:
            path = change.get("path") if isinstance(change, dict) else None
            if isinstance(path, str) and os.path.isabs(path):
                paths.setdefault(item.response_id, set()).add(os.path.normpath(path))
    return paths


def _patch_sections(output: str, workspace: str | None, edit_paths: set[str]):
    roots = (Path(workspace), *Path(workspace).parents) if workspace and edit_paths else ()

    def normalized(value: str, *, strip_prefix: bool = True) -> str | None:
        value = value.split("\t", 1)[0]
        if value.startswith('"'):
            try:
                value = ast.literal_eval(value)
                if not isinstance(value, str):
                    return None
                with contextlib.suppress(UnicodeError, ValueError):
                    value = value.encode("latin1").decode("utf-8")
            except (ValueError, SyntaxError):
                return None
        if value == "/dev/null":
            return None
        if strip_prefix and value.startswith(("a/", "b/")):
            value = value[2:]
        # Native patch headers can be relative to an ancestor of the chat cwd.
        # Remap only a complete header path corroborated by this response's native edit.
        if roots and not os.path.isabs(value):
            candidates = {str(root / value) for root in roots} & edit_paths
            if candidates:
                return next(iter(candidates)) if len(candidates) == 1 else None
        return os.path.normpath(os.path.join(workspace, value) if workspace else value)

    sections: list[list[str]] = []
    for line in output.splitlines(keepends=True):
        if line.startswith("diff --git ") or not sections:
            sections.append([])
        sections[-1].append(line)
    for lines in sections[:10_000]:
        header = []
        for line in lines:
            if line.startswith(("@@", "GIT binary patch")):
                break
            header.append(line)
        names = [
            normalized(line[4:].rstrip("\r\n"))
            for line in header
            if line.startswith(("--- ", "+++ "))
        ]
        names.extend(
            normalized(line[len(prefix) :].rstrip("\r\n"), strip_prefix=False)
            for line in header
            for prefix in ("rename from ", "rename to ")
            if line.startswith(prefix)
        )
        if names:
            yield names, "".join(lines)


def _turn_outputs(items: list[ConversationItem]) -> dict[str, str]:
    calls = {
        (item.response_id, getattr(item.data, "call_id", ""))
        for item in items
        if item.type == "function_call" and getattr(item.data, "name", None) == "turn_diff"
    }
    outputs = {}
    for item in items:
        key = (item.response_id, getattr(item.data, "call_id", None))
        output = getattr(item.data, "output", None)
        if (
            item.type == "function_call_output"
            and item.status == "completed"
            and key in calls
            and item.response_id not in outputs
            and isinstance(output, str)
            and len(output.encode("utf-8")) <= 16 * 1024 * 1024
        ):
            outputs[item.response_id] = output
            if len(outputs) == 20:
                break
    return outputs


def _is_turn_capture(item: ConversationItem) -> bool:
    return (
        isinstance(item.data, FunctionCallData)
        and item.data.agent in {"codex-native-ui", "codex"}
        and item.data.name == "turn_diff"
        and item.data.call_id == f"codex_turn_diff_{item.response_id.removeprefix('codex_')}"
        and item.status == "completed"
    )


def matches_captured_images(capture: dict[str, Any], live: dict[str, Any]) -> bool:
    """Confirm duplicate channels by their endpoints, never by path or timing alone."""
    header = (capture.get("patch") or "").partition("\n@@")[0]
    blobs = next(
        (
            line.split()[1].split("..")
            for line in header.splitlines()
            if line.startswith("index ") and len(line.split()) >= 2
        ),
        [],
    )
    for index, key in enumerate(("before", "after")):
        if key not in live:
            return False
        image = live[key]
        if capture.get(f"{key}_known"):
            if image != capture.get(key):
                return False
            continue
        if len(blobs) != 2 or len(blobs[index]) not in (40, 64):
            return False
        if image is None:
            if blobs[index].strip("0"):
                return False
        elif isinstance(image, str):
            raw = image.encode("utf-8")
            algorithm = "sha1" if len(blobs[index]) == 40 else "sha256"
            if (
                hashlib.new(
                    algorithm, f"blob {len(raw)}\0".encode() + raw, usedforsecurity=False
                ).hexdigest()
                != blobs[index]
            ):
                return False
        else:
            return False
    return True


class RecordedChatSummary:
    """Net file changes within the selected human prompt intervals."""

    def __init__(
        self,
        captures: Iterable[tuple[str, str, set[str]]],
        workspace: str | None,
        overlapping: set[str] | None = None,
    ):
        files: dict[str, RecordedChatFile] = {}
        gaps: dict[str, str] = {}
        retained = 0
        overlap_paths: set[str] = set()
        shared_paths: set[str] = set()
        self.partial = False
        self.has_captures = False
        self.workspace = workspace
        for response, output, edits in captures:
            self.has_captures = True
            found = False
            for names, patch in _patch_sections(output, workspace, edits):
                paths = {name for name in names if name is not None}
                if not paths:
                    self.partial = True
                    continue
                found = True
                # A cross-path patch can't be composed as a single-path transition.
                if len(paths) > 1:
                    self.partial = True
                    for path in paths:
                        if previous_entry := files.pop(path, None):
                            retained -= previous_entry.retained_bytes
                        if len(gaps) < 1024:
                            gaps[path] = (
                                "A cross-path capture prevents a complete per-file aggregate."
                            )
                    continue
                path = next(iter(paths))
                if overlapping and response in overlapping:
                    if path in overlap_paths:
                        shared_paths.add(path)
                    overlap_paths.add(path)
                if path in gaps:
                    continue
                if path not in files and len(files) + len(gaps) >= 1024:
                    self.partial = True
                    continue
                if path not in files:
                    files[path] = RecordedChatFile()
                entry = files[path]
                previous = entry.retained_bytes
                if retained + len(patch.encode("utf-8")) > 32 * 1024 * 1024:
                    self.partial = True
                    retained -= previous
                    del files[path]
                    gaps[path] = "Chat capture storage limit reached."
                    continue
                entry.append(patch)
                retained += entry.retained_bytes - previous
            if not found:
                self.partial = True
        self.files: dict[str, dict[str, Any] | None] = {}
        for path, entry in files.items():
            relative = self.display_path(path)
            row = entry.result(relative)
            self.files[path] = row
            if row:
                if row.get("coverage") == "partial":
                    self.partial = True
                    if path in shared_paths:
                        row["warning"] = "Overlapping edits have incomplete capture history."
                if patch := row.get("patch"):
                    hunks = patch.partition("\n@@")[2].splitlines()
                    row["lines_added"] = sum(line.startswith("+") for line in hunks)
                    row["lines_removed"] = sum(line.startswith("-") for line in hunks)
        for path, reason in gaps.items():
            self.files[path] = {
                "coverage": "partial",
                "before_known": False,
                "after_known": False,
                "warning": reason,
            }

    @property
    def outside_workspace(self) -> bool:
        """Report omitted changes at the workspace root without disclosing their paths."""
        if not self.workspace:
            return False
        root = Path(self.workspace)
        return any(
            row is not None and not Path(path).is_relative_to(root)
            for path, row in self.files.items()
        )

    def display_path(self, path: str) -> str:
        if self.workspace and Path(path).is_relative_to(self.workspace):
            return str(Path(path).relative_to(self.workspace))
        return path

    def listing(
        self, scope: str, *, saved_only: bool = False, include_external: bool = False
    ) -> list[dict[str, Any]]:
        root = Path(os.path.normpath(os.path.join(self.workspace or "", scope)))

        def visible(path: str) -> bool:
            if saved_only:
                display = self.display_path(path)
                if display == "." or "\0" in display or len(display) > 8192:
                    return False
                if any(
                    part in {".triune-trash", ".triune-transfers"}
                    or part.startswith(".triune-upload-")
                    for part in Path(display).parts
                ):
                    return False
            if not Path(path).is_relative_to(root) and not (
                include_external and saved_only and Path(path).is_absolute()
            ):
                return False
            return not saved_only or self.file_detail(path, path, "last_turn") is not None

        return sorted(
            (
                {
                    **{
                        k: v
                        for k, v in row.items()
                        if k not in {"before", "after", "patch", "warning"}
                    },
                    "path": self.display_path(path),
                    **({"outside_workspace": True} if not Path(path).is_relative_to(root) else {}),
                    "name": Path(path).name,
                    "object": "session.environment.filesystem.entry",
                    "bytes": len(row["after"].encode("utf-8"))
                    if row.get("after") is not None
                    else None,
                    "modified_at": None,
                }
                for path, row in self.files.items()
                if row and row.get("status") and visible(path)
            ),
            key=lambda row: row["path"],
        )

    def file_detail(self, resolved: str, display: str, baseline: str) -> dict[str, Any] | None:
        row = self.files.get(resolved)
        if not row or not (
            row.get("patch") is not None
            or (row["coverage"] != "partial" and row["before_known"] and row["after_known"])
        ):
            return None
        return {
            **row,
            "object": "session.environment.filesystem.file_diff",
            "path": display,
            "source": "agent",
            "baseline": baseline,
            "finished": True,
            "warning": "Some changes unavailable." if row["coverage"] == "partial" else None,
        }


def summarize_user_turns(
    members: dict[str, list[ConversationItem]],
    newest_first: list[str],
    workspace: str | None,
    overlapping: set[str] | None = None,
) -> RecordedChatSummary:
    return RecordedChatSummary(
        (
            capture
            for prompt in reversed(newest_first)
            for capture in _recent_captures(list(reversed(members[prompt])))
        ),
        workspace,
        overlapping,
    )


def available_recorded_turn_ids(
    groups: RecordedUserTurns, requested: list[str], workspace: str, *, owner: bool
) -> list[str]:
    """Check each bounded capture once, using the exact saved-patch listing policy."""
    available: dict[str, bool] = {}
    result = []
    for key in requested:
        selected = groups.resolve(key)
        if selected is None:
            continue
        if selected not in available:
            summary = summarize_user_turns(
                groups.members, [selected], workspace, groups.overlapping_responses
            )
            available[selected] = bool(
                summary.listing("", saved_only=True, include_external=owner)
            )
        if available[selected]:
            result.append(key)
    return result


def _recent_captures(items: list[ConversationItem]) -> Iterator[tuple[str, str, set[str]]]:
    calls = {
        (item.response_id, item.data.call_id)
        for item in items
        if isinstance(item.data, FunctionCallData) and _is_turn_capture(item)
    }
    paths = _native_edit_paths(items, {rid for rid, _ in calls})
    outputs = {}
    for item in items:
        key = (item.response_id, getattr(item.data, "call_id", None))
        if key in calls and item.type == "function_call_output" and item.status == "completed":
            output = getattr(item.data, "output", None)
            if isinstance(output, str):
                if key in outputs and output != outputs[key]:
                    outputs[key] = ""
                else:
                    outputs[key] = output
    seen = set()
    for item in reversed(items):
        if _is_turn_capture(item) and item.response_id not in seen:
            seen.add(item.response_id)
            output = outputs.get((item.response_id, getattr(item.data, "call_id", None)), "")
            yield (
                item.response_id,
                output if len(output.encode("utf-8")) <= 16 * 1024 * 1024 else "",
                paths.get(item.response_id, set()),
            )


def recorded_turn_file_diff(
    items: list[ConversationItem],
    path: str,
    workspace: str | None,
    turn_id: str | None = None,
) -> dict[str, Any] | None:
    """Read an explicit turn, or the latest response without crossing a user boundary."""
    response_id = turn_id
    if response_id is None:
        for item in items:
            if item.type == "message" and getattr(item.data, "role", None) == "user":
                return None
            if item.response_id and (
                item.type in {"function_call", "function_call_output"}
                or (item.type == "message" and getattr(item.data, "role", None) == "assistant")
            ):
                response_id = item.response_id
                break
    output = _turn_outputs(items).get(response_id) if response_id is not None else None
    if output is None:
        return None
    wanted = os.path.normpath(os.path.join(workspace, path) if workspace else path)
    assert response_id is not None
    edits = _native_edit_paths(items, {response_id}).get(response_id, set())
    matching = [
        patch for names, patch in _patch_sections(output, workspace, edits) if wanted in names
    ]
    if not matching:
        return None
    return {
        "object": "session.environment.filesystem.file_diff",
        "path": path,
        "before": None,
        "after": None,
        "patch": "".join(matching),
        "turn_id": response_id,
        "coverage": "recorded-turn-diff",
        "source": "agent",
        "baseline": "last_turn",
        "finished": True,
        "warning": None,
    }


def read_recorded_turn_items(
    store: Any, session_id: str, after_item_id: str | None = None
) -> tuple[list[ConversationItem], bool]:
    """Read at most eight pages, 4096 items and 32 MiB of tool output."""
    items = []
    cursor = None
    size = 0
    skipped_body = False
    for _ in range(8):
        page = store.list_items(session_id, limit=512, after=cursor, order="desc")
        for item in page.data:
            if after_item_id is not None and item.id == after_item_id:
                return items, skipped_body
            output = getattr(item.data, "output", None)
            if isinstance(output, str) and item.type == "function_call_output":
                native = getattr(item.data, "call_id", "").startswith("codex_turn_diff_")
                length = len(output.encode("utf-8")) if native else 0
                if not native or length > 32 * 1024 * 1024 - size:
                    # Preserve receipt position/identity for late delivery while keeping
                    # ordinary shell logs out of the byte budget for patches and prompt labels.
                    item = item.model_copy(
                        update={"data": item.data.model_copy(update={"output": ""})}
                    )
                    skipped_body |= native
                else:
                    size += length
            items.append(item)
        if not page.has_more:
            return items, skipped_body
        if not page.last_id or page.last_id == cursor:
            return items, True
        cursor = page.last_id
    return items, True


def recorded_agent_changes(
    items: list[ConversationItem],
    scope: str,
    workspace: str | None,
    baseline: str = "last_turn",
    turn_id: str | None = None,
    *,
    truncated: bool = False,
    session_id: str = "",
) -> dict[str, Any]:
    """List completed Codex captures, including when their runner has restarted."""
    outputs = _turn_outputs(items)
    times = {
        item.response_id: item.created_at for item in items if item.type == "function_call_output"
    }
    turns = [
        {
            "id": response_id,
            "label": f"Codex turn {response_id}",
            "finished": True,
            "created_at": times.get(response_id, 0),
        }
        for response_id in outputs
    ]
    selected = turn_id or next(iter(outputs), None)
    if baseline == "session" and turn_id is None:
        from triune.server.agent_user_turns import group_recorded_user_turns

        groups = group_recorded_user_turns(items, session_id)
        summary = summarize_user_turns(
            groups.members, [turn["id"] for turn in groups.turns], workspace
        )
        incomplete = summary.partial or truncated
        return {
            "object": "list",
            "source": "agent",
            "baseline": baseline,
            "turn_id": None,
            "turns": groups.turns,
            "data": summary.listing(scope),
            "has_more": False,
            "history_truncated": incomplete,
            "coverage": "partial"
            if incomplete
            else "recorded-chat-diff"
            if summary.has_captures
            else "unavailable",
            "warning": None,
        }
    selected_outputs = [(selected, outputs[selected])] if selected in outputs else []
    scope_path = Path(os.path.normpath(os.path.join(workspace, scope) if workspace else scope))
    data = {}
    edits = _native_edit_paths(items, {rid for rid, _ in selected_outputs})
    for response_id, output in selected_outputs:
        for names, patch in _patch_sections(output, workspace, edits.get(response_id, set())):
            valid_names = [name for name in names if name is not None]
            if not valid_names:
                continue
            absolute = Path(valid_names[-1])
            if not absolute.is_relative_to(scope_path):
                continue
            path = (
                str(absolute.relative_to(workspace))
                if workspace and absolute.is_relative_to(workspace)
                else str(absolute)
            )
            if path in data:
                continue
            deletion = "+++ /dev/null" in patch or "deleted file mode " in patch
            creation = "--- /dev/null" in patch or "new file mode " in patch
            data[path] = {
                "object": "session.environment.filesystem.entry",
                "path": path,
                "name": absolute.name,
                "status": "deleted" if deletion else "created" if creation else "modified",
                "bytes": None,
                "modified_at": None,
                "lines_added": sum(
                    line.startswith("+") and not line.startswith("+++")
                    for line in patch.splitlines()
                ),
                "lines_removed": sum(
                    line.startswith("-") and not line.startswith("---")
                    for line in patch.splitlines()
                ),
                "coverage": "recorded-turn-diff",
                "turn_id": response_id,
            }
    return {
        "object": "list",
        "data": sorted(data.values(), key=lambda row: row["path"]),
        "has_more": False,
        "source": "agent",
        "baseline": baseline,
        "turns": turns,
        "turn_id": selected,
        "coverage": "recorded-turn-diff" if turns else "unavailable",
        "history_truncated": truncated,
        "warning": None,
    }
