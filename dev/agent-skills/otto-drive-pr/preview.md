<!-- Modified for Triune. -->
### 4.1 — Prepare local validation

Use a checkout at the PR head and follow the [development setup](../../../CONTRIBUTING.md#development-setup) to install its dependencies.
For manual validation, start the checkout's [local development pod](../../../CONTRIBUTING.md#recommended-worktree-safe-testing-with-triunedev).
Use the URL labeled `ui` for browser steps and the URL labeled `server` for CLI connections.
Record `Local validation from the PR checkout` in the existing `ui_preview` handoff field once a PR is open.

Set `validation_surface` to `server` for server or web changes, `runner` for runner or host changes, and `both` for changes that span them.
When the scope is uncertain, use `both`.
Give the reviewer a command that uses the checkout's environment and covers the affected surface.
