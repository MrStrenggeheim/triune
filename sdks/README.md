# SDKs

Python packages for integrating with omnigent.

## Structure

```
sdks/
  python-client/           # Headless HTTP/SSE client
    pyproject.toml
    omnigent_client/    # import omnigent_client
  ui/                      # Terminal UI layer (Rich + prompt_toolkit)
    pyproject.toml
    omnigent_ui_sdk/    # import omnigent_ui_sdk
      terminal/
```

Claude Code skills for SDK development live under `.claude/skills/`.

## `omnigent_client` — the headless client

Pure HTTP/SSE client. No Rich, no prompt_toolkit, no terminal
dependencies. Use this for:

- Scripts that invoke an agent and collect output.
- Web frontends, Slack bots, test harnesses — anything non-terminal.
- As the foundation layer for `omnigent_ui_sdk` below.

`SessionsChat.query()` collects a reply and its files.
Pass `stream=True` for text chunks or iterate `SessionsChat.send()` for typed session events.

### Install

```bash
OMNIGENT_SKIP_WEB_UI=true uv sync --locked --no-dev
source .venv/bin/activate
```

### Minimal invocation

Start a Triune server with an available online runner for your agent.
Save the example as `example.py` and pass the server URL, gzipped agent bundle and runner ID, for example `python example.py http://localhost:8080 agent.tar.gz runner_abc123`.

```python
import asyncio
import sys
from pathlib import Path

from omnigent_client import OmnigentClient

async def main():
    server_url, bundle_path, runner_id = sys.argv[1:]
    async with OmnigentClient(base_url=server_url) as client:
        chat = await client.sessions_chat(Path(bundle_path).read_bytes())
        await client.sessions.bind_runner(chat.session_id, runner_id=runner_id)
        result = await chat.query("hello")
        print(result.text)

asyncio.run(main())
```

### Semantic blocks for legacy Responses API servers

`client.session()`, `client.query()` and the following block-stream examples require a server that still exposes `/v1/responses`.
Use the sessions example above for current Triune servers.

```python
from omnigent_client import (
    BlockStream, TextChunk, ToolGroup, ResponseEndBlock,
    pipe, skip_intermediate_ends,
)

async def handle(websocket, session, text):
    block_stream = BlockStream()
    async for block in pipe(
        block_stream.stream(session, text),
        skip_intermediate_ends(),
    ):
        match block:
            case TextChunk(text=t):
                await websocket.send_json({"type": "text", "chunk": t})
            case ToolGroup(executions=execs):
                await websocket.send_json({"type": "tools", "data": [
                    {"name": e.name, "output": e.output} for e in execs
                ]})
            case ResponseEndBlock(status=s):
                await websocket.send_json({"type": "done", "status": s})
```

## `omnigent_ui_sdk` — the terminal frontend

Thin layer on top of `omnigent_client` for building terminal REPLs.
Provides:

- **RichBlockFormatter** — converts `StreamBlock` values to Rich
  renderables. Subclass and override one method to customize.
- **TerminalHost** — manages prompt_toolkit: pinned input bar,
  background streaming, Escape to cancel, persistent history.

### Install

```bash
pip install -e sdks/ui
```

(Pulls in `omnigent-client` as a dependency.)

### Minimal REPL for legacy Responses API servers

```python
import asyncio
from omnigent_client import (
    OmnigentClient, LocalServer, BlockStream,
    pipe, skip_intermediate_ends,
)
from omnigent_ui_sdk import RichBlockFormatter, TerminalHost

async def main():
    async with LocalServer(agent_path="./my-agent/") as server:
        client = server.client
        session = client.session(model="my-agent")
        block_stream = BlockStream()
        fmt = RichBlockFormatter()
        host = TerminalHost(model_name="my agent")

        async def on_input(text):
            host.output(fmt.user_message(text))
            async for block in pipe(
                block_stream.stream(session, text),
                skip_intermediate_ends(),
            ):
                for item in fmt.format(block):
                    host.output(item)
                await asyncio.sleep(0)

        async with host:
            host.output(fmt.welcome("my agent"))
            await host.run(on_input)

asyncio.run(main())
```

### Customization

Override one formatter method:

```python
class MyFormatter(RichBlockFormatter):
    def format_tool_group(self, block):
        from rich.tree import Tree
        tree = Tree("Tools")
        for ex in block.executions:
            tree.add(f"{ex.name} → {(ex.output or '')[:50]}")
        return [tree]
```

Use transforms to reshape the block stream:

```python
from omnigent_client import pipe, skip_blocks, ReasoningBlock

stream = pipe(
    block_stream.stream(session, text),
    skip_blocks(ReasoningBlock),  # Hide thinking
)
```

## Reference Implementation

The built-in REPL at `omnigent/repl/` demonstrates all features:
streaming, tool calls, reasoning, slash commands, conversation
switching, elapsed timer. See `omnigent/repl/_repl.py`.
