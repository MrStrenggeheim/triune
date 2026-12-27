"""Server-owned coordination for runner session initialization."""

from __future__ import annotations

import asyncio
import json
import logging
import time
from contextlib import nullcontext
from contextvars import ContextVar
from typing import TYPE_CHECKING, ClassVar
from uuid import NAMESPACE_URL, uuid4, uuid5
from weakref import WeakValueDictionary

import httpx

from omnigent.debug_logging import debug_event, runner_log_scope
from omnigent.entities import Conversation, MessageData
from omnigent.errors import (
    SESSION_AGENT_MISSING_MESSAGE,
    ErrorCategory,
    ErrorCode,
    ErrorImpact,
    OmnigentError,
)
from omnigent.runner.session_init_protocol import build_runner_session_init_payload
from omnigent.update_check import _read_build_info

if TYPE_CHECKING:
    from omnigent.runner.transports.ws_tunnel.registry import TunnelRegistry
    from omnigent.runtime.agent_cache import AgentCache
    from omnigent.stores.agent_store import AgentStore
    from omnigent.stores.conversation_store import ConversationStore
    from omnigent.stores.file_store import FileStore


def runner_inference_verified(conversation: Conversation, response: httpx.Response) -> bool:
    """Configured sessions require a runner that accepted their saved routing."""
    if conversation.inference_snapshot is None:
        return True
    if response.status_code >= 400:
        return False
    try:
        payload = response.json()
    except ValueError:
        return False
    return isinstance(payload, dict) and payload.get("inference_config_verified") is True


_BODY_SNIPPET_MAX = 500

# Rejections that mean the runner or session is transiently gone, not a server bug.
TRANSIENT_REJECTION_STATUSES = frozenset({404, 410, 503})


def runner_response_error_body(response: httpx.Response) -> str:
    """Return a bounded error snippet from a non-2xx runner response.

    Prefers the ``error``, ``detail``, or ``message`` field when the body is
    JSON, otherwise falls back to the raw text.
    """
    try:
        payload = response.json()
        if isinstance(payload, dict):
            for key in ("error", "detail", "message"):
                val = payload.get(key)
                if isinstance(val, str) and val:
                    return val[:_BODY_SNIPPET_MAX]
    except ValueError:
        pass
    return response.text[:_BODY_SNIPPET_MAX]


def is_session_agent_removed(response: httpx.Response) -> bool:
    """
    Whether *response* is the initializer skipping a session whose agent was removed.

    The runner could only reject that session, and it says so itself on the
    session's next message, so callers treat this as expected, not a failure.

    :param response: A response from :meth:`RunnerSessionInitializer.initialize`.
    :returns: ``True`` for the removed-agent response.
    """
    if response.status_code != 410:
        return False
    try:
        payload = response.json()
    except ValueError:
        return False
    return isinstance(payload, dict) and payload.get("error") == ErrorCode.SESSION_AGENT_MISSING


_logger = logging.getLogger(__name__)

# Scoped to the retry task and its init calls, never to unrelated descendants.
retry_checkpoint: ContextVar[tuple[str, str | None] | None] = ContextVar(
    "retry_checkpoint", default=None
)


def _interruption_id(
    store: ConversationStore | None, session_id: str, through_position: int | None = None
) -> str:
    """Keep the original input's identity across new tunnels and framework echoes."""
    anchor = "initial"
    if store is not None:
        after = None
        while True:
            page = store.list_items(
                session_id,
                type="message",
                order="desc",
                after=after,
                through_position=through_position,
            )
            for item in page.data:
                data = item.data
                if (
                    isinstance(data, MessageData)
                    and data.role == "user"
                    and not data.is_meta
                    and (data.communication is None or data.communication.kind != "system")
                ):
                    anchor = item.id
                    break
            else:
                if page.has_more:
                    if not page.data or page.data[-1].id == after:
                        raise ValueError("Recovery history did not advance")
                    after = page.data[-1].id
                    continue
            break
    return uuid5(NAMESPACE_URL, f"triune:recovery:{session_id}:{anchor}").hex


def _answered_followup(store: ConversationStore, session_id: str, position: int) -> bool:
    """Find a completed manual exchange after a blocked restart, even under newer work."""
    answered: set[str] = set()
    after = None
    while True:
        page = store.list_items(
            session_id, type="message", after_position=position, order="desc", after=after
        )
        for message in page.data:
            data = message.data
            if (
                message.status != "completed"
                or not message.response_id
                or not isinstance(data, MessageData)
                or data.is_meta
                or data.communication is not None
            ):
                continue
            if data.role == "user" and data.user_authored and message.response_id in answered:
                return True
            if (
                data.role == "assistant"
                and data.content
                and not data.interrupted
                and not data.native_aside_partial
                and data.phase != "commentary"
            ):
                answered.add(message.response_id)
        if not page.has_more or not page.data or page.data[-1].id == after:
            return False
        after = page.data[-1].id


def _recovery_outcome(response: httpx.Response, recovery_id: str) -> str:
    try:
        body = response.json()
    except ValueError:
        return "unknown"
    if isinstance(body, dict) and body.get("recovery_id") == recovery_id:
        outcome = body.get("recovery_turn")
        error = body.get("error")
        if (
            response.is_error
            and outcome == "none"
            and isinstance(error, dict)
            and error.get("undelivered") is True
        ):
            return "refused"
        if not response.is_success:
            return "unknown"
        if outcome == "continuation" and body.get("recovery_handoff") is True:
            return "continuation"
        if outcome in ("scheduled", "superseded", "none"):
            return str(outcome)
    return "unknown"


class RunnerSessionInitializer:
    """Share initialization readiness within one runner tunnel generation."""

    # Background queue sweeps receive the server's store, without its app state.
    _by_store: ClassVar[WeakValueDictionary[ConversationStore, RunnerSessionInitializer]] = (
        WeakValueDictionary()
    )

    @classmethod
    def for_store(cls, store: ConversationStore) -> RunnerSessionInitializer | None:
        """Find the server's readiness checks without extending its lifetime."""
        return cls._by_store.get(store)

    def __init__(
        self,
        registry: TunnelRegistry,
        *,
        server_version: str,
        conversation_store: ConversationStore | None = None,
        file_store: FileStore | None = None,
        agent_store: AgentStore | None = None,
        agent_cache: AgentCache | None = None,
    ) -> None:
        self._registry = registry
        self._server_version = server_version
        build_info = _read_build_info()
        self._diagnostic_context = {
            "server_version": server_version,
            "server_commit_sha": build_info[1] if build_info and build_info[1] else "unknown",
        }
        self._conversation_store = conversation_store
        if conversation_store is not None:
            self._by_store[conversation_store] = self
        self._file_store = file_store
        self._agent_store = agent_store
        self._agent_cache = agent_cache
        self._tasks: dict[
            tuple[str, int, str, str, str | None, bool],
            asyncio.Task[httpx.Response],
        ] = {}
        self._recovery_ids: dict[tuple[str, int, str, str, str | None, bool], str] = {}
        self._local_claims: set[str] = set()
        self._refused: dict[str, tuple[str, int, str | None]] = {}

    def refused_continuation(
        self, conversation: Conversation, client: httpx.AsyncClient, checkpoint: str | None
    ) -> bool:
        runner = conversation.runner_id
        return runner is not None and self._refused.get(conversation.id) == (
            runner,
            self.generation_for(runner, client),
            checkpoint,
        )

    async def reconcile_continuation(
        self,
        conversation: Conversation,
        client: httpx.AsyncClient | None,
        checkpoint: str,
    ) -> str:
        """Read the original claim and ask only for evidence, never for execution."""
        from omnigent.db.db_models import SqlSessionCommandReceipt, current_workspace_id
        from omnigent.server.session_command_receipts import SessionCommandReceipts, _input_key

        store = self._conversation_store
        if store is None:
            return "unknown"
        item = await asyncio.to_thread(store.get_item, conversation.id, checkpoint)
        if item is None or item.position is None:
            return "unknown"
        identity = await asyncio.to_thread(_interruption_id, store, conversation.id, item.position)
        receipts = SessionCommandReceipts(store.storage_location)
        key = (current_workspace_id(), conversation.id, _input_key("recovery:" + identity))

        def receipt(evidence: str | None = None) -> str:
            with receipts.session("reconcile_continuation") as db:
                row = db.get(SqlSessionCommandReceipt, key, with_for_update=True)
                if row is None:
                    return "unclaimed" if evidence is None else "unknown"
                saved = json.loads(row.acknowledgement) if row.acknowledgement else {}
                if saved and saved.get("checkpoint") != checkpoint:
                    return "unknown"
                if saved.get("recovery_turn") in ("continuation", "superseded"):
                    return str(saved["recovery_turn"])
                if evidence in ("continuation", "superseded"):
                    row.acknowledgement = json.dumps(
                        {"checkpoint": checkpoint, "recovery_turn": evidence}
                    )
                    return evidence
                return "pending"

        existing = await asyncio.to_thread(receipt)
        if existing == "unclaimed":
            # A completed follow-up supersedes a blocked restart, never a runner claim.
            if await asyncio.to_thread(_answered_followup, store, conversation.id, item.position):
                return "superseded"
            return "unknown"
        if existing != "pending":
            return existing
        runner = conversation.runner_id
        if client is None or runner is None:
            return "unknown"
        generation = self.generation_for(runner, client)
        try:
            response = await client.get(
                f"/v1/sessions/{conversation.id}/recovery/{identity}",
                timeout=5,
                extensions={"runner_tunnel_generation": generation},
            )
            self.require_generation(runner, client, generation)
        except (httpx.HTTPError, ConnectionError):
            return "unknown"
        outcome = _recovery_outcome(response, identity)
        if outcome in ("continuation", "superseded"):
            return await asyncio.to_thread(receipt, outcome)
        return "scheduled" if outcome == "scheduled" else "unknown"

    def recovery_outcome(self, conversation: Conversation, client: httpx.AsyncClient) -> str:
        """Only report a matching explicit receipt on the current tunnel."""
        runner, agent = conversation.runner_id, conversation.agent_id
        if runner is None or agent is None:
            return "unknown"
        key = (
            runner,
            self.generation_for(runner, client),
            conversation.id,
            agent,
            conversation.sub_agent_name,
            True,
        )
        task = self._tasks.get(key)
        if task is None or not task.done() or task.cancelled() or task.exception():
            return "unknown"
        return _recovery_outcome(task.result(), self._recovery_ids[key])

    def log_decision(
        self,
        conversation: Conversation,
        *,
        generation: int,
        trigger: str,
        decision: str,
        **attributes: object,
    ) -> None:
        """Record why runtime initialization starts, waits, reuses, or defers."""
        _logger.info(
            "Runner session initialization decision: %s",
            decision,
            extra=debug_event(
                "runner_session_init_decision",
                session_id=conversation.id,
                runner_id=conversation.runner_id,
                turn_id=None,
                user_id=None,
                runner_generation=generation,
                init_trigger=trigger,
                decision=decision,
                has_agent=conversation.agent_id is not None,
                archived=conversation.archived,
                **self._diagnostic_context,
                **attributes,
            ),
        )

    def generation_for(self, runner_id: str | None, runner_client: httpx.AsyncClient) -> int:
        """Identify the current tunnel, or the client for embedded transports."""
        connection = self._registry.get(runner_id) if runner_id is not None else None
        return connection.generation if connection is not None else id(runner_client)

    def require_generation(
        self, runner_id: str | None, runner_client: httpx.AsyncClient, generation: int
    ) -> None:
        """Prevent delayed recovery work from following a replacement tunnel."""
        if self.generation_for(runner_id, runner_client) != generation:
            raise ConnectionError("runner tunnel changed during session recovery")

    def is_initialized(self, conversation: Conversation, runner_client: httpx.AsyncClient) -> bool:
        """Whether initialization accepted this session on its current tunnel."""
        runner_id, agent_id = conversation.runner_id, conversation.agent_id
        if runner_id is None or agent_id is None:
            return False
        session_key = (
            runner_id,
            self.generation_for(runner_id, runner_client),
            conversation.id,
            agent_id,
            conversation.sub_agent_name,
        )
        for recovery in (False, True):
            task = self._tasks.get((*session_key, recovery))
            if task is None or not task.done() or task.cancelled() or task.exception() is not None:
                continue
            response = task.result()
            if 200 <= response.status_code < 300 and runner_inference_verified(
                conversation, response
            ):
                return True
        return False

    async def initialize(
        self,
        conversation: Conversation,
        runner_client: httpx.AsyncClient,
        *,
        timeout: float,
        suppress_recovery_turn: bool = False,
        resume_interrupted_turn: bool = False,
        generation: int | None = None,
        store_slots: asyncio.Semaphore | None = None,
        trigger: str = "unspecified",
    ) -> httpx.Response:
        """Initialize once for the current connection and persisted snapshot."""
        runner_id = conversation.runner_id
        agent_id = conversation.agent_id
        if runner_id is None or agent_id is None:
            raise ValueError("runner session initialization requires runner_id and agent_id")
        if generation is None:
            generation = self.generation_for(runner_id, runner_client)
        self.require_generation(runner_id, runner_client, generation)
        # A readiness handshake must never dispatch a turn inferred from history.
        resume_interrupted_turn = (
            resume_interrupted_turn
            and not suppress_recovery_turn
            and not conversation.pending_elicitation_count
            and conversation.live_status != "waiting"
        )
        recovery_id = None
        if resume_interrupted_turn:
            async with store_slots or nullcontext():
                recovery_id = await asyncio.to_thread(
                    _interruption_id, self._conversation_store, conversation.id
                )
            self.require_generation(runner_id, runner_client, generation)
        connection = self._registry.get(runner_id)
        if (
            connection is not None
            and self._agent_store is not None
            and self._agent_cache is not None
        ):
            from omnigent.server.mcp_compatibility import require_session_registry_mcp_support

            async with store_slots or nullcontext():
                await asyncio.to_thread(
                    require_session_registry_mcp_support,
                    conversation,
                    connection.hello.capabilities,
                    component="runner",
                    agent_store=self._agent_store,
                    agent_cache=self._agent_cache,
                )
            self.require_generation(runner_id, runner_client, generation)
        key = (
            runner_id,
            generation,
            conversation.id,
            agent_id,
            conversation.sub_agent_name,
            resume_interrupted_turn,
        )
        task = self._tasks.get(key)
        if task is None and self._agent_store is not None:
            async with store_slots or nullcontext():
                agent = await asyncio.to_thread(self._agent_store.get, agent_id)
            if agent is None:
                self.log_decision(
                    conversation,
                    generation=generation,
                    trigger=trigger,
                    decision="skip",
                    reason="agent_removed",
                    agent_id=agent_id,
                )
                # The user removed the agent (`omnigent agent remove`). The runner
                # could only reject this init; the session reports the removal on
                # its next message, so this is expected and not worth a failure.
                return httpx.Response(
                    410,
                    json={
                        "error": ErrorCode.SESSION_AGENT_MISSING,
                        "detail": SESSION_AGENT_MISSING_MESSAGE,
                    },
                    request=httpx.Request("POST", "/v1/sessions"),
                )
            # Another caller may have started this initialization during the lookup.
            task = self._tasks.get(key)
        if task is not None and recovery_id and self._recovery_ids.get(key) != recovery_id:
            if not task.done():
                raise ConnectionError("Previous recovery still in progress")
            task = None
        decision = "reuse_completed" if task is not None and task.done() else "join_in_flight"
        if task is None:
            decision = "start"
            init_attempt_id = uuid4().hex
            if recovery_id:
                self._recovery_ids[key] = recovery_id

            async def post(identity: str | None) -> httpx.Response:
                self.require_generation(runner_id, runner_client, generation)
                return await self._post_initialize(
                    runner_client,
                    session_id=conversation.id,
                    runner_id=runner_id,
                    payload=build_runner_session_init_payload(
                        conversation,
                        server_version=self._server_version,
                        suppress_recovery_turn=identity is None,
                        resume_interrupted_turn=identity is not None,
                        recovery_id=identity,
                    ),
                    timeout=timeout,
                    resume_interrupted_turn=identity is not None,
                    suppress_recovery_turn=identity is None,
                    recovery_id=identity,
                    generation=generation,
                    trigger=trigger,
                    init_attempt_id=init_attempt_id,
                )

            async def post_session_init() -> httpx.Response:
                if self._conversation_store is not None and self._file_store is not None:
                    from omnigent.server.routes._sessions.helpers import (
                        _filesystem_attachment_in_history,
                        require_filesystem_attachment_runtime,
                    )

                    async with store_slots or nullcontext():
                        attachment = await asyncio.to_thread(
                            _filesystem_attachment_in_history,
                            conversation.id,
                            self._conversation_store,
                            self._file_store,
                        )
                    if attachment is not None:
                        require_filesystem_attachment_runtime(
                            host_id=None,
                            runner_id=runner_id,
                            host_registry=None,
                            tunnel_registry=self._registry,
                        )
                if recovery_id is None:
                    return await post(None)
                checkpoint = retry_checkpoint.get()
                tail = checkpoint[1] if checkpoint and checkpoint[0] == conversation.id else None
                self._refused.pop(conversation.id, None)

                def refused(result: httpx.Response) -> bool:
                    if _recovery_outcome(result, recovery_id) != "refused":
                        return False
                    self._refused[conversation.id] = (runner_id, generation, tail)
                    return True

                store = self._conversation_store
                if store is None:
                    if recovery_id in self._local_claims:
                        return await post(None)
                    self._local_claims.add(recovery_id)
                    result = await post(recovery_id)
                    if refused(result):
                        self._local_claims.discard(recovery_id)
                    return result
                from omnigent.server.schemas import SessionEventInput
                from omnigent.server.session_command_receipts import SessionCommandReceipts

                response: httpx.Response | None = None

                async def dispatch() -> dict[str, str | bool | None]:
                    nonlocal response
                    if checkpoint and checkpoint[0] == conversation.id:
                        current = await asyncio.to_thread(store.item_checkpoint, conversation.id)
                        if current["last_item_id"] != checkpoint[1]:
                            response = await post(None)
                            return {"denied": True}
                    response = await post(recovery_id)
                    if refused(response):
                        return {"denied": True}
                    return {
                        "recovery_turn": _recovery_outcome(response, recovery_id),
                        "checkpoint": tail,
                    }

                try:
                    await SessionCommandReceipts(store.storage_location).execute(
                        conversation.id,
                        None,
                        "recovery:" + recovery_id,
                        SessionEventInput(
                            type="retry_session", data={"resume_interrupted_turn": True}
                        ),
                        dispatch,
                        runner_input=True,
                    )
                except OmnigentError as exc:
                    if exc.code != ErrorCode.COMMAND_OUTCOME_UNKNOWN or response is not None:
                        raise
                    _logger.warning("Unconfirmed continuation for session %s", conversation.id)
                # Another generation may have accepted the turn. Only attach here.
                return response if response is not None else await post(None)

            async def initialize_and_reconcile() -> httpx.Response:
                response = await post_session_init()
                self.require_generation(runner_id, runner_client, generation)
                if (
                    self._conversation_store is not None
                    and response.is_success
                    and runner_inference_verified(conversation, response)
                ):
                    from omnigent.server import message_delivery

                    async def connected() -> httpx.AsyncClient | None:
                        if self.generation_for(runner_id, runner_client) == generation:
                            return runner_client
                        return None

                    # Settle lost inputs once, before releasing callers waiting to send.
                    await message_delivery.reconcile(
                        self._conversation_store,
                        conversation.id,
                        connected,
                        generation=generation,
                        runner_id=runner_id,
                    )
                return response

            task = asyncio.create_task(
                initialize_and_reconcile(),
                name=f"runner-session-init-{init_attempt_id}",
            )
            self._tasks[key] = task

            def _drop_failed(done: asyncio.Task[httpx.Response]) -> None:
                failed = done.cancelled() or done.exception() is not None
                if self._tasks.get(key) is not done:
                    return
                if failed:
                    self._tasks.pop(key, None)
                    return
                response = done.result()
                if response.status_code >= 400:
                    self._tasks.pop(key, None)

            task.add_done_callback(_drop_failed)
        self.log_decision(
            conversation,
            generation=generation,
            trigger=trigger,
            decision=decision,
            init_attempt_id=task.get_name().removeprefix("runner-session-init-"),
        )
        try:
            response = await asyncio.shield(task)
        except asyncio.CancelledError:
            current = asyncio.current_task()
            if task.cancelled() and current is not None and not current.cancelling():
                # Retiring a shared attempt must not cancel its independent callers.
                raise ConnectionError("runner session initialization was cancelled") from None
            raise
        except Exception:
            if self._tasks.get(key) is task:
                self._tasks.pop(key, None)
            raise
        self.require_generation(runner_id, runner_client, generation)
        if not runner_inference_verified(conversation, response):
            response = httpx.Response(
                409,
                json={"error": "The runner did not accept this session's inference configuration"},
                request=httpx.Request("POST", "/v1/sessions"),
            )
        if response.status_code >= 400 and self._tasks.get(key) is task:
            self._tasks.pop(key, None)
        return response

    def invalidate_session(
        self, session_id: str, *, runner_id: str | None = None
    ) -> list[asyncio.Task[httpx.Response]]:
        """Retire session readiness, optionally only for its former runner binding."""
        cancelled = []
        for key in list(self._tasks.keys() | self._recovery_ids.keys()):
            if key[2] == session_id and (runner_id is None or key[0] == runner_id):
                task = self._tasks.pop(key, None)
                if task is not None and not task.done():
                    task.cancel()
                    cancelled.append(task)
                self._recovery_ids.pop(key, None)
        return cancelled

    async def _post_initialize(
        self,
        runner_client: httpx.AsyncClient,
        *,
        session_id: str,
        runner_id: str,
        payload: dict[str, object],
        timeout: float,
        resume_interrupted_turn: bool,
        suppress_recovery_turn: bool,
        recovery_id: str | None,
        generation: int,
        trigger: str,
        init_attempt_id: str,
    ) -> httpx.Response:
        with runner_log_scope(session_id, runner_id):
            started_at = time.monotonic()
            diagnostics = {
                **self._diagnostic_context,
                "runner_generation": generation,
                "init_trigger": trigger,
                "init_attempt_id": init_attempt_id,
            }
            # resume/suppress flags describe recovery behavior; init_trigger names the caller.
            _logger.info(
                "Initializing runner session",
                extra=debug_event(
                    "runner_session_init_started",
                    stage="session_init",
                    resume_interrupted_turn=resume_interrupted_turn,
                    suppress_recovery_turn=suppress_recovery_turn,
                    recovery_id=recovery_id,
                    **diagnostics,
                ),
            )
            try:
                response = await runner_client.post(
                    "/v1/sessions",
                    json=payload,
                    timeout=timeout,
                    extensions={"runner_tunnel_generation": generation},
                )
            except (httpx.TransportError, ConnectionError) as exc:
                # Tunnel dropped mid-request; both callers recover on the next
                # runner reconnect, so log without a traceback. The request
                # rides the runner's tunnel: this is the runner going away.
                _logger.warning(
                    "Runner session initialization lost tunnel (%s: %s)",
                    type(exc).__name__,
                    exc,
                    extra=debug_event(
                        "runner_session_init_failed",
                        stage="session_init",
                        exc_type=type(exc).__name__,
                        error_category=ErrorCategory.RUNNER.value,
                        error_impact=ErrorImpact.TRANSIENT.value,
                        duration_ms=round((time.monotonic() - started_at) * 1000),
                        **diagnostics,
                    ),
                )
                raise
            except Exception:
                _logger.exception(
                    "Runner session initialization failed",
                    extra=debug_event(
                        "runner_session_init_failed",
                        stage="session_init",
                        duration_ms=round((time.monotonic() - started_at) * 1000),
                        **diagnostics,
                    ),
                )
                raise
            if 200 <= response.status_code < 300:
                _logger.info(
                    "Runner session initialization finished",
                    extra=debug_event(
                        "runner_session_initialized",
                        stage="session_init",
                        status_code=response.status_code,
                        duration_ms=round((time.monotonic() - started_at) * 1000),
                        **diagnostics,
                    ),
                )
            else:
                body = runner_response_error_body(response)
                log = (
                    _logger.warning
                    if response.status_code in TRANSIENT_REJECTION_STATUSES
                    else _logger.error
                )
                log(
                    "Runner session initialization rejected with HTTP %d: %s",
                    response.status_code,
                    body,
                    # Keeps the failed event name: launch-success KPIs count it.
                    extra=debug_event(
                        "runner_session_init_failed",
                        stage="session_init",
                        failure_kind="rejected",
                        status_code=response.status_code,
                        response_body=body,
                        duration_ms=round((time.monotonic() - started_at) * 1000),
                        **diagnostics,
                    ),
                )
            return response

    def invalidate_runner(
        self, runner_id: str, *, generation: int | None = None
    ) -> list[asyncio.Task[httpx.Response]]:
        """Forget readiness and cancel work belonging to a retired connection."""
        for key in list(self._recovery_ids):
            if key[0] == runner_id and (generation is None or key[1] == generation):
                self._recovery_ids.pop(key)
        stale = [
            key
            for key in self._tasks
            if key[0] == runner_id and (generation is None or key[1] == generation)
        ]
        cancelled = []
        for key in stale:
            task = self._tasks.pop(key)
            if not task.done():
                task.cancel()
                cancelled.append(task)
        return cancelled
