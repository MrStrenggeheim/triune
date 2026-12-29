# Triune for VS Code
<!-- Modified for Triune. -->

Open your **running local Triune server** in a pane beside the editor.
The pane displays the same interface as `http://127.0.0.1:6767`.
It uses the local server's existing HTTP API.

Sessions, diffs, send-selection, and remote/embedded rendering are intentionally out of
scope for now.

Build Triune from [MrStrenggeheim/triune `main`](https://github.com/MrStrenggeheim/triune/tree/main), following `docs/custom-fork.md`.
Start its server with `triune server`, then run **Triune: Open** in VS Code.
The `triune-vscode` extension uses only `triune.*` settings and commands and discovers servers under `~/.triune`.

## How it works

- On activation the extension discovers a locally running server via
  `~/.triune/local_server.pid` and a `/health` probe (or uses `triune.serverUrl`
  when set to a localhost URL).
- The Triune activity-bar view offers an **Open Triune** button. The
  **Triune: Open** command (`triune.open`) — also on the editor title bar and in the
  command palette — opens an editor-beside pane that frames the running server.
- The extension only accepts loopback servers.
  The local server controls sign-in.
  The extension adds no credentials to the iframe URL.

## Settings

| Setting | Default | Purpose |
|---|---|---|
| `triune.serverUrl` | `""` | Manual **localhost** server URL override (e.g. `http://127.0.0.1:6767`); empty = auto-discover. Non-localhost URLs are not supported in this build. |

## Known limitation

On macOS, VS Code does not deliver `Cmd+A/C/V` keystrokes into a cross-origin iframe
inside a webview, so keyboard paste into the framed app's inputs does not work there.
This is an upstream VS Code issue, not fixable from the extension for the iframe render
path — see microsoft/vscode#129178 and microsoft/vscode#182642. (The on-page copy
buttons and `navigator.clipboard` paths still work.)

## Build / test / package

```bash
pnpm install --frozen-lockfile
pnpm run type-check   # tsc --noEmit
pnpm run test         # vitest run
pnpm run package      # rebuilds and writes triune-vscode-<version>.vsix
```

Install the resulting `.vsix` via the Extensions view → "Install from VSIX…". The
`.vsix` runtime is `dist/extension.js` + `media/`.

## Layout

```
src/
├── extension.ts        # activate()/deactivate() — wires discovery + panel + command + view
├── commands/openPanel.ts  # the triune.open command
├── panel/              # EditorPanelController, host.ts (render), iframeHtml.ts, csp.ts
├── config/             # settings + localhost server-target resolution
└── discovery/          # local-server discovery (pidfile / health / liveness)
```

The VSIX includes the Triune licensing guide, upstream and current attribution, and full license texts under `dist/legal/`.
See the repository [LICENSING.md](https://github.com/MrStrenggeheim/triune/blob/main/LICENSING.md) for the scope of each license.

The following license statement applies to the inherited version.

> Licensed under Apache-2.0 (see `LICENSE`). Contributions require a DCO sign-off
> (`git commit -s`), per the repository `CONTRIBUTING.md`.
