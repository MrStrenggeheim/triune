# Modified for Triune.
"""Generated output persistence at the runtime/store boundary, without provider calls."""

from __future__ import annotations

import base64
import os
from unittest.mock import Mock

import pytest

from omnigent.db.db_models import SqlFile, current_workspace_id, normalize_uuid, workspace_scope
from omnigent.entities.conversation import (
    ConversationItem,
    MessageData,
    NativeToolData,
    NewConversationItem,
)
from omnigent.runtime import _globals
from omnigent.runtime import chat_attachments as outputs
from omnigent.runtime.content_resolver import resolve_content_references
from omnigent.runtime.prompt import history_to_input_items
from omnigent.stores.artifact_store.local import LocalArtifactStore
from omnigent.stores.conversation_store import PENDING_INPUT_RESPONSE_ID, sqlalchemy_store
from omnigent.stores.conversation_store.sqlalchemy_store import SqlAlchemyConversationStore
from omnigent.stores.file_store.sqlalchemy_store import SqlAlchemyFileStore
from tests._image_fixtures import _TINY_JPEG_BASE64, _TINY_PNG_BASE64, _TINY_WEBP_BASE64

SESSION = "79b22ebd2309e48fdeb450c65611d51b"
OTHER_SESSION = "c" * 32
TEXT = {"type": "output_text", "text": "The assistant's explanation survives."}


@pytest.fixture
def stores(db_uri, tmp_path, monkeypatch):
    # Real stores exercise ownership and publication order; only injected faults are mocked.
    files = SqlAlchemyFileStore(db_uri)
    artifacts = LocalArtifactStore(str(tmp_path / "generated"))
    monkeypatch.setattr(_globals, "_file_store", files)
    monkeypatch.setattr(_globals, "_artifact_store", artifacts)
    return files, artifacts


@pytest.fixture
def ingest(db_uri, stores):
    """Run the append boundary with independent items to test file deduplication."""
    conversations = SqlAlchemyConversationStore(db_uri)

    def append(session_id, items):
        session_id = normalize_uuid(session_id)
        if conversations.get_conversation(session_id) is None:
            conversations.create_conversation(conversation_id=session_id)
        saved = conversations.append(
            session_id, [item.model_copy(update={"stable_id": None}) for item in items]
        )
        return [
            item.model_copy(update={"data": persisted.data})
            for item, persisted in zip(items, saved, strict=True)
        ]

    return append


def _message(*blocks, role="assistant"):
    return NewConversationItem(
        type="message",
        response_id="turn",
        stable_id="b" * 32,
        data=MessageData(role=role, agent="assistant", content=list(blocks)),
    )


def _inline(data=b"original bytes", mime="application/octet-stream", filename="original.bin"):
    return {
        "type": "output_file",
        "file_data": f"data:{mime};base64,{base64.b64encode(data).decode()}",
        "filename": filename,
    }


def _native(payload=_TINY_PNG_BASE64, **extra):
    return NewConversationItem(
        type="native_tool",
        response_id="turn",
        data=NativeToolData(
            item={
                "type": "image_generation_call",
                "id": "ig_original",
                "status": "completed",
                "result": payload,
                **extra,
            }
        ),
    )


def _persisted(item):
    return ConversationItem(
        id="a" * 32,
        created_at=1,
        **item.model_dump(exclude={"stable_id", "replaces_pending_id"}),
    )


@pytest.mark.parametrize(
    "mime,data,filename,block_type",
    [
        ("image/png", base64.b64decode(_TINY_PNG_BASE64), "chart ü.png", "output_image"),
        ("image/jpeg", base64.b64decode(_TINY_JPEG_BASE64), "photo.jpg", "input_image"),
        (
            "image/svg+xml",
            b'<svg xmlns="http://www.w3.org/2000/svg"/>',
            "chart.svg",
            "output_file",
        ),
        ("application/pdf", b"%PDF-original", "report.pdf", "output_file"),
        ("text/plain;charset=utf-8", "Original ü\n".encode(), "notes.txt", "input_file"),
        ("application/octet-stream", bytes(range(256)), "original.bin", "output_file"),
        ("text/plain", b"", "empty.txt", "output_file"),
    ],
    ids=["png", "jpeg", "svg", "pdf", "text", "binary", "empty"],
)
def test_inline_outputs_keep_original_bytes_mime_and_text(
    stores, ingest, mime, data, filename, block_type
):
    files, artifacts = stores
    block = {
        **_inline(data, mime, filename),
        "type": block_type,
        "detail": "high",
        "file_id": None,
    }
    if "image" in block_type:
        block["image_url"] = block.pop("file_data")
    original = _message(TEXT, block, TEXT)
    result = ingest(SESSION, [original])[0]
    assert result.stable_id == original.stable_id
    assert result.data.content[0] == result.data.content[2] == TEXT
    attached = result.data.content[1]
    assert attached == {
        "type": block_type,
        "filename": filename,
        "detail": "high",
        "file_id": attached["file_id"],
    }
    record = files.get(attached["file_id"], session_id=SESSION)
    assert record is not None
    assert (record.filename, record.content_type, record.bytes) == (filename, mime, len(data))
    assert record.source_metadata == {"original": True, "delivery": "display"}
    assert artifacts.get(record.blob_key or record.id) == data
    assert files.get(record.id, session_id=OTHER_SESSION) is None
    assert original.data.content == [TEXT, block, TEXT]
    assert ingest(SESSION, [result]) == [result]
    replay = history_to_input_items(
        resolve_content_references([_persisted(result)], files, artifacts, session_id=SESSION)
    )[0]["content"]
    assert replay == [TEXT, {"type": "output_text", "text": f"[Attached file: {filename}]"}, TEXT]


def test_ids_are_deterministic_for_canonical_session_and_workspace(stores, ingest):
    files, artifacts = stores
    original = _message(_inline())

    def attached(session_id):
        return ingest(session_id, [original])[0].data.content[0]

    first = attached(SESSION)
    assert attached(SESSION) == first
    dashed = "79b22ebd-2309-e48f-deb4-50c65611d51b"
    assert attached(dashed) == first
    assert len(files.list(SESSION).data) == 1
    assert attached(OTHER_SESSION)["file_id"] != first["file_id"]
    with workspace_scope(25):
        other_workspace = attached(SESSION)
        assert other_workspace["file_id"] != first["file_id"]
        assert files.get(first["file_id"], session_id=SESSION) is None
    assert artifacts.get(other_workspace["file_id"]) == b"original bytes"


@pytest.mark.parametrize(
    "uri,reason",
    [
        ("data:image/png;base64", "base64 data URI"),
        ("data:image/png,hello", "base64 data URI"),
        ("data:image/png;base64,%%%%", "invalid base64"),
        ("data:image/png;base64,ü", "invalid base64"),
        ("data:;base64,AAAA", "invalid MIME"),
        (None, "base64 data URI"),
        (42, "base64 data URI"),
        ("data:text/plain;charset=\x00;base64,AAAA", "invalid MIME"),
        ("data:image/png\r\nx-injected:yes;base64,AAAA", "invalid MIME"),
        ("data:" + "a" * 257 + ";base64,AAAA", "invalid MIME"),
    ],
)
def test_bad_inline_output_becomes_visible_text_and_other_attachments_survive(
    stores, ingest, uri, reason
):
    files, _ = stores
    result = ingest(
        SESSION,
        [_message(TEXT, {"type": "output_image", "image_url": uri}, _inline(), TEXT)],
    )[0]
    blocks = result.data.content
    assert blocks[0] == blocks[3] == TEXT
    assert blocks[1]["type"] == "output_text"
    assert blocks[1]["text"].startswith("Attachment error:")
    assert reason in blocks[1]["text"]
    assert "file_id" in blocks[2]
    assert len(files.list(SESSION).data) == 1


@pytest.mark.parametrize("data", [b"12345", b"1234567"])
def test_decoded_and_encoded_limits_reject_without_publishing_rows(
    stores, ingest, monkeypatch, data
):
    files, _ = stores
    monkeypatch.setattr(outputs, "_MAX_OUTPUT_BYTES", 4)
    result = ingest(SESSION, [_message(TEXT, _inline(data))])[0]
    assert result.data.content[0] == TEXT
    assert "exceeds 50 MB" in result.data.content[1]["text"]
    assert files.list(SESSION).data == []


@pytest.mark.parametrize("missing_store", ["_file_store", "_artifact_store"])
def test_missing_storage_retains_original_inline_output(ingest, monkeypatch, missing_store):
    monkeypatch.setattr(_globals, missing_store, None)
    result = ingest(SESSION, [_message(TEXT, _inline())])[0]
    assert result.data.content == [TEXT, _inline()]


def test_artifact_failure_preserves_inline_output_without_unusable_rows(
    stores, ingest, monkeypatch
):
    files, artifacts = stores
    monkeypatch.setattr(
        artifacts, "put_if_absent", Mock(side_effect=OSError("private storage path or credential"))
    )
    result = ingest(SESSION, [_message(TEXT, _inline(), TEXT)])[0]
    assert result.data.content == [TEXT, _inline(), TEXT]
    assert files.list(SESSION).data == []


def test_retry_repairs_missing_artifact_before_reusing_row(stores, ingest):
    files, artifacts = stores
    original = _message(_inline())
    first = ingest(SESSION, [original])[0]
    record = files.get(first.data.content[0]["file_id"], session_id=SESSION)
    artifacts.delete(record.blob_key)
    assert ingest(SESSION, [original])[0] == first
    assert artifacts.get(record.blob_key) == b"original bytes"


def test_wrapped_unpadded_message_bytes_use_same_file_id(ingest, stores):
    files, artifacts = stores
    regular = {"type": "input_file", "file_data": "data:text/plain;base64,YQ=="}
    wrapped = {**regular, "file_data": "data:text/plain;base64,Y\nQ"}
    [original, repeated] = ingest(
        SESSION, [_message(regular, role="user"), _message(wrapped, role="user")]
    )
    assert original.data.content == repeated.data.content
    [stored] = files.list(SESSION).data
    assert artifacts.get(stored.blob_key) == b"a"


@pytest.mark.parametrize(
    "payload,mime,filename",
    [
        (_TINY_PNG_BASE64, "image/png", "generated-image.png"),
        (_TINY_JPEG_BASE64, "image/jpeg", "generated-image.jpg"),
        (_TINY_WEBP_BASE64, "image/webp", "generated-image.webp"),
    ],
    ids=["png", "jpeg", "webp"],
)
def test_native_images_detect_actual_mime_and_strip_client_metadata_on_replay(
    stores, ingest, payload, mime, filename
):
    files, artifacts = stores
    original = _native(payload, revised_prompt="original metadata")
    result = ingest(SESSION, [original])[0]
    native = result.data.item
    attachment = native["omnigent_attachments"][0]
    record = files.get(attachment["file_id"], session_id=SESSION)
    assert record.content_type == mime
    assert record.filename == filename
    assert artifacts.get(record.blob_key) == base64.b64decode(payload)
    assert "result" not in native
    replay = resolve_content_references([_persisted(result)], files, artifacts, session_id=SESSION)
    assert history_to_input_items(replay) == [original.data.item]
    assert "omnigent_attachments" not in original.data.item
    assert ingest(SESSION, [result]) == [result]
    assert len(files.list(SESSION).data) == 1


@pytest.mark.parametrize("payload", ["%%%%", "", None, 42, {"invalid": "shape"}, "aGVsbG8="])
def test_bad_native_images_keep_other_messages_and_return_error_card(stores, ingest, payload):
    files, _ = stores
    text = _message(TEXT)
    result = ingest(SESSION, [text, _native(payload), text])
    assert result[0] == result[2] == text
    native = result[1].data.item
    error = native["omnigent_attachments"][0]
    assert error["error"].startswith("Attachment error:")
    assert "file_id" not in error
    assert "result" not in native
    assert files.list(SESSION).data == []
    assert "omnigent_attachments" not in history_to_input_items([_persisted(result[1])])[0]
    assert ingest(SESSION, result) == result


def test_native_oversize_is_bounded_and_artifact_failure_preserves_replay(
    stores, ingest, monkeypatch
):
    files, artifacts = stores
    put = Mock(side_effect=OSError("storage unavailable"))
    monkeypatch.setattr(artifacts, "put_if_absent", put)
    result = ingest(SESSION, [_native()])[0]
    assert "result" not in result.data.item
    attachment = result.data.item["omnigent_attachments"][0]
    assert attachment["image_url"] == f"data:image/png;base64,{_TINY_PNG_BASE64}"
    assert history_to_input_items([_persisted(result)]) == [_native().data.item]
    assert files.list(SESSION).data == []
    put.reset_mock()
    monkeypatch.setattr(outputs, "_MAX_OUTPUT_BYTES", 4)
    result = ingest(SESSION, [_native()])[0]
    assert "exceeds 50 MB" in result.data.item["omnigent_attachments"][0]["error"]
    put.assert_not_called()


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-31a1375c294d76"
)
def test_user_content_urls_markdown_and_pending_native_outputs_are_not_imported(stores, ingest):
    files, _ = stores
    user = _message(_inline(), role="user")
    message = _message(
        {"type": "output_text", "text": "![secret](/etc/passwd)"},
        {"type": "output_image", "image_url": "https://example.test/image.png"},
        {"type": "output_file", "file_id": "already-stored"},
    )
    pending = _native(None, status="in_progress")
    search = _native("ignored", type="web_search_call")
    items = [user, message, pending, search]
    assert ingest(SESSION, items) == items
    assert files.list(SESSION).data == []


@pytest.mark.parametrize("filename", [42, [], "a" * 513, "bad\x00name"])
def test_invalid_filenames_are_visible_errors_without_rows(stores, ingest, filename):
    files, _ = stores
    result = ingest(SESSION, [_message(_inline(filename=filename))])[0]
    assert "invalid filename" in result.data.content[0]["text"]
    assert files.list(SESSION).data == []


def test_conversation_append_persists_text_error_and_original_native_image(stores, db_uri):
    files, artifacts = stores
    conversations = SqlAlchemyConversationStore(db_uri)
    conversation = conversations.create_conversation(workspace="/original-workspace")
    appended = conversations.append(
        conversation.id,
        [
            _message(TEXT, {"type": "output_image", "image_url": "data:bad"}, _inline()),
            _native(),
        ],
    )
    reloaded = [conversations.get_item(conversation.id, item.id) for item in appended]
    assert reloaded == appended
    assert reloaded[0].data.content[0] == TEXT
    assert "Attachment error:" in reloaded[0].data.content[1]["text"]
    assert reloaded[0].data.resource_scope["workspace"] == "/original-workspace"
    attached = reloaded[1].data.item["omnigent_attachments"][0]
    record = files.get(attached["file_id"], session_id=conversation.id)
    assert artifacts.get(record.blob_key) == base64.b64decode(_TINY_PNG_BASE64)
    assert "omnigent_attachments" not in history_to_input_items(reloaded)[1]


def test_pending_user_attachment_becomes_session_file_only_on_transcript_append(stores, db_uri):
    files, artifacts = stores
    conversations = SqlAlchemyConversationStore(db_uri)
    session = conversations.create_conversation(workspace="/original-workspace")
    original = _message(
        {"type": "input_text", "text": "Compare these."},
        {
            "type": "input_image",
            "image_url": f"data:image/png;base64,{_TINY_PNG_BASE64}",
            "detail": "high",
        },
        {
            **_inline("Original ü".encode(), "text/plain;charset=utf-8", "report.txt"),
            "type": "input_file",
        },
        role="user",
    )
    pending = original.model_copy(
        update={"response_id": PENDING_INPUT_RESPONSE_ID, "status": "in_progress"}
    )
    [queued] = conversations.append(session.id, [pending])
    assert queued.data.content == original.data.content
    assert files.list(session.id).data == []
    assert conversations.list_items(session.id).data == []

    committed = original.model_copy(update={"replaces_pending_id": queued.id})
    [saved] = conversations.append(session.id, [committed])
    assert saved.id == queued.id
    assert saved.data.resource_scope["workspace"] == "/original-workspace"
    assert conversations.list_pending_inputs(session.id) == []
    assert conversations.list_items(session.id).data == [saved]
    image, report = saved.data.content[1:]
    assert image == {
        "type": "input_image",
        "detail": "high",
        "filename": "attached-image.png",
        "file_id": image["file_id"],
    }
    assert report == {"type": "input_file", "filename": "report.txt", "file_id": report["file_id"]}
    record = files.get(report["file_id"], session_id=session.id)
    assert record is not None
    assert record.content_type == "text/plain;charset=utf-8"
    assert artifacts.get(record.blob_key) == "Original ü".encode()
    assert files.get(report["file_id"], session_id=OTHER_SESSION) is None
    replay = resolve_content_references([saved], files, artifacts, session_id=session.id)
    assert history_to_input_items(replay) == [{"role": "user", "content": original.data.content}]
    assert conversations.append(session.id, [committed])[0].deduplicated
    assert len(files.list(session.id).data) == 2


@pytest.mark.parametrize(
    "uri,error",
    [
        ("data:application/pdf;base64,%%%%", "invalid base64"),
        ("data:application/pdf;base64,MTIzNDU=", "exceeds 50 MB"),
    ],
)
def test_user_invalid_bytes_are_rejected_and_storage_failure_retains_valid_bytes(
    stores, db_uri, monkeypatch, uri, error
):
    files, artifacts = stores
    conversations = SqlAlchemyConversationStore(db_uri)
    session = conversations.create_conversation()
    valid = {**_inline(b"yes"), "type": "input_file"}
    invalid = {**valid, "file_data": uri}
    monkeypatch.setattr(outputs, "_MAX_OUTPUT_BYTES", 4)
    put = Mock(side_effect=OSError("unavailable"))
    monkeypatch.setattr(artifacts, "put_if_absent", put)
    [result] = conversations.append(session.id, [_message(invalid, valid, role="user")])
    rejected, retained = result.data.content
    assert rejected["type"] == "input_text"
    assert error in rejected["text"]
    assert "file_data" not in rejected
    assert retained == valid
    put.assert_called_once()
    assert files.list(session.id).data == []


@pytest.mark.parametrize("kind", ["user", "assistant", "native"])
def test_rejected_append_rolls_back_file_metadata_and_retry_reuses_staged_bytes(
    stores, db_uri, monkeypatch, kind
):
    files, artifacts = stores
    conversations = SqlAlchemyConversationStore(db_uri)
    session = conversations.create_conversation()
    if kind == "native":
        item = _native()
    elif kind == "assistant":
        item = _message(_inline())
    else:
        item = _message({**_inline(), "type": "input_file"}, role="user")
    put = Mock(wraps=artifacts.put_if_absent)
    monkeypatch.setattr(artifacts, "put_if_absent", put)

    def reject(transaction, _fts_rows):
        file_id, data = put.call_args.args
        assert transaction.get(SqlFile, (current_workspace_id(), file_id)) is not None
        assert artifacts.get(file_id) == data
        assert files.list(session.id).data == []
        raise RuntimeError("rejected append")

    with monkeypatch.context() as fault:
        fault.setattr(sqlalchemy_store, "insert_fts_bulk", reject)
        with pytest.raises(RuntimeError, match="rejected append"):
            conversations.append(session.id, [item])
    assert conversations.list_items(session.id).data == []
    assert files.list(session.id).data == []

    [accepted] = conversations.append(session.id, [item])
    block = (
        accepted.data.item["omnigent_attachments"][0]
        if kind == "native"
        else accepted.data.content[0]
    )
    file_id = block["file_id"]
    assert [call.args[0] for call in put.call_args_list] == [file_id, file_id]
    assert [file.id for file in files.list(session.id).data] == [file_id]


def test_user_duplicate_stable_ids_never_publish_their_unaccepted_files(stores, db_uri):
    files, _ = stores
    conversations = SqlAlchemyConversationStore(db_uri)
    session = conversations.create_conversation()
    accepted = _message({**_inline(b"accepted"), "type": "input_file"}, role="user")
    rejected = _message({**_inline(b"rejected"), "type": "input_file"}, role="user")

    saved, duplicate = conversations.append(session.id, [accepted, rejected])
    retry = conversations.append(session.id, [rejected])[0]
    assert duplicate.deduplicated and retry.deduplicated
    assert duplicate.data == retry.data == saved.data
    assert [file.id for file in files.list(session.id).data] == [saved.data.content[0]["file_id"]]


@pytest.mark.parametrize("existing", ["none", "present", "missing_blob"])
def test_split_databases_only_use_existing_published_metadata(
    stores, db_uri, tmp_path, monkeypatch, existing
):
    files, artifacts = stores
    conversations = SqlAlchemyConversationStore(db_uri, f"sqlite:///{tmp_path / 'transcript.db'}")
    session = conversations.create_conversation()
    user = _message({**_inline(), "type": "input_file"}, role="user")
    if existing != "none":
        _, [staged] = outputs.stage_attachments(session.id, user, artifacts, now=1)
        files.create(
            filename=staged.filename,
            bytes=staged.bytes,
            content_type=staged.content_type,
            session_id=session.id,
            file_id=staged.id,
            source_metadata=staged.source_metadata,
        )
        if existing == "missing_blob":
            artifacts.delete(staged.id)
    put = Mock(wraps=artifacts.put_if_absent)
    monkeypatch.setattr(artifacts, "put_if_absent", put)

    [saved] = conversations.append(session.id, [user])
    if existing == "none":
        assert saved.data.content == user.data.content
        assert files.list(session.id).data == []
    else:
        [record] = files.list(session.id).data
        assert saved.data.content[0]["file_id"] == record.id
        restored = resolve_content_references([saved], files, artifacts, session_id=session.id)
        assert restored[0].data.content == user.data.content
    assert put.call_count == (1 if existing == "missing_blob" else 0)
