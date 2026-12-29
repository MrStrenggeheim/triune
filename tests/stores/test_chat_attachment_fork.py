# Modified for Triune.
"""Attachment IDs in forks always address the fork's authorized file namespace."""

import json

import pytest

from triune.entities.conversation import MessageData, NewConversationItem
from triune.stores.conversation_store.sqlalchemy_store import (
    ForkFileIdMap,
    SqlAlchemyConversationStore,
    _remap_item_file_references,
)


def test_native_and_tool_attachments_remap_to_fork_owned_files():
    native = {
        "item": {
            "type": "image_generation_call",
            "triune_attachments": [{"file_id": "old", "filename": "chart.png"}],
        }
    }
    tool = {
        "output": json.dumps(
            {
                "file_id": "old",
                "filename": "chart.png",
                "url": "/v1/sessions/source/resources/files/old/content",
            }
        )
    }
    for record in (native, tool):
        assert _remap_item_file_references(record, {"old": "new"}, "fork")
    assert native["item"]["triune_attachments"][0]["file_id"] == "new"
    assert json.loads(tool["output"])["url"] == "/v1/sessions/fork/resources/files/new/content"


def test_fork_rejects_file_copy_missing_from_its_snapshot(db_uri: str) -> None:
    store = SqlAlchemyConversationStore(db_uri)
    source = store.create_conversation()
    store.append(
        source.id,
        [
            NewConversationItem(
                type="message",
                response_id="retained",
                data=MessageData(role="user", content=[{"type": "input_text", "text": "Hi"}]),
            )
        ],
    )
    with pytest.raises(ValueError, match="Source attachments changed"):
        store.fork_conversation(
            source.id,
            up_to_response_id="retained",
            file_id_map=ForkFileIdMap({"preflighted": "fork-copy"}, dict),
        )
    assert [conversation.id for conversation in store.list_conversations().data] == [source.id]
