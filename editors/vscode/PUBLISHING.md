# Building and distributing the Triune VS Code extension
<!-- Modified for Triune. -->

Triune is distributed from [MrStrenggeheim/triune `main`](https://github.com/MrStrenggeheim/triune/tree/main).
Build and package the extension locally using [README.md](README.md#build--test--package), then install the resulting `.vsix` in VS Code.
Start `triune server` and run **Triune: Open** to confirm that the panel shows the local server.
The extension uses the `triune-vscode` package name and `triune.*` commands and settings.
See the repository [LICENSE](../../LICENSE) and [LICENSING.md](../../LICENSING.md) for distribution terms.

The [upstream extension](../../NOTICE) was published separately by Databricks.
Triune does not use its publisher credentials or release workflows.
