# Modified for Triune.
from __future__ import annotations

import logging
import sys
from typing import Any

from slack_bolt.adapter.socket_mode.aiohttp import AsyncSocketModeHandler
from slack_bolt.async_app import AsyncApp

from triune_slack.approvals import (
    ACTION_APPROVE,
    ACTION_DENY,
    ACTION_FORM_ANSWER,
    ACTION_FORM_CANCEL,
    ACTION_FORM_SUBMIT,
    route_elicitation_click,
)
from triune_slack.auth_manager import AuthManager, pack_user_key
from triune_slack.config import ConfigError, load_settings
from triune_slack.service import SlackTriuneService
from triune_slack.setup import SetupFlow
from triune_slack.store import SQLiteStore
from triune_slack.tokens import EncryptedTokenStore, InMemoryTokenStore, TokenStore
from triune_slack.triune import TriuneClientPool


async def run() -> None:
    # A missing/invalid config raises ConfigError with an operator-friendly,
    # pre-formatted message. Print it plainly and exit non-zero — no traceback,
    # no logging setup (which hasn't run yet). SystemExit(2) is the conventional
    # "usage/config" exit code and is what the foreground CLI surfaces.
    try:
        settings = load_settings()
    except ConfigError as exc:
        print(f"triune-slack: {exc}", file=sys.stderr)
        raise SystemExit(2) from None
    level = getattr(logging, settings.log_level.upper(), logging.INFO)
    logging.basicConfig(
        level=level,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
        force=True,
    )
    # HTTP request lines include login tickets and Slack debug payloads include
    # the complete approval link. Keep both out of service logs.
    for name in ("httpx", "httpcore", "slack_sdk", "slack_bolt"):
        logging.getLogger(name).setLevel(max(level, logging.WARNING))
    logger = logging.getLogger(__name__)
    logger.info("Starting Triune Slack bot")

    store = SQLiteStore(settings.database_path)
    await store.initialize()

    # Delegated auth (RFC 8628): per-user tokens for auth-enabled servers.
    # With an encryption key, tokens persist to disk encrypted at rest. Without
    # one, they live only in memory — the integration still works, but tokens
    # are lost on restart so users re-authenticate. We never write bearer
    # credentials to disk in the clear.
    token_store: TokenStore
    if settings.token_encryption_key:
        token_store = EncryptedTokenStore(settings.database_path, settings.token_encryption_key)
    else:
        logger.warning(
            "TRIUNE_SLACK_TOKEN_ENCRYPTION_KEY not set — delegated tokens will "
            "be kept in memory only and lost on restart (users re-authenticate). "
            "Set the key to persist them encrypted at rest."
        )
        token_store = InMemoryTokenStore()
    await token_store.initialize()

    # The bot talks to one operator-configured Triune server
    # (settings.server_url) — never a user-supplied URL. The pool holds one
    # client per (server, packed-user) carrying that user's delegated bearer
    # token. Created first so the auth manager can invalidate a cached client
    # the moment a token is stored/removed (login/logout).
    pool = TriuneClientPool()

    async def _on_token_changed(team_id: str, user_id: str, server_url: str) -> None:
        await pool.invalidate(server_url, pack_user_key(team_id, user_id))

    auth_manager = AuthManager(
        token_store,
        on_token_changed=_on_token_changed,
        client_secret=settings.device_client_secret,
    )
    pool.set_auth_resolver(auth_manager.resolve_auth)

    setup = SetupFlow(
        store=store,
        pool=pool,
        server_url=settings.server_url,
        auth_manager=auth_manager,
        default_agent_id=settings.default_agent_id,
        default_host_type=settings.default_host_type,
    )
    service = SlackTriuneService(
        store=store,
        pool=pool,
        setup=setup,
        server_url=settings.server_url,
    )

    app = AsyncApp(token=settings.slack_bot_token)
    setup.register(app)
    register_handlers(app, service)
    _register_error_handler(app, logger)

    handler = AsyncSocketModeHandler(app, settings.slack_app_token)
    try:
        logger.info("Connecting to Slack Socket Mode")
        await handler.start_async()  # type: ignore[no-untyped-call]
    except Exception:
        # The initial reach-out to Slack (apps.connections.open over HTTPS, then
        # the wss:// socket) is the most likely outbound failure — restricted
        # egress, DNS, or a bad app token. Log it explicitly with a traceback so
        # it's not swallowed into a generic "failed to start" upstream.
        logger.exception("Could not connect to Slack Socket Mode")
        raise
    finally:
        logger.info("Shutting down Triune Slack bot")
        await service.shutdown()
        # Cancel any in-flight login poll tasks (and their httpx
        # clients) so they aren't abandoned mid-poll.
        await auth_manager.shutdown()
        await pool.aclose_all()


def _register_error_handler(app: AsyncApp, logger: logging.Logger) -> None:
    """Log any listener/API error Bolt would otherwise swallow at DEBUG.

    Without a registered handler, Bolt logs unhandled listener exceptions at a
    level that's easy to miss and returns a generic ack. This surfaces every
    one (including outbound Web API failures inside a handler) with a traceback.
    """

    @app.error
    async def _on_error(error: Exception, body: dict[str, Any]) -> None:
        logger.error(
            "Unhandled Slack listener error: %s; body_type=%s",
            error,
            body.get("type"),
            exc_info=(type(error), error, error.__traceback__),
        )


def register_handlers(app: AsyncApp, service: SlackTriuneService) -> None:
    @app.event("app_mention")
    async def handle_app_mention(
        body: dict[str, Any],
        event: dict[str, Any],
        client: Any,
        context: dict[str, Any],
    ) -> None:
        await service.handle_app_mention(body=body, event=event, client=client, context=context)

    @app.event("message")
    async def handle_message(
        body: dict[str, Any],
        event: dict[str, Any],
        client: Any,
        context: dict[str, Any],
    ) -> None:
        if not body.get("team_id") and not event.get("team"):
            return
        await service.handle_message(body=body, event=event, client=client, context=context)

    @app.action(ACTION_APPROVE)
    async def handle_approve(ack: Any, body: dict[str, Any], client: Any) -> None:
        await ack()
        await route_elicitation_click(service, client, body, accepted=True)

    @app.action(ACTION_DENY)
    async def handle_deny(ack: Any, body: dict[str, Any], client: Any) -> None:
        await ack()
        await route_elicitation_click(service, client, body, accepted=False)

    @app.action(ACTION_FORM_SUBMIT)
    async def handle_form_submit(ack: Any, body: dict[str, Any], client: Any) -> None:
        await ack()
        await route_elicitation_click(service, client, body, accepted=True, is_form_submit=True)

    @app.action(ACTION_FORM_CANCEL)
    async def handle_form_cancel(ack: Any, body: dict[str, Any], client: Any) -> None:
        await ack()
        await route_elicitation_click(service, client, body, accepted=False, is_form_submit=True)

    @app.action(ACTION_FORM_ANSWER)
    async def handle_form_answer(ack: Any) -> None:
        # Radio/checkbox selection changes are read from state.values at submit
        # time; ack each change so Slack doesn't flag an unhandled interaction.
        await ack()
