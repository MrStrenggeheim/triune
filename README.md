<!-- Modified for Triune. -->
<div align="center">

# <img src="web/public/triune-logo.svg" alt="" height="38" valign="middle" /> Triune

An agent workspace for chats, files and terminals.

[Repository](https://github.com/MrStrenggeheim/triune) · [Issues](https://github.com/MrStrenggeheim/triune/issues) · [Licensing](LICENSING.md)

</div>

Triune combines your agent harnesses with a dockable workspace, file editing, search and server control.
Use Claude Code, Codex and other supported harnesses with your own accounts and credentials.

> [!IMPORTANT]
> The 0.2.0 source changes package names and storage locations.
> To test this candidate before the matching release, use a fresh checkout of `dev` and the [manual build](#manual-installation-and-development) below.
> The installer examples follow `main` and published releases.
> For an existing installation, read the [cutover checklist](docs/managed-updater-migration.md) and [integration replacements](docs/managed-updater-migration.md#moving-from-the-retired-integrations) before changing any files.

- Arrange chats, files, previews and terminals in remembered layouts.
- Browse and edit workspace files with Git diffs, search, uploads and downloads.
- Open subchats, quote context and review agent activity.
- Keep generated attachments, manual terminal history and notifications in the workspace.
- Use the same interface on desktop and mobile, with the existing violet theme and three tilted strokes mark.

## Requirements

Linux, macOS or WSL2. The installer checks each tool and offers to install missing ones.

| Tool | Used for | Installer |
| --- | --- | --- |
| curl, uv | Download and install | uv: offers to install (no root) |
| Node.js 22.13+ | Claude/Codex CLIs; source builds | Offers Node 24 via nvm (no root) |
| tmux | Agent terminals | Offers your package manager (sudo) |
| bubblewrap (Linux) | Sandboxed agent terminals | Offers your package manager (sudo) and tests it |
| Claude Code, Codex | Agents | Install and sign in yourself |
| Git, pnpm 11.15.1 | Source builds only | pnpm: uses corepack or offers npm (no root) |

- The installer uses the latest [release](https://github.com/MrStrenggeheim/triune/releases) and verifies its checksums.
- Build `main` from source instead: add `-s -- --source` after `sh`.
- It ends with a list of anything still missing.

## Try guided setup on the development branch

For a fresh personal machine, start from the source checkout in [manual installation](#manual-installation-and-development) with the virtual environment active.

```sh
triune start --server "" --access ask
```

- **Local** prints a link for the same computer.
- **SSH** asks for your usual SSH destination and prepares a tunnel command to run on your computer.
- **Tailscale** checks the private address and asks before sharing.
  Only approve if your tailnet limits access to your own devices.
  Everyone who can reach the link can use your files and terminal.
  Certificate logs include your device’s DNS name.
  Stop sharing with `triune stop`.

See the [access guide](docs/custom-fork.md#guided-personal-setup) for requirements and unattended use.

## Run on your machine

```sh
curl -fsSL https://raw.githubusercontent.com/MrStrenggeheim/triune/main/scripts/install.sh | sh
triune start --server ""
```

- Your browser opens `http://localhost:6767`.
- Open a new terminal first if the installer changed PATH.
- Stop with `triune stop`.

## Run on a remote server (SSH)

### 1. Install and start on the server

Use your normal login shell so Node and your agent CLIs are on PATH.
The steps below assume only you can reach the machine's local ports.
On a shared host, [configure login](deploy/README.md#auth) and pre-seed the first administrator before starting Triune.

```sh
curl -fsSL https://raw.githubusercontent.com/MrStrenggeheim/triune/main/scripts/install.sh | sh
triune start --server "" --no-open
```

Note the printed port; it is `6767` unless that port is taken.

### 2. Connect from your computer

**SSH tunnel**

```sh
ssh -N -L 6767:localhost:6767 user@server
```

Open `http://localhost:6767`.

**Tailscale for one trusted user**

Use this only when tailnet rules restrict the service to your own devices.
Everyone who reaches this server shares the local account and its host access.
The browser origin allowlist does not authenticate users.
For separate accounts, follow the [Tailscale accounts setup](deploy/tailscale/README.md#accounts-behind-tailscale-serve) instead.

On the server, substitute its full Tailscale hostname and use the port printed at startup.

```sh
triune stop
export TRIUNE_WS_ALLOWED_ORIGINS=https://machine.example-tailnet.ts.net
triune start --server "" --no-open
tailscale serve --bg 6767
```

Open the HTTPS address printed by Tailscale on your own device.
Never publish this single-user server through Funnel.

### 3. Optional: run as a service

For the single-user setup above, run these commands on the server to start Triune at boot and restart it after crashes.

```sh
triune stop
triune host enable --server ""
loginctl enable-linger "$USER"
```

- Run these in the same shell and with the same `TRIUNE_*` variables as step 1; the service keeps them.
- `loginctl enable-linger` keeps the service running after you log out; some servers need an administrator for it.
- Logs: `journalctl --user -u triune-host -f`
- Remove: `triune host disable`

On macOS, `triune host enable` installs a launchd agent instead.

<a id="manual-installation-and-development"></a>
<details>
<summary>Manual installation and development</summary>

Install Git, [uv](https://docs.astral.sh/uv/getting-started/installation/), Node.js **22.13+** and pnpm **11.15.1** first.
For the development candidate, add `--branch dev` to the clone command.
On WSL2, clone inside the Linux filesystem.

```sh
git clone https://github.com/MrStrenggeheim/triune.git
cd triune
TRIUNE_SKIP_WEB_UI=true uv sync --locked --no-dev
pnpm install --frozen-lockfile --filter web
pnpm --dir web run build
. .venv/bin/activate
triune start --server "" --no-open
```

- `TRIUNE_SKIP_WEB_UI=true` skips the Python build's own web UI step; the next two commands build it once.
- For development checks, run `TRIUNE_SKIP_WEB_UI=true uv sync --locked --group dev` and `just hooks`.
- See [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md) for repository guidance.

</details>

## Public deployment

For access from the internet, use authentication, a reverse proxy and TLS.
Start with the [deployment guide](deploy/README.md) or the [Docker setup](deploy/docker/README.md).
Provider credentials and local `.env` files belong to your installation; never commit them.

## Switching to Triune

This release breaks compatibility with earlier names and storage locations.
Use `triune`, the `triune` Python package, `TRIUNE_*` settings and a fresh `~/.triune` state directory by default.
Triune does not import old chats, credentials, connections or browser preferences automatically.
Before installing, follow the [operator cutover checklist](docs/managed-updater-migration.md) to protect existing data and update callers.

## Configure a deployment

| Task | Guide |
| --- | --- |
| Sign in and register a host | [Accounts, trusted headers and OIDC](feature-map/login-and-host-auth.md) |
| Connect a model API | [Executor credentials](docs/AGENT_YAML_SPEC.md#executor) |
| Choose a routing backend | [Server routing](docs/AGENT_YAML_SPEC.md#server-routing) |
| Run a remote sandbox | [Sandbox providers](docs/extending/sandbox_providers.md) |
| Store connector credentials | [Encrypted credential store](designs/CREDENTIAL_STORE.md) |

## Mobile companions

The [iOS and Android release guide](docs/mobile-distribution.md) covers the native client source, server requirements, store disclosures and isolated review demo.
The app projects target existing accounts on compatible HTTPS servers.
The store listings and links in this source tree are preparation materials.

## Licensing and origin

Triune is independently maintained by [MrStrenggeheim](https://github.com/MrStrenggeheim).
The [source history and credits](MODIFICATIONS.md) identify the original work and previously published custom baseline.
They retain Apache-2.0 and applicable third-party terms.
New own Triune additions use **PolyForm Noncommercial 1.0.0**, permitting its specified noncommercial uses with the required attribution notice.
The existing Apache-licensed SDKs retain their own license declarations.

[LICENSING.md](LICENSING.md) explains the boundaries and required reference to Triune.
[LICENSE](LICENSE), [NOTICE](NOTICE) and [MODIFICATIONS.md](MODIFICATIONS.md) ship with this distribution.
Commercial uses outside the new license's permitted purposes require separate permission for the new additions.
