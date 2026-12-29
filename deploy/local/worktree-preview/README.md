# Triune worktree preview

This host runs one owner-only Tailscale preview beside the installed application.
The preview uses its own API, connected host, database and sample Git workspace.
The host searches the preview home's `.local/bin` first so user-scoped vendor updates and subsequent launches use the same executable.
Each selection applies to every preview tab.

Run `triune-preview-select /absolute/path/to/registered/worktree` as the Unix user `agent`.
The selector prepares missing frontend dependencies from the local pnpm store.
It creates a missing Python environment in the selected worktree using the frozen lockfile.
If a candidate needs uncached dependencies, install its dependencies in that worktree first.
The frontend hot-reloads edits within the selected worktree.
Run the selector again to reload Python changes.

Installed scripts and configuration live in `~/apps/triune-preview`.
Set `HOME` in the preview environment file to an isolated directory such as `/home/agent/apps/triune-preview/home`.
The API and host keep data and configuration in that directory’s `.triune` folder.
The `current` symlink selects the checkout for the frontend, API and host.
The user manager starts `triune-preview@{api,host,web,gateway}.service` at boot using login lingering.
The gateway accepts the configured owner's Tailscale Serve identity and same-origin browser requests.
Set `PREVIEW_ORIGIN` in `~/apps/triune-preview/environment` to the single public HTTPS origin, including port 8445 and no trailing slash.
The API launcher uses that value for `TRIUNE_WS_ALLOWED_ORIGINS`, which covers multipart chat creation and WebSocket requests.
To apply this launcher change, install `run` as `~/apps/triune-preview/bin/run` and restart `triune-preview@api.service` in the user manager.
It connects to Vite over loopback, and Vite proxies API requests to the preview backend.
The preview workspace and database persist across switches.
Use a separate state directory and matching dependencies when evaluating incompatible database migrations.

Inspect services with `XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user status 'triune-preview@*'`.
The private HTTPS listener on port 8445 forwards to loopback port 18516.
Vite listens on 18517 and the preview API listens on 16767.

## Private Vault requests

Configure `TRIUNE_VAULT_OWNER_FILE` only for the API and gateway instances.
Use the same private file containing 32 random bytes encoded as 64 lowercase hexadecimal characters.
The owner gateway overwrites any caller-supplied proof and attaches it only to same-origin Vault requests.
The API separately checks chat ownership and the active runner binding.
The proof protects the browser boundary while administrators and processes with access to the API account remain trusted.

Enable the [isolated executor](../../../triune/server/vault_commands/README.md) and [encrypted credential store](../../../designs/CREDENTIAL_STORE.md) for chat use.
After a restart, open Settings and verify that the Vault response reports chat sync as ready or required.
Verify the proof never appears in browser responses or logs.
