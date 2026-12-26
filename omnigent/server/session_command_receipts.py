# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""At-most-once dispatch for explicitly identified browser commands."""

from __future__ import annotations

import asyncio
import hashlib
import json
from collections.abc import Awaitable, Callable
from typing import Any
from uuid import NAMESPACE_URL, uuid5

from sqlalchemy import delete, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from omnigent.db.db_models import SqlSessionCommandReceipt, current_workspace_id
from omnigent.db.utils import (
    get_or_create_engine,
    make_named_managed_session_maker,
    run_write_transaction,
)
from omnigent.errors import ErrorCode, OmnigentError
from omnigent.server.schemas import SessionEventInput
from omnigent.stores import ConversationStore


class DispatchRefused(OmnigentError):
    """The sender or receiver established that no work was accepted."""


def _input_key(input_id: str) -> str:
    # Browser keys must be printable, so they cannot occupy this namespace.
    return hashlib.sha256(b"input\0" + input_id.encode()).hexdigest()


def _fingerprint(actor: str | None, event: SessionEventInput) -> str:
    return hashlib.sha256(
        json.dumps(
            [actor, event.model_dump(mode="json")], sort_keys=True, separators=(",", ":")
        ).encode()
    ).hexdigest()


class SessionCommandReceipts:
    def __init__(self, location: str) -> None:
        self.session = make_named_managed_session_maker(
            get_or_create_engine(location),
            query_name_prefix="omnigent.session_command",
            immediate=True,
        )

    def confirm_input(self, session_id: str, input_id: str, item_id: str) -> None:
        """Settle a lost acknowledgement from identity-linked runner evidence."""
        with self.session("confirm_input") as db:
            db.execute(
                update(SqlSessionCommandReceipt)
                .where(
                    SqlSessionCommandReceipt.workspace_id == current_workspace_id(),
                    SqlSessionCommandReceipt.conversation_id == session_id,
                    SqlSessionCommandReceipt.operation_key == _input_key(input_id),
                    SqlSessionCommandReceipt.acknowledgement.is_(None),
                )
                .values(acknowledgement=json.dumps({"queued": True, "item_id": item_id}))
            )

    def release_input(self, session_id: str, input_id: str) -> None:
        """Allow an unanswered input to be sent again once it is known never to have left."""
        with self.session("release_input") as db:
            db.execute(
                delete(SqlSessionCommandReceipt).where(
                    SqlSessionCommandReceipt.workspace_id == current_workspace_id(),
                    SqlSessionCommandReceipt.conversation_id == session_id,
                    SqlSessionCommandReceipt.operation_key == _input_key(input_id),
                    SqlSessionCommandReceipt.acknowledgement.is_(None),
                )
            )

    @staticmethod
    def _accepted_input(
        db: Session, session_id: str, actor: str | None, event: SessionEventInput
    ) -> dict[str, Any] | None:
        from omnigent.server.routes._auth_helpers import attribution_user
        from omnigent.server.routes._sessions.helpers import _web_send_stable_id

        target = event.data.get("continuation_of")
        if isinstance(target, str):
            data = dict(event.data)
            del data["continuation_of"]
            data["stable_id"] = uuid5(NAMESPACE_URL, f"triune:continue:{session_id}:{target}").hex
            event = event.model_copy(update={"data": data})
        input_id = _web_send_stable_id(event)
        if input_id is None:
            return None
        row = db.get(
            SqlSessionCommandReceipt, (current_workspace_id(), session_id, _input_key(input_id))
        )
        if (
            row
            and row.acknowledgement
            and row.fingerprint == _fingerprint(attribution_user(actor), event)
        ):
            return json.loads(row.acknowledgement)
        return None

    async def execute(
        self,
        session_id: str,
        actor: str | None,
        key: str,
        event: SessionEventInput,
        dispatch: Callable[[], Awaitable[dict[str, Any]]],
        preflight: Callable[[], Awaitable[None]] | None = None,
        *,
        runner_input: bool = False,
        repeatable: bool = False,
    ) -> dict[str, Any]:
        """Run a command once and answer every repeat of it the same way.

        :param repeatable: The dispatch already protects itself against repeats, so an
            attempt that ended without an answer runs again instead of staying unknown.
        """
        if not key.isascii() or not 1 <= len(key) <= 256 or not key.isprintable():
            raise OmnigentError("Invalid command identity", code=ErrorCode.INVALID_INPUT)
        operation = _input_key(key) if runner_input else hashlib.sha256(key.encode()).hexdigest()
        identity = (current_workspace_id(), session_id, operation)
        fingerprint = _fingerprint(actor, event)

        def reserve(db: Session) -> dict[str, Any] | None:
            row = db.get(SqlSessionCommandReceipt, identity)
            if row is not None:
                if row.fingerprint != fingerprint:
                    raise OmnigentError(
                        "Command identity belongs to a different request.", code=ErrorCode.CONFLICT
                    )
                if row.acknowledgement is None:
                    if not runner_input and event.type == "message":
                        accepted = self._accepted_input(db, session_id, actor, event)
                        if accepted is not None:
                            return accepted
                    if repeatable:
                        return None
                    raise OmnigentError(
                        "Command unconfirmed. Check session state before retrying.",
                        code=ErrorCode.COMMAND_OUTCOME_UNKNOWN,
                    )
                return json.loads(row.acknowledgement)
            db.add(
                SqlSessionCommandReceipt(
                    workspace_id=identity[0],
                    conversation_id=session_id,
                    operation_key=operation,
                    fingerprint=fingerprint,
                )
            )
            return None

        def reserve_once() -> dict[str, Any] | None:
            try:
                return run_write_transaction(self.session, "reserve", reserve)
            except IntegrityError:
                # Another database connection may have claimed the initially absent row.
                return run_write_transaction(self.session, "recheck_claim", reserve)

        def finish(db: Session, ack: dict[str, Any] | None) -> None:
            row = db.get(SqlSessionCommandReceipt, identity)
            if row is None or row.fingerprint != fingerprint:
                raise RuntimeError("Command reservation changed")
            if ack is None:
                db.delete(row)
            else:
                row.acknowledgement = json.dumps(ack, separators=(",", ":"))

        async def release(reason: str) -> None:
            await asyncio.to_thread(
                run_write_transaction, self.session, reason, lambda db: finish(db, None)
            )

        prior = await asyncio.to_thread(reserve_once)
        if prior is not None:
            return prior
        if preflight is not None:
            try:
                await preflight()
            except BaseException:
                await release("release_preflight")
                raise
        try:
            ack = await dispatch()
        except OmnigentError as exc:
            # These refusals precede dispatch; keep the identity usable on readdress.
            if (
                repeatable
                or isinstance(exc, DispatchRefused)
                or (
                    not runner_input
                    and exc.code in {ErrorCode.HOST_OFFLINE, ErrorCode.WRONG_REPLICA}
                )
            ):
                await release("release_undelivered")
            elif exc.http_status >= 500 or runner_input:
                raise OmnigentError(
                    f"Command delivery unconfirmed for {key}. Check the session before retrying."
                    if runner_input
                    else f"Command delivery unconfirmed. {exc.message}",
                    code=ErrorCode.COMMAND_OUTCOME_UNKNOWN,
                ) from exc
            raise
        except Exception as exc:
            if repeatable:
                await release("release_undelivered")
                raise
            raise OmnigentError(
                "Command delivery unconfirmed. Check the session before retrying.",
                code=ErrorCode.COMMAND_OUTCOME_UNKNOWN,
            ) from exc
        await asyncio.to_thread(
            run_write_transaction,
            self.session,
            "acknowledge",
            lambda db: finish(db, None if ack.get("denied") else ack),
        )
        return ack


def require_failed_response(store: ConversationStore, session_id: str, response: str) -> None:
    """A stale error card cannot continue a later conversation turn."""
    errors = store.list_items(session_id, limit=1, order="desc", type="error").data
    latest = store.list_items(session_id, limit=1, order="desc", type="message").data
    error = errors[0] if errors else None
    if (
        error is None
        or error.response_id != response
        or getattr(error.data, "code", None)
        not in {"rate_limit_exceeded", "transient_upstream_error", "connection_error"}
        or (latest and (latest[0].position or 0) > (error.position or 0))
    ):
        raise OmnigentError(
            "Only the latest failed turn can be continued.", code=ErrorCode.CONFLICT
        )
