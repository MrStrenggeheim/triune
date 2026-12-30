# Triune on Hugging Face Spaces
<!-- Modified for Triune. -->

> **Keep the demo private.**
> [Default Space storage is ephemeral](https://huggingface.co/docs/hub/spaces-overview).
> A restart can erase SQLite and reopen first-admin setup to anyone who can reach the app.
> Use a persistent database before allowing public access.

HF Spaces (Docker SDK) builds a Dockerfile at the Space repo root and runs it.
The shim requires a Triune server image that the Space builder can pull.
Build and publish [the server](../docker/Dockerfile) from your checkout or supply a verified build.
The demo uses SQLite and needs no external database.

## Setup

1. Create a **private Docker Space** with access limited to the operator.
2. Before first boot, open **Settings → Variables and secrets** and add these values.

   | Name | Kind | Value |
   |---|---|---|
   | `PORT` | variable | `8000` |
   | `HOST` | variable | `0.0.0.0` |
   | `DATABASE_URL` | variable | `sqlite:////data/artifacts/chat.db` |
   | `TRIUNE_ACCOUNTS_COOKIE_SECRET` | secret | Output of `openssl rand -hex 32` |
   | `TRIUNE_ACCOUNTS_INIT_ADMIN_USERNAME` | variable | `admin` |
   | `TRIUNE_ACCOUNTS_INIT_ADMIN_PASSWORD` | secret | A strong, unique password |

3. Add these two files at the Space repo root:
   - In the Space copy of `Dockerfile`, replace `ARG TRIUNE_IMAGE` with `ARG TRIUNE_IMAGE=registry.example.com/team/triune-server:your-version`, substituting your own versioned tag or digest.
   - a `README.md` starting with this front-matter (HF reads it):
     ```yaml
     ---
     title: Triune
     emoji: 🤖
     colorFrom: indigo
     colorTo: blue
     sdk: docker
     app_port: 8000
     ---
     ```
4. Sign in as `admin` at `https://<user>-<space>.hf.space` in a separate tab.
   The embedded preview can block the session cookie.
   Triune detects the base URL from `SPACE_HOST`.
5. With persistent storage, remove the initial password secret after sign-in and verify that the same account works after restart.
   With ephemeral SQLite, keep the Space private and complete setup privately after any reset if you remove the secret.

## Want persistence / multi-user later?

Switching to an empty Postgres database starts a new installation.
It does not copy SQLite users or data.
Keep the Space private and set a fresh initial password secret before switching.

1. Go to [pg.new](https://pg.new) and create a free Postgres. **Sign in to keep
   it** — an unclaimed instant database is throwaway and expires.
2. Copy the connection string and set it as the `DATABASE_URL` Space secret
   (replacing the SQLite value). The entrypoint normalizes `postgres://`
   automatically; the pooled or direct connection string both work.

3. Sign in, remove the initial password secret and confirm the account survives a restart before publishing.
   Postgres persists the database only.
   Files on the default Space disk remain ephemeral.
