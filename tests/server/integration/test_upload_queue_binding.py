"""Verify private attachment custody at the upload boundary.

SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""

import pytest

from omnigent.server.auth import LEVEL_EDIT, LEVEL_READ
from omnigent.server.queue_attachments import QUEUE_AUTHOR
from omnigent.server.routes.sessions import routes_resources
from omnigent.server.session_harness_accounts import HARNESS_ACCOUNT_LABEL
from omnigent.stores.file_store.sqlalchemy_store import SqlAlchemyFileStore
from tests.server.helpers import create_test_agent
from tests.server.integration.test_managed_startup_inputs import auth_app as auth_app
from tests.server.integration.test_managed_startup_inputs import (
    startup_permissions as startup_permissions,
)

pytestmark = pytest.mark.asyncio
HEADER = "X-Triune-Expected-Queue-Binding"
UPLOAD = "/resources/files?presentation=true&private_queue=true"
FILE = {"file": ("draft.txt", b"private bytes", "text/plain")}


async def test_private_upload_checks_author_session_and_target_before_storage(
    auth_app, auth_client, startup_permissions, db_uri
):
    auth_client.headers["X-Forwarded-Email"] = "alice"
    agent = await create_test_agent(auth_client)
    created = await auth_client.post("/v1/sessions", json={"agent_id": agent["id"]})
    other = await auth_client.post("/v1/sessions", json={"agent_id": agent["id"]})
    session_id = created.json()["id"]
    path = f"/v1/sessions/{session_id}"
    startup_permissions.grant("bob", session_id, LEVEL_EDIT)
    startup_permissions.grant("reader", session_id, LEVEL_READ)
    auth_app.state.startup_inputs.conversations.set_labels(
        session_id, {HARNESS_ACCOUNT_LABEL: "a" * 32}
    )
    current = (await auth_client.get(path)).json()["queue_binding"]
    bob = {"X-Forwarded-Email": "bob"}
    for headers in (
        {HEADER: created.json()["queue_binding"]},
        {HEADER: other.json()["queue_binding"]},
        {HEADER: current, **bob},
        {HEADER: ""},
        [(HEADER, current), (HEADER, current)],
    ):
        refused = await auth_client.post(path + UPLOAD, headers=headers, files=FILE)
        assert refused.status_code == 409, refused.text
    for viewer, expected in (("reader", 403), ("stranger", 404)):
        denied = await auth_client.post(
            path + UPLOAD, headers={HEADER: current, "X-Forwarded-Email": viewer}, files=FILE
        )
        assert denied.status_code == expected, denied.text

    files = SqlAlchemyFileStore(db_uri)
    assert not files.list(session_id).data
    for headers in ({HEADER: current}, {}):
        uploaded = await auth_client.post(path + UPLOAD, headers=headers, files=FILE)
        assert uploaded.status_code == 201, uploaded.text
        file_id = uploaded.json()["id"]
        assert files.get(file_id, session_id).source_metadata[QUEUE_AUTHOR] == "alice"
        download = f"{path}/resources/files/{file_id}/content"
        assert (await auth_client.get(download)).content == b"private bytes"
        assert (await auth_client.get(download, headers=bob)).status_code == 404


@pytest.mark.parametrize(("change", "expected"), [("account", 409), ("permission", 403)])
async def test_private_upload_rechecks_after_reading_bytes(
    auth_app, auth_client, startup_permissions, db_uri, monkeypatch, change, expected
):
    auth_client.headers["X-Forwarded-Email"] = "alice"
    agent = await create_test_agent(auth_client)
    created = await auth_client.post("/v1/sessions", json={"agent_id": agent["id"]})
    session_id = created.json()["id"]
    path = f"/v1/sessions/{session_id}"
    startup_permissions.grant("bob", session_id, LEVEL_EDIT)
    auth_client.headers["X-Forwarded-Email"] = "bob"
    binding = (await auth_client.get(path)).json()["queue_binding"]
    read = routes_resources._read_upload_capped

    async def change_during_upload(file, limit):
        content = await read(file, limit)
        if change == "permission":
            startup_permissions.grant("bob", session_id, LEVEL_READ)
        else:
            auth_app.state.startup_inputs.conversations.set_labels(
                session_id, {HARNESS_ACCOUNT_LABEL: "b" * 32}
            )
        return content

    monkeypatch.setattr(routes_resources, "_read_upload_capped", change_during_upload)
    refused = await auth_client.post(path + UPLOAD, headers={HEADER: binding}, files=FILE)
    assert refused.status_code == expected, refused.text
    assert not SqlAlchemyFileStore(db_uri).list(session_id).data
