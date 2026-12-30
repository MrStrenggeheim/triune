# Triune Slack Bot
<!-- Modified for Triune. -->

The Slack Socket Mode bot maps each Slack thread to one Triune session.
The operator sets the server in `TRIUNE_SERVER_URL`.
Each Slack user approves access to their own Triune account.

See [user journeys](docs/CUJS.md) for DM, channel and recovery behavior.

## Setup

Use a checkout and install the matching Slack package with `uv sync --locked --extra slack`.
The three-wheel server download excludes the separate Slack integration.

At [api.slack.com/apps](https://api.slack.com/apps), create an app from the [manifest](deploy/slack-app-manifest.yaml) in the intended Slack workspace.
The manifest enables Socket Mode, interactivity, event subscriptions and the `/triune` command.
Generate an app-level token with `connections:write` and install the app to obtain the bot token.
Continue with step 5.

Doing it by hand instead:

1. Create a Slack app with Socket Mode **and** Interactivity enabled (Socket
  Mode delivers the interactive button/modal payloads — no request URL needed).
2. Add the OAuth scopes and event subscriptions listed under **Required scopes**
   below.
3. Add a slash command `/triune` (Features → Slash Commands). In Socket Mode
  the request URL is ignored, so any placeholder works.
4. Install the app into the workspace.
5. Set the two Slack tokens (`TRIUNE_SLACK_BOT_TOKEN`,
   `TRIUNE_SLACK_APP_TOKEN`) and your Triune server URL
   (`TRIUNE_SERVER_URL`) as **environment variables**. If your server sets
   `TRIUNE_DEVICE_CLIENT_SECRET`, set the same value here so the bot is
   accepted as an authorized device-grant client. See **Configuration** below
   for how the bot reads config.
6. Run the bot — see **Running the bot** below.

## Required scopes

The bot uses two tokens, each carrying different scopes. These are mirrored in
[`deploy/slack-app-manifest.yaml`](deploy/slack-app-manifest.yaml) — change both
together.

### Bot token scopes (`TRIUNE_SLACK_BOT_TOKEN`, `xoxb-…`)

Add these under **OAuth & Permissions → Scopes → Bot Token Scopes**. All are
required for the bot's core behaviour:

| Scope | Why it's needed |
| --- | --- |
| `app_mentions:read` | Receive `app_mention` events — the only way the bot joins a channel thread. |
| `chat:write` | Post, delete, and stream replies (`chat.postMessage`, `chat.delete`, `chat.startStream`), including ephemeral setup nudges (`chat.postEphemeral`). |
| `im:write` | Open a DM with the user (`conversations.open`) to send the setup button and logout confirmation. |
| `im:history` | Read direct messages. DMs are a first-class entry point and do **not** fire `app_mention`, so without this the bot can't respond in DMs. |
| `commands` | Register and receive the `/triune` slash command. |
| `team:read` | Read the workspace name (`team.info`) to label the delegated-login request. |

**Channel history — add per channel type where the bot will run.** These back
the plain-`message` event; add only the ones matching where you'll use the bot:

| Scope | Channel type |
| --- | --- |
| `channels:history` | Public channels |
| `groups:history` | Private channels |
| `mpim:history` | Group DMs |

If you only use the bot via DMs and channel `@mention`s, `im:history` alone is
enough and the three channel-history scopes can be omitted.

### App-level token scope (`TRIUNE_SLACK_APP_TOKEN`, `xapp-…`)

| Scope | Why it's needed |
| --- | --- |
| `connections:write` | Open the Socket Mode connection. Socket Mode fails to connect without it. |

### Event subscriptions

Under **Event Subscriptions → Subscribe to bot events**, add:

- `app_mention`
- `message.im` (DMs)
- `message.channels` / `message.groups` / `message.mpim` — only for the channel
  types whose history scope you added above.



## Running the bot

With the `triune` CLI installed, the Slack bot is managed as a background daemon:

```bash
triune integration slack              # run in the foreground (Ctrl-C to stop)
triune integration slack --background # run in the background (detached)
triune integration slack status       # is the background bot running?
triune integration slack stop         # stop the background bot
triune integration slack logs         # print the background bot's log path
triune integration slack logs -f      # follow the log (like tail -f)
```

`triune integration slack --background` spawns a detached daemon and returns
immediately; `status`/`stop`/`logs` manage it. Running `--background` again
while it's already up is a no-op that reports the existing process.

### Configuration

Use [the environment template](.env.example) to configure your service manager.
For local development, supply a private environment file with `uv run --env-file .env triune integration slack`.
The bot reads only process environment variables.

- Set `TRIUNE_SERVER_URL` to the public HTTPS address shared by Slack users and the bot, including any reverse proxy base path.
  An example is `https://triune.example.org/team`.
  Only loopback addresses can use HTTP for local development.
  Embedded credentials, query strings and fragments are rejected.
- Provide the two Slack tokens through your secret manager.
  Set `TRIUNE_SLACK_TOKEN_ENCRYPTION_KEY` to persist encrypted credentials.
  Keep the database in a private persistent directory and use a separate `TRIUNE_SLACK_DATABASE_PATH` per deployment.
- Run a single foreground process under supervision with outbound HTTPS and WebSocket access.
  Socket Mode and the server-hosted consent page require no inbound callback on the bot.

**Moving from a separate enrollment service**

Stop the previous bot and revoke its grants at their issuer.
Remove `TRIUNE_SLACK_SERVER_AUTH`, previous client credentials, callback settings and signing keys.
Remove unused email and user lookup permissions from the Slack app.
Configure accounts or OIDC on the target server, start with a fresh bot database and have each user run `/triune`.
Keep the previous database separate so its credentials, host selections and thread mappings stay with the original deployment.

The bot lives in the separate `triune-slack` package, which must be installed
**in the same environment as** `triune` for the `triune integration slack` commands
to find it.
From the root of your Triune checkout, install the `slack` extra and activate that environment.

```bash
uv sync --locked --extra slack
. .venv/bin/activate
```

Set `LOG_LEVEL=DEBUG` to diagnose bot behavior.
Transport loggers stay at warning level or higher to protect approval links.

## Per-user setup flow

The first time a user interacts with the bot (a channel `@mention` or a DM)
without having configured, the bot DMs them a **Set up Triune** button and,
for channel mentions, drops an ephemeral pointer in the thread.

The button opens a modal that connects to the operator-configured server (no
URL to enter):

1. The bot checks the configured server.
   Open the login link in your own setup modal and approve only if the browser shows the same code.
   The same modal advances automatically after approval.
   If no host is available, the modal explains how to start one.
2. Pick the **agent** and **host** (both required) from menus populated by the
  server, and set the **workspace path** — an absolute directory on the host
   where each session's runner starts. It defaults to the selected host's home
   directory (resolved from the server), falling back to the bot's working
   directory only if the host can't be probed.

The choice is saved per `(Slack workspace, user)`. After that, mentioning the
bot (or DMing it) starts a session on the configured server.

### Operator-set setup defaults (optional)

A team standardized on one agent — or on the managed sandbox — can pre-select
step 2's choices for everyone, so a new user submits the modal instead of
making two decisions they have no opinion on:

| Variable | Effect |
| --- | --- |
| `TRIUNE_SLACK_DEFAULT_AGENT_ID` | Opens the **Agent** menu on this agent id. |
| `TRIUNE_SLACK_DEFAULT_HOST_TYPE` | Only `managed` — opens the **Host** menu on the server-provisioned sandbox. |

Either variable may be left unset or blank for no default; any other non-blank
value for `TRIUNE_SLACK_DEFAULT_HOST_TYPE` fails at startup.

Set them in the bot's environment like every other variable (see
**Configuration** above); `.env.example` carries the same notes.

Both are pre-selections, nothing more. The modal still opens, still shows the
full menus, and still has to be submitted — either choice can be changed, and
what the user submits is what is saved.

Availability is checked per user, each time the modal is rendered, against the
agents and hosts that user's own login can see. A default that isn't on offer
— an agent id missing from their menu, or `managed` on a server that provisions
no sandbox — leaves **that** menu blank and says so in the modal. A different
agent or host is never substituted, and a valid default in the other menu is
still applied.

The modal distinguishes what it actually established from what it could not
check. A server that can't be reached is a login/retry failure as before, not
an "unavailable default"; a capability probe that fails says the check didn't
complete, not that the server provisions no sandboxes; and an agent past the
menu's 100-option cap is reported as missing from the menu, not from the
server.

There is deliberately **no** default for a specific external host id. On an
authenticated server `/v1/hosts` is owner-scoped, so one user's host is not
listed for anyone else and could not be pre-selected in a menu that never
lists it. Servers with authentication disabled share the reserved `local`
owner across callers and are unsupported by this integration.

## Authentication

The bot checks `GET /v1/me` without credentials to choose a sign-in flow.
Anonymous servers, header-only authentication and unrecognized login responses cannot supply individual credentials for this integration.

| Triune authentication | Browser approval | Credentials kept by the bot |
| --- | --- | --- |
| Accounts | Device authorization with fresh password verification | Scoped access token and rotating refresh token |
| OIDC | Sign in with the configured provider and approve the PKCE-bound login ticket | Session token until expiry |

For accounts, enable `TRIUNE_DEVICE_GRANT_ENABLED=1` on the server.
Set a matching `TRIUNE_DEVICE_CLIENT_SECRET` on the server and bot to restrict device authorization.
The public consent URL must match the configured server mount.

For OIDC, the bot starts a ticket with `POST /auth/cli-login` and redeems it through `GET /auth/cli-poll` with a private verifier.
The server issues a session with the user's browser permissions.
The bot discards any first-party CLI refresh grant and asks for fresh approval after session expiry.

Only open links from your own setup request.
Compare the browser confirmation code with the one in the Slack modal before approving.
The bot associates the result with your Slack workspace, user ID and the configured server.
It loads agents and hosts using your bearer token.

The Triune server selects the authentication mode through its `TRIUNE_OIDC_*` and `TRIUNE_AUTH_*` environment variables.
See the [server authentication guide](../../deploy/README.md#auth).

Set `TRIUNE_SLACK_TOKEN_ENCRYPTION_KEY` (see `.env.example`) to persist tokens
encrypted at rest; without it tokens are kept in memory only and lost on restart
(users simply re-authenticate) — the integration works either way.

`/triune logout` clears the bot's saved tokens, setup choices and thread mappings for your Slack account.
The bot also attempts to revoke the device grant on the configured server.
An OIDC browser session remains independent.

See [device authorization](../../designs/DEVICE_AUTH.md) for the threat model.

Run `/triune` (or `/triune config`) any time to reopen this modal and change
your agent, host, or workspace. The server is fixed by the operator, so there's
no URL to change.

Each new session **launches a fresh runner** on the chosen host rooted at the
configured workspace — the server keeps no standing runners.

If the bot can't reach your server, it replies telling you to run `/triune` to
reconfigure. If no host is online (or your preferred host is offline), it replies
with the command to start one, then reconfigure:

```text
Run this on the machine you want to use, then run /triune:
`triune host --server <your-server-url>`
```



## Usage

Mention the bot with a message to start a session:

```text
@your-bot help me inspect this failure
```

Replies stream in live and render Markdown. Replies in that Slack thread continue
the same Triune session. A channel thread belongs to whoever started it; a
follow-up from a different user gets a private ("Only visible to you") note
pointing them to start their own thread.

When the agent needs you — a tool-call approval or a multiple-choice question —
it appears in the thread as an **Approve / Deny** card or a radio/checkbox
**Submit** form; answer it there (or in the web UI). A request it can't render
with buttons (free-form typed input) links out to the web UI instead.

Send another message while the bot is still replying and it privately tells you
to wait or continue in the web UI; a message to an idle thread just continues the
conversation.

For the full set of user-facing behaviours — setup, DM vs channel routing,
ownership, and error handling — see **[docs/CUJS.md](docs/CUJS.md)**. The
under-the-hood details (streaming, turn-end detection, elicitation handling,
concurrency, ordering) live in the module docstrings and inline comments.

## Development

This integration is a **separate package** (`triune-slack`) with heavy deps
(slack_bolt, aiohttp) kept out of the core `triune` install. It resolves as an
editable path dep of the root `triune` package via the `slack` extra (see
`[tool.uv.sources]` in the root `pyproject.toml`), and shares the root's dev
tooling (Ruff, Pyrefly, pytest) and config rather than carrying its own. Work on it
from the repo-root env:

```bash
# From the repo root — install the Slack capability and contributor tooling:
uv sync --locked --extra slack --group dev
TRIUNE_RUN_REVIEWED_TESTS=1 uv run --no-sync pytest integrations/slack/tests
uv run --no-sync triune integration slack
```
