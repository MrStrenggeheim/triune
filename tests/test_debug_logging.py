# Modified for Triune.
"""Tests for the client-side debug-log sink."""

from __future__ import annotations

import json
import logging
import os
import threading
import time
from collections.abc import Iterator
from pathlib import Path

import pytest

from triune import debug_logging as dl


@pytest.fixture(autouse=True)
def _clear_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in (
        dl.USER_ID_ENV_VAR,
        dl.PRIMARY_SESSION_ID_ENV_VAR,
        dl.RUNNER_ID_ENV_VAR,
        dl.SSE_LOG_TO_FILE_ENV_VAR,
    ):
        monkeypatch.delenv(name, raising=False)


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-7603ff5bc94ac3"
)
def test_record_to_row_shape_and_coercions() -> None:
    record = logging.LogRecord(
        "triune.runner", logging.INFO, __file__, 10, "hello %s", ("world",), None, func="do_it"
    )
    record.event_name = "turn_started"
    record.attributes = {"model": "claude-opus-4-8", "count": 3, "skip": None}

    row = dl.record_to_row(record, source="runner")

    assert row["message"] == "hello world"
    assert row["source"] == "runner"
    assert row["event_name"] == "turn_started"
    assert row["app_version"] == dl.VERSION
    # TIMESTAMP column wants epoch microseconds as an integer, not an ISO string.
    assert isinstance(row["client_time"], int)
    assert row["client_time"] == int(record.created * 1_000_000)
    # MAP<STRING,STRING>: values coerced to str, null values dropped.
    assert row["attributes"] == {"model": "claude-opus-4-8", "count": "3"}
    assert set(row) == {
        "session_id",
        "turn_id",
        "source",
        "event_name",
        "level",
        "message",
        "client_time",
        "hostname",
        "logger_name",
        "func_name",
        "app_version",
        "stack_trace",
        "attributes",
        "log_id",
        "user_id",
        "workspace_id",
        "app_name",
    }


@pytest.mark.parametrize("captured_stack", [False, True])
def test_record_to_row_redacts_token_like_text_fields(captured_stack: bool) -> None:
    secret = "aB3" + "xY7" * 12
    try:
        raise ValueError(f"credential={secret}")
    except ValueError:
        import sys

        record = logging.LogRecord(
            "triune.runner",
            logging.ERROR,
            __file__,
            10,
            "request failed: %s",
            (secret,),
            sys.exc_info(),
            func="do_it",
        )
    record.attributes = {"upstream_response": secret, "attempt": 3}
    if captured_stack:
        record.exc_info = None
        record.captured_stack_trace = f'File "{secret}.py", line 1, in blocking_call'

    row = dl.record_to_row(record, source="runner")

    attributes = row["attributes"]
    assert isinstance(attributes, dict)
    assert secret not in str(row["message"])
    assert secret not in str(row["stack_trace"])
    assert secret not in attributes["upstream_response"]
    assert attributes["attempt"] == "3"
    assert "[REDACTED]" in str(row)
    if captured_stack:
        assert "blocking_call" in str(row["stack_trace"])
        assert "[REDACTED]" in str(row["stack_trace"])


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-2fdcae5a82ec58"
)
def test_record_to_row_reads_session_id_from_extra(monkeypatch: pytest.MonkeyPatch) -> None:
    # session_id is passed explicitly at the callsite via extra= and read off
    # the record. There is deliberately no ambient request-scoped fallback; an
    # explicit id also wins over the runner-primary env fallback.
    monkeypatch.setenv(dl.PRIMARY_SESSION_ID_ENV_VAR, "conv_primary")
    record = logging.LogRecord(
        "triune.runner", logging.INFO, __file__, 1, "hi", (), None, func="f"
    )
    record.session_id = "conv_row"
    row = dl.record_to_row(record, source="runner")
    assert row["session_id"] == "conv_row"


def test_record_to_row_session_id_falls_back_to_primary_on_runner(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # On a runner the primary-session env is set, so an unthreaded log is
    # attributed to the primary (parent) conversation. A co-located subagent's
    # unthreaded log can be mis-attributed to the parent — an accepted trade-off.
    monkeypatch.setenv(dl.PRIMARY_SESSION_ID_ENV_VAR, "conv_primary")
    record = logging.LogRecord("triune.runner", logging.INFO, __file__, 1, "hi", (), None)
    assert dl.record_to_row(record, source="runner")["session_id"] == "conv_primary"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-7e8c062a2bb60e"
)
def test_record_to_row_null_correlation_without_extra() -> None:
    # The server never sets the primary-session env (the _clear_env fixture
    # mirrors that), so an unthreaded server log stays null rather than
    # borrowing another concurrent request's id — the deliberate no-ambient-
    # fallback property.
    record = logging.LogRecord("triune", logging.INFO, __file__, 1, "hi", (), None)
    row = dl.record_to_row(record, source="server")
    assert row["session_id"] is None
    assert row["turn_id"] is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-46ff09cceabf24"
)
def test_record_to_row_without_event_or_attributes() -> None:
    record = logging.LogRecord("triune", logging.DEBUG, __file__, 1, "freeform", (), None)
    row = dl.record_to_row(record, source="host")
    assert row["event_name"] is None
    assert row["attributes"] == {}


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-f1cb3191adac61"
)
def test_record_to_row_captures_stack_trace() -> None:
    try:
        raise ValueError("boom")
    except ValueError:
        import sys

        record = logging.LogRecord(
            "triune", logging.ERROR, __file__, 1, "failed", (), sys.exc_info()
        )
    row = dl.record_to_row(record, source="server")
    assert "ValueError: boom" in (row["stack_trace"] or "")
    assert row["attributes"]["exception_type"] == "ValueError"
    assert "exception_cause_type" not in row["attributes"]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-2711d80b064d27"
)
def test_record_to_row_auto_attributes_logged_exception() -> None:
    """A record with exc_info gets error_category/error_impact derived from the
    exception, so every exc_info=… log site is covered without per-site edits.

    An arbitrary exception is UNKNOWN on both axes (no guessed owner); the sink
    does not need the callsite to have classified it.
    """
    import sys

    try:
        try:
            raise TimeoutError("private upstream URL")
        except TimeoutError as cause:
            raise RuntimeError("private launch configuration") from cause
    except RuntimeError:
        record = logging.LogRecord(
            "triune", logging.ERROR, __file__, 1, "failed", (), sys.exc_info()
        )
    attrs = dl.record_to_row(record, source="server")["attributes"]
    assert attrs == {
        "error_category": "unknown",
        "error_impact": "unknown",
        "exception_type": "RuntimeError",
        "exception_cause_type": "TimeoutError",
    }


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-bfd3630473fd4c"
)
def test_record_to_row_auto_attributes_triune_error_from_its_axes() -> None:
    """An TriuneError logged via exc_info carries its own code-derived axes."""
    import sys

    from triune.errors import ErrorCode, TriuneError

    try:
        raise TriuneError("gone", code=ErrorCode.RUNNER_UNAVAILABLE)
    except TriuneError:
        record = logging.LogRecord(
            "triune", logging.ERROR, __file__, 1, "failed", (), sys.exc_info()
        )
    attrs = dl.record_to_row(record, source="server")["attributes"]
    # runner_unavailable is config-owned and self-healing.
    assert attrs["error_category"] == "config"
    assert attrs["error_impact"] == "transient"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-56c5139085bd65"
)
def test_record_to_row_explicit_attributes_win_over_derived() -> None:
    """An explicit error_category/error_impact on the record is never overwritten
    by the exception-derived fallback."""
    import sys

    try:
        raise ValueError("boom")
    except ValueError:
        record = logging.LogRecord(
            "triune", logging.ERROR, __file__, 1, "failed", (), sys.exc_info()
        )
    record.attributes = {
        "error_category": "server",
        "error_impact": "blocking",
        "exception_type": "ExplicitFailure",
        "exception_cause_type": "ExplicitCause",
    }
    attrs = dl.record_to_row(record, source="server")["attributes"]
    assert attrs == record.attributes


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d494ba05a38761"
)
def test_phase_scope_stamps_error_phase_on_logged_exception() -> None:
    """An error logged inside a phase_scope inherits where it failed, even when
    the exception carries no error code."""
    import sys

    from triune.errors import ErrorPhase

    with dl.phase_scope(ErrorPhase.HARNESS_STARTUP):
        try:
            raise ValueError("spawn blew up")
        except ValueError:
            record = logging.LogRecord(
                "triune", logging.ERROR, __file__, 1, "failed", (), sys.exc_info()
            )
        attrs = dl.record_to_row(record, source="runner")["attributes"]
    assert attrs["error_phase"] == "harness_startup"
    # And the arbitrary exception still auto-attributes category/impact.
    assert attrs["error_category"] == "unknown"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b848d5634bb9a6"
)
def test_coded_error_phase_wins_over_ambient_scope() -> None:
    """A coded TriuneError's own (concrete) phase beats the ambient scope, so
    a harness_not_configured raised during a runner-launch scope still reads
    harness_setup (the useful, semantic location)."""
    import sys

    from triune.errors import ErrorCode, ErrorPhase, TriuneError

    with dl.phase_scope(ErrorPhase.RUNNER_LAUNCH):
        try:
            raise TriuneError("no harness", code=ErrorCode.HARNESS_NOT_CONFIGURED)
        except TriuneError:
            record = logging.LogRecord(
                "triune", logging.ERROR, __file__, 1, "failed", (), sys.exc_info()
            )
        attrs = dl.record_to_row(record, source="server")["attributes"]
    assert attrs["error_phase"] == "harness_setup"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d95cbd9f1bc0d2"
)
def test_no_phase_when_no_code_and_no_scope() -> None:
    """Outside any scope, an uncoded exception gets no error_phase (we don't
    guess a location)."""
    import sys

    try:
        raise ValueError("boom")
    except ValueError:
        record = logging.LogRecord(
            "triune", logging.ERROR, __file__, 1, "failed", (), sys.exc_info()
        )
    attrs = dl.record_to_row(record, source="server")["attributes"]
    assert "error_phase" not in attrs


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-286a7f790dc2d7"
)
def test_benign_row_in_phase_scope_is_not_stamped() -> None:
    """A non-error log line inside a phase_scope must NOT inherit error_phase.

    phase_scope wraps the whole turn loop, so benign INFO/DEBUG telemetry (and
    high-volume SSE-event rows) flow through here. Stamping them would pollute
    the error_phase column, so only rows that are actually errors (an exception,
    or an explicit category/impact) get located.
    """
    from triune.errors import ErrorPhase

    with dl.phase_scope(ErrorPhase.TURN):
        info = logging.LogRecord("triune.runtime.x", logging.INFO, __file__, 1, "hi", (), None)
        info_attrs = dl.record_to_row(info, source="runner")["attributes"]
        # A bare WARNING with no exception and no explicit error attrs is not an
        # error row either; it stays clean.
        warn = logging.LogRecord("triune.runtime.x", logging.WARNING, __file__, 1, "hm", (), None)
        warn_attrs = dl.record_to_row(warn, source="runner")["attributes"]
    assert "error_phase" not in info_attrs
    assert "error_category" not in info_attrs
    assert "error_phase" not in warn_attrs


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d545b6062285a9"
)
def test_debug_event_builds_extra() -> None:
    assert dl.debug_event("evt", a=1, b="x") == {
        "event_name": "evt",
        "attributes": {"a": 1, "b": "x"},
    }


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-229006e8a303a5"
)
def test_debug_event_includes_explicit_correlation() -> None:
    extra = dl.debug_event("evt", session_id="conv_1", turn_id="turn_1", a=1)
    assert extra == {
        "event_name": "evt",
        "attributes": {"a": 1},
        "session_id": "conv_1",
        "turn_id": "turn_1",
    }


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b916bbee0504df"
)
def test_debug_event_includes_explicit_user_id() -> None:
    assert dl.debug_event("evt", user_id="u@x") == {
        "event_name": "evt",
        "attributes": {},
        "user_id": "u@x",
    }
    assert "user_id" not in dl.debug_event("evt")


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d8b054a6c666e9"
)
def test_record_to_row_prefers_explicit_user_id(monkeypatch: pytest.MonkeyPatch) -> None:
    # An explicit record.user_id wins over both ambient fallbacks.
    monkeypatch.setenv(dl.USER_ID_ENV_VAR, "env@x")
    record = logging.LogRecord("triune", logging.INFO, __file__, 1, "hi", (), None)
    record.user_id = "explicit@x"
    with dl.current_user_id_scope("ctx@x"):
        row = dl.record_to_row(record, source="server")
    assert row["user_id"] == "explicit@x"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-509f229c84e0bf"
)
def test_record_to_row_falls_back_to_context_var() -> None:
    # No explicit user_id -> the request-scoped ContextVar (server), and only
    # inside the scope.
    record = logging.LogRecord("triune", logging.INFO, __file__, 1, "hi", (), None)
    with dl.current_user_id_scope("ctx@x"):
        assert dl.record_to_row(record, source="server")["user_id"] == "ctx@x"
    assert dl.record_to_row(record, source="server")["user_id"] is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-fce5abd1a0d2bb"
)
def test_record_to_row_session_id_falls_back_to_ambient_scope() -> None:
    # The server middleware binds an ambient session id for a session-scoped
    # request; unthreaded records inherit it, and only inside the scope.
    record = logging.LogRecord("triune", logging.INFO, __file__, 1, "hi", (), None)
    with dl.current_session_id_scope("conv_ambient"):
        assert dl.record_to_row(record, source="server")["session_id"] == "conv_ambient"
    assert dl.record_to_row(record, source="server")["session_id"] is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d302455d608ba9"
)
def test_record_to_row_prefers_explicit_session_id_over_ambient() -> None:
    # An explicit record.session_id wins over the ambient request-scoped value.
    record = logging.LogRecord("triune", logging.INFO, __file__, 1, "hi", (), None)
    record.session_id = "conv_explicit"
    with dl.current_session_id_scope("conv_ambient"):
        assert dl.record_to_row(record, source="server")["session_id"] == "conv_explicit"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-45e63d60f22ab9"
)
def test_record_to_row_session_ambient_beats_primary_but_explicit_wins(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Priority on a runner: explicit extra > ambient scope > primary-session env.
    monkeypatch.setenv(dl.PRIMARY_SESSION_ID_ENV_VAR, "conv_primary")
    record = logging.LogRecord("triune", logging.INFO, __file__, 1, "hi", (), None)
    with dl.current_session_id_scope("conv_ambient"):
        assert dl.record_to_row(record, source="runner")["session_id"] == "conv_ambient"
    assert dl.record_to_row(record, source="runner")["session_id"] == "conv_primary"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-571d0e206dc5ec"
)
def test_request_audit_attrs_accumulate_and_reset() -> None:
    # Outside a request (no bag) add_audit_attrs is a no-op and the current
    # attrs are empty.
    assert dl.current_request_audit_attrs() == {}
    dl.add_audit_attrs(event_type="message")
    assert dl.current_request_audit_attrs() == {}
    # After a per-request reset, handlers accumulate attrs (coerced to str,
    # None dropped) that the middleware later reads.
    dl.reset_request_audit_attrs()
    dl.add_audit_attrs(event_type="message", item_id="it_1", ignored=None)
    dl.add_audit_attrs(count=3)
    assert dl.current_request_audit_attrs() == {
        "event_type": "message",
        "item_id": "it_1",
        "count": "3",
    }


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b088b8186cbe99"
)
def test_mark_request_audit_suppressed_sets_reserved_flag() -> None:
    # Inside a request it sets the reserved _suppress key the middleware reads
    # to skip the envelope end-event.
    dl.reset_request_audit_attrs()
    assert "_suppress" not in dl.current_request_audit_attrs()
    dl.mark_request_audit_suppressed()
    assert dl.current_request_audit_attrs()["_suppress"] == "1"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-ff318f08719021"
)
def test_current_session_id_scope_resets() -> None:
    assert dl.current_session_id() is None
    dl.set_current_session_id("outer")
    try:
        with dl.current_session_id_scope("inner"):
            assert dl.current_session_id() == "inner"
        assert dl.current_session_id() == "outer"
    finally:
        dl.set_current_session_id(None)


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-ef4d18f2f16c67"
)
def test_record_to_row_falls_back_to_env(monkeypatch: pytest.MonkeyPatch) -> None:
    # No explicit user_id and no ContextVar -> the process-constant env (runner/host).
    monkeypatch.setenv(dl.USER_ID_ENV_VAR, "env@x")
    record = logging.LogRecord("triune.runner", logging.INFO, __file__, 1, "hi", (), None)
    assert dl.record_to_row(record, source="runner")["user_id"] == "env@x"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-c4666ce2e90162"
)
def test_current_user_id_priority(monkeypatch: pytest.MonkeyPatch) -> None:
    assert dl.current_user_id() is None
    monkeypatch.setenv(dl.USER_ID_ENV_VAR, "env@x")
    assert dl.current_user_id() == "env@x"
    with dl.current_user_id_scope("ctx@x"):
        assert dl.current_user_id() == "ctx@x"  # ContextVar beats env
    assert dl.current_user_id() == "env@x"
    # Empty values normalize to None and don't mask the lower-priority source.
    with dl.current_user_id_scope(""):
        assert dl.current_user_id() == "env@x"
    monkeypatch.setenv(dl.USER_ID_ENV_VAR, "")
    assert dl.current_user_id() is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-272556eed45412"
)
def test_current_user_id_scope_resets() -> None:
    with dl.current_user_id_scope("outer@x"):
        assert dl.current_user_id() == "outer@x"
        with dl.current_user_id_scope("inner@x"):
            assert dl.current_user_id() == "inner@x"
        assert dl.current_user_id() == "outer@x"
    assert dl.current_user_id() is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-424463fc8e9720"
)
def test_emit_revives_closed_uploader() -> None:
    sink = dl.DebugLogHandler("server", lambda _batch: None)
    try:
        first_thread = sink._thread
        assert first_thread.is_alive()
        # Simulate dictConfig's close() of the handler.
        sink.close()
        assert sink._closed
        assert not first_thread.is_alive()
        # A subsequent record revives the worker (fresh thread) and enqueues.
        record = logging.LogRecord("triune.x", logging.INFO, __file__, 1, "hi", (), None)
        sink.emit(record)
        assert not sink._closed
        assert sink._thread is not first_thread
        assert sink._thread.is_alive()
    finally:
        sink.close()


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-62daba7af52033"
)
def test_custom_send_receives_prepared_rows(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(dl.DebugLogHandler, "_FLUSH_WAIT", 0.01)
    batches: list[list[dl.DebugLogRow]] = []
    delivered = threading.Event()

    def send(batch: list[dl.DebugLogRow]) -> None:
        batches.append(batch)
        delivered.set()

    sink = dl.DebugLogHandler("integration", send)
    try:
        record = logging.LogRecord(
            "integration.logger",
            logging.INFO,
            __file__,
            1,
            "hello %s",
            ("world",),
            None,
        )
        sink.emit(record)

        assert delivered.wait(timeout=1.0)
        assert len(batches) == 1
        assert len(batches[0]) == 1
        assert batches[0][0]["source"] == "integration"
        assert batches[0][0]["message"] == "hello world"
    finally:
        sink.close()


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d5480b70ae768a"
)
def test_ignored_loggers_are_dropped() -> None:
    # httpx/httpcore records are chatty HTTP-client noise and must be dropped;
    # everything else is kept.
    assert dl._is_ignored_logger("httpx")
    assert dl._is_ignored_logger("httpx._client")
    assert dl._is_ignored_logger("httpcore.connection")
    assert not dl._is_ignored_logger("triune.server.routes.sessions")
    assert not dl._is_ignored_logger("runner.native")


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d4805ec975ea11"
)
def test_attach_is_noop_when_disabled() -> None:
    target = logging.getLogger("test.debug_logging.disabled")
    target.handlers.clear()
    dl.attach_debug_log_sink([target], source="runner", level=logging.INFO)
    assert not any(isinstance(h, dl.DebugLogHandler) for h in target.handlers)


def test_attach_uses_custom_send(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(dl.DebugLogHandler, "_FLUSH_WAIT", 0.01)
    monkeypatch.setattr(dl, "_active_sink", None)
    target = logging.getLogger("test.debug_logging.custom")
    target.handlers.clear()
    target.setLevel(logging.INFO)
    batches: list[list[dl.DebugLogRow]] = []
    delivered = threading.Event()

    def send(batch: list[dl.DebugLogRow]) -> None:
        batches.append(batch)
        delivered.set()

    dl.attach_debug_log_sink(
        [target],
        source="custom",
        level=logging.INFO,
        send=send,
    )
    sink = dl._active_sink
    assert sink is not None
    assert type(sink) is dl.DebugLogHandler
    try:
        target.info("custom delivery")
        assert delivered.wait(timeout=1.0)
        assert batches[0][0]["message"] == "custom delivery"
        # The audit-event logger is wired sink-only and non-propagating, so
        # request audit rows stay out of on-disk and stderr logs.
        audit_logger = dl.audit_event_logger()
        assert audit_logger.propagate is False
        assert sink in audit_logger.handlers
    finally:
        target.removeHandler(sink)
        dl.sse_event_logger().removeHandler(sink)
        dl.audit_event_logger().removeHandler(sink)
        sink.close()


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-ac067743b6b501"
)
def test_runner_primary_session_id(monkeypatch: pytest.MonkeyPatch) -> None:
    # The host sets this when it spawns a runner for a session; runner-level
    # callsites read it as the best-available attribution. Unset/empty is None.
    monkeypatch.delenv(dl.PRIMARY_SESSION_ID_ENV_VAR, raising=False)
    assert dl.runner_primary_session_id() is None
    monkeypatch.setenv(dl.PRIMARY_SESSION_ID_ENV_VAR, "conv_primary")
    assert dl.runner_primary_session_id() == "conv_primary"
    monkeypatch.setenv(dl.PRIMARY_SESSION_ID_ENV_VAR, "")
    assert dl.runner_primary_session_id() is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-e752f3c697fc6d"
)
def test_close_does_not_revive_while_old_worker_is_in_flight(caplog) -> None:
    gate = threading.Event()
    entered = threading.Event()
    delivered = threading.Event()
    messages: list[str] = []

    def send(batch: list[dl.DebugLogRow]) -> None:
        if not entered.is_set():
            entered.set()
            gate.wait(timeout=3)
            raise RuntimeError("private response")
        messages.extend(str(row["message"]) for row in batch)
        delivered.set()

    sink = dl.DebugLogHandler("runner", send)
    logger = _sink_logger("test.debug_logging.inflight", sink)
    old_thread = sink._thread
    try:
        logger.info("in flight")
        assert entered.wait(timeout=2)
        sink.close(timeout=0.1)
        assert old_thread.is_alive()
        logger.info("late during close")
        assert sink._thread is old_thread
        gate.set()
        old_thread.join(timeout=2)
        assert not old_thread.is_alive()
        assert "private response" not in caplog.text
        logger.info("after worker stopped")
        assert sink._thread is not old_thread
        assert delivered.wait(timeout=2)
        assert messages == ["after worker stopped"]
    finally:
        gate.set()
        logger.removeHandler(sink)
        sink.shutdown()


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-4b520de6e3bba8"
)
def test_shutdown_never_revives_after_worker_stops(monkeypatch: pytest.MonkeyPatch) -> None:
    delivered: list[str] = []
    sink = dl.DebugLogHandler(
        "runner", lambda batch: delivered.extend(str(r["message"]) for r in batch)
    )
    monkeypatch.setattr(dl, "_active_sink", sink)
    old_thread = sink._thread
    dl.close_debug_log_sink(timeout=1)
    assert not old_thread.is_alive()
    sink.emit(logging.LogRecord("test.shutdown", logging.INFO, __file__, 1, "late", (), None))
    assert sink._thread is old_thread
    assert delivered == []


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-77998b2829f8e6"
)
def test_close_waits_for_emit_before_stopping_worker(monkeypatch: pytest.MonkeyPatch) -> None:
    delivered: list[str] = []
    sink = dl.DebugLogHandler(
        "runner", lambda batch: delivered.extend(str(r["message"]) for r in batch)
    )
    entered, release = threading.Event(), threading.Event()
    original = dl.record_to_row

    def paused_record_to_row(record: logging.LogRecord, source: str) -> dl.DebugLogRow:
        entered.set()
        assert release.wait(timeout=2)
        return original(record, source)

    monkeypatch.setattr(dl, "record_to_row", paused_record_to_row)
    record = logging.LogRecord("test.close", logging.INFO, __file__, 1, "row", (), None)
    emit = threading.Thread(target=lambda: sink.emit(record))
    close = threading.Thread(target=lambda: sink.close(timeout=1))
    try:
        emit.start()
        assert entered.wait(timeout=2)
        close.start()
        release.set()
        emit.join(timeout=2)
        close.join(timeout=2)
        assert not emit.is_alive() and not close.is_alive()
        assert delivered == ["row"]
        assert not sink._thread.is_alive()
    finally:
        release.set()
        emit.join(timeout=2)
        if close.ident is not None:
            close.join(timeout=2)
        sink.shutdown()


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-6e5fdc84447327"
)
def test_attach_suppresses_handler_init_failure(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(dl, "_active_sink", None)

    def _boom(source: str, send: dl.DebugLogSend) -> dl.DebugLogHandler:
        raise RuntimeError("handler init failed")

    monkeypatch.setattr(dl, "DebugLogHandler", _boom)
    target = logging.getLogger("test.debug_logging.initfail")
    target.handlers.clear()
    dl.attach_debug_log_sink([target], source="server", level=logging.INFO, send=lambda _: None)
    assert target.handlers == []
    assert dl._active_sink is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-231170478e144e"
)
def test_record_to_row_prefers_record_workspace_id() -> None:
    record = logging.LogRecord("triune.server", logging.INFO, __file__, 1, "hi", (), None)
    record.workspace_id = "perrequest111"
    assert dl.record_to_row(record, source="server")["workspace_id"] == "perrequest111"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-049c8d9be40e83"
)
def test_record_to_row_blank_record_workspace_id_is_absent() -> None:
    record = logging.LogRecord("triune.server", logging.INFO, __file__, 1, "hi", (), None)
    record.workspace_id = ""
    assert dl.record_to_row(record, source="server")["workspace_id"] is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-2f920cb47a2187"
)
def test_record_to_row_app_name_null_on_managed() -> None:
    # Managed service: workspace_id arrives per-record, but there is no per-request
    # app_name and no process constant, so app_name is null.
    record = logging.LogRecord("triune.server", logging.INFO, __file__, 1, "hi", (), None)
    record.workspace_id = "1000000000000001"
    row = dl.record_to_row(record, source="server")
    assert row["workspace_id"] == "1000000000000001"
    assert row["app_name"] is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-3332f48ba60ab1"
)
def test_record_to_row_origin_columns_null_on_oss() -> None:
    # OSS / local: nothing set anywhere → both columns null.
    record = logging.LogRecord("triune", logging.INFO, __file__, 1, "hi", (), None)
    row = dl.record_to_row(record, source="host")
    assert row["workspace_id"] is None
    assert row["app_name"] is None


# ── SSE-event file sink (TRIUNE_SSE_LOG_TO_FILE) ───────────────────────────


@pytest.fixture
def _reset_sse_file_sink() -> Iterator[None]:
    """Detach the SSE file sink and reset its process-wide state around a test."""
    yield
    sse_logger = logging.getLogger(dl.SSE_LOGGER_NAME)
    for handler in list(sse_logger.handlers):
        if isinstance(handler, dl.SseFileHandler):
            sse_logger.removeHandler(handler)
            handler.close()
    dl._sse_file_handler = None


def _emit_sse(event: str, *, session_id: str, level: int = logging.INFO, **attrs: object) -> None:
    """Emit one record the way session_stream._log_sse_event does."""
    extra = dl.debug_event(event, session_id=session_id)
    extra["attributes"] = dict(attrs)
    dl.sse_event_logger().log(level, "sse %s", event, extra=extra)


def _flush_sse_sink() -> None:
    """Block until the async writer has persisted everything queued so far.

    Writes happen on a daemon thread, so tests flush before reading the files or
    inspecting the fd cache.
    """
    handler = dl._sse_file_handler
    if handler is not None:
        handler.flush()


def _sse_dir(data_dir: Path, source: str = "server") -> Path:
    """The per-source SSE log directory under a test data dir (``logs/<source>``)."""
    return data_dir / "logs" / source


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-3ac6bcdea26d66"
)
def test_sse_file_sink_noop_without_env(_reset_sse_file_sink: None) -> None:
    dl.attach_sse_file_sink(source="server", level=logging.INFO)
    assert not dl.sse_file_sink_enabled()


@pytest.mark.parametrize("value", ["0", "false", "off", "no", ""])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-ede7c60543f5b3"
)
def test_sse_file_sink_noop_when_falsy(
    value: str, monkeypatch: pytest.MonkeyPatch, _reset_sse_file_sink: None
) -> None:
    monkeypatch.setenv(dl.SSE_LOG_TO_FILE_ENV_VAR, value)
    dl.attach_sse_file_sink(source="server", level=logging.INFO)
    assert not dl.sse_file_sink_enabled()


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-22cce6c5af1512"
)
def test_sse_file_sink_writes_per_session_safe_subset(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, _reset_sse_file_sink: None
) -> None:
    monkeypatch.setenv(dl.SSE_LOG_TO_FILE_ENV_VAR, "1")
    monkeypatch.setenv("TRIUNE_DATA_DIR", str(tmp_path))
    dl.attach_sse_file_sink(source="server", level=logging.INFO)
    assert dl.sse_file_sink_enabled()

    _emit_sse("response.completed", session_id="conv_1", response_id="resp_1", sequence_number=7)
    _emit_sse("response.failed", session_id="conv_1", level=logging.WARNING, error_code="timeout")
    _emit_sse("response.created", session_id="conv_2", response_id="resp_2")
    _flush_sse_sink()

    sse_dir = _sse_dir(tmp_path)
    # One file per session, named by session id, under logs/server/.
    conv1 = (sse_dir / "conv_1-sse.jsonl").read_text().splitlines()
    conv2 = (sse_dir / "conv_2-sse.jsonl").read_text().splitlines()
    assert len(conv1) == 2  # both conv_1 events; conv_2 stays in its own file
    assert len(conv2) == 1

    first = json.loads(conv1[0])
    assert first["source"] == "server"
    assert first["level"] == "INFO"
    assert first["conversation_id"] == "conv_1"
    assert first["event"] == "response.completed"
    # Safe subset preserved with native types; no content field ever written.
    assert first["attrs"] == {"response_id": "resp_1", "sequence_number": 7}
    assert "delta" not in first and "message" not in first
    assert "ts" in first
    second = json.loads(conv1[1])
    assert second["level"] == "WARNING"
    assert second["attrs"] == {"error_code": "timeout"}
    assert json.loads(conv2[0])["conversation_id"] == "conv_2"


def test_sse_file_sink_sanitizes_session_id_in_filename(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, _reset_sse_file_sink: None
) -> None:
    # A session id with path separators must not escape the log directory.
    monkeypatch.setenv(dl.SSE_LOG_TO_FILE_ENV_VAR, "yes")
    monkeypatch.setenv("TRIUNE_DATA_DIR", str(tmp_path))
    dl.attach_sse_file_sink(source="server", level=logging.INFO)
    _emit_sse("response.completed", session_id="a/../b")
    _flush_sse_sink()
    # Every non-alnum/[-_] char (slash and dot) collapses to "_".
    assert (_sse_dir(tmp_path) / "a____b-sse.jsonl").exists()


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-de0d093561c425"
)
def test_sse_file_sink_bounds_open_descriptors_and_reopens(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, _reset_sse_file_sink: None
) -> None:
    # Over the LRU cap the least-recently-used fd is closed, but its file remains
    # and a later event for that session reopens and appends (no lines lost).
    monkeypatch.setenv(dl.SSE_LOG_TO_FILE_ENV_VAR, "1")
    monkeypatch.setenv("TRIUNE_DATA_DIR", str(tmp_path))
    monkeypatch.setattr(dl.SseFileHandler, "_MAX_OPEN_FILES", 2)
    dl.attach_sse_file_sink(source="server", level=logging.INFO)
    handler = dl._sse_file_handler
    assert handler is not None

    _emit_sse("response.created", session_id="conv_a")  # opens conv_a
    _emit_sse("response.created", session_id="conv_b")  # opens conv_b
    _emit_sse("response.created", session_id="conv_c")  # evicts conv_a (LRU)
    _flush_sse_sink()
    assert len(handler._fds) == 2
    assert "conv_a" not in handler._fds

    _emit_sse("response.completed", session_id="conv_a")  # reopens conv_a, appends
    _flush_sse_sink()
    conv_a = (_sse_dir(tmp_path) / "conv_a-sse.jsonl").read_text().splitlines()
    assert [json.loads(line)["event"] for line in conv_a] == [
        "response.created",
        "response.completed",
    ]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-a36160750f93a8"
)
def test_sse_file_sink_preserves_per_session_order(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, _reset_sse_file_sink: None
) -> None:
    # The async writer persists a session's events in emit order (however the
    # drain loop happens to batch them) and loses none under normal load.
    monkeypatch.setenv(dl.SSE_LOG_TO_FILE_ENV_VAR, "1")
    monkeypatch.setenv("TRIUNE_DATA_DIR", str(tmp_path))
    dl.attach_sse_file_sink(source="server", level=logging.INFO)

    for i in range(500):
        _emit_sse("response.output_text.delta", session_id="conv_x", sequence_number=i)
    _flush_sse_sink()

    lines = (_sse_dir(tmp_path) / "conv_x-sse.jsonl").read_text().splitlines()
    assert [json.loads(line)["attrs"]["sequence_number"] for line in lines] == list(range(500))


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-062e4db330ad16"
)
def test_sse_file_sink_is_independent_of_sender_and_stops_propagation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, _reset_sse_file_sink: None
) -> None:
    # File sink on, custom sender off: SSE logging is still enabled, and the
    # SSE logger must not propagate (so events never reach the on-disk/stderr logs).
    monkeypatch.setattr(dl, "_active_sink", None)
    monkeypatch.setenv(dl.SSE_LOG_TO_FILE_ENV_VAR, "1")
    monkeypatch.setenv("TRIUNE_DATA_DIR", str(tmp_path))
    dl.attach_sse_file_sink(source="server", level=logging.INFO)

    assert not dl.debug_sink_enabled()
    assert dl.sse_logging_enabled()
    assert logging.getLogger(dl.SSE_LOGGER_NAME).propagate is False


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-8003a418b1785b"
)
def test_sse_file_sink_attach_is_idempotent(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, _reset_sse_file_sink: None
) -> None:
    monkeypatch.setenv(dl.SSE_LOG_TO_FILE_ENV_VAR, "1")
    monkeypatch.setenv("TRIUNE_DATA_DIR", str(tmp_path))
    dl.attach_sse_file_sink(source="server", level=logging.INFO)
    dl.attach_sse_file_sink(source="server", level=logging.INFO)
    sse_logger = logging.getLogger(dl.SSE_LOGGER_NAME)
    handlers = [h for h in sse_logger.handlers if isinstance(h, dl.SseFileHandler)]
    assert len(handlers) == 1


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-7dcb3d22ccb97f"
)
async def test_runner_log_scope_isolates_tasks_and_threads_and_restores_context() -> None:
    import asyncio

    def row() -> dict[str, object]:
        record = logging.LogRecord("triune.test", logging.INFO, __file__, 1, "test", (), None)
        return dl.record_to_row(record, "server")

    async def launch(session_id: str, runner_id: str) -> dict[str, object]:
        with dl.runner_log_scope(session_id, runner_id):
            await asyncio.sleep(0)
            return await asyncio.to_thread(row)

    with dl.runner_log_scope(None, None):
        first, second = await asyncio.gather(launch("s1", "r1"), launch("s2", "r2"))
        assert first["session_id"] == "s1"
        assert first["attributes"]["runner_id"] == "r1"
        assert second["session_id"] == "s2"
        assert second["attributes"]["runner_id"] == "r2"
        assert row()["session_id"] is None
        assert "runner_id" not in row()["attributes"]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-427c268a88dadb"
)
def test_runner_defaults_and_explicit_child_attribution(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(dl.RUNNER_ID_ENV_VAR, "runner_env")
    monkeypatch.setenv(dl.PRIMARY_SESSION_ID_ENV_VAR, "parent")
    record = logging.LogRecord("triune.test", logging.INFO, __file__, 1, "test", (), None)
    with dl.runner_log_scope(None, None):
        assert dl.record_to_row(record, "runner")["attributes"]["runner_id"] == "runner_env"
        assert "runner_id" not in dl.record_to_row(record, "host")["attributes"]
        assert dl.record_to_row(record, "host")["session_id"] is None
        assert dl.record_to_row(record, "server")["session_id"] is None
        assert "runner_id" not in dl.record_to_row(record, "server")["attributes"]
        with dl.current_session_id_scope("child"):
            assert dl.record_to_row(record, "runner")["session_id"] == "child"
        record.session_id = "explicit_child"
        record.attributes = {"runner_id": "explicit_runner", "request_id": "explicit_request"}
        assert dl.record_to_row(record, "runner")["session_id"] == "explicit_child"
        assert dl.record_to_row(record, "runner")["attributes"]["runner_id"] == "explicit_runner"


def _sink_logger(name: str, sink: dl.DebugLogHandler) -> logging.Logger:
    """Return an isolated logger that writes only to *sink*.

    :param name: Logger name, unique per test.
    :param sink: Handler under test.
    :returns: Configured logger.
    """
    logger = logging.getLogger(name)
    logger.setLevel(logging.INFO)
    logger.propagate = False
    logger.addHandler(sink)
    return logger


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-a373334550b4de"
)
def test_close_drains_backlog_beyond_one_batch() -> None:
    """Shutdown sends every queued row, not just one batch, ending with the last.

    A crash row is logged last; a single-batch drain behind an in-flight upload
    would drop it once more than one batch is pending.
    """
    in_flight = threading.Event()
    release = threading.Event()
    delivered: list[str] = []

    def send(batch: list[dl.DebugLogRow]) -> None:
        if not in_flight.is_set():
            in_flight.set()
            release.wait(timeout=5.0)
        delivered.extend(str(row["message"]) for row in batch)

    sink = dl.DebugLogHandler("runner", send)
    logger = _sink_logger("test.debug_logging.backlog", sink)
    try:
        logger.info("first")
        assert in_flight.wait(timeout=5.0)
        for i in range(dl._BATCH_MAX_RECORDS + 50):
            logger.info("row %d", i)
        logger.critical("runner exiting: uncaught RuntimeError: boom")
        threading.Timer(0.1, release.set).start()
        sink.close(timeout=5.0)
    finally:
        logger.removeHandler(sink)

    assert len(delivered) == dl._BATCH_MAX_RECORDS + 52
    assert delivered[-1] == "runner exiting: uncaught RuntimeError: boom"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-AUDIT-20261203-082"
)
def test_close_wakes_idle_worker_promptly() -> None:
    """Closing an idle sink does not wait out the worker's flush interval."""
    sink = dl.DebugLogHandler("runner", lambda batch: None)
    started = time.monotonic()
    sink.close(timeout=5.0)
    assert time.monotonic() - started < dl._FLUSH_INTERVAL_S / 2


# ── bounded shutdown drain ──────────────────────────────────────────────────


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-2b87d75c0cba6a"
)
def test_close_drain_stops_at_the_deadline_and_counts_the_rest(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """A slow endpoint can't stretch close(); unsent rows are dropped and counted."""
    monkeypatch.setattr(dl, "_diag_last", {})
    caplog.set_level(logging.WARNING, logger=dl.__name__)
    delivered: list[str] = []
    gate = threading.Event()

    def slow_send(batch: list[dl.DebugLogRow]) -> None:
        gate.wait(timeout=5)
        time.sleep(0.2)
        delivered.extend(str(row["message"]) for row in batch)

    sink = dl.DebugLogHandler("runner", slow_send)
    logger = _sink_logger("test.debug_logging.bounded", sink)
    try:
        for i in range(500):
            logger.info("row %d", i)
        gate.set()
        started = time.monotonic()
        sink.close(timeout=0.5)
        elapsed = time.monotonic() - started
    finally:
        logger.removeHandler(sink)
    sink._thread.join(timeout=5)  # let a batch already being sent finish

    assert elapsed < 0.9
    (drop,) = [r for r in caplog.records if "shutdown deadline passed" in r.getMessage()]
    dropped = int(drop.getMessage().split("dropped ")[1].split(" ")[0])
    assert 0 < len(delivered) < 500
    assert len(delivered) + dropped == 500  # nothing both sent and dropped
