# Triune on Cloudflare (Containers + D1 + R2)
<!-- Modified for Triune. -->

Cloudflare Containers runs the Triune server behind a Worker.
D1 stores the database and R2 stores attachments.
The container sleeps when idle and starts on demand.

> [!NOTE]
> This deployment uses a third-party D1 dialect and a local SQLAlchemy shim (`sitecustomize.py`).
> Verify migrations and R2 reads and writes in an isolated environment before relying on this setup.
> The image build checks dialect registration only.

## How it works

```
        HTTPS / WebSocket
browser ───────────────►  Worker (src/index.js)
                              │   getContainer("singleton").fetch(req)
                              ▼
                          Container  ──►  the triune server (port 8000)
                          (1 instance)        │            │
                          DATABASE_URL ───────┘            │  S3 API (boto3)
                          cloudflare_d1://…                ▼
                                 │                  TRIUNE_ARTIFACT_URI
                                 ▼                  s3://triune-artifacts
                          Cloudflare D1                    │
                          (SQLite, the DB)                 ▼
                                                    Cloudflare R2
                                                    (artifact store)
```

- **Worker** — a thin front that proxies every request to **one** container
  instance (Triune keeps an in-memory runner registry, so it's single-replica).
- **Container** — your Triune server image plus
  the D1 SQLAlchemy dialect, a shim that re-registers it as a proper SQLite
  dialect, and `boto3` (this directory's `Dockerfile`).
- **D1** is the database. The server reaches it through the
  `sqlalchemy-cloudflare-d1` dialect, which speaks D1's HTTP API — so
  `DATABASE_URL` is `cloudflare_d1://<account>:<api-token>@<database-id>`.
- **R2** is the artifact store. Cloudflare container disk is **ephemeral**, so
  artifacts (agent bundles, user files) go to R2 over its **S3 API** via
  Triune's native `S3ArtifactStore`, selected with
  `TRIUNE_ARTIFACT_URI=s3://<bucket>`. No FUSE mount, no sidecar.

## What's in here

| File | Purpose |
|---|---|
| `Dockerfile` | derived image: server + D1 dialect + shim + boto3 |
| `sitecustomize.py` | shim re-registering `cloudflare_d1` as a SQLite dialect (auto-loaded) |
| `src/index.js` | the Worker that proxies to the container |
| `wrangler.jsonc` | Worker + Container + Durable Object config |
| `package.json` | `wrangler` + `@cloudflare/containers` |

## Prerequisites

- A Python 3.12 Triune server image built from [the standard Dockerfile](../docker/Dockerfile) with the S3 artifact backend.
- A Cloudflare account on the **Workers Paid** plan — Containers require it.
- **Docker** running locally (`wrangler deploy` builds the image).
- **Node** (for `wrangler`).
- `wrangler login` (or a `CLOUDFLARE_API_TOKEN`).

The container build requires `TRIUNE_IMAGE`.
Before running Wrangler, set the argument in your deployment copy of `deploy/cloudflare/Dockerfile` by replacing the bare `ARG TRIUNE_IMAGE` line with the following example, using your own tag or digest.

```dockerfile
ARG TRIUNE_IMAGE=registry.example.com/team/triune-server:your-version
```

For a direct Docker build, pass `--build-arg TRIUNE_IMAGE=<full-server-reference>` instead.

```bash
cd deploy/cloudflare
pnpm install
pnpm exec wrangler login
```

## Deploy

### 1. Create the D1 database

```bash
npx wrangler d1 create triune
# note the "database_id" it prints — call it <DATABASE_ID>
```

### 2. Create the R2 bucket

```bash
npx wrangler r2 bucket create triune-artifacts
```

### 3. A D1 API token (for `DATABASE_URL`)

The dialect authenticates to D1's REST API with a Cloudflare **API token**.
Create one at **dash.cloudflare.com → My Profile → API Tokens → Create Token →
Custom**, with permission **Account → D1 → Edit**. Your `DATABASE_URL` is then:

```
cloudflare_d1://<ACCOUNT_ID>:<D1_API_TOKEN>@<DATABASE_ID>
```

### 4. R2 S3 credentials (for the artifact store)

Create a dedicated [R2 API token](https://developers.cloudflare.com/r2/api/tokens/) with **Object Read & Write** access to the `triune-artifacts` bucket.
Record the access key ID and secret access key in your secret manager when Cloudflare shows them.
Keep the D1 token separate.
Use the Wrangler prompts below to supply these values.

### 5. Configure and set secrets

Set these non-secret values under `vars` in your deployment copy of `wrangler.jsonc`.

| Variable | Value |
|---|---|
| `TRIUNE_ACCOUNTS_BASE_URL` | Add the public HTTPS URL, such as `https://triune.<your-subdomain>.workers.dev`, including on upgrades. |
| `AWS_ENDPOINT_URL_S3` | `https://<ACCOUNT_ID>.r2.cloudflarestorage.com` |
| `TRIUNE_ARTIFACT_URI` | `s3://triune-artifacts` or your bucket and optional prefix |

The Worker requires the HTTPS URL because Docker cannot detect the public Worker origin.
Docker reads `artifact_store_uri` from server configuration first, then `TRIUNE_ARTIFACT_URI`.
Remove conflicting overrides and keep the S3 URI set to avoid ephemeral local storage.
The derived image installs boto3 for the [R2 S3 API](https://developers.cloudflare.com/r2/api/s3/api/).

**Before first exposure**, set a strong, unique initial password for a fresh D1 database.
Anyone reaching setup without a password-bearing account can claim the installation.
Keep access restricted while configuring secrets because [Wrangler secret changes deploy immediately](https://developers.cloudflare.com/workers/configuration/secrets/).
Never put credentials in `vars` or source control.

```bash
# Fresh database only. Enter the password at the prompt.
npx wrangler secret put TRIUNE_ACCOUNTS_INIT_ADMIN_PASSWORD

# DATABASE_URL — the cloudflare_d1:// string from step 3
npx wrangler secret put DATABASE_URL

# Session cookie secret — any 64-hex string
openssl rand -hex 32 | npx wrangler secret put TRIUNE_ACCOUNTS_COOKIE_SECRET

# R2 S3 credentials from step 4
npx wrangler secret put AWS_ACCESS_KEY_ID
npx wrangler secret put AWS_SECRET_ACCESS_KEY
```

### 6. Deploy

```bash
npx wrangler deploy
# -> https://triune.<your-subdomain>.workers.dev
```

The container cold-starts on the first request (~10s), then stays warm:

```bash
curl https://triune.<your-subdomain>.workers.dev/health   # {"status":"ok"}
```

The first boot runs migrations before listening.
Check startup logs if health checks fail.

### 7. First admin + connect a host

Sign in as `admin` with the initial password.
The Worker sets this username when the password secret is present.
If you see setup, restrict access and check the secret and database before proceeding.
After successful login, delete only the initial password binding.

```bash
npx wrangler secret delete TRIUNE_ACCOUNTS_INIT_ADMIN_PASSWORD
```

Allow the existing container to stop and verify sign-in after a fresh start.
Deleting a Worker binding does not scrub the environment of an already running process.
Keep the same D1 database and cookie secret.
The account password remains valid until you change it in Triune.
If you switch to an empty database, repeat the initial password step before exposure.

Then connect a host.

```bash
triune login https://triune.<your-subdomain>.workers.dev
triune host  --server https://triune.<your-subdomain>.workers.dev
```

## Verifying durability

Upload a disposable artifact and confirm the object appears in your R2 bucket.
After a cold start, verify you can sign in, reopen a session from D1 and download the same artifact from R2.

For an offline check of Worker configuration and request forwarding, run `node --experimental-test-module-mocks --test worker.test.js` here with Node 24.
This test simulates the container binding and does not contact Cloudflare.
