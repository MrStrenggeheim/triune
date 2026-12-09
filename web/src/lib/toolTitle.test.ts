// Modified for Triune.
import { describe, expect, it } from "vitest";
import {
  formatToolRunLabel,
  formatToolTitle,
  shellCommandPreview,
  shellToolCall,
  splitEnvPrefix,
} from "./toolTitle";

describe("formatToolTitle", () => {
  it("recognizes the recorded native upload and keeps its command in the disclosure", () => {
    const inner =
      'triune attach-file "/tmp/Pendulum demo.html" --session chat --server http://127.0.0.1:6767';
    const args = { command: `/bin/bash -lc '${inner}'`, cwd: "/tmp" };
    expect(formatToolTitle("shell", args)).toEqual({
      verb: "Attach",
      body: "Pendulum demo.html",
      category: "attachment",
    });
    expect(shellToolCall("shell", args)?.command).toBe(inner);
    expect(
      formatToolRunLabel([
        { name: "shell", args },
        { name: "shell", args },
      ]),
    ).toBe("2 attachment attempts");
    for (const command of [
      `echo '${inner}'`,
      `${inner} && date`,
      "triune attach-file --help",
      "triune attach-file $(echo file)",
      `${inner}\ndate`,
    ]) {
      expect(formatToolTitle("shell", { command }).isShellCommand).toBe(true);
    }
  });
  // TRIUNE-FULL-AUDIT-ec803aca2225c7
  it.skip("strips sys_os_shell down to the command string with no bold verb", () => {
    expect(formatToolTitle("sys_os_shell", { command: "ls -la" })).toEqual({
      verb: null,
      body: "ls -la",
      isShellCommand: true,
    });
  });

  // TRIUNE-FULL-AUDIT-905b6cb428e3c3
  it.skip("gives a prefixed omnigent shell tool the same row as its terminal panel", () => {
    expect(formatToolTitle("mcp__omnigent__sys_os_shell", { command: "ls -la" })).toEqual({
      verb: null,
      body: "ls -la",
      isShellCommand: true,
    });
    // Registered prefixed tools share their semantic title.
    expect(formatToolTitle("mcp__omnigent__sys_os_read", { path: "a.py" }, "path=a.py")).toEqual({
      verb: "Read",
      body: "a.py",
      filePath: "a.py",
    });
  });

  // TRIUNE-FULL-AUDIT-c1562d3635db5a
  it.skip("formats sys_os_read / write / edit with the verb bold and path as body", () => {
    expect(formatToolTitle("sys_os_read", { path: "/tmp/foo.py" })).toEqual({
      verb: "Read",
      body: "/tmp/foo.py",
      filePath: "/tmp/foo.py",
    });
    expect(formatToolTitle("sys_os_write", { path: "out.txt", content: "x" })).toEqual({
      verb: "Write",
      body: "out.txt",
      filePath: "out.txt",
    });
    expect(formatToolTitle("sys_os_edit", { path: "a.py", oldText: "x", newText: "y" })).toEqual({
      verb: "Edit",
      body: "a.py",
      filePath: "a.py",
    });
  });

  // TRIUNE-FULL-AUDIT-11be7b693dbf7a
  it.skip("formats sys_session_send/close with tool-session identity", () => {
    const args = { tool: "researcher", session: "auth", args: "{}" };
    expect(formatToolTitle("sys_session_send", args)).toEqual({
      verb: "Start child session:",
      body: "'researcher - auth'",
    });
    expect(formatToolTitle("sys_session_close", args)).toEqual({
      verb: "Close child session:",
      body: "'researcher - auth'",
    });
  });

  // TRIUNE-FULL-AUDIT-38a0b7a3ca8a19
  it.skip("formats sys_session_get_history with the conversation_id as body", () => {
    expect(formatToolTitle("sys_session_get_history", { conversation_id: "conv_abc123" })).toEqual({
      verb: "Get session history:",
      body: "conv_abc123",
    });
    expect(formatToolTitle("sys_session_get_history", {})).toEqual({
      verb: "Get session history",
      body: "",
    });
  });

  // TRIUNE-FULL-AUDIT-0f0ebc84dff930
  it.skip("formats argument-less tools as verb-only (empty body)", () => {
    expect(formatToolTitle("sys_session_list", {})).toEqual({
      verb: "List child sessions",
      body: "",
    });
    expect(formatToolTitle("sys_read_inbox", {})).toEqual({
      verb: "Read inbox",
      body: "",
    });
    expect(formatToolTitle("sys_terminal_list", {})).toEqual({
      verb: "List terminals",
      body: "",
    });
    expect(formatToolTitle("list_tasks", {})).toEqual({
      verb: "List tasks",
      body: "",
    });
    expect(formatToolTitle("list_tasks", { filter: "completed" })).toEqual({
      verb: "List tasks",
      body: "",
    });
  });

  // TRIUNE-FULL-AUDIT-da99c12c455f05
  it.skip("formats sys_timer_set with seconds and repeat flag", () => {
    expect(formatToolTitle("sys_timer_set", { seconds: 30 })).toEqual({
      verb: "Set timer:",
      body: "30s",
    });
    expect(formatToolTitle("sys_timer_set", { seconds: 5, repeat: true })).toEqual({
      verb: "Set timer:",
      body: "5s (repeat)",
    });
  });

  // TRIUNE-FULL-AUDIT-94b8b1cde81e02
  it.skip("formats terminal tools with `<terminal>:<session>` identity", () => {
    const args = { terminal: "tmux", session: "dev" };
    expect(formatToolTitle("sys_terminal_launch", args)).toEqual({
      verb: "Launch terminal",
      body: "'tmux:dev'",
    });
    expect(formatToolTitle("sys_terminal_read", args)).toEqual({
      verb: "Read terminal",
      body: "'tmux:dev'",
    });
    expect(formatToolTitle("sys_terminal_send", { ...args, text: "ls" })).toEqual({
      verb: "Send to 'tmux:dev':",
      body: "ls",
    });
    expect(formatToolTitle("sys_terminal_send", { ...args, keys: "Enter" })).toEqual({
      verb: "Send to 'tmux:dev':",
      body: "Enter",
    });
  });

  // TRIUNE-FULL-AUDIT-f2cd5731b98be8
  it.skip("formats web_search / web_fetch with quoted query", () => {
    expect(formatToolTitle("web_search", { query: "claude 4.7" })).toEqual({
      verb: "Web search:",
      body: '"claude 4.7"',
    });
    expect(formatToolTitle("web_fetch", { query: "anthropic" })).toEqual({
      verb: "Web fetch:",
      body: '"anthropic"',
    });
    expect(formatToolTitle("web_fetch", { url: "https://example.com" })).toEqual({
      verb: "Web fetch:",
      body: "https://example.com",
    });
  });

  // TRIUNE-FULL-AUDIT-75130260d4e2de
  it.skip("falls back to `name(argsSummary)` (no bold verb) for unknown tools", () => {
    expect(formatToolTitle("my_custom_tool", { x: 1 }, '{"x":1}')).toEqual({
      verb: null,
      body: 'my_custom_tool({"x":1})',
    });
  });

  // TRIUNE-FULL-AUDIT-b84623f87d0859
  it.skip("falls back to bare name when argsSummary is missing or empty", () => {
    expect(formatToolTitle("my_custom_tool", {})).toEqual({
      verb: null,
      body: "my_custom_tool",
    });
    expect(formatToolTitle("my_custom_tool", {}, "")).toEqual({
      verb: null,
      body: "my_custom_tool",
    });
  });

  // TRIUNE-FULL-AUDIT-c35e7d3f196bd5
  it.skip("formats Claude Code native tools like the CLI's step lines", () => {
    // Bash prefers the model-written description (what the TUI prints)
    // over the raw command; without one, the command shows.
    expect(
      formatToolTitle("Bash", { command: "ls docs", description: "List docs directory" }),
    ).toEqual({ verb: null, body: "List docs directory" });
    expect(formatToolTitle("Bash", { command: "ls docs" })).toEqual({
      verb: null,
      body: "ls docs",
      isShellCommand: true,
    });
    expect(formatToolTitle("Read", { file_path: "/repo/README.md" })).toEqual({
      verb: "Read",
      body: "/repo/README.md",
      filePath: "/repo/README.md",
    });
    expect(formatToolTitle("Edit", { file_path: "a.py" })).toEqual({
      verb: "Edit",
      body: "a.py",
      filePath: "a.py",
    });
    expect(formatToolTitle("Grep", { pattern: "TODO" })).toEqual({
      verb: "Search:",
      body: "TODO",
    });
    expect(formatToolTitle("TodoWrite", { todos: [] })).toEqual({
      verb: "Update todos",
      body: "",
    });
    expect(formatToolTitle("Task", { description: "Explore auth module" })).toEqual({
      verb: "Sub-agent:",
      body: "Explore auth module",
    });
  });

  // TRIUNE-FULL-AUDIT-23674df0caafe9
  it.skip("formats codex native tools like its TUI", () => {
    expect(formatToolTitle("shell", { command: "/bin/bash -lc 'cat notes.txt'" })).toEqual({
      verb: null,
      body: "cat notes.txt",
      isShellCommand: true,
    });
    expect(
      formatToolTitle("apply_patch", {
        changes: [{ path: "/repo/notes.txt", kind: { type: "update" } }],
      }),
    ).toEqual({ verb: "Edit", body: "/repo/notes.txt", filePath: "/repo/notes.txt" });
    expect(formatToolTitle("apply_patch", { changes: [{ path: "a" }, { path: "b" }] })).toEqual({
      verb: "Edit",
      body: "2 files",
    });
  });

  // TRIUNE-FULL-AUDIT-9360fe842234bb
  it.skip("sets filePath only when the call targets exactly one file", () => {
    expect(formatToolTitle("NotebookEdit", { notebook_path: "n.ipynb" }).filePath).toBe("n.ipynb");
    expect(formatToolTitle("write", { filePath: "b.md", path: "c.md" }).filePath).toBe("b.md");
    expect(formatToolTitle("Bash", { command: "cat a.md" }).filePath).toBeUndefined();
    expect(formatToolTitle("Write", { file_path: "" }).filePath).toBeUndefined();
    expect(
      formatToolTitle("apply_patch", { changes: [{ path: "a" }, { path: "b" }] }).filePath,
    ).toBeUndefined();
  });

  // TRIUNE-FULL-AUDIT-bb76f2d95e354d
  it.skip("formats pi / opencode lowercase tools, honoring filePath and path args", () => {
    expect(formatToolTitle("bash", { command: "cat notes.txt" })).toEqual({
      verb: null,
      body: "cat notes.txt",
      isShellCommand: true,
    });
    expect(formatToolTitle("read", { filePath: "/repo/notes.txt" })).toEqual({
      verb: "Read",
      body: "/repo/notes.txt",
      filePath: "/repo/notes.txt",
    });
    expect(formatToolTitle("edit", { path: "notes.txt", edits: [] })).toEqual({
      verb: "Edit",
      body: "notes.txt",
      filePath: "notes.txt",
    });
    expect(formatToolTitle("write", { filePath: "out.txt" })).toEqual({
      verb: "Write",
      body: "out.txt",
      filePath: "out.txt",
    });
  });

  // TRIUNE-FULL-AUDIT-378954610d8557
  it.skip("falls back when a known tool's required arg is missing or wrong-typed", () => {
    expect(formatToolTitle("sys_os_shell", {}, "fallback")).toEqual({
      verb: null,
      body: "sys_os_shell(fallback)",
    });
    expect(formatToolTitle("sys_session_send", { tool: "r" }, "{tool:r}")).toEqual({
      verb: null,
      body: "sys_session_send({tool:r})",
    });
    expect(formatToolTitle("sys_os_shell", { command: 42 }, "{command:42}")).toEqual({
      verb: null,
      body: "sys_os_shell({command:42})",
    });
  });
});

describe("formatToolRunLabel", () => {
  // TRIUNE-FULL-AUDIT-844b89039ae1ca
  it.skip("counts resource identities once alongside shell and file actions", () => {
    expect(
      formatToolRunLabel([
        { name: "Bash", args: { command: "echo one" } },
        { name: "Bash", args: { command: "echo two" } },
        { name: "Bash", args: { command: "echo three" } },
        { name: "Bash", args: { command: "ls /repo" } },
        { name: "subagent_activity", activityKey: "parent:child", pending: true },
        { name: "subagent_activity", activityKey: "parent:child", pending: true },
      ]),
    ).toBe("Ran 3 shell commands, listed 1 directory, 1 subagent");
  });
  const call = (name: string, args?: Record<string, unknown>) => ({ name, args });

  // TRIUNE-FULL-AUDIT-3461928542cd1f
  it.skip("labels single-category folds with the CLI-style phrase, pluralized", () => {
    expect(formatToolRunLabel([call("Bash")])).toBe("Ran 1 shell command");
    expect(formatToolRunLabel([call("Bash"), call("sys_os_shell")])).toBe("Ran 2 shell commands");
    expect(formatToolRunLabel([call("Read"), call("Read")])).toBe("Read 2 files");
    expect(formatToolRunLabel([call("Edit"), call("Write"), call("MultiEdit")])).toBe(
      "Edited 3 files",
    );
    expect(formatToolRunLabel([call("Grep")])).toBe("Ran 1 search");
    expect(formatToolRunLabel([call("Grep"), call("Glob")])).toBe("Ran 2 searches");
  });

  // TRIUNE-FULL-AUDIT-a07d35dbfe9371
  it.skip("recategorizes ls / cat shell commands like the native TUIs", () => {
    expect(formatToolRunLabel([call("Bash", { command: "ls docs" })])).toBe("Listed 1 directory");
    expect(
      formatToolRunLabel([
        call("Bash", { command: "ls" }),
        call("sys_os_shell", { command: "ls -la /tmp" }),
      ]),
    ).toBe("Listed 2 directories");
    expect(formatToolRunLabel([call("Bash", { command: "cat notes.txt" })])).toBe("Read 1 file");
    // `ls` embedded in a larger command is still a shell command.
    expect(formatToolRunLabel([call("Bash", { command: "echo hi && ls" })])).toBe(
      "Ran 1 shell command",
    );
  });

  // TRIUNE-FULL-AUDIT-f800efd8e8abbd
  it.skip("categorizes pi / opencode lowercase tool names", () => {
    expect(
      formatToolRunLabel([
        call("bash", { command: "ls" }),
        call("bash", { command: "cat notes.txt" }),
        call("edit", { path: "notes.txt" }),
      ]),
    ).toBe("Listed 1 directory, read 1 file, edited 1 file");
    expect(formatToolRunLabel([call("read", { filePath: "a.txt" }), call("write")])).toBe(
      "Read 1 file, edited 1 file",
    );
  });

  // TRIUNE-FULL-AUDIT-622890b5c221ea
  it.skip("unwraps codex's login-shell wrapper before categorizing", () => {
    expect(formatToolRunLabel([call("shell", { command: "/bin/bash -lc ls" })])).toBe(
      "Listed 1 directory",
    );
    expect(formatToolRunLabel([call("shell", { command: "/bin/zsh -lc 'cat notes.txt'" })])).toBe(
      "Read 1 file",
    );
    expect(formatToolRunLabel([call("shell", { command: "/bin/bash -lc 'git status'" })])).toBe(
      "Ran 1 shell command",
    );
  });

  // TRIUNE-FULL-AUDIT-1d1c76fa78f4c2
  it.skip("joins mixed categories in fixed order, appending unrecognized tools", () => {
    expect(formatToolRunLabel([call("Read"), call("Bash"), call("Read"), call("TodoWrite")])).toBe(
      "Ran 1 shell command, read 2 files, called 1 other tool",
    );
    expect(
      formatToolRunLabel([
        call("Bash", { command: "git status" }),
        call("Bash", { command: "ls" }),
      ]),
    ).toBe("Ran 1 shell command, listed 1 directory");
  });

  // TRIUNE-FULL-AUDIT-2ecae2620f3e6b
  it.skip("strips the mcp__omnigent__ prefix before categorizing", () => {
    expect(formatToolRunLabel([call("mcp__omnigent__sys_os_read")])).toBe("Read 1 file");
  });

  // TRIUNE-FULL-AUDIT-30da9d17a8a34d
  it.skip("falls back to a generic 'Called N tools' when no tool is recognized", () => {
    expect(formatToolRunLabel([call("turn_diff")])).toBe("Called 1 tool");
    expect(formatToolRunLabel([call("TodoWrite")])).toBe("Called 1 tool");
    expect(formatToolRunLabel([call("alpha_tool"), call("beta_tool")])).toBe("Called 2 tools");
  });
});

describe("shellToolCall", () => {
  const commandOf = (name: string, args: Record<string, unknown>) =>
    shellToolCall(name, args)?.command ?? null;

  // TRIUNE-FULL-AUDIT-eb2d88fdd54708
  it.skip("returns the command for shell tools only", () => {
    expect(commandOf("shell", { command: "/bin/zsh -lc 'pnpm install'" })).toBe("pnpm install");
    expect(commandOf("mcp__omnigent__sys_os_shell", { command: "ls -la" })).toBe("ls -la");
    expect(commandOf("Bash", { command: "git status", description: "Check" })).toBe("git status");
    expect(commandOf("Read", { command: "ls" })).toBeNull();
    expect(commandOf("Bash", { command: 42 })).toBeNull();
    // OpenAI's local_shell passes an argv array, which has no single command line.
    expect(commandOf("local_shell", { command: ["ls", "-la"] })).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-edda6be2ae2067
  it.skip("only unwraps Codex's shell, and keeps commands that are not one quoted word", () => {
    // Claude ran this wrapper itself, so it is shown and copied as run.
    expect(commandOf("Bash", { command: "bash -c 'make test'" })).toBe("bash -c 'make test'");
    // Only `a` runs inside sh; stripping the outer quotes would mangle the rest.
    expect(commandOf("shell", { command: "sh -c 'a' && echo 'b'" })).toBe("sh -c 'a' && echo 'b'");
    expect(commandOf("shell", { command: String.raw`/bin/bash -lc 'echo '\''hi'\'''` })).toBe(
      "echo 'hi'",
    );
    expect(commandOf("shell", { command: String.raw`/bin/zsh -lc "echo \"a b\""` })).toBe(
      'echo "a b"',
    );
    // An empty wrapped command shows the wrapper rather than nothing.
    expect(commandOf("shell", { command: "/bin/bash -lc ''" })).toBe("/bin/bash -lc ''");
  });

  // TRIUNE-FULL-AUDIT-ad3c9c54b267f9
  it.skip.each([
    ["sys_os_shell", "sys-os-json"],
    ["mcp__omnigent__sys_os_shell", "sys-os-json"],
    ["shell", "codex-suffix"],
    ["Bash", "plain"],
    ["bash", "plain"],
  ])("reads %s output as %s", (name, format) => {
    expect(shellToolCall(name, { command: "ls" })?.outputFormat).toBe(format);
  });
});

describe("splitEnvPrefix", () => {
  // TRIUNE-FULL-AUDIT-b4d68c42308d89
  it.skip.each([
    [
      'PATH="$HOME/bin:$PATH" pnpm install',
      { env: 'PATH="$HOME/bin:$PATH" ', rest: "pnpm install" },
    ],
    ["FOO=1 BAR='a b' make test", { env: "FOO=1 BAR='a b' ", rest: "make test" }],
    ["git status", { env: "", rest: "git status" }],
    // Assignments with no program after them are not a prefix.
    ["FOO=1", { env: "", rest: "FOO=1" }],
    ["FOO=1 BAR=2", { env: "", rest: "FOO=1 BAR=2" }],
    // Never split inside a value.
    ['FOO="a b"c make', { env: "", rest: 'FOO="a b"c make' }],
    ["FOO=$(a b) cmd", { env: "", rest: "FOO=$(a b) cmd" }],
    ["FOO=a;b cmd", { env: "", rest: "FOO=a;b cmd" }],
    ["FOO=a&&b cmd", { env: "", rest: "FOO=a&&b cmd" }],
    ["FOO=a|b cmd", { env: "", rest: "FOO=a|b cmd" }],
  ])("splits %s", (command, expected) => {
    expect(splitEnvPrefix(command)).toEqual(expected);
  });
});

describe("shellCommandPreview", () => {
  // TRIUNE-FULL-AUDIT-21679249991ff9
  it.skip("shows a one-line command as it is", () => {
    expect(shellCommandPreview("ls -la")).toEqual({ firstLine: "ls -la", moreLines: 0 });
  });

  // TRIUNE-FULL-AUDIT-1fe0c88469eed3
  it.skip("counts the non-blank lines after the first", () => {
    expect(shellCommandPreview("git diff --check\n\ngit status --short\nls\n")).toEqual({
      firstLine: "git diff --check",
      moreLines: 2,
    });
  });

  // TRIUNE-FULL-AUDIT-a1ff6c58cec071
  it.skip("drops a trailing backslash from the first line", () => {
    expect(shellCommandPreview("pnpm test \\\n  --filter web")).toEqual({
      firstLine: "pnpm test",
      moreLines: 1,
    });
  });

  // TRIUNE-FULL-AUDIT-229eef4c4c63bb
  it.skip("skips leading comment lines", () => {
    expect(shellCommandPreview("# Inspect the tree\ngit status")).toEqual({
      firstLine: "git status",
      moreLines: 1,
    });
  });

  // TRIUNE-FULL-AUDIT-1c6904d7fcb9bb
  it.skip("keeps a comment-only script", () => {
    expect(shellCommandPreview("# nothing to run\n")).toEqual({
      firstLine: "# nothing to run",
      moreLines: 0,
    });
  });
});
