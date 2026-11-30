# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Durable per-device routing for completed chat turns."""

from __future__ import annotations

import asyncio
import json
import logging
import secrets
import sqlite3
import time
from collections.abc import Callable, Coroutine
from contextlib import closing
from dataclasses import dataclass
from importlib import import_module, util
from pathlib import Path
from typing import Any, Literal
from weakref import WeakKeyDictionary

from pydantic import BaseModel, ConfigDict, Field, HttpUrl, model_validator

_logger = logging.getLogger(__name__)
# custom-lint: disable-next=workspace-scoped-cache -- keyed by server store identity.
_services: WeakKeyDictionary = WeakKeyDictionary()


def account_key(user_id: str | None) -> str:
    from omnigent.db.account_authority import account_generation
    from omnigent.db.db_models import current_workspace_id

    return json.dumps(
        [current_workspace_id(), user_id, account_generation(user_id) if user_id else None]
    )


class PushKeys(BaseModel):
    model_config = ConfigDict(extra="forbid")
    p256dh: str = Field(min_length=1, max_length=512)
    auth: str = Field(min_length=1, max_length=512)


class PushSubscription(BaseModel):
    model_config = ConfigDict(extra="forbid")
    endpoint: HttpUrl
    keys: PushKeys

    @model_validator(mode="after")
    def safe_push_service(self) -> PushSubscription:
        allowed_hosts = {
            "fcm.googleapis.com",
            "updates.push.services.mozilla.com",
            "web.push.apple.com",
        }
        if (
            self.endpoint.scheme != "https"
            or self.endpoint.host not in allowed_hosts
            or self.endpoint.username is not None
            or self.endpoint.password is not None
            or self.endpoint.port not in {None, 443}
        ):
            raise ValueError("Push endpoint must be an HTTPS endpoint from a supported service")
        return self


class DeviceEnrollment(BaseModel):
    model_config = ConfigDict(extra="forbid")
    mode: Literal["system", "tone", "both", "off"]
    platform: Literal["windows", "macos", "linux", "ios", "android", "web"]
    native_capable: bool = False
    push: PushSubscription | None = None


class CompletionAck(BaseModel):
    model_config = ConfigDict(extra="forbid")
    device_id: str = Field(min_length=1, max_length=128)
    lease_token: str = Field(min_length=32, max_length=256)
    outcome: Literal["notified", "tone_started", "silenced", "unable"]


class CompletionClaim(BaseModel):
    model_config = ConfigDict(extra="forbid")
    device_id: str = Field(min_length=1, max_length=128)
    client: Literal["native", "browser"]


@dataclass(frozen=True)
class CompletionNotice:
    completion_id: str
    user_id: str
    session_id: str
    response_id: str
    completed_at_ms: int

    def payload(self) -> dict[str, Any]:
        return {
            "type": "completion.notification",
            "completion_id": self.completion_id,
            "session_id": self.session_id,
            "response_id": self.response_id,
            "completed_at_ms": self.completed_at_ms,
        }


class CompletionNotificationService:
    """Persist observations and route a completion even with no stream clients."""

    def __init__(
        self,
        path: Path,
        *,
        vapid_private_key: str | None = None,
        vapid_public_key: str | None = None,
        vapid_subject: str = "mailto:admin@localhost",
        settle_seconds: float = 10,
        acknowledgement_seconds: float = 2,
        push_sender: Callable[..., Any] | None = None,
        owner_lookup: Callable[[str], str | None] | None = None,
        event_sender: Callable[[str, dict[str, Any]], None] | None = None,
        is_settled: Callable[[str], bool] | None = None,
    ) -> None:
        self.path = path
        self.vapid_private_key = vapid_private_key
        self.vapid_public_key = vapid_public_key
        self.vapid_subject = vapid_subject
        self.settle_seconds = settle_seconds
        self.acknowledgement_seconds = acknowledgement_seconds
        self._push_sender = push_sender
        self._event_sender = event_sender
        self.owner_lookup = owner_lookup
        self._is_settled = is_settled
        self._transition_lock = asyncio.Lock()
        self._tasks: set[asyncio.Task[None]] = set()
        self._initialize()

    @property
    def push_enabled(self) -> bool:
        return bool(self.vapid_private_key and self.vapid_public_key)

    def _connect(self) -> sqlite3.Connection:
        db = sqlite3.connect(self.path, timeout=5)
        db.row_factory = sqlite3.Row
        return db

    def _initialize(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.path.touch(mode=0o600, exist_ok=True)
        with closing(self._connect()) as db, db:
            db.executescript(
                """
                CREATE TABLE IF NOT EXISTS completion_devices (
                  user_id TEXT NOT NULL, device_id TEXT NOT NULL, enrollment TEXT NOT NULL,
                  updated_at_ms INTEGER NOT NULL,
                  PRIMARY KEY (user_id, device_id));
                CREATE TABLE IF NOT EXISTS completion_notices (
                  completion_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, session_id TEXT NOT NULL,
                  response_id TEXT NOT NULL, completed_at_ms INTEGER NOT NULL,
                  state TEXT NOT NULL DEFAULT 'settling', acknowledged_by TEXT,
                  lease_token TEXT, lease_expires_at_ms INTEGER);
                CREATE UNIQUE INDEX IF NOT EXISTS completion_owner_once
                  ON completion_notices(user_id, session_id, response_id);
                """
            )

    def claim(
        self, user_id: str, completion_id: str, claim: CompletionClaim
    ) -> tuple[str, int] | None:
        now = int(time.time() * 1000)
        lease_ms = 5_000
        token = secrets.token_urlsafe(32)
        with closing(self._connect()) as db, db:
            device = db.execute(
                "SELECT enrollment FROM completion_devices WHERE user_id=? AND device_id=?",
                (user_id, claim.device_id),
            ).fetchone()
            notice = db.execute(
                "SELECT completed_at_ms,state,lease_expires_at_ms,session_id "
                "FROM completion_notices "
                "WHERE completion_id=? AND user_id=?",
                (completion_id, user_id),
            ).fetchone()
            if (
                device is None
                or notice is None
                or notice["state"] not in {"awaiting_ack", "claimed", "pending_fallback"}
                or not self._deliverable(user_id, notice["session_id"])
            ):
                return None
            enrollment = DeviceEnrollment.model_validate_json(device["enrollment"])
            if enrollment.mode == "off" or (claim.client == "native") != enrollment.native_capable:
                return None
            eligible_at = notice["completed_at_ms"] + int(self.settle_seconds * 1000)
            if claim.client == "browser":
                eligible_at += int(self.acknowledgement_seconds * 1000)
            if now < eligible_at:
                return None
            current_expiry = notice["lease_expires_at_ms"] or 0
            if current_expiry > now:
                return None
            updated = db.execute(
                "UPDATE completion_notices SET state='claimed',acknowledged_by=?,lease_token=?,"
                "lease_expires_at_ms=? WHERE completion_id=? AND user_id=? "
                "AND state IN ('awaiting_ack','claimed','pending_fallback') "
                "AND (lease_expires_at_ms IS NULL OR lease_expires_at_ms<=?)",
                (claim.device_id, token, now + lease_ms, completion_id, user_id, now),
            ).rowcount
        return (token, lease_ms) if updated else None

    def enroll(
        self,
        user_id: str,
        device_id: str,
        enrollment: DeviceEnrollment,
        *,
        replace_push: bool = True,
    ) -> None:
        now = int(time.time() * 1000)
        with closing(self._connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            if not replace_push:
                existing = db.execute(
                    "SELECT enrollment FROM completion_devices WHERE user_id=? AND device_id=?",
                    (user_id, device_id),
                ).fetchone()
                enrollment = enrollment.model_copy(
                    update={
                        "push": DeviceEnrollment.model_validate_json(existing[0]).push
                        if existing
                        else None
                    }
                )
            db.execute(
                "DELETE FROM completion_devices WHERE "
                "(json_extract(enrollment,'$.push.endpoint')=? AND (user_id!=? OR device_id!=?))",
                (str(enrollment.push.endpoint) if enrollment.push else None, user_id, device_id),
            )
            db.execute(
                "INSERT INTO completion_devices VALUES (?,?,?,?) ON CONFLICT(user_id,device_id) "
                "DO UPDATE SET enrollment=excluded.enrollment, "
                "updated_at_ms=excluded.updated_at_ms",
                (user_id, device_id, enrollment.model_dump_json(), now),
            )

    def enrolled(self, user_id: str, device_id: str) -> bool:
        with closing(self._connect()) as db:
            return (
                db.execute(
                    "SELECT 1 FROM completion_devices WHERE user_id=? AND device_id=? "
                    "AND json_extract(enrollment,'$.push.endpoint') IS NOT NULL",
                    (user_id, device_id),
                ).fetchone()
                is not None
            )

    def remove(self, user_id: str, device_id: str) -> bool:
        with closing(self._connect()) as db, db:
            return bool(
                db.execute(
                    "DELETE FROM completion_devices WHERE user_id=? AND device_id=?",
                    (user_id, device_id),
                ).rowcount
            )

    def record_completion(self, user_id: str, session_id: str, response_id: str) -> str:
        completion_id = secrets.token_urlsafe(32)
        now = int(time.time() * 1000)
        with closing(self._connect()) as db, db:
            db.execute(
                "DELETE FROM completion_notices WHERE completed_at_ms<?", (now - 86_400_000,)
            )
            inserted = db.execute(
                "INSERT OR IGNORE INTO completion_notices "
                "(completion_id,user_id,session_id,response_id,completed_at_ms) "
                "VALUES (?,?,?,?,?)",
                (completion_id, user_id, session_id, response_id, now),
            ).rowcount
            if not inserted:
                return db.execute(
                    "SELECT completion_id FROM completion_notices "
                    "WHERE user_id=? AND session_id=? AND response_id=?",
                    (user_id, session_id, response_id),
                ).fetchone()[0]
        self._schedule(completion_id)
        return completion_id

    def _authorized(self, user_id: str, session_id: str) -> bool:
        return self.owner_lookup is None or self.owner_lookup(session_id) == user_id

    def _deliverable(self, user_id: str, session_id: str) -> bool:
        return self._authorized(user_id, session_id) and (
            self._is_settled is None or self._is_settled(session_id)
        )

    def cancel_session(self, user_id: str, session_id: str) -> None:
        with closing(self._connect()) as db, db:
            db.execute(
                "UPDATE completion_notices SET state='cancelled' WHERE user_id=? AND session_id=? "
                "AND state NOT IN ('acknowledged','pushed','cancelled')",
                (user_id, session_id),
            )

    def _schedule(self, completion_id: str) -> None:
        self._start_task(self._route_after_settle(completion_id))

    def _start_task(self, coroutine: Coroutine[Any, Any, None]) -> None:
        task = asyncio.create_task(coroutine)
        self._tasks.add(task)
        task.add_done_callback(self._task_finished)

    def _task_finished(self, task: asyncio.Task[None]) -> None:
        self._tasks.discard(task)
        if not task.cancelled() and (error := task.exception()) is not None:
            _logger.error("Completion routing failed", exc_info=error)

    async def recover(self) -> None:
        from omnigent.db.db_models import workspace_scope

        with closing(self._connect()) as db:
            rows = db.execute(
                "SELECT completion_id,user_id FROM completion_notices WHERE state IN "
                "('settling','awaiting_ack','claimed','pending_fallback') AND completed_at_ms>=?",
                (int(time.time() * 1000) - 300_000,),
            ).fetchall()
        for row in rows:
            workspace = 0
            if self.owner_lookup is not None:
                try:
                    workspace, _, _ = json.loads(row["user_id"])
                except (ValueError, TypeError):
                    continue
            with workspace_scope(workspace):
                self._schedule(row["completion_id"])

    async def _route_after_settle(self, completion_id: str) -> None:
        with closing(self._connect()) as db:
            notice = self._notice(db, completion_id)
        if notice is None:
            return
        await asyncio.sleep(
            max(0, notice.completed_at_ms / 1000 + self.settle_seconds - time.time())
        )
        if not await asyncio.to_thread(self._deliverable, notice.user_id, notice.session_id):
            return
        with closing(self._connect()) as db, db:
            row = db.execute(
                "SELECT state FROM completion_notices WHERE completion_id=?", (completion_id,)
            ).fetchone()
            if row is None or row["state"] not in {
                "settling",
                "claimed",
                "pending_fallback",
                "awaiting_ack",
            }:
                return
            db.execute(
                "UPDATE completion_notices SET state='awaiting_ack' "
                "WHERE completion_id=? AND state='settling'",
                (completion_id,),
            )
        if self._event_sender is not None:
            self._event_sender(notice.user_id, notice.payload())
        await asyncio.sleep(2 * self.acknowledgement_seconds)
        await self._push_fallback(completion_id)

    def _notice(self, db: sqlite3.Connection, completion_id: str) -> CompletionNotice | None:
        row = db.execute(
            "SELECT completion_id,user_id,session_id,response_id,completed_at_ms "
            "FROM completion_notices WHERE completion_id=?",
            (completion_id,),
        ).fetchone()
        return CompletionNotice(**dict(row)) if row else None

    def display(self, user_id: str, completion_id: str) -> dict[str, Any] | None:
        with closing(self._connect()) as db:
            row = db.execute(
                "SELECT n.session_id FROM completion_notices n JOIN completion_devices e "
                "ON e.user_id=n.user_id AND e.device_id=n.acknowledged_by "
                "WHERE n.completion_id=? AND n.user_id=? AND n.state IN ('sending','pushed') "
                "AND json_extract(e.enrollment,'$.mode')!='off' "
                "AND json_extract(e.enrollment,'$.push.endpoint') IS NOT NULL",
                (completion_id, user_id),
            ).fetchone()
        if row is not None and self._authorized(user_id, row["session_id"]):
            return dict(row)
        return None

    def acknowledge(self, user_id: str, completion_id: str, ack: CompletionAck) -> bool:
        with closing(self._connect()) as db, db:
            return bool(
                db.execute(
                    "UPDATE completion_notices SET state=?,lease_token=NULL, "
                    "lease_expires_at_ms=NULL "
                    "WHERE user_id=? AND completion_id=? AND state='claimed' "
                    "AND acknowledged_by=? "
                    "AND lease_token=? AND lease_expires_at_ms>? AND EXISTS "
                    "(SELECT 1 FROM completion_devices WHERE user_id=? AND device_id=?)",
                    (
                        "pending_fallback" if ack.outcome == "unable" else "acknowledged",
                        user_id,
                        completion_id,
                        ack.device_id,
                        ack.lease_token,
                        int(time.time() * 1000),
                        user_id,
                        ack.device_id,
                    ),
                ).rowcount
            )

    async def _push_fallback(self, completion_id: str) -> None:
        while True:
            device: sqlite3.Row | None = None
            with closing(self._connect()) as db, db:
                db.execute("BEGIN IMMEDIATE")
                row = db.execute(
                    "SELECT * FROM completion_notices WHERE completion_id=?", (completion_id,)
                ).fetchone()
                if row is None or row["state"] not in {
                    "awaiting_ack",
                    "claimed",
                    "pending_fallback",
                }:
                    return
                remaining = (
                    ((row["lease_expires_at_ms"] or 0) / 1000 - time.time())
                    if row["state"] == "claimed"
                    else 0
                )
                if remaining <= 0:
                    device = db.execute(
                        "SELECT device_id,enrollment FROM completion_devices WHERE user_id=? "
                        "AND json_extract(enrollment,'$.push.endpoint') IS NOT NULL "
                        "AND json_extract(enrollment,'$.mode')!='off' "
                        "ORDER BY (json_extract(enrollment,'$.platform') IN ('ios','android')) "
                        "DESC, "
                        "updated_at_ms DESC LIMIT 1",
                        (row["user_id"],),
                    ).fetchone()
                    if device is None or not self.push_enabled:
                        db.execute(
                            "UPDATE completion_notices SET state='finished' WHERE completion_id=?",
                            (completion_id,),
                        )
                        return
                    db.execute(
                        "UPDATE completion_notices SET state='sending',acknowledged_by=? "
                        "WHERE completion_id=?",
                        (device["device_id"], completion_id),
                    )
            if remaining > 0:
                await asyncio.sleep(remaining)
                continue
            assert device is not None
            if not await asyncio.to_thread(self._deliverable, row["user_id"], row["session_id"]):
                return
            with closing(self._connect()) as db:
                active = db.execute(
                    "SELECT 1 FROM completion_notices n JOIN completion_devices d "
                    "ON d.user_id=n.user_id AND d.device_id=n.acknowledged_by "
                    "WHERE n.completion_id=? AND n.state='sending' AND d.enrollment=?",
                    (completion_id, device["enrollment"]),
                ).fetchone()
            if active is None:
                return
            subscription = DeviceEnrollment.model_validate_json(device["enrollment"]).push
            assert subscription is not None
            status = await asyncio.to_thread(self._send_push, subscription, completion_id)
            with closing(self._connect()) as db, db:
                if status in {404, 410}:
                    db.execute(
                        "DELETE FROM completion_devices WHERE user_id=? AND device_id=? "
                        "AND enrollment=?",
                        (row["user_id"], device["device_id"], device["enrollment"]),
                    )
                    changed = db.execute(
                        "UPDATE completion_notices SET state='pending_fallback' "
                        "WHERE completion_id=? AND state='sending'",
                        (completion_id,),
                    ).rowcount
                    if changed:
                        continue
                    return
                if status is not None and 200 <= status < 300:
                    db.execute(
                        "UPDATE completion_notices SET state='pushed' "
                        "WHERE completion_id=? AND state='sending'",
                        (completion_id,),
                    )
                    return
                db.execute(
                    "UPDATE completion_notices SET state='finished' "
                    "WHERE completion_id=? AND state='sending'",
                    (completion_id,),
                )
            _logger.warning("Completion Web Push failed (status %s)", status)
            return

    def _send_push(self, subscription: PushSubscription, completion_id: str) -> int | None:
        if self._push_sender is not None:
            response = self._push_sender(subscription, completion_id)
            return getattr(response, "status_code", 201)
        return send_web_push(
            subscription, completion_id, self.vapid_private_key, self.vapid_subject
        )

    async def close(self) -> None:
        tasks = tuple(self._tasks)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


def send_web_push(
    subscription: PushSubscription, completion_id: str, private_key: str | None, subject: str
) -> int | None:
    import requests

    webpush = import_module("pywebpush")

    class NoRedirectSession(requests.Session):
        def send(self, request: requests.PreparedRequest, **kwargs: Any) -> requests.Response:
            kwargs["allow_redirects"] = False
            return super().send(request, **kwargs)

    try:
        with NoRedirectSession() as session:
            response = webpush.webpush(
                subscription_info=subscription.model_dump(mode="json"),
                data=json.dumps({"completion_id": completion_id}),
                vapid_private_key=private_key,
                vapid_claims={"sub": subject},
                requests_session=session,
                timeout=10,
                ttl=300,
            )
            return response.status_code
    except webpush.WebPushException as exc:
        return getattr(exc.response, "status_code", None)
    except (requests.RequestException, ValueError):
        return None


def bind_completion_service(store: Any, service: CompletionNotificationService) -> None:
    _services[store] = service


def completion_service(store: Any) -> CompletionNotificationService | None:
    return _services.get(store) if store is not None else None


def observe_completion_status(
    store: Any, session_id: str, previous: str | None, status: str, response_id: str | None
) -> None:
    service = completion_service(store)
    if service is None or service.owner_lookup is None or previous == status:
        return
    resumed = status in {"running", "waiting"}
    if not resumed and not (previous == "running" and status in {"idle", "failed"}):
        return
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return

    async def observe() -> None:
        async with service._transition_lock:
            owner = await asyncio.to_thread(service.owner_lookup, session_id)
            if owner is None:
                return
            if resumed:
                await asyncio.to_thread(service.cancel_session, owner, session_id)
            else:
                service.record_completion(
                    owner, session_id, response_id or secrets.token_urlsafe(16)
                )

    service._start_task(observe())


def configure_completion_service(
    store: Any,
    permission_store: Any,
    account_store: Any,
    *,
    authenticated: bool,
    host_sharded: bool,
) -> CompletionNotificationService | None:
    import os

    from sqlalchemy.engine import make_url

    from omnigent.db.db_models import current_workspace_id
    from omnigent.server.auth import RESERVED_USER_LOCAL, local_single_user_enabled
    from omnigent.server.routes._auth_helpers import get_session_owner_id
    from omnigent.server.routes.sessions import (
        _ancestor_session_ids,
        _discovery_key,
        _session_status_from_cache,
        pending_elicitations,
        user_session_stream,
    )

    private_key = os.environ.get("TRIUNE_VAPID_PRIVATE_KEY")
    public_key = os.environ.get("TRIUNE_VAPID_PUBLIC_KEY")
    if (
        host_sharded
        or (authenticated and permission_store is None)
        or not private_key
        or not public_key
    ):
        return None
    if util.find_spec("pywebpush") is None:
        _logger.warning("Completion Web Push requires the web-push extra")
        return None
    storage = make_url(store.storage_location)
    override = os.environ.get("TRIUNE_COMPLETION_NOTIFY_DB")
    if override:
        path = Path(override)
    elif storage.get_backend_name() == "sqlite" and storage.database not in {None, "", ":memory:"}:
        chat_path = Path(storage.database)
        path = chat_path.with_name(f"{chat_path.stem}-completion-notifications.sqlite3")
    else:
        return None

    def owner_lookup(session_id: str) -> str | None:
        conversation = store.get_conversation(session_id)
        if conversation is None or conversation.archived:
            return None
        if permission_store is None:
            return account_key(None)
        ancestors = (
            _ancestor_session_ids(store, session_id) if conversation.parent_conversation_id else []
        )
        owner = get_session_owner_id(ancestors[-1] if ancestors else session_id, permission_store)
        if owner is None:
            return account_key(RESERVED_USER_LOCAL) if local_single_user_enabled() else None
        generation = None
        if account_store is not None and owner != RESERVED_USER_LOCAL:
            account = account_store.get_user(owner)
            if account is None:
                return None
            generation = account.account_generation
        return json.dumps([current_workspace_id(), owner, generation])

    def is_settled(session_id: str) -> bool:
        conversation = store.get_conversation(session_id)
        return (
            conversation is not None
            and _session_status_from_cache(session_id, conversation.live_status) != "running"
            and not conversation.pending_elicitation_count
            and not pending_elicitations.counts_for([session_id])[session_id]
        )

    def publish(key: str, event: dict[str, Any]) -> None:
        _, user_id, _ = json.loads(key)
        user_session_stream.publish(_discovery_key(user_id), {**event, "account_key": key})

    service = CompletionNotificationService(
        path,
        vapid_private_key=private_key,
        vapid_public_key=public_key,
        vapid_subject=os.environ.get("TRIUNE_VAPID_SUBJECT", "mailto:admin@localhost"),
        owner_lookup=owner_lookup,
        is_settled=is_settled,
        event_sender=publish,
    )
    bind_completion_service(store, service)
    return service
