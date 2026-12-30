# Triune on Render
<!-- Modified for Triune. -->

Connect Render to your Triune repository and select the revision to deploy.
Render builds the server and web UI from the repository root using `deploy/docker/Dockerfile`.

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/MrStrenggeheim/triune)

## What gets provisioned

The root [Blueprint](../../render.yaml) defines these resources.

- **triune** (Starter web service) — serves your build at `https://triune-<hash>.onrender.com`.
- **triune-db** (`basic-256mb` managed Postgres) — `DATABASE_URL` is injected
  into the service automatically
- **artifact-data** (10 GB persistent disk) — mounted at `/data` so server
  config, the auto-minted cookie secret, and agent artifacts survive redeploys.
  Artifacts live under `/data/artifacts`. (Account rows and password hashes
  live in the managed Postgres, not on the disk.)

## Quickstart (built-in accounts — the default)

With an empty accounts database, anyone who reaches setup can claim the first administrator account.
Keep setup private unless you supply the password before first boot.

1. Create a Blueprint and enter a strong, unique `TRIUNE_ACCOUNTS_INIT_ADMIN_PASSWORD` when prompted before applying it.
   [Render prompts only on Blueprint creation](https://render.com/docs/blueprint-spec#prompting-for-secret-values).
   For existing Blueprints and previews with fresh databases, set the secret manually before startup or keep them private through setup.
2. Sign in at the service URL as `admin` with that password.
   The Blueprint explicitly sets `TRIUNE_ACCOUNTS_INIT_ADMIN_USERNAME=admin` and marks the password `sync: false`.
3. Remove the initial password from the service environment and redeploy against the same database.
   The account keeps its password until you change it in Triune.
   Invite teammates from **Members**.

## Use your own IdP instead (OIDC)

For OIDC from first boot, set `TRIUNE_AUTH_PROVIDER` to `oidc` in your Blueprint, omit the initial accounts password field and supply the OIDC settings before deployment.
Keep the Blueprint provider in sync with any later switch.
All examples require `TRIUNE_OIDC_COOKIE_SECRET` generated with `openssl rand -hex 32`.

### GitHub OAuth (simplest to register)

1. Go to `github.com/settings/developers` → **New OAuth App**.
   - Homepage URL: `https://triune-<hash>.onrender.com`
   - Authorization callback URL:
     `https://triune-<hash>.onrender.com/auth/callback`
   - Click **Register application**, then **Generate a new client secret**.

2. In the Render dashboard, open the **triune** service → **Environment**
   and add / update these variables:

   | Variable | Value |
   |---|---|
   | `TRIUNE_AUTH_PROVIDER` | `oidc` |
   | `TRIUNE_OIDC_ISSUER` | `https://github.com` |
   | `TRIUNE_OIDC_CLIENT_ID` | your GitHub OAuth client ID |
   | `TRIUNE_OIDC_CLIENT_SECRET` | your GitHub OAuth client secret |
   | `TRIUNE_OIDC_REDIRECT_URI` | `https://triune-<hash>.onrender.com/auth/callback` |

   Also add `TRIUNE_OIDC_COOKIE_SECRET` = a 64-hex-char value from
   `openssl rand -hex 32` — OIDC mode requires it and validates it as hex.

3. Click **Save Changes**. Render redeploys automatically. Visit the URL —
   you'll be redirected to GitHub to log in.

### Google Workspace

| Variable | Value |
|---|---|
| `TRIUNE_AUTH_PROVIDER` | `oidc` |
| `TRIUNE_OIDC_ISSUER` | `https://accounts.google.com` |
| `TRIUNE_OIDC_CLIENT_ID` | `…apps.googleusercontent.com` |
| `TRIUNE_OIDC_CLIENT_SECRET` | your client secret |
| `TRIUNE_OIDC_REDIRECT_URI` | `https://triune-<hash>.onrender.com/auth/callback` |
| `TRIUNE_OIDC_ALLOWED_DOMAINS` | `example.com` (critical — see note below) |

> **Important:** Without `TRIUNE_OIDC_ALLOWED_DOMAINS`, any Google account
> can log in when the OAuth consent screen is "External." Always restrict to
> your domain.

### Generic OIDC (Okta, Auth0, Keycloak, Entra ID)

Set `TRIUNE_OIDC_ISSUER` to your IdP's base URL (the one that publishes
`/.well-known/openid-configuration`). The rest of the variables are the same
as above.

## Custom domain

In the Render dashboard, open the **triune** service → **Settings** →
**Custom Domains** → **Add Custom Domain**. Point your DNS CNAME at the
Render-assigned address. Render provisions a Let's Encrypt cert automatically.

Update `TRIUNE_OIDC_REDIRECT_URI` to use the custom domain after DNS
propagates.

## Upgrading

Render redeploys automatically when a new commit lands on the connected branch
(if auto-deploy is enabled), or manually:

1. In the Render dashboard, open the **triune** service.
2. Click **Manual Deploy** → **Deploy latest commit**.

## Cost

Render: ~$7/month for the Starter web service + ~$6/month for the `basic-256mb`
managed Postgres. Total ~$13/month for a lightly loaded instance. Bump the
Postgres plan (`basic-1gb`, …) for more storage.

> **Note:** the web service needs a paid (Starter+) instance because of the
> persistent artifact disk, and Render's free Postgres plans expire — so a paid
> DB tier (`basic-256mb`) is the persistent default here.

> **Memory:** the Starter web service (512 MB) clears the server's ~512 MB–1 GB
> working set. Don't drop below it.

## Cheaper: SQLite on the disk (lite tier)

Choose this option before creating the Blueprint.
Changing `DATABASE_URL` does not migrate users, and removing a managed database can delete existing data.
An empty replacement database requires a new initial password or private setup.

For a single-instance deploy you can skip the managed Postgres entirely and run
on **SQLite on the persistent disk** — it survives redeploys (the disk does) and
saves the ~$6/month DB cost. SQLite is a first-class backend; the tradeoff is
single-instance only (no horizontal scaling) and no managed backups, so keep
Postgres for production / multi-instance.

To use it, drop the `databases:` block from `render.yaml` and replace the
`DATABASE_URL` env var with a path on the disk:

```yaml
      - key: DATABASE_URL
        value: sqlite:////data/artifacts/chat.db
```

> **Or an external Neon Postgres.** You can point `DATABASE_URL` at a Neon
> database ([pg.new](https://pg.new)) instead of the managed Render one — e.g.
> to use Neon's free *persistent* tier rather than Render's paid DB. Tradeoff:
> you lose the integrated auto-provisioning (a separate signup + connection
> string) and add some cross-provider latency, so the managed Render Postgres
> stays the simpler default.
