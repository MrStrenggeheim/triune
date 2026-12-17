"""Persist inline message attachments and provider-generated images."""

from __future__ import annotations

import base64
import binascii
import hashlib
import json
import logging
import mimetypes
import re
from collections.abc import Callable
from io import BytesIO
from typing import Any

from omnigent.db.db_models import current_workspace_id, normalize_uuid
from omnigent.entities import StoredFile
from omnigent.entities.conversation import MessageData, NativeToolData, NewConversationItem
from omnigent.inner.native_attachments import DISPLAY_DELIVERY, INLINE_DELIVERY
from omnigent.stores.artifact_store import ArtifactStore
from omnigent.stores.conversation_store import NON_TRANSCRIPT_RESPONSE_IDS

logger = logging.getLogger(__name__)
_MAX_OUTPUT_BYTES = 50 * 1024 * 1024
_MIME_TYPE = re.compile(r"[\w!#$%&'*+.^`|~-]+/[\w!#$%&'*+.^`|~-]+(?:;[^\r\n,]+)?", re.ASCII)
_INPUT_TYPES = ("input_image", "input_file")
_ATTACHMENT_TYPES = (*_INPUT_TYPES, "output_image", "output_file")


class _AttachmentError(ValueError):
    """An attachment failure safe to display without exposing storage details."""


class _StorageUnavailable(_AttachmentError):
    """No attachment stores are configured for this runtime."""


def _decode_base64(payload: str) -> bytes:
    if len(payload) > 4 * ((_MAX_OUTPUT_BYTES + 2) // 3):
        raise _AttachmentError("Generated attachment exceeds 50 MB")
    try:
        content = base64.b64decode(payload, validate=True)
    except (ValueError, binascii.Error) as exc:
        raise _AttachmentError("Generated attachment contains invalid base64 data") from exc
    if len(content) > _MAX_OUTPUT_BYTES:
        raise _AttachmentError("Generated attachment exceeds 50 MB")
    return content


def _decode_uri(uri: str) -> tuple[bytes, str]:
    header, separator, payload = uri.partition(",")
    if not separator or not header.endswith(";base64"):
        raise _AttachmentError("Generated attachment requires a base64 data URI")
    mime = header[5:-7]
    if (
        len(mime) > 256
        or not _MIME_TYPE.fullmatch(mime)
        or any(not 32 <= ord(char) < 127 for char in mime)
    ):
        raise _AttachmentError("Generated attachment has an invalid MIME type")
    return _decode_base64(payload), mime


def _native_image(payload: str) -> tuple[bytes, str, str]:
    from PIL import Image

    content = _decode_base64(payload)
    try:
        with Image.open(BytesIO(content), formats=["PNG", "JPEG", "WEBP"]) as image:
            assert image.format is not None
            mime = Image.MIME[image.format]
    except (OSError, ValueError) as exc:
        raise _AttachmentError("Generated image has invalid or unsupported image data") from exc
    extension = ".jpg" if mime == "image/jpeg" else f".{mime.split('/')[1]}"
    return content, mime, f"generated-image{extension}"


def _file_id(
    owner: str, content: bytes, mime: str, filename: str, replay: dict[str, Any] | None
) -> str:
    scope: list[Any] = [current_workspace_id(), owner, mime, filename]
    if replay is not None:
        scope.append(replay)
    digest = hashlib.sha256(json.dumps(scope).encode() + b"\0")
    digest.update(content)
    return digest.hexdigest()[:32]


def _convert_inline_block(
    block: dict[str, Any],
    role: str,
    store: Callable[[bytes, str, str, dict[str, Any] | None], str],
) -> dict[str, Any]:
    types = _INPUT_TYPES if role == "user" else _ATTACHMENT_TYPES
    if block.get("type") not in types or (role == "user" and "file_id" in block):
        return block
    field = "image_url" if block.get("image_url") or "file_data" not in block else "file_data"
    if field not in block:
        return block
    uri = block[field]
    if not isinstance(uri, str) or not uri:
        raise _AttachmentError("Attachment requires a base64 data URI")
    if not uri.startswith("data:"):
        return block
    other_field = "file_data" if field == "image_url" else "image_url"
    if (
        role == "user"
        and isinstance(block.get(other_field), str)
        and block[other_field].startswith("data:")
    ):
        raise _AttachmentError("Attachment contains two inline payloads")

    content, mime = _decode_uri(uri)
    filename = block.get("filename")
    if filename is None or filename == "":
        stem = "image" if mime.lower().startswith("image/") else "file"
        prefix = "generated" if role == "assistant" else "attached"
        extension = mimetypes.guess_extension(mime.split(";", 1)[0]) or ".bin"
        filename = f"{prefix}-{stem}{extension}"
    if (
        not isinstance(filename, str)
        or len(filename) > 512
        or any(ord(char) < 32 for char in filename)
    ):
        raise _AttachmentError("Attachment has an invalid filename")
    replay = None
    if role == "user":
        replay = {"field": field}
        if "filename" in block:
            replay["filename"] = block["filename"]
    replaced_fields = (field,) if role == "user" else ("image_url", "file_data")
    return {
        **{key: value for key, value in block.items() if key not in replaced_fields},
        "file_id": store(content, mime, filename, replay),
        "filename": filename,
    }


def matches_ingested_message_content(
    session_id: str, persisted: MessageData, requested: MessageData
) -> bool:
    """Compare a retry with the append-time representation, without publishing any files."""
    if len(persisted.content) != len(requested.content):
        return False
    owner = normalize_uuid(session_id) or session_id

    def identify(content: bytes, mime: str, filename: str, replay: dict[str, Any] | None) -> str:
        return _file_id(owner, content, mime, filename, replay)

    for saved, submitted in zip(persisted.content, requested.content, strict=True):
        if saved == submitted:
            continue
        try:
            converted = _convert_inline_block(submitted, requested.role, identify)
        except _AttachmentError as exc:
            converted = {"type": "input_text", "text": f"Attachment error: {exc}."}
        if saved != converted:
            return False
    return True


def stage_user_attachments(
    session_id: str, item: NewConversationItem, artifacts: ArtifactStore | None, *, now: int
) -> tuple[NewConversationItem, list[StoredFile]]:
    """Stage bytes before append. The caller publishes metadata with the accepted item."""
    if (
        not isinstance(item.data, MessageData)
        or item.data.role != "user"
        or item.response_id in NON_TRANSCRIPT_RESPONSE_IDS
    ):
        return item, []

    owner = normalize_uuid(session_id) or session_id
    staged: dict[str, StoredFile] = {}

    def stage(content: bytes, mime: str, filename: str, replay: dict[str, Any] | None) -> str:
        if artifacts is None:
            raise _StorageUnavailable("Atomic attachment storage is unavailable")
        file_id = _file_id(owner, content, mime, filename, replay)
        if file_id not in staged:
            artifacts.put_if_absent(file_id, content)
            staged[file_id] = StoredFile(
                id=file_id,
                created_at=now,
                filename=filename,
                bytes=len(content),
                content_type=mime,
                session_id=owner,
                blob_key=file_id,
                source_metadata={
                    "original": True,
                    "delivery": INLINE_DELIVERY,
                    "inline_message": replay,
                },
            )
        return file_id

    content = []
    for block in item.data.content:
        try:
            content.append(_convert_inline_block(block, item.data.role, stage))
        except _StorageUnavailable as exc:
            logger.warning(
                "Retaining original user attachment for session %s: %s", session_id, exc
            )
            content.append(block)
        except _AttachmentError as exc:
            content.append({"type": "input_text", "text": f"Attachment error: {exc}."})
        except Exception:
            logger.exception("Could not stage user attachment for session %s", session_id)
            content.append(block)
    if content != item.data.content:
        item = item.model_copy(update={"data": item.data.model_copy(update={"content": content})})
    return item, list(staged.values())


def persist_generated_outputs(
    session_id: str, items: list[NewConversationItem]
) -> list[NewConversationItem]:
    """Persist generated attachments, isolating failures from the surrounding message."""
    from omnigent.runtime import get_artifact_store, get_file_store

    files, artifacts = get_file_store(), get_artifact_store()

    def store(
        content: bytes, mime: str, filename: str, _replay: dict[str, Any] | None = None
    ) -> str:
        if files is None or artifacts is None:
            raise _AttachmentError("Attachment storage is unavailable")
        owner = normalize_uuid(session_id) or session_id
        file_id = _file_id(owner, content, mime, filename, None)
        record = files.get(file_id, session_id=owner)
        if record is None or not artifacts.exists(record.blob_key or record.id):
            # Publish metadata only after bytes exist; concurrent retries write identical bytes.
            artifacts.put(
                (record.blob_key or record.id) if record is not None else file_id, content
            )
            if record is None:
                try:
                    record = files.create(
                        filename=filename,
                        bytes=len(content),
                        content_type=mime,
                        session_id=owner,
                        file_id=file_id,
                        source_metadata={"original": True, "delivery": DISPLAY_DELIVERY},
                    )
                except Exception:
                    # A concurrent idempotent append may have published the same file first.
                    record = files.get(file_id, session_id=owner)
                    if record is None:
                        raise
        return record.id

    def failure(exc: Exception) -> str:
        if isinstance(exc, _AttachmentError):
            return f"Attachment error: {exc}."
        logger.error(
            "Could not persist generated attachment for session %s", session_id, exc_info=exc
        )
        return "Attachment error: Generated attachment could not be saved. Try again."

    result = []
    for item in items:
        if isinstance(item.data, MessageData) and item.data.role == "assistant":
            content = []
            for block in item.data.content:
                try:
                    content.append(_convert_inline_block(block, item.data.role, store))
                except Exception as exc:
                    content.append({"type": "output_text", "text": failure(exc)})
            if content != item.data.content:
                item = item.model_copy(
                    update={"data": item.data.model_copy(update={"content": content})}
                )
        elif isinstance(item.data, NativeToolData):
            native = item.data.item
            if native.get("type") == "image_generation_call" and (
                "result" in native
                or (native.get("status") == "completed" and "omnigent_attachments" not in native)
            ):
                payload = native.get("result")
                if payload is None and native.get("status") != "completed":
                    result.append(item)
                    continue
                try:
                    if not isinstance(payload, str) or not payload:
                        raise _AttachmentError("Generated image contains no image data")
                    decoded, mime, filename = _native_image(payload)
                    attached = {
                        "type": "output_file",
                        "file_id": store(decoded, mime, filename),
                        "filename": filename,
                    }
                except Exception as exc:
                    attached = {
                        "type": "output_file",
                        "filename": "generated-image",
                        "error": failure(exc),
                    }
                    # Invalid or oversized bytes must not survive as a second rendering path.
                    native = {key: value for key, value in native.items() if key != "result"}
                item = item.model_copy(
                    update={
                        "data": NativeToolData(item={**native, "omnigent_attachments": [attached]})
                    }
                )
        result.append(item)
    return result
