# GitHub App setup (per-user GitHub connect)
<!-- Modified for Triune. -->

Register a **GitHub App** so each user can connect their GitHub account to Triune.
New managed sandboxes use that user’s short-lived token for `git` and `gh`.

Use [GitHub’s registration guide](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app) alongside the settings below.
Replace `triune.example.com` with your own server’s public hostname.

---

## How it works (why a GitHub App at all)

- **Connect (user OAuth).** `GET /v1/connections/github/connect` signs a
  short-lived, user-bound `state` (JWT) and redirects the user to GitHub's
  authorize screen. GitHub redirects back to
  `…/v1/connections/github/callback`, which exchanges the `code` for a
  **user-to-server** access token (+ refresh token) and stores it encrypted
  (KMS) in the credential store. The `state` is signed with a subkey derived
  from the App's client secret, and the callback rebinds `state.sub` to the
  authenticated caller so it can't be replayed or cross-bound.
- **Use (in the sandbox).** On sandbox launch the server vends that user's
  fresh token to the runner, which materializes git/gh credentials. A refresh
  token keeps long sessions authenticated.
- **App, not OAuth App or PAT.** A GitHub App is an org-ownable, least-privilege
  identity whose **per-repo content access requires the App to be installed** on
  the account/org that owns the repo — so access is auditable and revocable per
  install, and there is no long-lived personal secret to leak.

> [Authorization and installation](https://docs.github.com/en/apps/using-github-apps/authorizing-github-apps) are separate.
> To access a private repository, the user must have access and the App installation must include that repository (see [Step 7](#step-7--install-the-app)).

---

## Prerequisites

- Admin on the GitHub account or org that will **own** the App (personal
  account is fine for a dev instance; use the org for a shared deploy).
- Your Triune server's public origin, e.g.
  `https://triune.example.com`. The OAuth callback must be
  reachable from a browser at `…/v1/connections/github/callback`.
- The credential store configured (`TRIUNE_CREDENTIAL_*` / KMS) so tokens can
  be encrypted at rest — the connect store is only wired when it is present.

---

## Step 1 — Register the App

Go to **Settings → Developer settings → GitHub Apps → New GitHub App**
(`https://github.com/settings/apps/new`; for an org use
`https://github.com/organizations/<org>/settings/apps/new`).

Fill in:

| Field | Value |
| --- | --- |
| **GitHub App name** | Anything unique, e.g. `triune-connect` (the resolved slug becomes the install URL). |
| **Homepage URL** | Your Triune origin, e.g. `https://triune.example.com`. |
| **Description** | Optional — shown on the authorize screen. |

## Step 2 — Identifying and authorizing users (OAuth)

This is the part Triune's connect flow depends on.

- **Callback URL / Redirect URI**: `https://<your-triune-origin>/v1/connections/github/callback`
  (for example: `https://triune.example.com/v1/connections/github/callback`).
  This **must** equal `TRIUNE_GITHUB_APP_REDIRECT_URI` (or the value Triune
  derives from `TRIUNE_DOMAIN`, which is exactly this shape).
- **Expire user authorization tokens**: **checked** — Triune uses the
  `refresh_token` to keep long sessions alive.
- **Request user authorization (OAuth) during installation**: leave **unchecked** —
  Triune runs connect as a separate, explicit step.
- **Enable Device Flow**: leave **unchecked**.

## Step 3 — Webhook

Triune's connect flow does **not** consume webhooks. **Uncheck "Active"** under
Webhook (leaving the URL blank). This avoids GitHub retrying deliveries to a
non-existent endpoint.

## Step 4 — Permissions

Under **Repository permissions**, set only what sandboxes need:

| Permission | Access | Why |
| --- | --- | --- |
| **Contents** | **Read and write** | Clone repos, and push branches for PRs. Use **Read-only** if sandboxes should only clone. |
| **Metadata** | **Read-only** (mandatory) | Auto-selected; required by GitHub. |
| **Pull requests** | **Read and write** | Open pull requests from a sandbox. |

Leave other permissions at **No access**.
The sandbox can only perform actions that both the user and the App can perform.

## Step 5 — Where can this App be installed, then Create

- **Where can this GitHub App be installed?** Pick **Only on this account** for a
  single-account/dev instance, or **Any account** if other orgs will install it.
- Click **Create GitHub App**.

You land on the new App's **General** settings page.

## Step 6 — Collect credentials

On the App's **General** page:

- **App ID** is the numeric identifier for app-level JWT calls (`TRIUNE_GITHUB_APP_ID`).
- **Client ID** identifies the App in the user authorization flow (`TRIUNE_GITHUB_APP_CLIENT_ID`).
- **Client secret** — click **Generate a new client secret**, copy it **once**
  (GitHub only shows it once), store it in your secret manager. Maps to
  `TRIUNE_GITHUB_APP_CLIENT_SECRET`.
- **Private key** *(optional)* — under *"Private keys" → Generate a private key*
  downloads a `.pem`. Only needed for app-level (installation-token) calls; the
  per-user connect flow does not require it. Maps to
  `TRIUNE_GITHUB_APP_PRIVATE_KEY` (PEM contents) or
  `TRIUNE_GITHUB_APP_PRIVATE_KEY_PATH` (a file path).

> Store the client secret and any private key in your deployment’s secret manager.
> Never commit them.

## Step 7 — Install the App

Open the **Install App** tab (or `https://github.com/apps/<slug>/installations/new`)
and install it on the account/org whose repositories users will access. Choose
**All repositories** or a selected set.

Set `TRIUNE_GITHUB_APP_SLUG` to the slug from `github.com/apps/<slug>` to show **Manage installation** in Triune.

---

## Wire it into Triune

Configure the **server** and its credential store using your deployment’s settings.
Replace the example values below.

```bash
# Required — from Steps 2 and 6.
TRIUNE_GITHUB_APP_CLIENT_ID="<client-id>"
TRIUNE_GITHUB_APP_CLIENT_SECRET="<from-secret-manager>"

# Redirect URI — set explicitly, OR let Triune derive it from TRIUNE_DOMAIN
# as https://$TRIUNE_DOMAIN/v1/connections/github/callback (same shape).
TRIUNE_GITHUB_APP_REDIRECT_URI=https://triune.example.com/v1/connections/github/callback

# Optional.
TRIUNE_GITHUB_APP_SLUG=triune-connect          # for Manage installation
TRIUNE_GITHUB_APP_ID="<app-id>"                # only for app-level JWT calls
TRIUNE_GITHUB_APP_PRIVATE_KEY_PATH=/etc/triune/github-app.pem   # or _PRIVATE_KEY=<PEM>
```

Restart the server. If `TRIUNE_GITHUB_APP_CLIENT_ID`/`_CLIENT_SECRET` are set
but no redirect URI can be resolved (neither `TRIUNE_GITHUB_APP_REDIRECT_URI`
nor `TRIUNE_DOMAIN`), the feature logs a warning and **stays disabled**.

> The at-rest encryption of stored tokens is the credential store's concern
> (`TRIUNE_CREDENTIAL_*` / KMS), not GitHub's — see
> [`designs/CREDENTIAL_STORE.md`](../designs/CREDENTIAL_STORE.md).

---

## Verify

1. Check that `enabled_connections` in `/v1/info` includes `github`.
2. Sign in to Triune and open **Settings → Sandbox Integrations → Connect GitHub**.
   After authorization, check for **Connected as `<login>`**.
3. Start a new managed sandbox and check that it can clone a private test repository included in the installation.

If the repository returns `404`, check the URL, the user’s permissions and the repositories selected in [Step 7](#step-7--install-the-app).
