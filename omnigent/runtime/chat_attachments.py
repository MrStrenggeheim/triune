# Modified for Triune.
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

from omnigent.entities import StoredFile
from omnigent.entities.conversation import MessageData, NativeToolData, NewConversationItem
from omnigent.inner.native_attachments import DISPLAY_DELIVERY, INLINE_DELIVERY
from omnigent.server.queue_attachments import QUEUE_AUTHOR
from omnigent.stores.artifact_store import ArtifactStore
from omnigent.stores.conversation_store import NON_TRANSCRIPT_RESPONSE_IDS
from omnigent.stores.file_store import FileStore
from omnigent.util.uuid import normalize_uuid

logger = logging.getLogger(__name__)
_MAX_OUTPUT_BYTES = 50 * 1024 * 1024
_MIME_TYPE = re.compile(r"[\w!#$%&'*+.^`|~-]+/[\w!#$%&'*+.^`|~-]+(?:;[^\r\n,]+)?", re.ASCII)
_BASE64_WHITESPACE = str.maketrans("", "", " \t\r\n\f\v")
_INPUT_TYPES = ("input_image", "input_file")
_ATTACHMENT_TYPES = (*_INPUT_TYPES, "output_image", "output_file")


class _AttachmentError(ValueError):
    """An attachment failure safe to display without exposing storage details."""


class _StorageUnavailable(_AttachmentError):
    """No attachment stores are configured for this runtime."""


def _decode_base64(payload: str) -> bytes:
    encoded_limit = 4 * ((_MAX_OUTPUT_BYTES + 2) // 3)
    # Bound both the original and the normalized size for legacy wrapped base64.
    if len(payload) > 2 * encoded_limit:
        raise _AttachmentError("Generated attachment exceeds 50 MB")
    payload = payload.translate(_BASE64_WHITESPACE)
    if "=" not in payload:
        payload += "=" * (-len(payload) % 4)
    if len(payload) > encoded_limit:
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
    except (OSError, ValueError, Image.DecompressionBombError) as exc:
        raise _AttachmentError("Generated image has invalid or unsupported image data") from exc
    extension = ".jpg" if mime == "image/jpeg" else f".{mime.split('/')[1]}"
    return content, mime, f"generated-image{extension}"


def _file_id(
    owner: str, content: bytes, mime: str, filename: str, replay: dict[str, Any] | None
) -> str:
    # Host startup reads attachment metadata without loading the server database.
    from omnigent.db.db_models import current_workspace_id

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
    file_id = block.get("file_id")
    if block.get("type") not in types or (isinstance(file_id, str) and file_id):
        return block
    fields = [field for field in ("image_url", "file_data") if field in block]
    if not fields:
        return block
    inline = [
        field
        for field in fields
        if isinstance(block[field], str) and block[field].startswith("data:")
    ]
    if len(inline) > 1:
        raise _AttachmentError("Attachment contains two inline payloads")
    field = (inline or fields)[0]
    uri = block[field]
    if not isinstance(uri, str) or not uri:
        raise _AttachmentError("Attachment requires a base64 data URI")
    if not uri.startswith("data:"):
        return block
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


def stage_attachments(
    session_id: str,
    item: NewConversationItem,
    artifacts: ArtifactStore | None,
    *,
    now: int,
    split_files: FileStore | None = None,
) -> tuple[NewConversationItem, list[StoredFile]]:
    """Stage bytes before the transcript transaction publishes the file metadata."""
    data = item.data
    if item.response_id in NON_TRANSCRIPT_RESPONSE_IDS:
        return item, []

    owner = normalize_uuid(session_id) or session_id
    staged: dict[str, StoredFile] = {}

    def stage(
        content: bytes, mime: str, filename: str, replay: dict[str, Any] | None = None
    ) -> str:
        if artifacts is None:
            raise _StorageUnavailable("Attachment storage is unavailable")
        file_id = _file_id(owner, content, mime, filename, replay)
        if split_files is not None:
            # A separate store can safely reuse a published file. Publishing a new row
            # here would expose it even if the transcript rejects the append.
            existing = split_files.get(file_id, session_id=owner)
            if (
                existing is None
                or existing.bytes != len(content)
                or existing.filename != filename
                or existing.content_type != mime
                or QUEUE_AUTHOR in (existing.source_metadata or {})
                or (existing.source_metadata or {}).get("inline_message") != replay
                or (existing.source_metadata or {}).get("delivery")
                != (DISPLAY_DELIVERY if replay is None else INLINE_DELIVERY)
            ):
                raise _StorageUnavailable("Atomic attachment metadata publication is unavailable")
            blob_key = existing.blob_key or existing.id
            if not artifacts.exists(blob_key):
                if blob_key != file_id:
                    raise _StorageUnavailable("Referenced attachment bytes are unavailable")
                artifacts.put_if_absent(blob_key, content)
            return existing.id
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
                    "delivery": DISPLAY_DELIVERY if replay is None else INLINE_DELIVERY,
                    **({"inline_message": replay} if replay is not None else {}),
                },
            )
        return file_id

    if isinstance(data, MessageData) and data.role in ("user", "assistant"):
        content = []
        text_type = "input_text" if data.role == "user" else "output_text"
        for block in data.content:
            try:
                content.append(_convert_inline_block(block, data.role, stage))
            except _StorageUnavailable as exc:
                logger.warning("Retaining inline attachment for session %s: %s", session_id, exc)
                content.append(block)
            except _AttachmentError as exc:
                content.append({"type": text_type, "text": f"Attachment error: {exc}."})
            except Exception:
                logger.exception("Could not stage attachment for session %s", session_id)
                content.append(block)
        if content != data.content:
            item = item.model_copy(update={"data": data.model_copy(update={"content": content})})
    elif isinstance(data, NativeToolData) and data.item.get("type") == "image_generation_call":
        native = data.item
        payload = native.get("result")
        # Already processed rows include historical records that still carry result.
        if "omnigent_attachments" in native or (
            payload is None and native.get("status") != "completed"
        ):
            return item, []
        try:
            if not isinstance(payload, str) or not payload:
                raise _AttachmentError("Generated image contains no image data")
            decoded, mime, filename = _native_image(payload)
        except _AttachmentError as exc:
            attached = {
                "type": "output_file",
                "filename": "generated-image",
                "error": f"Attachment error: {exc}.",
            }
        else:
            attached = {"type": "output_file", "filename": filename}
            try:
                attached["file_id"] = stage(decoded, mime, filename)
            except Exception:
                logger.warning(
                    "Retaining inline native image for session %s", session_id, exc_info=True
                )
                attached["image_url"] = f"data:{mime};base64,{payload}"
        item = item.model_copy(
            update={
                "data": NativeToolData(
                    item={
                        **{key: value for key, value in native.items() if key != "result"},
                        "omnigent_attachments": [attached],
                    }
                )
            }
        )
    return item, list(staged.values())


def native_image_attachment(native: dict[str, Any]) -> dict[str, Any] | None:
    """Find the generated image replacing a provider result in stored history."""
    if native.get("type") == "image_generation_call" and "result" not in native:
        blocks = native.get("omnigent_attachments")
        if isinstance(blocks, list) and len(blocks) == 1 and isinstance(blocks[0], dict):
            return blocks[0]
    return None
