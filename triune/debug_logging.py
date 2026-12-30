"""Correlate process events and deliver redacted batches to an explicit sender.

A separate, opt-in local writer records only safe SSE event metadata.
Neither handler discovers credentials or opens a network connection.
"""

# Modified for Triune.

from __future__ import annotations

import atexit
import contextlib
import json
import logging
import os
import queue
import socket
import threading
import time
import traceback
import uuid
from collections import OrderedDict
from collections.abc import Callable, Iterator
from contextvars import ContextVar
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path

from triune.errors import ErrorPhase, TriuneError, classify_exception
from triune.process_logging import redact_log_text
from triune.runner.identity import RUNNER_ID_ENV_VAR
from triune.version import VERSION

CAPTURED_STACK_TRACE_FIELD = "captured_stack_trace"

# The host spawns a runner for one *primary* session and names the runner's log
# file after it. Subagent child sessions co-locate in the same runner process,
# so this is the primary session, not the only one — pass it explicitly at
# runner-level log callsites that have no per-request session id in scope.
PRIMARY_SESSION_ID_ENV_VAR = "TRIUNE_RUNNER_PRIMARY_SESSION_ID"

# Authenticated user id (email) attribution. The multi-tenant server sets a
# request-scoped ContextVar per request; the single-user runner/host set the
# env var once at startup (a process constant — an env var, not a ContextVar,
# because a ContextVar set at startup is invisible to run_in_executor threads).
USER_ID_ENV_VAR = "TRIUNE_USER_ID"
_user_id_var: ContextVar[str | None] = ContextVar("triune_debug_user_id", default=None)

# Session attribution for HTTP handlers and scoped lifecycle work on every
# process. Explicit record fields win; runner environment IDs are fallbacks.
_session_id_var: ContextVar[str | None] = ContextVar("triune_debug_session_id", default=None)

_runner_id_var: ContextVar[str | None] = ContextVar("triune_debug_runner_id", default=None)
_request_id_var: ContextVar[str | None] = ContextVar("triune_debug_request_id", default=None)


# Ambient lifecycle phase for the code currently executing. Set with
# ``phase_scope`` around each region (runner launch, harness setup/startup, turn)
# so any error logged inside inherits where it failed. Propagates into awaited
# coroutines and is copied into asyncio tasks at creation, so wrap the entry of a
# background task, not the scheduler. Unset outside a scoped region.
_phase_var: ContextVar[ErrorPhase | None] = ContextVar("triune_error_phase", default=None)

# Request-scoped bag of extra audit attributes a handler can attach so they ride
# the request's audit envelope end-event (e.g. POST /events' event type, a newly
# created session id) rather than emitting a separate row. Reset per request by
# the middleware; mutated in place so a handler running in a child context is
# still visible to the middleware. Unset outside a request.
_audit_attrs_var: ContextVar[dict[str, str] | None] = ContextVar(
    "triune_audit_attrs", default=None
)


# Batching / delivery defaults.
_BATCH_MAX_RECORDS = 100
_FLUSH_INTERVAL_S = 2.0
_QUEUE_MAX_RECORDS = 10_000
_MIN_DRAIN_BUDGET_S = 0.1
_IGNORED_LOGGER_PREFIXES = ("httpx", "httpcore")

_HOSTNAME = socket.gethostname()

_logger = logging.getLogger(__name__)

# Diagnostics are throttled per category so a persistently broken endpoint
# surfaces the reason without flooding the local logs on every flush.
_DIAG_THROTTLE_S = 60.0
_diag_last: dict[str, float] = {}
_diag_lock = threading.Lock()


def _diag(key: str, msg: str, *args: object) -> None:
    """Log a throttled sink diagnostic (at most once per category per minute).

    Called from the uploader thread, so these lines reach the local file log and
    stderr but are never re-ingested by the sink itself (``emit`` skips its own
    thread). The first occurrence of each ``key`` logs immediately.
    """
    now = time.time()
    with _diag_lock:
        if now - _diag_last.get(key, 0.0) < _DIAG_THROTTLE_S:
            return
        _diag_last[key] = now
    _logger.warning("debug-log sink: " + msg, *args)


def _is_ignored_logger(name: str) -> bool:
    """Return whether a logger's records are dropped by the sink as noise."""
    return name.startswith(_IGNORED_LOGGER_PREFIXES)


def runner_primary_session_id() -> str | None:
    """Return the runner's primary (spawn-time) session id, or ``None``.

    The host sets ``TRIUNE_RUNNER_PRIMARY_SESSION_ID`` when it spawns a runner
    for a session. It is the best-available attribution for runner-level log
    callsites that have no per-request session id in scope (tunnel lifecycle,
    startup, infra). Prefer an explicit per-request session id wherever one is
    available -- a subagent turn runs in the same runner process, so this
    primary id would otherwise mis-attribute it to the parent.
    """
    return os.environ.get(PRIMARY_SESSION_ID_ENV_VAR) or None


def set_current_user_id(user_id: str | None) -> None:
    """Bind the current request's authenticated user (server middleware / WS boundary)."""
    _user_id_var.set(user_id or None)


@contextlib.contextmanager
def current_user_id_scope(user_id: str | None) -> Iterator[None]:
    """Bind ``user_id`` for the duration of the block, restoring the prior value on exit."""
    token = _user_id_var.set(user_id or None)
    try:
        yield
    finally:
        _user_id_var.reset(token)


def current_user_id() -> str | None:
    """Best-available user attribution the sink stamps when a record has no explicit user_id.

    Request-scoped ContextVar first (multi-tenant server, per request), then the
    process-constant ``TRIUNE_USER_ID`` env (single-user runner/host). Both
    empty -> ``None``. On the runner/host this is the process **owner** (session/
    host owner), which in a shared session can differ from the per-turn initiator
    the server records -- inherent to a per-process attribution column.
    """
    return _user_id_var.get() or os.environ.get(USER_ID_ENV_VAR) or None


def set_current_request_id(request_id: str | None) -> None:
    """Bind the server HTTP request id; host-frame request ids are separate."""
    _request_id_var.set(request_id or None)


def set_current_runner_id(runner_id: str | None) -> None:
    """Bind a known runner without looking up a session on every log record."""
    _runner_id_var.set(runner_id or None)


@contextlib.contextmanager
def runner_log_scope(session_id: str | None, runner_id: str | None) -> Iterator[None]:
    """Attribute a launch, callback, or relay and restore the caller's context."""
    session_token = _session_id_var.set(session_id or None)
    runner_token = _runner_id_var.set(runner_id or None)
    try:
        yield
    finally:
        _runner_id_var.reset(runner_token)
        _session_id_var.reset(session_token)


def set_current_session_id(session_id: str | None) -> None:
    """Bind a known session in the current request or lifecycle task."""
    _session_id_var.set(session_id or None)


@contextlib.contextmanager
def current_session_id_scope(session_id: str | None) -> Iterator[None]:
    """Bind ``session_id`` for the duration of the block, restoring the prior value on exit."""
    token = _session_id_var.set(session_id or None)
    try:
        yield
    finally:
        _session_id_var.reset(token)


def current_session_id() -> str | None:
    """Return the session bound to the current request or lifecycle scope."""
    return _session_id_var.get() or None


@contextlib.contextmanager
def phase_scope(phase: ErrorPhase) -> Iterator[None]:
    """Mark *phase* as active for the block, restoring the prior value on exit.

    Wrap each lifecycle region (runner launch, harness setup/startup, turn) so an
    error logged inside is located even when it carries no error code. For a
    background task, wrap the task body, not the scheduler (the context is copied
    at task creation).
    """
    token = _phase_var.set(phase)
    try:
        yield
    finally:
        _phase_var.reset(token)


def current_phase() -> ErrorPhase | None:
    """The ambient lifecycle phase, or ``None`` outside any ``phase_scope``."""
    return _phase_var.get()


def reset_request_audit_attrs() -> None:
    """Start a fresh per-request audit-attribute bag (server middleware).

    Called at the top of the request so a handler can attach attributes that
    ride the request's audit envelope ``ok``/``error`` row instead of emitting
    a separate row (see :func:`add_audit_attrs`).
    """
    _audit_attrs_var.set({})


def add_audit_attrs(**attrs: object) -> None:
    """Merge attributes onto the current request's audit envelope end-event.

    A no-op outside a request (bag unset -> e.g. on the runner). Mutates the
    bag in place so the value is visible to the middleware even though it runs
    the downstream app in a child context. Values are coerced to ``str`` and
    ``None`` dropped so the attributes remain a string mapping.
    """
    bag = _audit_attrs_var.get()
    if bag is None:
        return
    for key, value in attrs.items():
        if value is not None:
            bag[str(key)] = str(value)


def current_request_audit_attrs() -> dict[str, str]:
    """Return a copy of the current request's accumulated audit attributes."""
    return dict(_audit_attrs_var.get() or {})


def mark_request_audit_suppressed() -> None:
    """Suppress this request's audit envelope end-event (high-frequency echoes).

    For endpoints hit per streamed chunk (``POST /events`` with a transient
    ``external_*_delta`` / usage type) whose per-call row is pure noise — the
    content is already on the SSE-event logger. Recorded in the shared attribute
    bag (a reserved key the middleware reads), so it survives the middleware's
    child-context boundary like any other bag entry.
    """
    bag = _audit_attrs_var.get()
    if bag is not None:
        bag["_suppress"] = "1"


def _clean(value: object) -> str | None:
    """Convert an optional deployment attribute to a nonempty string."""
    if value is None:
        return None
    text = str(value).strip()
    return text or None


def debug_event(
    event_name: str,
    *,
    session_id: str | None = None,
    turn_id: str | None = None,
    user_id: str | None = None,
    **attributes: object,
) -> dict[str, object]:
    """Build a logging ``extra=`` payload naming a semantic event.

    Use at lifecycle callsites so the row carries an ``event_name`` and a
    string-valued attributes map, and pass ``session_id`` (and ``turn_id`` once
    it is wired) explicitly so the row is correlated to its session, e.g.::

        _logger.info(
            "dispatching tool",
            extra=debug_event(
                "tool_call_dispatched", session_id=session_id, tool_call_id=tc.id, model=model
            ),
        )

    Explicit fields win over ambient lifecycle context. The sink enriches
    ordinary logs too: session/request/runner scopes on the server and host,
    primary-session and runner environment defaults on runner/harness rows.
    ``turn_id`` remains callsite-driven. ``user_id`` uses its existing request
    scope or process-owner environment fallback.
    """
    extra: dict[str, object] = {"event_name": event_name, "attributes": dict(attributes)}
    if session_id is not None:
        extra["session_id"] = session_id
    if turn_id is not None:
        extra["turn_id"] = turn_id
    if user_id is not None:
        extra["user_id"] = user_id
    return extra


def _stack_trace(record: logging.LogRecord) -> str | None:
    if record.exc_info:
        return "".join(traceback.format_exception(*record.exc_info))
    return record.exc_text or getattr(record, CAPTURED_STACK_TRACE_FIELD, None)


def _attributes(record: logging.LogRecord, source: str) -> dict[str, str]:
    raw = getattr(record, "attributes", None)
    attrs: dict[str, str] = {}
    if isinstance(raw, dict):
        # The target column is MAP<STRING,STRING>; coerce values, redact them,
        # and drop nulls. Event attributes share the same privacy boundary as
        # messages.
        attrs = {str(k): redact_log_text(str(v)) for k, v in raw.items() if v is not None}
    for key, value in (
        ("request_id", getattr(record, "request_id", None) or _request_id_var.get()),
        (
            "runner_id",
            getattr(record, "runner_id", None)
            or _runner_id_var.get()
            or (os.environ.get(RUNNER_ID_ENV_VAR) if source in {"runner", "harness"} else None),
        ),
    ):
        if value:
            attrs.setdefault(key, redact_log_text(str(value)))
    _stamp_error_dimensions(attrs, record)
    return attrs


def _stamp_error_dimensions(attrs: dict[str, str], record: logging.LogRecord) -> None:
    """Auto-attribute a logged exception the callsite did not classify itself.

    Any record carrying ``exc_info`` gains ``error_category`` / ``error_impact``
    derived from the exception (see :func:`triune.errors.classify_exception`),
    so every ``_logger.exception`` / ``exc_info=…`` site across the codebase is
    covered without per-site edits. Exception and explicit cause types make
    generic wrapper errors groupable without their messages. Explicit callsite
    values always win.
    """
    exc = record.exc_info[1] if isinstance(record.exc_info, tuple) else None
    if isinstance(exc, BaseException):
        attrs.setdefault("exception_type", type(exc).__name__)
        if exc.__cause__ is not None:
            attrs.setdefault("exception_cause_type", type(exc.__cause__).__name__)
    if isinstance(exc, BaseException) and not (
        "error_category" in attrs and "error_impact" in attrs
    ):
        category, impact = classify_exception(exc)
        attrs.setdefault("error_category", category.value)
        attrs.setdefault("error_impact", impact.value)
    # Locate only rows that are actually errors: an exception to place, or a row
    # already declaring itself an error via category/impact. Otherwise a benign
    # INFO/DEBUG line emitted inside a phase_scope (the whole turn loop is one)
    # would inherit a spurious error_phase from the ambient scope.
    is_error_row = exc is not None or "error_category" in attrs or "error_impact" in attrs
    if is_error_row and "error_phase" not in attrs:
        phase = _resolve_error_phase(exc)
        if phase is not None:
            attrs["error_phase"] = phase.value


def _resolve_error_phase(exc: BaseException | None) -> ErrorPhase | None:
    """Locate a logged error's lifecycle phase.

    Precedence: a coded ``TriuneError``'s own (concrete) phase, then the ambient
    ``phase_scope`` for the region that was executing (covers uncoded exceptions
    and non-exception error logs), then a coded error's UNKNOWN fallback. Returns
    ``None`` when there is nothing to attribute (no code, no active scope), so the
    column stays empty rather than guessing.
    """
    coded = exc.phase if isinstance(exc, TriuneError) else None
    if coded is not None and coded is not ErrorPhase.UNKNOWN:
        return coded
    ambient = current_phase()
    if ambient is not None:
        return ambient
    return coded


def record_to_row(record: logging.LogRecord, source: str) -> dict[str, object]:
    """Serialize a record with its event time in epoch microseconds.

    Session attribution prefers an explicit record field, then the active
    request/lifecycle scope, then the primary-session environment on runner
    and harness rows only. Runner child-session requests bind their own ID;
    process-wide runner logs can still fall back to the primary session.
    Request and runner IDs follow the same explicit-before-ambient rule in
    ``attributes``. Server and host rows never use runner environment defaults.

    Deployment metadata must come from the record that produced the event.
    """
    stack_trace = _stack_trace(record)
    return {
        "session_id": (
            getattr(record, "session_id", None)
            or current_session_id()
            or (runner_primary_session_id() if source in {"runner", "harness"} else None)
        ),
        "turn_id": getattr(record, "turn_id", None),
        "source": source,
        "event_name": getattr(record, "event_name", None),
        "level": record.levelname,
        "message": redact_log_text(record.getMessage()),
        "client_time": int(record.created * 1_000_000),
        "hostname": _HOSTNAME,
        "logger_name": record.name,
        "func_name": record.funcName,
        "app_version": VERSION,
        "stack_trace": redact_log_text(stack_trace) if stack_trace is not None else None,
        "attributes": _attributes(record, source),
        "log_id": uuid.uuid4().hex,
        "user_id": getattr(record, "user_id", None) or current_user_id(),
        "workspace_id": _clean(getattr(record, "workspace_id", None)),
        "app_name": _clean(getattr(record, "app_name", None)),
    }


DebugLogRow = dict[str, object]
DebugLogSend = Callable[[list[DebugLogRow]], None]

# Queued by DebugLogHandler.close() to wake its worker; never sent.
_CLOSE_WAKEUP: DebugLogRow = {}


def _remaining(deadline: float | None) -> float | None:
    return None if deadline is None else deadline - time.monotonic()


class DebugLogHandler(logging.Handler):
    """Non-blocking handler that queues rows and sends them in batches.

    ``send`` runs on the handler's daemon thread and receives a prepared batch
    of debug-log row objects. It owns only delivery; this handler retains record
    serialization, queue overflow, batching, flush timing, and shutdown drains.
    """

    def __init__(self, source: str, send: DebugLogSend) -> None:
        super().__init__()
        self._source = source
        self._send = send
        self._closed = False
        self._terminal = False
        self._start_worker()
        atexit.register(self.shutdown)

    def _start_worker(self) -> None:
        """Create the queue and launch the sender thread.

        Re-invoked by :meth:`emit` when the thread has stopped — after a
        ``logging.config.dictConfig()`` (uvicorn) or an ``os.fork()`` (the
        runner ``_zygote``), which leave the handler attached but kill the
        thread. A fresh queue/thread lets delivery resume; the inherited ones
        (whose locks are in an indeterminate post-fork state) are dropped.
        """
        self._queue: queue.Queue[DebugLogRow] = queue.Queue(maxsize=_QUEUE_MAX_RECORDS)
        self._stop = threading.Event()
        # Stop starting drain work after this deadline; in-flight requests may finish later.
        self._drain_deadline: float | None = None
        self._thread = threading.Thread(target=self._run, name="triune-debug-log", daemon=True)
        self._thread.start()

    @property
    def closed(self) -> bool:
        return self._closed

    def emit(self, record: logging.LogRecord) -> None:
        # Skip records the uploader itself emits (e.g. httpx), or a failing POST
        # would feed its own error logs back into the queue.
        if threading.current_thread() is self._thread:
            return
        # Drop chatty HTTP-client internals (httpx/httpcore) as noise.
        if _is_ignored_logger(record.name):
            return
        # logging.config.dictConfig() (uvicorn applies one at startup) calls
        # logging.shutdown() on every handler — which close()s this one and stops
        # its uploader thread while leaving it attached to root; os.fork() (the
        # runner _zygote) likewise kills the thread. Receiving a record means the
        # handler is still live, so revive it with fresh worker state. During
        # a close, drop new rows until the old worker has fully stopped: its
        # queue, transport and deadline must not be replaced while it runs.
        lock = self.lock
        assert lock is not None
        with lock:
            if self._terminal or (self._closed and self._thread.is_alive()):
                return
            if self._closed or not self._thread.is_alive():
                try:
                    self._closed = False
                    self._start_worker()
                except Exception:  # noqa: BLE001 — never break logging over the sink
                    return
            try:
                row = record_to_row(record, self._source)
            except Exception:  # noqa: BLE001 — a logging handler must never raise into the app
                return
            try:
                self._queue.put_nowait(row)
            except queue.Full:
                # Shed the oldest row to keep the newest under sustained overflow.
                try:
                    self._queue.get_nowait()
                    self._queue.put_nowait(row)
                except queue.Empty:
                    # The uploader drained the queue between our full put and
                    # get; dropping this row is acceptable for a best-effort sink.
                    pass

    def _deliver(self, batch: list[DebugLogRow]) -> None:
        try:
            self._send(batch)
        except Exception as exc:  # noqa: BLE001 — isolate custom senders
            # Delivery may already have succeeded. Never retry an ambiguous batch
            # or log the sender's response, which could contain credentials.
            _diag(
                "send_failed", "sender failed (%s) for %d row(s)", type(exc).__name__, len(batch)
            )

    def _run(self) -> None:
        while not self._stop.is_set():
            batch = self._collect_batch(self._FLUSH_WAIT)
            if batch:
                self._deliver(batch)

        dropped = 0
        while batch := self._collect_batch(0.0):
            left = _remaining(self._drain_deadline)
            if left is not None and left < _MIN_DRAIN_BUDGET_S:
                dropped += len(batch)
                continue
            self._deliver(batch)
        if dropped:
            _diag("close_dropped", "shutdown deadline passed; dropped %d row(s)", dropped)

    _FLUSH_WAIT = _FLUSH_INTERVAL_S
    # Set per worker by close(); None outside the shutdown drain.
    _drain_deadline: float | None = None

    def _collect_batch(self, wait: float) -> list[DebugLogRow]:
        batch: list[DebugLogRow] = []
        try:
            first = self._queue.get(timeout=wait) if wait else self._queue.get_nowait()
        except queue.Empty:
            return batch
        if first is not _CLOSE_WAKEUP:
            batch.append(first)
        while len(batch) < _BATCH_MAX_RECORDS:
            try:
                item = self._queue.get_nowait()
            except queue.Empty:
                break
            if item is not _CLOSE_WAKEUP:
                batch.append(item)
        return batch

    def close(self, timeout: float = 5.0) -> None:
        """Stop the sender thread after it drains queued rows.

        :param timeout: Max seconds to wait for the final drain, e.g. ``5.0``.
            New requests and retries stop at the deadline. An in-flight request
            can outlive it, so the worker may report dropped rows after this
            method returns; immediate process exit may lose that diagnostic.
        """
        lock = self.lock
        assert lock is not None
        with lock:
            if self._closed:
                return
            self._closed = True
            self._drain_deadline = time.monotonic() + timeout
            stop, thread, work_queue = self._stop, self._thread, self._queue
            stop.set()
            # Wake a worker blocked waiting for rows; never hold the handler
            # lock while waiting for a potentially slow upload.
            with contextlib.suppress(queue.Full):
                work_queue.put_nowait(_CLOSE_WAKEUP)
            super().close()
        thread.join(timeout=timeout)

    def shutdown(self, timeout: float = 5.0) -> None:
        """Permanently stop delivery when the process is exiting."""
        lock = self.lock
        assert lock is not None
        with lock:
            self._terminal = True
        self.close(timeout=timeout)


@dataclass(frozen=True, slots=True)
class _SseFileItem:
    """One queued SSE row: the safe fields pulled off the record in emit()."""

    session_id: str
    created: float
    level: str
    event: str | None
    attrs: dict[str, object]


class SseFileHandler(logging.Handler):
    """Append SSE-event records to per-session JSONL files (opt-in; non-blocking).

    :meth:`emit` never touches the filesystem: it pulls the safe fields off the
    record and enqueues them, and a daemon writer thread batches, groups by
    session, and appends to ``<log_dir>/<session_id>-sse.jsonl``. A single server
    fans out hundreds of concurrent sessions and SSE events (text deltas,
    terminal activity) are very frequent, so a synchronous write per event would
    block the workflow thread — this keeps all file I/O off the publish path.

    The writer groups a drained batch by session, so each pass issues one
    ``os.write`` per session touched (``O_APPEND`` keeps whole-line writes atomic
    even if a file is shared across a forked child). Open descriptors are bounded
    by an LRU cache so a many-session server never exhausts fds — an evicted
    session reopens (and keeps appending) on its next event. The queue is bounded
    and sheds the oldest record under sustained overload, so publish is never
    backpressured — best-effort debug data. Content is never written: only the
    event name and permitted identifiers and dimensions.

    Retention is the operator's responsibility: files are appended without
    rotation and old per-session files are never reaped, so ``<log_dir>`` grows
    without bound until cleaned up externally. This is a debugging aid, not a
    managed log stream.
    """

    # Concurrently open per-session fds; the least-recently-used is closed when
    # exceeded (reopening in O_APPEND resumes the same file).
    _MAX_OPEN_FILES = 128
    # Queue bound before shedding the oldest record, records drained per write
    # pass, and the writer's idle wakeup interval.
    _QUEUE_MAX_RECORDS = 20_000
    _BATCH_MAX_RECORDS = 1_000
    _FLUSH_INTERVAL_S = 1.0

    def __init__(self, log_dir: Path, source: str) -> None:
        super().__init__()
        self._log_dir = log_dir
        self._source = source
        self._closed = False
        self._start_worker()
        atexit.register(self.close)

    def _start_worker(self) -> None:
        """Create a fresh queue / fd-cache / thread and launch the writer.

        Re-invoked by :meth:`emit` when the thread has stopped — after a
        ``logging.config.dictConfig()`` (uvicorn) or ``os.fork()`` (the runner
        ``_zygote``), which leave the handler attached but kill the thread. The
        fresh fd cache drops any inherited descriptors (whose files belong to the
        parent) rather than writing to them.

        The queue / fd-cache / stop-event are also passed to the worker as
        arguments, so it operates solely on the state it was started with: a
        concurrent revive that reassigns these attributes cannot make a still-
        running old worker and the new one share one (non-thread-safe) fd cache.
        """
        self._queue: queue.Queue[_SseFileItem | threading.Event] = queue.Queue(
            maxsize=self._QUEUE_MAX_RECORDS
        )
        # session_id -> fd, LRU-ordered; owned by the writer thread (also bound
        # here for introspection/tests).
        self._fds: OrderedDict[str, int] = OrderedDict()
        self._stop = threading.Event()
        self._thread = threading.Thread(
            target=self._run,
            args=(self._queue, self._fds, self._stop),
            name="triune-sse-file-log",
            daemon=True,
        )
        self._thread.start()

    @staticmethod
    def _safe_session_id(session_id: str) -> str:
        """Sanitize a session id into a filesystem-safe basename."""
        return "".join(c if c.isalnum() or c in "-_" else "_" for c in session_id) or "unknown"

    def _extract(self, record: logging.LogRecord) -> _SseFileItem | None:
        """Pull the safe fields off a record on the caller thread (cheap)."""
        session_id = getattr(record, "session_id", None)
        if not session_id:
            return None  # SSE records always carry one; nothing to key a file on.
        attrs = getattr(record, "attributes", None)
        return _SseFileItem(
            session_id=str(session_id),
            created=record.created,
            level=record.levelname,
            event=getattr(record, "event_name", None),
            attrs=attrs if isinstance(attrs, dict) else {},
        )

    def emit(self, record: logging.LogRecord) -> None:
        # Revive a worker stopped by dictConfig()/fork (see _start_worker).
        if self._closed or not self._thread.is_alive():
            try:
                self._closed = False
                self._start_worker()
            except Exception:  # noqa: BLE001 — never break logging over the sink
                return
        try:
            item = self._extract(record)
        except Exception:  # noqa: BLE001 — a logging handler must never raise into the app
            return
        if item is None:
            return
        try:
            self._queue.put_nowait(item)
        except queue.Full:
            # Shed the oldest to keep the newest; best-effort, never block publish.
            try:
                self._queue.get_nowait()
                self._queue.put_nowait(item)
            except queue.Empty:
                # The writer drained the queue between our full put and this get,
                # so there is room now and this one record is dropped — acceptable
                # for a best-effort sink shedding under overload.
                pass

    def _run(
        self,
        work: queue.Queue[_SseFileItem | threading.Event],
        fds: OrderedDict[str, int],
        stop: threading.Event,
    ) -> None:
        # Operate only on the state this worker was started with (see
        # _start_worker): never read self._queue/_fds/_stop, so a concurrent
        # revive cannot repoint us at another worker's cache mid-run.
        try:
            while not stop.is_set():
                batch = self._collect_batch(work, self._FLUSH_INTERVAL_S)
                if batch:
                    self._write_batch(fds, batch)
            # Best-effort drain of whatever is left on shutdown.
            remaining = self._collect_batch(work, 0.0)
            if remaining:
                self._write_batch(fds, remaining)
        finally:
            for fd in fds.values():
                with contextlib.suppress(OSError):
                    os.close(fd)
            fds.clear()

    def _collect_batch(
        self, work: queue.Queue[_SseFileItem | threading.Event], wait: float
    ) -> list[_SseFileItem | threading.Event]:
        batch: list[_SseFileItem | threading.Event] = []
        try:
            batch.append(work.get(timeout=wait) if wait else work.get_nowait())
        except queue.Empty:
            return batch
        while len(batch) < self._BATCH_MAX_RECORDS:
            try:
                batch.append(work.get_nowait())
            except queue.Empty:
                break
        return batch

    def _fd_for(self, fds: OrderedDict[str, int], session_id: str) -> int | None:
        """Return an open append fd for *session_id* (writer thread only).

        Touches the LRU on reuse; on a miss, opens the session's file and evicts
        the least-recently-used fd when over the cap.
        """
        fd = fds.get(session_id)
        if fd is not None:
            fds.move_to_end(session_id)
            return fd
        path = self._log_dir / f"{self._safe_session_id(session_id)}-sse.jsonl"
        try:
            self._log_dir.mkdir(parents=True, exist_ok=True)
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        except OSError as exc:
            # Throttled: an unwritable log dir fails identically for every session
            # on every batch, which would otherwise flood the process logs.
            _diag("sse_file_open", "SSE file sink cannot open %s: %s", path, exc)
            return None
        fds[session_id] = fd
        if len(fds) > self._MAX_OPEN_FILES:
            _evicted_id, evicted_fd = fds.popitem(last=False)
            with contextlib.suppress(OSError):
                os.close(evicted_fd)
        return fd

    def _write_batch(
        self, fds: OrderedDict[str, int], batch: list[_SseFileItem | threading.Event]
    ) -> None:
        """Group a drained batch by session and issue one write per session.

        A ``threading.Event`` in the batch is a :meth:`flush` barrier: pending
        buffers are written before it is set, so its waiter is guaranteed the
        records queued before it are on disk.
        """
        buffers: dict[str, bytearray] = {}

        def flush_buffers() -> None:
            for session_id, buf in buffers.items():
                fd = self._fd_for(fds, session_id)
                if fd is None:
                    continue
                with contextlib.suppress(OSError):
                    os.write(fd, bytes(buf))
            buffers.clear()

        for item in batch:
            if isinstance(item, threading.Event):
                flush_buffers()
                item.set()
                continue
            buffers.setdefault(item.session_id, bytearray()).extend(self._format_line(item))
        flush_buffers()

    def _format_line(self, item: _SseFileItem) -> bytes:
        row = {
            "ts": datetime.fromtimestamp(item.created, tz=UTC).isoformat(),
            "source": self._source,
            "level": item.level,
            "conversation_id": item.session_id,
            "event": item.event,
            "attrs": item.attrs,
        }
        return (json.dumps(row, default=str) + "\n").encode("utf-8")

    def flush(self, timeout: float = 5.0) -> None:
        """Block until records queued so far are written (for shutdown / tests)."""
        if self._closed or not self._thread.is_alive():
            return
        barrier = threading.Event()
        try:
            self._queue.put_nowait(barrier)
        except queue.Full:
            return  # best-effort; cannot guarantee a flush under overload
        barrier.wait(timeout)

    def close(self) -> None:
        if self._closed:
            return
        # Capture the worker we are tearing down: a concurrent emit() can revive
        # the handler during the join below, swapping in a fresh stop/thread. The
        # captured worker closes its own fds in _run's finally.
        stop, thread = self._stop, self._thread
        self._closed = True
        stop.set()
        thread.join(timeout=5.0)
        super().close()


# Process-wide sink; recreated only if a prior instance was closed (e.g. a
# logging reconfigure closed the root handlers out from under us).
_active_sink: DebugLogHandler | None = None
_sink_lock = threading.Lock()
# Event loggers do not propagate to ordinary process logs.
SSE_LOGGER_NAME = "triune.sse_events"
AUDIT_LOGGER_NAME = "triune.audit_events"
SSE_LOG_TO_FILE_ENV_VAR = "TRIUNE_SSE_LOG_TO_FILE"
_sse_file_handler: SseFileHandler | None = None


def debug_sink_enabled() -> bool:
    """Return whether a caller has installed a live sender."""
    return _active_sink is not None and not _active_sink.closed


def close_debug_log_sink(timeout: float = 5.0) -> None:
    """Drain and close the active debug-log sink, if any.

    For processes that leave via ``os._exit`` (zygote-forked children), which
    skips the ``atexit`` drain and would drop the final batch.

    :param timeout: Max seconds to wait for the drain, e.g. ``2.0``.
    """
    sink = _active_sink
    if sink is not None:
        sink.shutdown(timeout=timeout)


def sse_event_logger() -> logging.Logger:
    """Return the logger for opt-in stream metadata."""
    return logging.getLogger(SSE_LOGGER_NAME)


def audit_event_logger() -> logging.Logger:
    """Return the logger for request audit events."""
    return logging.getLogger(AUDIT_LOGGER_NAME)


def attach_debug_log_sink(
    loggers: list[logging.Logger],
    *,
    source: str,
    level: int,
    send: DebugLogSend | None = None,
) -> None:
    """Wire an explicit process-wide sender or reuse one already installed.

    Without a configured sender the application uses ordinary local logs.
    """
    global _active_sink
    with _sink_lock:
        if _active_sink is None or _active_sink.closed:
            if send is None:
                return
            try:
                _active_sink = DebugLogHandler(source, send)
            except Exception:
                _logger.warning("debug-log sink disabled: handler init failed", exc_info=True)
                return
        _active_sink.setLevel(level)
        for target in loggers:
            target.addHandler(_active_sink)
        for name in (SSE_LOGGER_NAME, AUDIT_LOGGER_NAME):
            logger = logging.getLogger(name)
            logger.setLevel(level)
            logger.propagate = False
            logger.addHandler(_active_sink)


def sse_file_sink_enabled() -> bool:
    """Whether the opt-in SSE-event file sink is active in this process.

    Lock-free by design (a single global-object read is atomic under the GIL);
    a stale read only mis-times one record around enable, never corrupts state.
    """
    return _sse_file_handler is not None


def sse_logging_enabled() -> bool:
    """Whether any SSE-event sink (custom sender or local file) is active.

    The gate for :func:`triune.runtime.session_stream._log_sse_event`: it
    builds a record only when at least one sink will consume it, so the feature
    stays free for anyone who enabled neither.
    """
    return debug_sink_enabled() or sse_file_sink_enabled()


def attach_sse_file_sink(*, source: str, level: int) -> None:
    """Attach the opt-in SSE-event file sink when ``TRIUNE_SSE_LOG_TO_FILE`` is truthy.

    A no-op unless the boolean env var is set (1/true/yes/on). Writes one JSONL
    file per session under ``<data-dir>/logs/<source>/`` (e.g.
    ``~/.triune/logs/server/<session_id>-sse.jsonl``). Independent of the
    custom sender: it configures the SSE logger's level and
    ``propagate=False`` itself, so enabling only the file sink still keeps the
    high-volume SSE records off the on-disk/stderr process logs. Idempotent per
    process.
    """
    global _sse_file_handler
    # Local imports to avoid an import cycle: process_logging imports this module.
    from triune.process_logging import env_truthy, process_log_dir

    if not env_truthy(os.environ.get(SSE_LOG_TO_FILE_ENV_VAR)):
        return
    with _sink_lock:
        if _sse_file_handler is not None:
            return
        log_dir = process_log_dir(source)
        try:
            handler = SseFileHandler(log_dir, source)
        except Exception:  # the sink must never break logging setup
            _logger.warning("SSE file sink disabled: handler init failed", exc_info=True)
            return
        handler.setLevel(level)
        _sse_file_handler = handler
        sse_logger = logging.getLogger(SSE_LOGGER_NAME)
        sse_logger.setLevel(level)
        sse_logger.propagate = False
        sse_logger.addHandler(handler)
        _logger.info("SSE file sink enabled: source=%s dir=%s", source, log_dir)
