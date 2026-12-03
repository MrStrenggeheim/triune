# Triune worktree preview

This host runs one owner-only Tailscale preview beside the installed application.
The preview uses its own API, connected host, database and sample Git workspace.
Each selection applies to every preview tab.

Run `triune-preview-select /absolute/path/to/registered/worktree` as the Unix user `agent`.
The selector prepares missing frontend dependencies from the local pnpm store.
If a candidate needs uncached dependencies, install its dependencies in that worktree first.
The frontend hot-reloads edits within the selected worktree.
Run the selector again to reload Python changes.

Installed scripts and configuration live in `~/apps/triune-preview`.
The `current` symlink selects the checkout for the frontend, API and host.
The user manager starts `triune-preview@{api,host,web,gateway}.service` at boot using login lingering.
The gateway accepts the configured owner's Tailscale Serve identity and same-origin browser requests.
It connects to Vite over loopback, and Vite proxies API requests to the preview backend.
The preview workspace and database persist across switches.
Use a separate state directory and matching dependencies when evaluating incompatible database migrations.

Inspect services with `XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user status 'triune-preview@*'`.
The private HTTPS listener on port 8445 forwards to loopback port 18516.
Vite listens on 18517 and the preview API listens on 16767.
