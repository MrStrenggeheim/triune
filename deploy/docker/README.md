# Custom Triune — docker-compose stack
<!-- Modified for Triune. -->

Run the server as a self-contained Docker stack on any host: your
laptop, a VPS, an EC2 instance, a home server, anywhere `docker
compose` runs.

The default application image is the local `triune-server:local` build.
Use `--build` after updating the checkout.
To use your own published image with Compose, set `TRIUNE_IMAGE` to its repository and `TRIUNE_IMAGE_TAG` to its tag.

The stack:
- `postgres` — persistent DB on a Docker volume
- `triune` — the server image (built from [Dockerfile](Dockerfile))

Auth is in-process — the server has both header-proxy and native
OIDC modes built in (see [Multi-user mode](#multi-user-mode-oidc)
below). There is no separate auth-proxy container.

## Quickstart with local accounts

From the checkout root, prepare the private `.env` file.

```bash
cd deploy/docker
./bootstrap.sh
```

The script generates the database password and cookie secrets, preserving existing values.
If anyone else can reach loopback, set a strong `TRIUNE_ACCOUNTS_INIT_ADMIN_PASSWORD` in `.env` now.
Otherwise, keep the service private until you have claimed the first administrator.

```bash
docker compose up --build -d
docker compose logs -f triune       # Ctrl-C exits the log viewer
```

Open http://localhost:8000 and create the first administrator or sign in with the pre-seeded account.
Before enabling a proxy, confirm a private browser window asks for login.
With the Triune CLI installed on the same machine, register it as a host.

```bash
triune login http://localhost:8000
triune host --server http://localhost:8000
```

Use `docker compose down` to stop the stack and retain the volumes.
Adding `-v` deletes the database and local artifacts.

## Access and configuration on upgrade

Compose publishes the application on `127.0.0.1:8000` by default.
For accounts or OIDC, set `TRIUNE_PUBLISH_HOST` to a specific reachable host address only if direct access is intentional.
Keep setup private until the first administrator exists.
The HTTPS overlay removes the direct port mapping.

Containers enable login when `TRIUNE_AUTH_ENABLED` is absent.
Use `1`, `true` or `yes` for login.
Only use `0`, `false` or `no` with no provider on an isolated development machine where every caller can share one identity.
An explicit provider selects its own mode.
Blank or unknown switch values stop startup even with an explicit provider.

Compose forwards `TRIUNE_CONFIG` as a path inside the container.
Leave it unset for the optional `/data/config.yaml` default.
An explicit path must exist and every supplied file must contain a readable YAML mapping.
Remove duplicate setting names before restarting.
Use `{}` for an intentionally empty configuration.
Set `admins` and `allowed_domains` to a nonblank string or a list of nonblank strings.
Omitting `allowed_domains` or using `[]` contributes no restriction.
If the combined domain list is empty, every authenticated OIDC domain is eligible.

Set `routing: {provider: none}` to disable both routing backends while retaining the server LLM for policies.
An external router takes priority and falls back to the configured server judge when available.
Forward the key named in the [routing example](../../docs/AGENT_YAML_SPEC.md#server-routing) using the override below.

## Optional Compose settings

The base [Compose file](docker-compose.yaml) passes only selected variables into the container.
For other settings, create `operator.yaml` in `deploy/docker/`.
**Keep only the lines you need** under `environment` and supply each selected value in the private `.env` file or shell.
Use in-container paths for files and mount them if they live outside the persistent volume.
For example, to supply a local `config.yaml`, create the file first and add `volumes: ["./config.yaml:/data/config.yaml:ro"]` under `services.triune` alongside `environment`.

```yaml
services:
  triune:
    environment:
      TRIUNE_WS_ALLOWED_ORIGINS: "${TRIUNE_WS_ALLOWED_ORIGINS:?set browser origins}"
      TRIUNE_WEB_BASE_PATH: "${TRIUNE_WEB_BASE_PATH:?set mount path}"
      TRIUNE_OIDC_REDIRECT_URI: "${TRIUNE_OIDC_REDIRECT_URI:?set callback URL}"
      TRIUNE_GRANT_MAX_LIFETIME_DAYS: "${TRIUNE_GRANT_MAX_LIFETIME_DAYS:?set positive days}"
      TRIUNE_ADMIN_LIST_PATH: "${TRIUNE_ADMIN_LIST_PATH:?set admin file path}"
      TRIUNE_OIDC_ALLOWED_DOMAINS_PATH: "${TRIUNE_OIDC_ALLOWED_DOMAINS_PATH:?set domain file path}"
      ROUTER_API_KEY: "${ROUTER_API_KEY:?set router key}"
```

Include the override whenever you run Compose for this stack.
If using the HTTPS overlay, also include `-f docker-compose.https.yaml` before `up` and complete private setup first.

```bash
docker compose -f docker-compose.yaml -f operator.yaml up --build -d
```

For remote artifact storage, follow the [S3 migration notes](../../docs/managed-updater-migration.md#s3-artifact-storage).

## Release features

Override release-feature defaults with comma-separated names in
`TRIUNE_FEATURES` in `.env`: a name enables a feature, and `-name` disables
it. Empty or unset uses the defaults. Then recreate the server container:

```dotenv
TRIUNE_FEATURES=usage_page
```

```bash
docker compose up -d
curl -s http://localhost:8000/v1/info | jq '.features'
```

Known keys and their lifecycle are documented in
[`designs/FEATURE_FLAGS.md`](../../designs/FEATURE_FLAGS.md). Unknown keys fail
server startup so a typo cannot silently produce the wrong rollout. To roll
back, add `-feature_name`, run `docker compose up -d` again, and reload the
web app. Runner overrides such as `-claude_osc_status` must also be set on
separately running hosts; restart their host/runners and launch fresh terminals.

## Extra built-in agents

`TRIUNE_BUILTIN_AGENT_DIRS` seeds extra agents that are always available
to every user. They are registered after the server's packaged native agents,
configured or locally available ACP agents, Debby, and Polly. It's a
colon-separated (`os.pathsep`) list of paths; each entry is either a
single-file agent spec (`some-agent.yaml`) or a bundle directory, and the
resulting agent's name is that path's file stem or directory name.

The path is resolved INSIDE the container, so bind-mount the host
directory that holds your spec(s) and point the env var at the mounted
path, not the host path. Neither the mount nor the env var is wired into
`docker-compose.yaml` by default — add both yourself:

```yaml
# In docker-compose.yaml, on the triune service:
    environment:
      TRIUNE_BUILTIN_AGENT_DIRS: "${TRIUNE_BUILTIN_AGENT_DIRS:-}"
    volumes:
      - artifact-data:/data
      - ./agents:/agents:ro    # host directory holding your agent spec(s)
```

```dotenv
# In .env:
TRIUNE_BUILTIN_AGENT_DIRS=/agents/my-agent.yaml
```

```bash
docker compose up -d
docker compose logs triune | grep "built-in agent"
```

A bad or missing path is logged and skipped rather than failing startup —
the packaged built-ins still seed. Registration runs once, at startup only
(there's no live reload). After editing a spec in an existing bind mount,
restart the service so startup seeding runs again:

```bash
docker compose restart triune
```

After adding or changing the mount, environment variable, or other Compose
configuration, recreate the service instead:

```bash
docker compose up -d --force-recreate triune
```

Built-ins are keyed by name. If an extra's file stem or directory name matches
an existing built-in, startup refreshes that stable row with the extra bundle;
it does not create a second agent. Use a distinct name unless that override is
intentional.

## Multi-user mode (accounts — default)

Compose enables accounts by default unless you configure an OIDC issuer or pin another provider.
First boot leaves the administrator unclaimed unless you pre-seed a password.
Complete the [private quickstart](#quickstart-with-local-accounts) before enabling remote access.

For a reverse proxy, set the browser-facing HTTPS URL in `.env` before sharing the service.
Include any mount path so cookies and invite links use the correct destination.

```dotenv
TRIUNE_ACCOUNTS_BASE_URL=https://triune.example.com
```

Run `docker compose up -d` with your usual overrides to apply changes.

Once you've created the admin and signed in:

- Click your username in the top-right → **Members** → **Invite member**.
- Share the single-use URL with the teammate; they pick their own
  username and password when they redeem it.
- Sign-out lives in the same account menu.

Headless deploy (CI, Cloud Run, etc.) where you can't reach the
Create-admin form? Pre-seed the admin password so first boot creates
the admin directly:

```bash
TRIUNE_ACCOUNTS_INIT_ADMIN_PASSWORD=<your-strong-password>
```

`TRIUNE_ADMIN_CREDENTIALS_PATH` (set to `/data/admin-credentials`
in `docker-compose.yaml`) anchors the persistent state directory on
the `artifact-data` volume — it survives `docker compose restart` and
is deleted by `docker compose down -v`.

## Multi-user mode (OIDC)

For a new deployment, run `./bootstrap.sh` in `deploy/docker/` and retain its `TRIUNE_OIDC_COOKIE_SECRET`.
Set `TRIUNE_DOMAIN` to the public hostname without a scheme or path.
The base stack derives `https://<domain>/auth/callback` and ignores `TRIUNE_OIDC_REDIRECT_URI` in `.env` unless explicitly forwarded.
For a [subpath](#serving-under-a-subpath-triune_web_base_path), register the full mounted callback instead.

Before publishing, restrict admission at the identity provider or configure allowed domains and administrators.
For existing accounts, [remap identities before switching](../README.md#single-sign-on-oidc).

### Walkthrough: GitHub OAuth (easiest to register)

1. **Register the OAuth app.** Go to
   https://github.com/settings/developers → New OAuth App. Set the
   callback to `https://<your-host>/auth/callback` (HTTPS is
   strongly recommended; GitHub permits HTTP for testing but warns).

2. **Mint a cookie secret.** `./bootstrap.sh` already did this on the
   quickstart path — `TRIUNE_OIDC_COOKIE_SECRET` is set in your
   `.env`. If you skipped it, run `openssl rand -hex 32` and paste the
   value yourself.

3. **Edit `.env`:**
   ```bash
   TRIUNE_AUTH_PROVIDER=oidc
   TRIUNE_OIDC_ISSUER=https://github.com
   TRIUNE_OIDC_CLIENT_ID=Iv1.abc123…
   TRIUNE_OIDC_CLIENT_SECRET=…
   TRIUNE_DOMAIN=triune.example.com
   # TRIUNE_OIDC_COOKIE_SECRET is already set by bootstrap.sh — leave it alone.
   ```

4. **Bring it up.**
   ```bash
   docker compose up -d
   ```

   The server will fail loud at startup if any required OIDC env var
   is missing — check `docker compose logs triune` if it doesn't
   come up.

5. **Visit the URL** → you should be redirected to GitHub to log in,
   then back to the web UI with a `__Host-ap_session` cookie set.

### Walkthrough: Google Workspace (with domain allowlist)

```bash
TRIUNE_AUTH_PROVIDER=oidc
TRIUNE_OIDC_ISSUER=https://accounts.google.com
TRIUNE_OIDC_CLIENT_ID=…apps.googleusercontent.com
TRIUNE_OIDC_CLIENT_SECRET=…
TRIUNE_DOMAIN=triune.example.com
# Keep the generated TRIUNE_OIDC_COOKIE_SECRET.
TRIUNE_OIDC_ALLOWED_DOMAINS=example.com,subsidiary.example.com
```

With an external consent screen, restrict admission through `TRIUNE_OIDC_ALLOWED_DOMAINS` or the server configuration before publishing.
Check the combined domain list, administrators and invitations.

### Generic OIDC (Okta, Auth0, Keycloak, Entra ID)

For standard discovery, set `TRIUNE_OIDC_ISSUER` to your provider's issuer;
the server fetches `/.well-known/openid-configuration` at startup.

```bash
TRIUNE_AUTH_PROVIDER=oidc
TRIUNE_OIDC_ISSUER=https://your-tenant.okta.com
TRIUNE_OIDC_CLIENT_ID=…
TRIUNE_OIDC_CLIENT_SECRET=…
TRIUNE_DOMAIN=triune.example.com
# Keep the generated TRIUNE_OIDC_COOKIE_SECRET.
```

#### Public PKCE clients and explicit endpoints

For an IdP application registered as a **public client**, set
`TRIUNE_OIDC_TOKEN_ENDPOINT_AUTH_METHOD=none` and **unset**
`TRIUNE_OIDC_CLIENT_SECRET`. Triune still sends its client ID, redirect URI,
and PKCE verifier, but omits the client-secret field entirely. This is an
explicit opt-in: the default `client_secret_post` continues to require a secret,
including for GitHub login. PKCE S256 is used in both modes.

If discovery is unavailable or advertises endpoints unsuitable for your
deployment, configure **all three** endpoint overrides:

```dotenv
TRIUNE_OIDC_ISSUER=https://identity.example.com
TRIUNE_OIDC_CLIENT_ID=triune
TRIUNE_OIDC_TOKEN_ENDPOINT_AUTH_METHOD=none
TRIUNE_OIDC_AUTHORIZATION_ENDPOINT=https://login.example.com/authorize
TRIUNE_OIDC_TOKEN_ENDPOINT=https://tokens.example.com/token
TRIUNE_OIDC_JWKS_URI=https://keys.example.com/jwks
TRIUNE_DOMAIN=triune.example.com
# Keep the generated TRIUNE_OIDC_COOKIE_SECRET.
```

With all three overrides, discovery is skipped. Partial overrides fail at
startup rather than mixing endpoint sources. Leave all three unset to retain
discovery. Overrides also work with confidential clients; public-client mode
also works with discovery. Overrides do not apply to GitHub's special OAuth
login flow.

Authorization URL query parameters (for example, `?p=policy`) are preserved.
Triune-generated OAuth parameters take precedence on name collisions.

Only trusted operators should configure these addresses: the token endpoint
receives authorization codes and, for confidential clients, the client secret;
the JWKS endpoint determines which signing keys are trusted. Overrides must
use HTTPS without embedded credentials or fragments. HTTP is allowed only for
`localhost`, `127.0.0.1`, or `[::1]` for local testing. Endpoint hosts may differ
from the issuer, but the token's issuer must still match
`TRIUNE_OIDC_ISSUER` exactly, and its audience must match the client ID.

PS256-signed identity tokens are supported alongside the existing RSA and EC
algorithms. These options do not disable signature, expiration, email
verification, admission, or reauthentication checks. They configure **Triune
login**, not upstream MCP credentials or shared-session credential ownership.

When migrating from a custom integration that inferred public-client mode from
an absent secret, explicitly add `TRIUNE_OIDC_TOKEN_ENDPOINT_AUTH_METHOD=none`.
If your trusted enterprise directory omits `email_verified`, the existing
`TRIUNE_OIDC_SKIP_EMAIL_VERIFICATION=1` remains a separate operator choice;
these compatibility options never enable it automatically.

To verify a deployment, restart with the settings above, sign in from a private
browser window, then run `triune login <server-url>` and finish the browser
flow. Confirm both identify the expected account. The identity provider must
enforce PKCE and one-time authorization codes; Triune supplies the verifier.

### HTTPS for the callback URL

Most IdPs require HTTPS for non-localhost redirect URIs, and the
session cookie uses the `__Host-` prefix which browsers only
accept over HTTPS. Choose one of these options.

1. **Use the bundled Caddy overlay** (easiest — any VPS / EC2 / home
   server with a public domain):

   ```bash
   # In .env:
   TRIUNE_DOMAIN=triune.example.com
   # Keep the generated cookie secret.

   # Point DNS A/AAAA records at the host, then:
   docker compose -f docker-compose.yaml -f docker-compose.https.yaml up -d
   ```

   Caddy auto-provisions and renews a Let's Encrypt cert; the
   triune container stops being directly exposed and only :80 +
   :443 are published. Requires Docker Compose 2.24+ for the overlay's
   `!reset` directive. See `Caddyfile` for the (3-line) config.

2. **Behind an existing reverse proxy** — point your proxy at
   `triune:8000` over the docker network (or `127.0.0.1:8000`
   from the host). Examples: AWS ALB with ACM cert, Cloudflare in
   "Full" SSL mode, Fly.io / Cloud Run / Render platform certs.

## Serving under a subpath (`TRIUNE_WEB_BASE_PATH`)

For Compose, forward `TRIUNE_WEB_BASE_PATH` with the [operator override](#optional-compose-settings).
For OIDC, also forward `TRIUNE_OIDC_REDIRECT_URI` and register the same callback with the provider.
For accounts, the base stack already forwards `TRIUNE_ACCOUNTS_BASE_URL`.
Set the relevant values in `.env`.

```dotenv
TRIUNE_WEB_BASE_PATH=/proxy/6767
# Accounts
TRIUNE_ACCOUNTS_BASE_URL=https://triune.example.com/proxy/6767
# OIDC
TRIUNE_OIDC_REDIRECT_URI=https://triune.example.com/proxy/6767/auth/callback
```

For a foreground CLI server, pass `--base-path /proxy/6767` to `triune server` and export the corresponding authentication settings.

The Web UI then prefixes its API, SSE, WebSocket, and asset URLs with that
path, and the server accepts requests **whether or not** the proxy forwards
the prefix. That covers both code-server modes from one value:

- **`/proxy/<port>/`** strips the prefix before forwarding — the server sees
  `/v1/...` and serves it.
- **`/absproxy/<port>/`** (and plain non-rewriting proxies) forward the full
  `/proxy/6767/v1/...` — the server strips the configured prefix before
  routing.

Use a leading slash and omit the trailing slash.
Keep the mount in CLI login and host URLs.

## Header-proxy mode (for deploys behind an existing SSO proxy)

Pin the provider only when a trusted proxy authenticates each client and supplies its identity.
Disabling login alone would give callers a shared account.

```bash
TRIUNE_AUTH_PROVIDER=header
```

The header read is `X-Forwarded-Email` by default. Proxies that use
a different header name set `TRIUNE_AUTH_HEADER` to point the
server at it — for example, Cloudflare Access supplies the
authenticated email in `Cf-Access-Authenticated-User-Email`:

```bash
TRIUNE_AUTH_PROVIDER=header
TRIUNE_AUTH_HEADER=Cf-Access-Authenticated-User-Email
```

Some proxies namespace the value they inject. Google IAP forwards the
email in `X-Goog-Authenticated-User-Email` prefixed with
`accounts.google.com:`; set `TRIUNE_AUTH_HEADER_STRIP_PREFIX` to drop
it and recover the bare email:

```bash
TRIUNE_AUTH_PROVIDER=header
TRIUNE_AUTH_HEADER=X-Goog-Authenticated-User-Email
TRIUNE_AUTH_HEADER_STRIP_PREFIX=accounts.google.com:
```

**Only the authenticating proxy may reach the application port.**
Have it strip every incoming copy of the identity header and set a single verified value for HTTP and WebSocket requests.
For a host proxy, keep the loopback binding and restrict local access to trusted processes.
For a container proxy, isolate its network and remove host publishing with `ports: !reset []` under `services.triune` in a Compose override.
The bundled HTTPS overlay provides TLS alone and cannot authenticate header-mode users.
Before publishing, check that protected HTTP and WebSocket requests without a verified identity are denied.
Connect hosts through the proxy URL and confirm the proxy authenticates them too.

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `POSTGRES_PASSWORD` | *required* | DB password for the bundled Postgres container. |
| `POSTGRES_USER` / `POSTGRES_DB` | `triune` | DB user + database name. |
| `TRIUNE_PORT` | `8000` | Host port the server is published on. |
| `TRIUNE_PUBLISH_HOST` | `127.0.0.1` | Host address for the application port. |
| `TRIUNE_CONFIG` | unset | Required in-container file when set. |
| `TRIUNE_AUTH_ENABLED` | `1` | Without a pinned provider, `1` selects accounts or OIDC and `0` shares a local identity. |
| `TRIUNE_AUTH_PROVIDER` | unset | Pin `header`, `accounts` or `oidc` to override automatic selection. |
| `TRIUNE_AUTH_HEADER` | `X-Forwarded-Email` | Header-mode only: name of the trusted identity header. Set for proxies that use another name, e.g. `Cf-Access-Authenticated-User-Email` (Cloudflare Access). |
| `TRIUNE_AUTH_HEADER_STRIP_PREFIX` | unset (strip nothing) | Header-mode only: prefix removed from the identity header value. Set to `accounts.google.com:` for Google IAP's `X-Goog-Authenticated-User-Email`. |
| `TRIUNE_OIDC_*` | varies | See [OIDC configuration](#multi-user-mode-oidc) and [.env.example](.env.example). |
| `TRIUNE_BUILTIN_AGENT_DIRS` | unset | Colon-separated paths (in-container) to extra always-available built-in agents, seeded once at startup. See [Extra built-in agents](#extra-built-in-agents). |
| `PYPI_INDEX_URL` | `https://pypi.org/simple` | Build-time PyPI index — override only behind a corporate proxy. |

`DATABASE_URL` and `ARTIFACT_DIR` are computed by compose and
injected into the container.

## Prebuilt server images

The [prebuilt wrapper](Dockerfile.prebuilt), [Cloudflare](../cloudflare/README.md) and [Hugging Face Spaces](../hf-spaces/README.md) require a complete server image reference as the `TRIUNE_IMAGE` build argument.
Use a digest or a versioned tag your builder can access.
The wrappers have no default registry or separate tag argument.

To try the wrapper with a local server build, run both commands from the repository root using the same Docker daemon.

```bash
docker build -t triune-server:local -f deploy/docker/Dockerfile .
docker build --build-arg TRIUNE_IMAGE=triune-server:local -f deploy/docker/Dockerfile.prebuilt .
```

## Host image (`--target host`)

The same Dockerfile builds a **host** image for remote sandboxes.
It includes Triune, both SDKs, their dependencies, `python`, `pip`, `git` and `tmux`.
The image also includes the runtimes for `claude`, `codex`, `pi` and `kiro-cli`.
It omits the SPA bundle, psycopg and the server entrypoint.

Providers that use this image require an explicit reference.
Build it from the repository root, replacing the example with a registry and versioned tag your provider can pull.

```bash
docker build -t registry.example.com/team/triune-host:your-version --target host \
             -f deploy/docker/Dockerfile .
docker push registry.example.com/team/triune-host:your-version
```

### Baking in extra harness CLIs

A harness whose CLI isn't in the image fails closed with
`harness_not_configured` when a managed-sandbox session tries to launch
it. To bake in additional harness CLIs without forking the Dockerfile,
pass `EXTRA_HARNESS_CLIS` at build time — space-separated harness names
with an optional `@version` pin, whether the CLI ships on npm or via a
vendor installer:

```bash
docker build -t triune-host:local --target host \
             -f deploy/docker/Dockerfile \
             --build-arg EXTRA_HARNESS_CLIS="goose jcode opencode" .
```

Supported names (`opencode`, `qwen`, `goose`, `agy`, `jcode`, `cursor`,
`kimi`), the install method behind each, and the `npm:<pkg-spec>` escape
hatch live in [`install-harness-cli.sh`](./install-harness-cli.sh). Empty by
default — the shipped CLI set is unchanged.

Supply-chain note: the `agy` row is pinned to an immutable per-arch release
asset with a sha256 check (the same control kiro-cli gets in the default
image); the other vendor-installer rows run the harness's own `curl | bash`
off mutable refs and are verified only with a `--version` check (cursor's
installer cannot be pinned at all). `npm:<pkg-spec>` entries get no binary
smoke check — confirm the binary yourself. UBI has no baked `agy`; use
`EXTRA_HARNESS_CLIS=agy` there.

### Using it with the Modal sandbox provider

Set `TRIUNE_MODAL_HOST_IMAGE` before running `triune sandbox create --provider modal`.
For managed launches, `sandbox.modal.image` in the server config takes precedence over that environment variable.
The CLI overlays the checkout's wheels with `pip install --force-reinstall --no-deps`.
Rebuild the host image when dependencies change.

| Variable | Purpose |
|---|---|
| `TRIUNE_MODAL_HOST_IMAGE` | Host image reference, e.g. `registry.example.com/team/triune-host:your-version`. |
| `TRIUNE_MODAL_REGISTRY_SECRET` | Name of a [Modal secret](https://modal.com/secrets) holding registry credentials for private pulls. Create it with keys `REGISTRY_USERNAME` (your registry username) and `REGISTRY_PASSWORD` (for GHCR: a personal access token with `read:packages`). Unset = anonymous pull. |

### Using it with the Daytona sandbox provider

The same host image backs Daytona-managed sessions (server config
`sandbox.provider: daytona`; Daytona is managed-only — there is no
`triune sandbox create --provider daytona` CLI flow). Daytona ingests
the registry image into an internal snapshot on first use (the first
launch from a given image takes minutes; later launches reuse the
snapshot and take seconds).
Set `sandbox.daytona.image` in the server config or supply `TRIUNE_DAYTONA_HOST_IMAGE` on the server.
See
[`deploy/daytona/README.md`](../daytona/README.md) for the
full provider guide (credentials, the free-tier egress relay, and
security considerations).

## Related design docs

- `designs/OIDC_AUTH.md` — full native OIDC design
- `designs/SESSIONS_AUTH.md` — `AuthProvider` contract + permission system
