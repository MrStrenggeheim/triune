# Triune on Tailscale
<!-- Modified for Triune. -->

Install Tailscale on the server and your client devices.
Use the server's full MagicDNS hostname in place of `machine.example-tailnet.ts.net` throughout.
Restrict access to the intended devices in your tailnet.

## One trusted user

The [personal setup](../../README.md#run-on-a-remote-server-ssh) uses the local account on port 6767 by default.
Anyone who can reach it shares that account and its host access.
Use this only for your own devices and never expose it with Funnel.

## Accounts behind Tailscale Serve

For separate users, complete private setup **before** enabling Serve.
Use a machine where only trusted processes can reach loopback.
On shared machines, pre-seed `TRIUNE_ACCOUNTS_INIT_ADMIN_PASSWORD` securely before first boot.

### Docker Compose

1. Follow the [Docker quickstart](../docker/README.md#quickstart-with-local-accounts) and create the administrator privately.
2. In `deploy/docker/.env`, set the following values using your server's HTTPS address.
   All clients use the same server origin.

   ```dotenv
   TRIUNE_AUTH_PROVIDER=accounts
   TRIUNE_ACCOUNTS_BASE_URL=https://machine.example-tailnet.ts.net
   TRIUNE_WS_ALLOWED_ORIGINS=https://machine.example-tailnet.ts.net
   ```

3. In `deploy/docker/operator.yaml`, forward the browser origin setting.
   The [base stack](../docker/docker-compose.yaml) already forwards the other two values.

   ```yaml
   services:
     triune:
       environment:
         TRIUNE_WS_ALLOWED_ORIGINS: "${TRIUNE_WS_ALLOWED_ORIGINS:?set browser origin}"
   ```

4. From `deploy/docker/`, apply the override and publish only to the tailnet.

   ```bash
   docker compose -f docker-compose.yaml -f operator.yaml up -d
   tailscale serve --bg 8000
   ```

### Foreground CLI server

For a fresh installation, first run `TRIUNE_AUTH_PROVIDER=accounts triune server --port 8000` privately.
Create the administrator at `http://localhost:8000` and stop the server with Ctrl-C.
Restart in the same environment with the public URL so secure cookies and invite links work.
Managed local startup overrides this URL with HTTP loopback.

```bash
export TRIUNE_AUTH_PROVIDER=accounts
export TRIUNE_ACCOUNTS_BASE_URL=https://machine.example-tailnet.ts.net
export TRIUNE_WS_ALLOWED_ORIGINS="$TRIUNE_ACCOUNTS_BASE_URL"
triune server --host 127.0.0.1 --port 8000
```

Run `tailscale serve --bg 8000` in another terminal.

### Check access

Open the HTTPS address in a private browser window and confirm it requires login.
Sign in and verify uploads and live chat updates.
The [origin allowlist](../README.md#browser-origin-allowlist) protects browser requests and does not authenticate users.
To register a host, use the same HTTPS URL for both commands.

```bash
triune login https://machine.example-tailnet.ts.net
triune host --server https://machine.example-tailnet.ts.net
```

## Cloud sandbox hosts and Tailscale Funnel

Cloud sandbox providers (Modal, Daytona, E2B, …) run the Triune host
process *inside* a remote container. That host dials **out** to
`server_url` over WebSocket to receive work — so it needs to reach the
server from the sandbox provider's cloud network, not just from your
tailnet.

A server behind plain `tailscale serve` is only reachable from your
tailnet. **Tailscale Funnel** fixes this: it makes a specific port
reachable from the public internet while keeping the same
`<machine>.ts.net` hostname.

```bash
tailscale funnel 8000
```

Then point the sandbox config at the public Tailscale URL:

```yaml
# config.yaml (or /data/config.yaml in Docker)
sandbox:
  provider: modal          # or daytona, e2b, …
  server_url: https://<machine>.ts.net
```

> [!IMPORTANT]
> Funnel makes the server reachable from the public internet, so enable
> auth before turning it on:
>
> ```dotenv
> TRIUNE_AUTH_ENABLED=1
> TRIUNE_ACCOUNTS_BASE_URL=https://<machine>.ts.net
> ```
>
> See [Auth](../README.md#auth) for the full setup.

## Summary

| Goal | Command | Reachable from |
|---|---|---|
| Accounts on your tailnet | `tailscale serve --bg 8000` | Tailnet only |
| Cloud sandbox hosts + tailnet | `tailscale funnel 8000` | Public internet + tailnet |

## Environment variable reference

| Variable | Purpose |
|---|---|
| `TRIUNE_WS_ALLOWED_ORIGINS` | Use the server's exact HTTPS origin for WebSockets and uploads. |
| `TRIUNE_ACCOUNTS_BASE_URL` | Public base URL. Used for session cookie security (`__Host-` prefix) and invite / magic-link URLs. |
| `TRIUNE_AUTH_PROVIDER` | Pin `accounts` for this guide. Require authentication before publishing through Funnel. |
