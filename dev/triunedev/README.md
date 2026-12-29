# triunedev
<!-- Modified for Triune. -->

Dev tooling for Triune, in one binary with three surfaces:

1. A per-repo dev **pod supervisor** (bare `triunedev`) — the default.
2. **Install management** (`triunedev install`/`update`/`check`) — install
   and keep a git-based triune up to date. See
   [Managing your triune install](#managing-your-triune-install). These
   need no checkout and run anywhere.
3. **A triune passthrough** (`triunedev triune …`) — run any triune command
   against the current checkout's pod, with the pod's isolated env applied.
   See [Running triune commands](#running-triune-commands).

## Pod supervisor

A per-repo dev **pod** supervisor, as a single long-running terminal UI. It
replaces the three-terminal local dev flow (`triune server`, `triune host`,
`pnpm run dev`) with one process that:

- runs each checkout in an **isolated pod** — its own state dir, database,
  artifacts, logs, and auto-allocated ports — so multiple worktrees never
  collide;
- **supervises** the backend server, the host daemon, and the Vite frontend,
  restarting any that crash (with backoff);
- **reloads the backend** (server → host) when you edit `triune/**/*.py`;
  gitignored files under `triune/` (e.g. the build-time `_build_info.py`) are
  skipped so generated churn doesn't reload; the frontend self-reloads through
  Vite HMR;
- **prefills ten example conversations** after the OSS server first becomes
  healthy, giving UI and API work realistic short, multi-turn, and tool-call
  transcripts;
- gives you **per-process log panes** plus a combined view, each a `less`-style
  pager with wrap and search (see [Keys](#keys)).

## Build & run

Requires the repo's usual dev prerequisites (`uv` for Python, `pnpm` for the
web UI) plus a Rust toolchain.

```bash
cd dev/triunedev
cargo run            # launches the TUI for the surrounding checkout
```

Run it from anywhere inside the checkout — it walks up to the repo root
(the `.jj`/`.git` marker) and requires `triune/` and
`web/` to be present. Build a release binary with `cargo build --release`
(lands at `target/release/triunedev`).

## What it starts

| Process | Command | Notes |
|---|---|---|
| server | `uv run triune --log-to-stderr server --host 127.0.0.1 --port <p> --database-uri … --artifact-location …` | Waited on via `GET /health`. |
| host   | `uv run triune --log-to-stderr host --server http://127.0.0.1:<p>` | Started once the server is healthy. |
| vite   | `pnpm run dev --host <host> --port <p> --strictPort` (cwd `web/`) | `TRIUNE_URL` points its proxy at the pod's server. |

Before Vite starts (and on a manual Vite restart), triunedev runs `pnpm install`
in `web/` when needed — `node_modules/` is missing, or `package.json` /
`pnpm-lock.yaml` is newer than it — so a fresh checkout or a new dependency
doesn't make Vite fail its dependency scan. Output streams into the `vite` pane.

Once Vite begins serving, triunedev opens the `ui` URL shown in the header in
your default browser. If the platform browser launcher is unavailable, startup
continues and the combined log tells you to open that URL manually.

## Isolation

Only Triune's own state is isolated per pod — enough that concurrent pods
never share a database, server pidfile, or `config.yaml` — via
`TRIUNE_DATA_DIR`, `TRIUNE_DATABASE_URI`, `TRIUNE_URL`, and
`TRIUNE_CONFIG_HOME`. Everything else (your real `HOME`, credentials, and
uv/pnpm caches) is inherited, because the agents Triune runs need it. This is
deliberately lighter than the hermetic `scripts/backend-smoke.sh` sandbox,
which repoints `HOME`/`XDG_*` to touch nothing real.

Each pod gets its own `config.yaml` under `<pod>/config/`, pointed to by
`TRIUNE_CONFIG_HOME`. On first create it's **seeded** from your real
`~/.triune/config.yaml` (if present) so the pod works out of the box — it
keeps your providers — after which the two are independent: server-config edits
inside a pod (via the UI or `triune config`) don't touch your real config.

The OSS pod also imports the curated JSONL transcripts under
`dev/triunedev/fixtures/conversations/` through `triune session import` once the
server is healthy. Versioned per-fixture markers in the pod make normal starts
and backend reloads idempotent. The imported rows remain ordinary conversations:
you can edit, archive, or delete them without triunedev recreating them on the next
start. External process profiles are not seeded.

`--clean` wipes the pod dir, so the next run re-seeds both config and example
conversations.

The pod dir defaults to
`${XDG_CACHE_HOME:-~/.cache}/triunedev/<repo-name>-<hash>/`, keyed to the
canonical checkout path. Per-process logs are written through to
`<pod>/logs/{server,host,vite}.log` for inspection outside the TUI.

## Options

```
--server-port <N>   Force the backend port (default: probe from 6767)
--vite-port <N>     Force the Vite port (default: probe from 5173)
--vite-host <ADDR>  Vite bind host (default: 127.0.0.1; use 0.0.0.0 for LAN access)
--trust-lan-origins Trust this machine's LAN origins (for device testing)
--pod-dir <PATH>    Use a specific pod dir instead of the per-repo default
--no-vite           Backend + host only (no frontend)
--clean             Wipe the pod dir before starting
--debug             Log each watched file change and whether it reloads
```

`--vite-host 0.0.0.0` exposes the Vite dev server on all interfaces for device
testing. Vite still proxies API traffic to the pod backend through `127.0.0.1`.

### Testing from a phone or tablet

`--vite-host 0.0.0.0` alone lets a device load the UI, but the backend runs in
single-user local mode, where its CSRF/CSWSH guard trusts only loopback
origins. A device loads the UI at `http://<your-lan-ip>:<vite-port>`, so its
browser stamps that non-loopback origin on every request — and the guard then
rejects multipart uploads (403) and refuses the live WebSocket stream.

`--trust-lan-origins` fixes that: triunedev enumerates this machine's LAN IPv4
addresses and trusts the matching `http://<ip>:<vite-port>` origins via the
server's `TRIUNE_WS_ALLOWED_ORIGINS` allowlist (merged with any value you
already export). It stays exact-match — only those origins are trusted, nothing
is disabled — so it's for dev pods, not deployed servers. The trusted origins
are printed in the combined log at startup.

```bash
triunedev --vite-host 0.0.0.0 --trust-lan-origins
```

This covers IPv4 LAN addresses; mDNS `.local` hostnames and HTTPS origins are
not auto-trusted (add those to `TRIUNE_WS_ALLOWED_ORIGINS` yourself).

## Keys

The log pane is a `less`-style pager, so the movement and search keys should
feel familiar.

| Key | Action |
|---|---|
| `1` / `2` / `3` / `0` | Focus server / host / vite / combined pane |
| `Tab` | Cycle panes |
| `j` / `k` (or `↓` / `↑`) | Scroll one line |
| `f` / `Space` / `PgDn` (or `b` / `PgUp`) | Page forward / back one window |
| `d` / `u` | Half-page forward / back |
| `g` / `G` | Jump to top / bottom (bottom re-follows the tail) |
| `F` | Toggle follow-tail (like `less +F`) |
| `w` | Toggle line wrap (on by default) |
| `/` `?` | Search forward / back — type, `Enter` to jump, `Esc` to cancel |
| `n` / `N` | Next / previous match |
| `r` | Restart the focused process: server alone on the server tab, Vite alone on the Vite tab; host tab and combined view restart server then host |
| `R` | Restart the backend (server then host) |
| `c` | Clear the focused pane |
| `q` / `Ctrl-C` | Quit and tear down all processes |

## Running triune commands

`triunedev triune …` runs any triune command against the current checkout's
pod, via `uv run triune …`, with the pod's isolated env applied
(`TRIUNE_DATA_DIR`, `TRIUNE_DATABASE_URI`, `TRIUNE_CONFIG_HOME`,
`TRIUNE_URL`). It resolves the same repo root and pod dir the supervisor
uses, so a command talks to the pod's database and config — and `TRIUNE_URL`
points at a running supervisor's server when one is up.

```bash
triunedev triune agent run "fix the flaky test"
triunedev triune config show
triunedev --pod-dir /tmp/x triune agent list   # target a specific pod
```

Everything after the subcommand is forwarded verbatim to triune. It runs in
the foreground (inheriting your stdio) and exits with triune's status code.
It acquires **no** lock, so it coexists with a running supervisor — the common
case: the server is up and you issue a command against it. Use `--` to pass
flags that look like triunedev's own:

```bash
triunedev triune -- --verbose agent run …
```

Supervisor-only flags (`--server-port`, `--clean`, `--no-vite`, …) don't apply
to the passthrough; only `--pod-dir` is shared.

## Managing your triune install

For people who *run* triune (installed from git via `uv tool install`) rather
than develop it. This wraps the fiddly PEP 508 install syntax and adds a daily
update check — filling a gap, since triune's own update notice only works for
PyPI-wheel installs and skips git installs.

These subcommands manage the global tool and work from **any directory**
(no checkout needed).

```
triunedev install     # uv tool install triune from git (databricks extra, main)
triunedev update      # reinstall the latest of the tracked ref/extras
triunedev check       # check for an update; prompt to update on a TTY
triunedev refresh     # refresh the check cache from the network (usually detached)
triunedev shell-hook  # print the daily-check snippet for your shell rc
```

`install` options: `--ref <branch/tag/sha>` (default `main`), `--extra <name>`
(repeatable; defaults to `databricks`), `--no-default-extra` (install with no
extras), `--repo <url>`. The choice is saved to
`${XDG_CONFIG_HOME:-~/.config}/triunedev/install.toml` so `update` reuses it.

Installing from git **builds the web UI from source**, so Node 22+/pnpm must be
on PATH (the PyPI wheel ships the UI prebuilt; the git install does not).
`triunedev install` fails early with a clear message if `uv` or `pnpm` is missing.

### Daily update check

Append the hook to your shell rc once to be told, at most once a day, when a
newer `main` commit is available — and be offered to update on the spot:

```bash
triunedev shell-hook >> ~/.zshrc     # or ~/.bashrc
```

The snippet itself guards on `command -v triunedev`, so it's a no-op in shells
where triunedev isn't on PATH — nothing to fail. (Appending the snippet is
preferred over `eval "$(triunedev shell-hook)"`: the latter would run triunedev on
every shell startup and print a "command not found" error whenever triunedev is
absent.)

On each interactive shell it runs `triunedev check --quiet`, which reads a cached
result (`${XDG_CACHE_HOME:-~/.cache}/triunedev/triune-check.json`) and, when
stale (>24h), refreshes it in a detached background process — so shell startup
never blocks on the network. When a newer commit is available it prints a notice
and, on a terminal, prompts `Update triune now? [y/N]`; on yes it runs
`triunedev update` in the foreground. Declining suppresses that same commit until
a newer one lands. Set `TRIUNE_NO_UPDATE_CHECK` in your environment if you want
to silence triune's own separate notice.

# External process profiles

Integrations that embed the Triune server in another repository can reuse
the supervisor without copying it:

```bash
triunedev --profile path/to/triunedev.toml
```

The profile supplies the server, optional host, Vite, and optional dependency
preparation commands plus the backend and web directories. Command arguments
may contain `{server_port}`, `{vite_port}`, `{vite_host}`, `{pod_dir}`, and
`{repo_root}`. Environment variables from the launching integration are
inherited; `TRIUNE_URL` is set to the isolated backend as usual.
