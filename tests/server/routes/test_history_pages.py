# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Restore reads must not mix different revisions of the same transcript."""

from omnigent.entities.conversation import MessageData, NewConversationItem, ResourceEventData
from omnigent.harnesses.resume_policy import HistoryPageGuard, fetch_history
from omnigent.stores.conversation_store.sqlalchemy_store import SqlAlchemyConversationStore


async def test_older_edit_invalidates_restore_even_with_unchanged_tail(client, db_uri):
    store = SqlAlchemyConversationStore(db_uri)
    sid = store.create_conversation().id
    path = f"/v1/sessions/{sid}/items"
    assert await fetch_history(client, sid) == []
    first, last = store.append(
        sid,
        [
            NewConversationItem(
                type="resource_event",
                response_id="turn",
                data=ResourceEventData(
                    event_type="session.resource.created",
                    resource_id="child",
                    resource_type="agent",
                    resource={"title": "initial"},
                ),
            ),
            NewConversationItem(
                type="message",
                response_id="turn",
                data=MessageData(role="user", content=[{"type": "input_text", "text": "tail"}]),
            ),
        ],
    )
    checkpoint = store.item_checkpoint(sid)
    guard = HistoryPageGuard()
    initial = await client.get(path, params={**guard.params(), "limit": 1})
    assert initial.json()["history_count"] == 2
    assert guard.accept(initial.json()) == ([first.to_api_dict()], True)
    continuation = guard.params()
    stable = await client.get(path, params=continuation)
    assert guard.accept(stable.json()) == ([last.to_api_dict()], False)

    assert store.enrich_resource_event(sid, first.id, {"task_summary": "edited"})
    assert store.item_checkpoint(sid) == checkpoint
    assert (await client.get(path, params=continuation)).status_code == 409
    assert (await fetch_history(client, sid))[0]["resource"]["title"] == "edited"
    legacy = (await client.get(path, params={"after": first.id})).json()
    assert legacy["data"] == [last.to_api_dict()]
    assert "history_revision" not in legacy and "history_count" not in legacy


async def test_write_during_page_read_rejects_even_the_final_page(client, db_uri, monkeypatch):
    store = SqlAlchemyConversationStore(db_uri)
    sid = store.create_conversation().id
    original = SqlAlchemyConversationStore.list_items

    def append_after_read(self, conversation_id, **kwargs):
        page = original(self, conversation_id, **kwargs)
        store.append(
            sid,
            [
                NewConversationItem(
                    type="message",
                    response_id="turn",
                    data=MessageData(role="user", content=[{"type": "input_text", "text": "new"}]),
                )
            ],
        )
        return page

    monkeypatch.setattr(SqlAlchemyConversationStore, "list_items", append_after_read)
    response = await client.get(f"/v1/sessions/{sid}/items", params=HistoryPageGuard().params())
    assert response.status_code == 409
