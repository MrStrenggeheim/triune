# Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Bounded provider observations stored with their authorized session, outside history."""

from __future__ import annotations

import hashlib
import json
import math
import threading
import time
from typing import Any, Literal

from omnigent.entities.conversation import Conversation
from omnigent.server.schemas import RuntimeNotice, RuntimeQuota
from omnigent.stores.conversation_store import ConversationStore

# Serialize each read-modify-write without blocking every chat on a store call.
_LOCKS = tuple(threading.RLock() for _ in range(64))


def notice_lock(session_id: str) -> threading.RLock:
    return _LOCKS[hash(session_id) % len(_LOCKS)]


def _digest(value: Any) -> str:
    return hashlib.sha256(
        json.dumps(value, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()[:24]


def _saved(conv: Conversation) -> dict[str, Any]:
    return conv.runtime_notice_state


def _source_kind(source: str, explicit: Any) -> Literal["native", "sdk", "unknown"]:
    if isinstance(explicit, str) and explicit in {"native", "sdk", "unknown"}:
        return explicit
    if source.startswith("claude-sdk:"):
        return "sdk"
    if source.startswith("claude-native:"):
        return "native"
    return "unknown"


def _finite_number(value: Any) -> float | None:
    if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value):
        return float(value)
    return None


def _window_time(values: dict[str, Any], fallback: float) -> float:
    observed_at = _finite_number(values.get("observed_at"))
    return fallback if observed_at is None else observed_at


def _limit_id(value: Any) -> str | None:
    if (
        isinstance(value, str)
        and 0 < len(value) <= 256
        and value.isprintable()
        and value.strip() == value
    ):
        return value
    return None


def _codex_limits(state: dict[str, Any]) -> dict[str, Any]:
    """Only an explicit limitId links the root snapshot to a named bucket."""
    root = state.get("rateLimits")
    named = state.get("rateLimitsByLimitId")
    limits: dict[str, Any] = {}
    if isinstance(root, dict):
        limits[_limit_id(root.get("limitId")) or "quota"] = {
            key: dict(value)
            for key in ("primary", "secondary")
            if isinstance(value := root.get(key), dict)
        }
    if isinstance(named, dict):
        for limit, snapshot in list(named.items())[-16:]:
            if not _limit_id(limit) or not isinstance(snapshot, dict):
                continue
            bucket = limits.setdefault(limit, {})
            for name in ("primary", "secondary"):
                window = snapshot.get(name)
                if isinstance(window, dict):
                    values = bucket.setdefault(name, {})
                    reset = _finite_number(window.get("resetsAt"))
                    if reset is not None and values.get("resetsAt") not in (None, reset):
                        values.pop("usedPercent", None)
                    values.update(
                        {key: value for key, value in window.items() if value is not None}
                    )
    return limits


def _claude_windows(limits: dict[str, Any], observed_at: float) -> dict[str, dict[str, float]]:
    """Keep the usable fields of each window in a native Claude snapshot."""
    windows = {}
    for name in ("five_hour", "seven_day"):
        raw = limits.get(name)
        if not isinstance(raw, dict):
            continue
        used = _finite_number(raw.get("used_percentage"))
        reset = _finite_number(raw.get("resets_at"))
        values = {}
        if used is not None and 0 <= used <= 100:
            values["used_percentage"] = used
        if reset is not None:
            values["resets_at"] = reset
        if values:
            values["observed_at"] = _window_time(raw, observed_at)
            windows[name] = values
    return windows


def _quota_state(
    provider: str, previous: dict[str, Any], state: dict[str, Any], observed_at: float
) -> dict[str, Any]:
    """Bound sparse accumulation to the fields this observer actually uses."""
    if provider == "claude":
        # Native snapshots are complete: a missing window is no longer reported.
        if isinstance(limits := state.get("rate_limits"), dict):
            return {"rate_limits": _claude_windows(limits, observed_at)}
        current = {
            key: state[key]
            for key in ("status", "resets_at", "rate_limit_type", "utilization")
            if state.get(key) is not None
        }
        saved = dict(previous)
        limit = current.get("rate_limit_type")
        if limit is not None and limit != saved.get("rate_limit_type"):
            saved.pop("resets_at", None)
            saved.pop("utilization", None)
        if "resets_at" in current and current["resets_at"] != saved.get("resets_at"):
            saved.pop("utilization", None)
        return {**saved, **current}

    limits = _codex_limits(previous)
    for limit, snapshot in _codex_limits(state).items():
        bucket = limits.pop(limit, {})
        for name, window in snapshot.items():
            if not isinstance(window, dict):
                continue
            values = bucket.setdefault(name, {})
            reset = _finite_number(window.get("resetsAt"))
            if reset is not None and reset != values.get("resetsAt"):
                values.pop("usedPercent", None)
                values.update(resetsAt=reset, observed_at=observed_at)
            used = _finite_number(window.get("usedPercent"))
            if used is not None and 0 <= used <= 100:
                values.update(usedPercent=used, observed_at=observed_at)
            duration = _finite_number(window.get("windowDurationMins"))
            if duration is not None and duration >= 0:
                values["windowDurationMins"] = duration
        limits[limit] = bucket
    result: dict[str, Any] = {"rateLimitsByLimitId": dict(list(limits.items())[-16:])}
    allowed = state.get("ordinaryUsageAllowed")
    if not isinstance(allowed, bool):
        allowed = previous.get("ordinaryUsageAllowed")
    if isinstance(allowed, bool):
        result["ordinaryUsageAllowed"] = allowed
    return result


def observe_runtime_notice(
    store: ConversationStore, session_id: str, observation: dict[str, Any]
) -> bool:
    return save_runtime_notice(store, session_id, observation) is not None


def save_runtime_notice(
    store: ConversationStore,
    session_id: str,
    observation: dict[str, Any],
    *,
    expected_runner_id: str | None = None,
) -> Conversation | None:
    """Apply one authenticated adapter observation; never infer account identity from text."""
    provider = observation.get("provider")
    source = observation.get("source_instance")
    kind = observation.get("kind")
    sequence = observation.get("sequence")
    if (
        provider not in {"codex", "claude"}
        or not isinstance(source, str)
        or not 0 < len(source) <= 256
        or kind not in {"account", "rate_limit", "nativeNotification"}
        or not isinstance(sequence, int)
        or isinstance(sequence, bool)
        or sequence < 0
    ):
        raise ValueError("Invalid runtime notice observation")
    state = observation.get("state", {})
    if not isinstance(state, dict) or len(json.dumps(state)) > 32000:
        raise ValueError("Invalid runtime notice state")
    if (
        provider == "claude"
        and kind == "nativeNotification"
        and state.get("notification_type") == "idle_prompt"
    ):
        return None
    with notice_lock(session_id):
        conv = store.get_conversation(session_id)
        if conv is None or (
            expected_runner_id is not None and conv.runner_id != expected_runner_id
        ):
            return None
        saved = _saved(conv)
        previous = saved.get(provider, {})
        if not isinstance(previous, dict) or previous.get("runner_id") != conv.runner_id:
            previous = {}
        observed_at = observation.get("observed_at", time.time())
        if (
            not isinstance(observed_at, (int, float))
            or isinstance(observed_at, bool)
            or not math.isfinite(observed_at)
        ):
            raise ValueError("Invalid runtime notice timestamp")
        # Claude's hooks and status line are separate feeds: order each by itself.
        sequences = (
            dict(previous.get("sequences") or {})
            if provider == "claude" and previous.get("source") == source
            else {}
        )
        last_sequence = sequences.get(kind, -1) if sequences else previous.get("sequence", -1)
        if previous.get("source") == source and sequence <= last_sequence:
            return None
        if observed_at < previous.get("observed_at", 0) and (
            previous.get("source") != source or (provider == "codex" and kind == "rate_limit")
        ):
            return None
        account = observation.get("account")
        native_session = observation.get("native_session_id")
        if provider == "codex":
            # This is one captured parent's runtime observation, not a provider account ID.
            epoch = observation.get("scope_epoch")
            scope = (
                _digest(
                    [
                        source,
                        conv.runner_id,
                        session_id,
                        epoch,
                        account,
                        observation.get("workspace_routing"),
                    ]
                )
                if observation.get("scope_kind") == "captured_parent"
                and isinstance(epoch, str)
                and 0 < len(epoch) <= 256
                and isinstance(account, dict)
                and account.get("type") == "chatgpt"
                else None
            )
        else:
            scope = (
                _digest([source, native_session])
                if isinstance(native_session, str) and native_session
                else None
            )
        same_scope = scope is not None and previous.get("scope") == scope
        entry = {
            "runner_id": conv.runner_id,
            "source": source,
            "source_kind": _source_kind(source, observation.get("source_kind")),
            "scope": scope,
            "sequence": sequence,
            "observed_at": observed_at,
            "state": _quota_state(
                provider, previous.get("state", {}) if same_scope else {}, state, observed_at
            )
            if kind == "rate_limit"
            else {},
            "notifications": previous.get("notifications", []) if same_scope else [],
        }
        if kind == "nativeNotification" and scope is not None:
            message = state.get("message")
            if not isinstance(message, str) or not message.strip():
                raise ValueError("Notification requires observed message text")
            key = observation.get("source_event_id") or _digest(
                [state.get("notification_type"), message]
            )
            row = {
                "key": str(key)[:256],
                "message": message[:8000],
                "title": str(state.get("title") or "Claude notification")[:256],
                "created_at": observed_at,
                "native_subtype": (
                    str(state["notification_type"])[:256]
                    if isinstance(state.get("notification_type"), str)
                    and state["notification_type"]
                    else None
                ),
                "request_id": (
                    str(state["request_id"])[:256]
                    if isinstance(state.get("request_id"), str) and state["request_id"]
                    else None
                ),
                "blocking": state.get("blocking")
                if isinstance(state.get("blocking"), bool)
                else None,
            }
            entry["notifications"] = [
                *[old for old in entry["notifications"] if old.get("key") != row["key"]],
                row,
            ][-32:]
            entry["state"] = previous.get("state", {}) if same_scope else {}
        if provider == "claude":
            entry["sequences"] = {**sequences, kind: sequence}
        if kind == "account" and provider == "codex":
            entry["notifications"] = []
        saved[provider] = entry
        return conv if store.set_runtime_notice_state(session_id, saved) else None


def runtime_quotas(conv: Conversation) -> list[RuntimeQuota]:
    """Project current, scoped provider quota observations separately from notices."""
    quotas: list[RuntimeQuota] = []
    for provider, entry in _saved(conv).items():
        if (
            provider not in {"codex", "claude"}
            or not isinstance(entry, dict)
            or not entry.get("scope")
            or entry.get("runner_id") != conv.runner_id
        ):
            continue
        state = entry.get("state", {})
        observed_at = _finite_number(entry.get("observed_at"))
        if not isinstance(state, dict) or observed_at is None:
            continue
        source_kind = _source_kind(str(entry.get("source") or ""), entry.get("source_kind"))
        if provider == "codex":
            allowed = state.get("ordinaryUsageAllowed")
            status = "allowed" if allowed is True else "unavailable" if allowed is False else None
            for limit, snapshot in _codex_limits(state).items():
                if not isinstance(snapshot, dict):
                    continue
                for window in ("primary", "secondary"):
                    values = snapshot.get(window)
                    if not isinstance(values, dict):
                        continue
                    used = _finite_number(values.get("usedPercent"))
                    reset = _finite_number(values.get("resetsAt"))
                    duration = _finite_number(values.get("windowDurationMins"))
                    if used is not None and not 0 <= used <= 100:
                        used = None
                    if duration is not None and duration < 0:
                        duration = None
                    quotas.append(
                        RuntimeQuota(
                            id=_digest([provider, entry["scope"], limit, window]),
                            provider=provider,
                            window=f"{limit}:{window}",
                            used_percent=used,
                            reset_at=reset,
                            window_minutes=duration,
                            status=status,
                            observed_at=_window_time(values, observed_at),
                            source_kind=source_kind,
                        )
                    )
        elif isinstance(limits := state.get("rate_limits"), dict):
            for window, values in _claude_windows(limits, observed_at).items():
                quotas.append(
                    RuntimeQuota(
                        id=_digest([provider, entry["scope"], window]),
                        provider=provider,
                        window=window,
                        used_percent=values.get("used_percentage"),
                        reset_at=values.get("resets_at"),
                        observed_at=values["observed_at"],
                        source_kind=source_kind,
                    )
                )
        else:
            status = state.get("status")
            if status not in {"allowed", "allowed_warning", "rejected"}:
                continue
            utilization = _finite_number(state.get("utilization"))
            used = utilization * 100 if utilization is not None else None
            if used is not None and not 0 <= used <= 100:
                used = None
            window = str(state.get("rate_limit_type") or "quota")[:256]
            quotas.append(
                RuntimeQuota(
                    id=_digest([provider, entry["scope"], window]),
                    provider=provider,
                    window=window,
                    used_percent=used,
                    reset_at=_finite_number(state.get("resets_at")),
                    window_minutes=None,
                    status=status,
                    observed_at=observed_at,
                    source_kind=source_kind,
                )
            )
    return quotas[-32:]


def runtime_notices(conv: Conversation, *, now: float | None = None) -> list[RuntimeNotice]:
    """Render saved facts only; elapsed reset time does not establish recovered quota."""
    now = time.time() if now is None else now
    notices = []
    for provider, entry in _saved(conv).items():
        if (
            provider not in {"codex", "claude"}
            or not isinstance(entry, dict)
            or not entry.get("scope")
            or entry.get("runner_id") != conv.runner_id
        ):
            continue
        state = entry.get("state", {})
        source_kind = _source_kind(str(entry.get("source") or ""), entry.get("source_kind"))
        windows: list[
            tuple[str, str, str, Literal["info", "warning", "error"], float | None, dict[str, Any]]
        ] = []
        if provider == "codex":
            if state.get("ordinaryUsageAllowed") is False:
                windows.append(
                    (
                        "ordinary-usage",
                        "Codex usage limit",
                        "Provider reports ordinary included usage is unavailable.",
                        "error",
                        None,
                        {},
                    )
                )
            for limit, snapshot in _codex_limits(state).items():
                if not isinstance(snapshot, dict):
                    continue
                for window in ("primary", "secondary"):
                    values = snapshot.get(window)
                    if isinstance(values, dict):
                        used = values.get("usedPercent")
                        if (
                            isinstance(used, (int, float))
                            and not isinstance(used, bool)
                            and 0 <= used <= 100
                        ):
                            if used < 90:
                                continue
                            windows.append(
                                (
                                    f"{limit}:{window}",
                                    f"Codex {window} usage",
                                    f"{used:g}% of the observed limit used.",
                                    "error"
                                    if used >= 100
                                    else "warning"
                                    if used >= 90
                                    else "info",
                                    values.get("resetsAt"),
                                    values,
                                )
                            )
        elif state.get("status") in {"allowed_warning", "rejected"}:
            status = state["status"]
            windows.append(
                (
                    str(state.get("rate_limit_type") or "quota"),
                    "Claude usage limit",
                    {
                        "allowed_warning": "Provider reports usage is approaching its limit.",
                        "rejected": "Provider reports the usage limit was reached.",
                    }[status],
                    "error" if status == "rejected" else "warning",
                    state.get("resets_at"),
                    state,
                )
            )
        for window, title, message, severity, reset, values in windows:
            reset = _finite_number(reset)
            observed_at = _window_time(values, entry["observed_at"])
            if reset is not None and reset <= now:
                message += (
                    " The observed reset time has passed; current availability is unconfirmed."
                )
            notices.append(
                RuntimeNotice(
                    id=_digest([provider, entry["scope"], window]),
                    revision=_digest([severity, reset, values.get("windowDurationMins")]),
                    title=title,
                    message=message,
                    severity=severity,
                    provider=provider,
                    category="quota",
                    source_kind=source_kind,
                    created_at=observed_at,
                    observed_at=observed_at,
                    reset_at=reset,
                    requires_action=False,
                )
            )
        for row in entry.get("notifications", []):
            if provider == "claude" and row.get("native_subtype") == "idle_prompt":
                continue
            notices.append(
                RuntimeNotice(
                    id=_digest([provider, entry["scope"], row["key"]]),
                    revision=_digest(row["message"]),
                    title=row["title"],
                    message=row["message"],
                    severity="info",
                    provider=provider,
                    category="provider",
                    source_kind=source_kind,
                    native_subtype=row.get("native_subtype"),
                    request_id=row.get("request_id"),
                    blocking=row.get("blocking"),
                    observed_at=row["created_at"],
                    created_at=row["created_at"],
                    requires_action=row.get("blocking") is True,
                )
            )
    return notices[-32:]
