# Triune on Fly.io
<!-- Modified for Triune. -->

Fly builds the server and web UI from the repository root using `deploy/docker/Dockerfile`.

## What gets provisioned

- **triune** — a machine running your build at `https://<app>.fly.dev`.
- **artifact_data** — a persistent volume mounted at `/data/artifacts`, holding
  the artifact store, the minted cookie secret, and (by default) the SQLite
  database.

The default `fly.toml` uses **SQLite on the volume** — no separate database
app. That's persistent across restarts and fine for a single instance. For
multi-instance, point `DATABASE_URL` at a Postgres URL instead (see below).

## Deploy (CLI — the primary path)

For built-in accounts, [stage the initial credentials](https://fly.io/docs/flyctl/secrets-import/) before deploying.
Otherwise anyone reaching setup can claim the first admin.
Run these commands in Bash from the repository root with your own globally unique app name.
Generate and save a unique password in your password manager using only letters and digits (at least 32 characters) for this import.

```bash
app=your-app
fly apps create "$app"
fly volumes create artifact_data --size 1 --region iad -a "$app"
read -rs -p 'Initial admin password: ' password
printf '\n'
printf 'TRIUNE_ACCOUNTS_INIT_ADMIN_USERNAME=admin\nTRIUNE_ACCOUNTS_INIT_ADMIN_PASSWORD=%s\n' \
  "${password:?Password required}" | fly secrets import --stage -a "$app"
unset password
```

Only after the import succeeds, run `fly deploy -c deploy/fly/fly.toml -a "$app"`.
Keep the configured 1 GB of memory.

Sign in as `admin` at `https://<your-app>.fly.dev`.
Run `fly secrets unset TRIUNE_ACCOUNTS_INIT_ADMIN_PASSWORD -a "$app"` and keep the same volume.
Removing the secret leaves the account and its password in SQLite.

## Deploy from a registry

To use an existing server image, replace `dockerfile` in the `[build]` section with `image` set to a full reference that Fly can pull.
Use a versioned tag or digest from your registry.

## Use Postgres instead of SQLite

Choose the database before first deploy.
Changing `DATABASE_URL` does not migrate users.
For an empty replacement database, stage fresh initial credentials before switching or keep setup private.

For multiple instances or managed backups, use Postgres instead of the volume
SQLite. Two options:

- **Fly Postgres:**
  ```bash
  fly postgres create
  fly postgres attach <pg-app-name> -a <your-app>    # sets DATABASE_URL as a secret
  ```
- **Neon (serverless Postgres):** create one at [pg.new](https://pg.new) (sign
  in to keep it), then `fly secrets set DATABASE_URL='postgres://...' -a <your-app>`.

Either way, remove the `DATABASE_URL = "sqlite:..."` line from `[env]` so the
attached/secret value wins. The entrypoint normalizes the `postgres://` URL
automatically.

> **Bump the healthcheck grace for a remote DB.** The first boot against an
> external Postgres (Neon) runs migrations over the network and takes ~1 minute;
> the volume-SQLite default is near-instant. If you switch to a remote DB, raise
> `grace_period` in the `[[http_service.checks]]` block (20s -> ~90s) so Fly
> doesn't kill the machine mid-migration on the first deploy.

## Use your own IdP instead (OIDC)

For OIDC from first boot, remove the `TRIUNE_AUTH_PROVIDER` line from `fly.toml` and stage the following secrets with `--stage` in place of the accounts credentials.

Switch the provider with `fly secrets set` (OIDC requires HTTPS, which Fly
provides on `*.fly.dev`):

```bash
fly secrets set \
  TRIUNE_AUTH_PROVIDER=oidc \
  TRIUNE_OIDC_ISSUER=https://github.com \
  TRIUNE_OIDC_CLIENT_ID=<client-id> \
  TRIUNE_OIDC_CLIENT_SECRET=<client-secret> \
  TRIUNE_OIDC_REDIRECT_URI=https://<your-app>.fly.dev/auth/callback \
  TRIUNE_OIDC_COOKIE_SECRET=$(openssl rand -hex 32) \
  -a <your-app>
```

For Google Workspace, also set `TRIUNE_OIDC_ALLOWED_DOMAINS` to restrict
logins to your domain.

## Cost

A `shared-cpu-1x` 1 GB machine plus a 1 GB volume runs a few dollars a month
for a lightly loaded instance. Add a Postgres app only if you move off SQLite.
