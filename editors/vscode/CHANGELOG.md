# Changelog
<!-- Modified for Triune. -->

All notable changes to the Triune VS Code extension are documented here.

## Unreleased

- Display Triune in the activity bar, command palette, editor panel and help text; use `triune server` in startup guidance.
- Switch to `triune-vscode`, `triune.*` commands and settings, and `~/.triune` server discovery.
- Reconfigure any manual server override under `triune.serverUrl`.

The release below records the original [upstream extension](../../NOTICE).

## [0.1.0]

Initial release — a minimal, iframe-only client for a locally running Triune
server.

- Open a running local Triune server in an editor-beside panel.
- **Triune: Open** command, available from the editor-title bar and the
command palette, plus an activity-bar view with an "Open Triune" button.
- Automatically discovers a local server via `~/.triune/local_server.pid`, or
point the extension at one with the `triune.serverUrl` setting. Localhost
servers only in this build.

