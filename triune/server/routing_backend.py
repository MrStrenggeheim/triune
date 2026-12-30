# Modified for Triune.
"""Select the configured external router or the local model judge."""

from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Literal

if TYPE_CHECKING:
    from triune.server.smart_routing import RoutingClient, RoutingResult

_logger = logging.getLogger(__name__)

RouterSource = Literal["external", "oss-llm"]


@dataclass(frozen=True)
class RoutingBackends:
    """The routing clients this deployment has, by source.

    :param external: The external ``routes:select`` client, or ``None``.
    :param local: The built-in judge, or ``None``.
    """

    external: RoutingClient | None = None
    local: RoutingClient | None = None

    def any(self) -> RoutingClient | None:
        """Return the primary configured router.

        :returns: The external client, else the local one, else ``None``.
        """
        return self.external or self.local


def usable_external(backends: RoutingBackends) -> RoutingClient | None:
    """The external client, unless it has latched a permanent failure.

    :param backends: The deployment's configured clients.
    :returns: The external client when it can still answer, else ``None``.
    """
    client = backends.external
    if client is None or getattr(client, "permanently_unavailable", False):
        return None
    return client


@dataclass(frozen=True)
class RouterChoice:
    """A selected router and the source name to stamp on its decision.

    :param client: The routing client to call.
    :param source: Which source *client* is, e.g. ``"external"``.
    """

    client: RoutingClient
    source: RouterSource


def select_router(backends: RoutingBackends) -> RouterChoice | None:
    """Prefer the configured external service while it is available."""
    external = usable_external(backends)
    if external is not None:
        return RouterChoice(client=external, source="external")
    if backends.local is not None:
        return RouterChoice(client=backends.local, source="oss-llm")
    return None


@dataclass(frozen=True)
class RoutedCall:
    """The answer one routing call got, and who gave it.

    :param result: The verdict, or ``None`` when nothing could answer.
    :param source: Which router answered (or was asked last).
    :param client: The client asked last, so the caller can read its
        ``last_error`` for the reason behind a ``None`` *result*.
    """

    result: RoutingResult | None
    source: RouterSource
    client: RoutingClient


async def route_with_fallback(
    backends: RoutingBackends,
    message: str,
    available_models: dict[str, list[str]],
) -> RoutedCall | None:
    """Call the deployment's router, falling back to the judge when it fails.

    :param backends: The deployment's configured clients.
    :param message: The task text to route on.
    :param available_models: Harness id → candidate model ids.
    :returns: The answer, or ``None`` when no backend is configured at all.
    :raises Exception: Whatever the client that answered last raised — the
        external one only when there is no judge to fall back to, so each
        caller's existing fail-open handling still sees it.
    """
    choice = select_router(backends)
    if choice is None:
        return None
    if choice.source != "external" or backends.local is None:
        return RoutedCall(
            result=await choice.client.route(message, available_models),
            source=choice.source,
            client=choice.client,
        )
    try:
        result = await choice.client.route(message, available_models)
    except Exception:  # the judge is the fallback for any failure
        _logger.warning(
            "routing: the external router raised; falling back to the built-in judge",
            exc_info=True,
        )
    else:
        if result is not None:
            return RoutedCall(result=result, source="external", client=choice.client)
        _logger.info(
            "routing: the external router gave no verdict (%s); "
            "falling back to the built-in judge",
            getattr(choice.client, "last_error", None),
        )
    return RoutedCall(
        result=await backends.local.route(message, available_models),
        source="oss-llm",
        client=backends.local,
    )


def backends_from_caps(caps: Any) -> RoutingBackends:  # type: ignore[explicit-any]  # RuntimeCaps-shaped
    """Read a deployment's routing backends off its caps.

    Prefers the explicit :attr:`~triune.runtime.caps.RuntimeCaps.routing_backends`.
    Absent it, the legacy single ``routing_client`` is classified by type — an
    :class:`~triune.server.smart_routing.ExternalRoutingClient` is the external
    source, anything else is treated as the local judge.

    :param caps: A ``RuntimeCaps`` (or structural equivalent), or ``None``.
    :returns: The configured backends; all-``None`` when nothing is set.
    """
    if caps is None:
        return RoutingBackends()
    backends = getattr(caps, "routing_backends", None)
    if isinstance(backends, RoutingBackends):
        return backends
    client = getattr(caps, "routing_client", None)
    if client is None:
        return RoutingBackends()
    from triune.server.smart_routing import ExternalRoutingClient

    if isinstance(client, ExternalRoutingClient):
        return RoutingBackends(external=client)
    return RoutingBackends(local=client)


def _managed_llm_capability(caps: Any) -> bool:  # type: ignore[explicit-any]  # RuntimeCaps-shaped
    """Whether a managed deployment registered its policy-LLM factory.

    The factory means the deployment has LLM capability and supplies its own
    :class:`~triune.server.smart_routing.RoutingClient` later, so routing is
    available even though no client is on the caps yet.
    """
    return caps is not None and getattr(caps, "policy_llm_connection_factory", None) is not None


def routing_sources(caps: Any) -> dict[str, bool]:  # type: ignore[explicit-any]  # RuntimeCaps
    """Report which routers this deployment can answer a routing call with.

    After a permanent failure, ``/v1/info`` stops advertising the external
    service until the next process start.

    :param caps: A ``RuntimeCaps`` (or structural equivalent), or ``None``.
    :returns: ``{"external": ..., "oss": ...}`` — ``"external"`` is the
        configured routing service, ``"oss"`` the built-in judge
        (or a managed factory that will supply one).
    """
    backends = backends_from_caps(caps)
    return {
        "external": usable_external(backends) is not None,
        "oss": backends.local is not None or _managed_llm_capability(caps),
    }


def routing_available(caps: Any) -> bool:  # type: ignore[explicit-any]  # RuntimeCaps-shaped
    """Whether this deployment can route at all, from ANY source.

    The single "is routing configured" gate. It is exactly "some source can
    answer", so it can never disagree with :func:`routing_sources` — the drift
    that let a deployment configuring only ``routing_backends`` report routing
    off while the server routed anyway.

    :param caps: A ``RuntimeCaps`` (or structural equivalent), or ``None``.
    :returns: ``True`` when at least one router can answer.
    """
    return any(routing_sources(caps).values())
