# Modified for Triune; inherited notices remain applicable.
"""Content-free correlation for web messages delivered to native harnesses."""

from __future__ import annotations

import contextlib
import logging
import re
from collections.abc import Iterator, Mapping
from contextvars import ContextVar

_IDENTIFIERS = {
    "input_stable_id": re.compile(r"[0-9a-f]{32}"),
    "pending_id": re.compile(r"pending_[0-9a-f]{32}"),
    "delivery_attempt_id": re.compile(r"[0-9a-f]{32}"),
}
INPUT_FIELDS = frozenset((*_IDENTIFIERS, "input_enqueued_at_ms", "input_origin_kind"))
_DETAIL_IDS = frozenset(
    {
        "response_id",
        "item_id",
        "error_item_id",
        "matched_item_id",
        "matched_response_id",
        "matched_pending_id",
        "thread_id",
        "native_turn_id",
        "requested_native_turn_id",
        "native_rpc_attempt_id",
        "initial_thread_id",
        "initial_native_turn_id",
        "lifecycle_response_id",
    }
)
_DETAIL_LABELS = frozenset(
    {
        "last_delivery_stage",
        "outcome",
        "stage",
        "error_code",
        "exception_type",
        "cancellation_reason",
        "match_method",
        "harness",
        "cause_class",
        "reason_code",
    }
)
_DETAIL_ID_PATTERN = re.compile(r"[A-Za-z0-9_.:-]{1,256}")
_DETAIL_LABEL_PATTERN = re.compile(r"[A-Za-z0-9_.:-]{1,64}")
_input_context: ContextVar[dict[str, object] | None] = ContextVar(
    "native_input_delivery", default=None
)


def input_attributes(source: Mapping[str, object] | None) -> dict[str, str | int]:
    """Keep server-issued input identity, enqueue time, and structured application origin."""
    attrs: dict[str, str | int] = {}
    if source is None:
        return attrs
    for key, pattern in _IDENTIFIERS.items():
        value = source.get(key)
        if isinstance(value, str) and pattern.fullmatch(value):
            attrs[key] = value
    communication = source.get("communication")
    origin = source.get("input_origin_kind")
    if isinstance(communication, dict):
        origin = communication.get("kind")
    if "input_stable_id" in attrs and origin in ("system", "peer"):
        attrs["input_origin_kind"] = origin
    enqueued_at = source.get("input_enqueued_at_ms")
    if (
        isinstance(enqueued_at, int)
        and not isinstance(enqueued_at, bool)
        and 0 < enqueued_at < 10**15
    ):
        attrs["input_enqueued_at_ms"] = enqueued_at
    return attrs


def failed_event_undelivered(event: Mapping[str, object]) -> bool:
    """
    Return whether a ``response.failed`` event says the harness never received the message.

    The harness sets ``undelivered`` on the error when the turn failed before
    delivery (a launcher sign-in prompt, a missing bridge, a prompt that never
    rendered). A failure after the harness may have accepted the message must
    not settle anything: its own mirror can still arrive.
    """
    raw_response = event.get("response")
    raw_error = raw_response.get("error") if isinstance(raw_response, dict) else None
    if not isinstance(raw_error, dict):
        raw_error = event.get("error")
    return isinstance(raw_error, dict) and raw_error.get("undelivered") is True


def diagnostic_attributes(source: Mapping[str, object]) -> dict[str, object]:
    """Allow named identifiers, short code values, and bounded integers; reject content."""
    attrs: dict[str, object] = dict(input_attributes(source))
    for keys, pattern in (
        (_DETAIL_IDS, _DETAIL_ID_PATTERN),
        (_DETAIL_LABELS, _DETAIL_LABEL_PATTERN),
    ):
        for key in keys & source.keys():
            value = source[key]
            if value is None or (isinstance(value, str) and pattern.fullmatch(value)):
                attrs[key] = value
    for key in ("pending_age_ms", "rpc_error_code"):
        value = source.get(key)
        minimum = 0 if key == "pending_age_ms" else -(2**31)
        if isinstance(value, int) and not isinstance(value, bool) and minimum <= value < 10**15:
            attrs[key] = value
    return attrs


@contextlib.contextmanager
def input_delivery_scope(
    source: Mapping[str, object] | None, *, response_id: str | None = None
) -> Iterator[None]:
    """Bind one input, including across to_thread, without inheriting another input's IDs."""
    attrs: dict[str, object] = dict(input_attributes(source))
    if attrs and response_id is not None and _DETAIL_ID_PATTERN.fullmatch(response_id):
        attrs["response_id"] = response_id
    token = _input_context.set(attrs)
    try:
        yield
    finally:
        _input_context.reset(token)


def current_input_attributes() -> dict[str, object]:
    """Return a copy so one diagnostic cannot change another's correlation."""
    return dict(_input_context.get() or {})


def with_input_attributes(
    extra: dict[str, object], source: Mapping[str, object] | None = None
) -> dict[str, object]:
    """Add input identity to an existing structured log without replacing its other fields."""
    existing = extra.get("attributes")
    extra["attributes"] = {
        **(existing if isinstance(existing, dict) else {}),
        **(current_input_attributes() if source is None else input_attributes(source)),
    }
    return extra


def log_input_event(
    logger: logging.Logger,
    event_name: str,
    *,
    session_id: str | None = None,
    attributes: Mapping[str, object] | None = None,
    **fields: object,
) -> None:
    """Emit only allowed ID/code fields; callers must never use them for message content."""
    try:
        # Hooks import native modules at startup; load the logging sink only on use.
        from omnigent.debug_logging import debug_event

        correlation = current_input_attributes() if attributes is None else dict(attributes)
        if not correlation:
            return
        extra = debug_event(event_name, session_id=session_id)
        extra["attributes"] = diagnostic_attributes({**correlation, **fields})
        logger.info("%s", event_name, extra=extra)
    except Exception as exc:  # noqa: BLE001 — diagnostics must not interrupt delivery.
        with contextlib.suppress(Exception):
            logger.debug("Native input diagnostic could not be emitted (%s)", type(exc).__name__)
