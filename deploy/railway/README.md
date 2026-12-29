# Triune on Railway
<!-- Modified for Triune. -->

Railway builds Triune from the selected repository revision.
Keep the build context at the repository root so Docker can include the web UI, local SDKs and notices.

## What gets provisioned

- **triune** — a web service built with `deploy/docker/Dockerfile` and served on `https://<project>.up.railway.app`.
- **Postgres** — Railway-managed PostgreSQL plugin you add to the project.
  Adding the plugin does **not** wire its `DATABASE_URL` into the app on its
  own. You add that reference variable on the triune service yourself before
  the app can boot (see step 2).

Artifact storage uses the container's local filesystem by default (ephemeral
across redeploys). For persistence, add a Railway Volume mounted at
`/data/artifacts`.

> **Optional: external Neon Postgres.** Instead of the Railway plugin, you can
> point `DATABASE_URL` at a Neon database ([pg.new](https://pg.new)) — e.g. for
> Neon's serverless scale-to-zero or branching. Tradeoff: you lose the
> integrated provisioning (a separate signup + connection string) and add some
> cross-provider latency, so the Railway plugin stays the simpler default.

## Setup (built-in accounts — the default)

The default `accounts` provider supports multiple users without an external identity provider.

1. **Deploy from the repo** — connect your checkout and select the revision to build.
   Railway reads `railway.toml` to locate the Dockerfile.
   Add a Postgres plugin to the project.
2. **Add the `DATABASE_URL` reference on the app service** (required before the
   first successful boot). Adding the Postgres plugin does **not** inject its
   `DATABASE_URL` into the triune service. Open the **triune** service →
   **Variables**, add a variable named `DATABASE_URL`, and set its value to a
   reference to the Postgres service: `${{Postgres.DATABASE_URL}}`. If your
   database service is named something other than `Postgres`, match that name
   (for example `${{my-db.DATABASE_URL}}`). Until this reference is set, the
   deploy errors with `DATABASE_URL is required` on every boot, so add it, then
   **redeploy**.
3. **Create the first admin.** No credentials are auto-generated. The
   first-boot **Deploy logs** print a "No admin yet" line pointing at your
   `*.up.railway.app` URL (printed once; idempotent — later boots don't
   reprint). Open that URL and use the web Create-admin form to pick your own
   username + password.
4. Log in with the admin you just created, invite teammates from **Members**.

> **`HOST` is handled automatically.** Railway injects `HOST=[::]`, which a
> socket bind can't use and which Railway's IPv4 edge can't reach; the
> entrypoint detects Railway and coerces it to `0.0.0.0`, so no manual `HOST`
> variable is needed. If the generated domain returns "Application failed to
> respond," Railway's port auto-detect picked the wrong port — open
> Settings → Networking and set the domain's target port to the `PORT` Railway
> injected (shown in the boot log as `Uvicorn running on …:<port>`).

> The cookie secret is auto-minted and `TRIUNE_ACCOUNTS_BASE_URL` is
> auto-detected from `RAILWAY_PUBLIC_DOMAIN`, so those don't need setting. To
> pin a known admin password, set `TRIUNE_ACCOUNTS_INIT_ADMIN_PASSWORD`
> before first boot.

> **Security note for public deployments:** `POST /auth/setup` is
> unauthenticated while no password-bearing account exists, so an instance
> exposed before you reach the Create-admin form can be claimed by the first
> visitor. Pre-seed `TRIUNE_ACCOUNTS_INIT_ADMIN_PASSWORD`, or complete setup
> promptly after the deploy goes live.

## Release features

In the Triune service's **Variables** tab, set `TRIUNE_FEATURES` to a
comma-separated overrides such as `usage_page`: names enable, `-name` disables,
and empty uses defaults. Railway redeploys the service automatically. Add
`-feature_name` to roll back, then reload the web app. Runner overrides such as
`-claude_osc_status` also need to be set on separately running hosts; restart
their host/runners and launch fresh terminals. See [`designs/FEATURE_FLAGS.md`](../../designs/FEATURE_FLAGS.md) for known
keys.

## Use your own IdP instead (OIDC)

Prefer GitHub / Google / Okta login over built-in accounts? Switch the provider
in the service Variables. OIDC requires HTTPS — Railway provides it
automatically on `*.up.railway.app`. If you set a custom domain, point it at
your project before completing these steps.

### GitHub OAuth (simplest to register)

1. Go to `github.com/settings/developers` → **New OAuth App**.
   - Homepage URL: `https://<project>.up.railway.app`
   - Authorization callback URL: `https://<project>.up.railway.app/auth/callback`
   - Click **Register application**, then **Generate a new client secret**.

2. In your Railway project, open the **triune** service → **Variables**
   and add:

   | Variable | Value |
   |---|---|
   | `TRIUNE_AUTH_PROVIDER` | `oidc` |
   | `TRIUNE_OIDC_ISSUER` | `https://github.com` |
   | `TRIUNE_OIDC_CLIENT_ID` | your GitHub OAuth client ID |
   | `TRIUNE_OIDC_CLIENT_SECRET` | your GitHub OAuth client secret |
   | `TRIUNE_OIDC_REDIRECT_URI` | `https://<project>.up.railway.app/auth/callback` |
   | `TRIUNE_OIDC_COOKIE_SECRET` | output of `openssl rand -hex 32` |

3. Railway redeploys automatically. Visit the URL — you'll be redirected to
   GitHub to log in.

### Google Workspace

| Variable | Value |
|---|---|
| `TRIUNE_AUTH_PROVIDER` | `oidc` |
| `TRIUNE_OIDC_ISSUER` | `https://accounts.google.com` |
| `TRIUNE_OIDC_CLIENT_ID` | `…apps.googleusercontent.com` |
| `TRIUNE_OIDC_CLIENT_SECRET` | your client secret |
| `TRIUNE_OIDC_REDIRECT_URI` | `https://<project>.up.railway.app/auth/callback` |
| `TRIUNE_OIDC_COOKIE_SECRET` | output of `openssl rand -hex 32` |
| `TRIUNE_OIDC_ALLOWED_DOMAINS` | `example.com` (critical — see note below) |

> **Important:** Without `TRIUNE_OIDC_ALLOWED_DOMAINS`, any Google account
> can log in when the OAuth consent screen is "External." Always restrict to
> your domain.

### Generic OIDC (Okta, Auth0, Keycloak, Entra ID)

Set `TRIUNE_OIDC_ISSUER` to your IdP's base URL (the one that publishes
`/.well-known/openid-configuration`). The rest of the variables are the same
as above.

## Custom domain

In your Railway project, open **Settings** → **Domains** → **Add domain**.
Point your DNS A/AAAA record at the Railway-assigned address. Railway
provisions a Let's Encrypt cert automatically.

Update `TRIUNE_OIDC_REDIRECT_URI` to use the custom domain after DNS
propagates.

## Upgrading

Deploy the desired source revision from the connected repository.
Check the build logs for the selected revision and confirm that `/health` succeeds.

## Cost

Railway Hobby plan: ~$5/month base + per-minute CPU/memory usage. A lightly
loaded Triune instance (few concurrent users) typically stays under
$10–15/month total including the Postgres plugin.

## Publishing the template

One-time setup done by the repo owner after the repository is public:

1. Go to `railway.com/new/template` and click **Create template**.
2. Point it at `github.com/MrStrenggeheim/triune`.
3. Select the **Postgres** plugin.
4. Pre-fill default env vars with descriptions for the optional OIDC fields.
5. Click **Publish**. Copy the generated deploy URL and update the badge at the
   top of this file and in `deploy/README.md`.
