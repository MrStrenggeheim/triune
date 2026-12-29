# triune-client
<!-- Modified for Triune. -->

Python client SDK for the Triune server API.

`triune-client` is a typed client for driving triune sessions over the
server's HTTP + SSE API — creating sessions, sending turns, and streaming
responses. It shares the `StreamEvent` / `SessionStreamEventType` types that the
server emits, so streamed envelopes are validated against a single source of
truth.

The client requires the matching `triune` package.
Install the matching packages from the repository root.

```bash
TRIUNE_SKIP_WEB_UI=true uv sync --locked --no-dev
source .venv/bin/activate
```

Run a first turn with the [sessions API quickstart](https://github.com/MrStrenggeheim/triune/blob/main/sdks/README.md#minimal-invocation).
