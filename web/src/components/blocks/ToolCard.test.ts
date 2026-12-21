// Modified for Triune; inherited notices remain applicable.
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { FileViewerContext } from "@/shell/FileViewerContext";
import type { RenderItem } from "@/lib/renderItems";
import { writeTerminalThemeMode } from "@/lib/terminalThemePreferences";
import {
  ToolCard,
  ToolGroupSummary,
  formatToolDuration,
  getOutputPreview,
  visibleCodeCharacterCount,
} from "./ToolCard";

beforeEach(() => localStorage.clear());
afterEach(cleanup);

it("counts clipping inside the rendered preview instead of just the omitted source tail", () => {
  const code = document.createElement("code");
  const lines = ["First", "Second", "Third"];
  for (const [index, text] of lines.entries()) {
    const line = document.createElement("span");
    line.textContent = text;
    line.getBoundingClientRect = () => ({ top: index * 20, bottom: (index + 1) * 20 }) as DOMRect;
    code.append(line);
  }
  expect(visibleCodeCharacterCount(code, lines.join("\n"), 40)).toBe("First\nSecond\n".length);
  expect(visibleCodeCharacterCount(code, lines.join("\n"), 60)).toBe(lines.join("\n").length);
});

it("finds a soft-wrapped boundary with logarithmic glyph measurements", () => {
  const code = document.createElement("code");
  const line = document.createElement("span");
  line.textContent = "x".repeat(10_000);
  line.getBoundingClientRect = () => ({ top: 0, bottom: 40 }) as DOMRect;
  code.append(line);
  const range = document.createRange();
  const measure = vi.fn(() => ({ bottom: range.endOffset <= 5234 ? 20 : 40 }) as DOMRect);
  Object.defineProperty(range, "getBoundingClientRect", { value: measure });
  const createRange = vi.spyOn(document, "createRange").mockReturnValue(range);
  try {
    expect(visibleCodeCharacterCount(code, line.textContent, 30)).toBe(5234);
    expect(measure.mock.calls.length).toBeLessThanOrEqual(14);
  } finally {
    createRange.mockRestore();
  }
});

// Render helper: ToolCard reads a Tooltip (trigger title) so it needs the
// TooltipProvider; createElement keeps this in a .ts file without JSX.
function renderCard(props: Parameters<typeof ToolCard>[0]) {
  return render(createElement(TooltipProvider, null, createElement(ToolCard, props)));
}

function renderFileToolCard(
  viewer: {
    openFile: (path: string) => void;
    workspaceRoot: string | null;
    workspaceHome: string | null;
  },
  card: { name: string; arguments: Record<string, unknown> },
) {
  const ctx = {
    ...viewer,
    openGithubTab: () => {},
    isChangedPath: () => false,
    conversationId: "c1",
  };
  return render(
    createElement(
      TooltipProvider,
      null,
      createElement(
        FileViewerContext.Provider,
        { value: ctx },
        createElement(ToolCard, { ...card, output: null, state: "output-available" }),
      ),
    ),
  );
}

describe("formatToolDuration", () => {
  it("formats subsecond, second, minute, and hour durations", () => {
    expect(formatToolDuration(0.042)).toBe("42ms");
    expect(formatToolDuration(3.25)).toBe("3.3s");
    expect(formatToolDuration(12.4)).toBe("12s");
    expect(formatToolDuration(61.2)).toBe("1m 1s");
    expect(formatToolDuration(3_599.9)).toBe("1h 0m");
    expect(formatToolDuration(3_901)).toBe("1h 5m");
  });

  it("handles invalid or negative durations as zero milliseconds", () => {
    expect(formatToolDuration(Number.NaN)).toBe("0ms");
    expect(formatToolDuration(-1)).toBe("0ms");
  });
});

describe("getOutputPreview", () => {
  it("keeps short output intact", () => {
    const preview = getOutputPreview("first\nsecond");

    expect(preview.text).toBe("first\nsecond");
    expect(preview.isTruncated).toBe(false);
    expect(preview.lineCount).toBe(2);
    expect(preview.hiddenLineCount).toBe(0);
    expect(preview.hiddenCharCount).toBe(0);
  });

  it("truncates long output by line count and reports hidden content", () => {
    const output = Array.from({ length: 85 }, (_, index) => `line ${index + 1}`).join("\n");
    const preview = getOutputPreview(output);

    expect(preview.isTruncated).toBe(true);
    expect(preview.shownLineCount).toBe(80);
    expect(preview.hiddenLineCount).toBe(5);
    expect(preview.text).toContain("line 80");
    expect(preview.text).not.toContain("line 81");
  });

  it("expands long output back to the full text", () => {
    const output = "x".repeat(12_050);
    const collapsed = getOutputPreview(output);
    const expanded = getOutputPreview(output, true);

    expect(collapsed.isTruncated).toBe(true);
    expect(collapsed.shownCharCount).toBe(12_000);
    expect(expanded.text).toBe(output);
    expect(expanded.isTruncated).toBe(false);
  });
});

describe("ToolCard rendering", () => {
  it.each([null, "", " \n\t"])(
    "keeps a completed tool with empty details at one row (%j)",
    (output) => {
      const { container } = renderCard({
        name: "List entries",
        arguments: {},
        output,
        state: "output-available",
      });

      expect(screen.getByText("List entries")).toBeVisible();
      expect(screen.queryByRole("button")).not.toBeInTheDocument();
      expect(container.querySelector("[data-tool-reading-box]")).toBeNull();
    },
  );

  it("keeps recorded parameters available when the result body is blank", () => {
    const { container } = renderCard({
      name: "my_tool",
      arguments: { limit: 0 },
      output: "",
      state: "output-available",
    });
    fireEvent.click(screen.getByRole("button", { name: "my_tool" }));

    expect(container.querySelectorAll("[data-tool-reading-box]")).toHaveLength(1);
    expect(container.querySelector("pre")).toHaveTextContent('"limit": 0');
    expect(screen.queryByText("Output")).not.toBeInTheDocument();
  });

  it.each([
    ["output-available", "Completed.\nReturned 0 content blocks.\nPrivate payload omitted.", null],
    ["output-error", "Failed.\nPrivate payload omitted.", "Error"],
    ["cancelled", "Cancelled.\nPrivate payload omitted.", "Cancelled"],
    ["output-error", "Revision changed. Reopen the entry before retrying.", "Error"],
  ] as const)(
    "keeps %s receipts and details readable without dummy parameters",
    (state, output, status) => {
      const { container } = renderCard({
        name: "mcp__omnigent__sys_session_create",
        arguments: {},
        output,
        state,
      });
      const trigger = screen.getByRole("button", { name: "Create session" });
      if (status) expect(trigger).toHaveAccessibleDescription(status);
      else expect(trigger).not.toHaveAccessibleDescription();
      fireEvent.click(trigger);

      expect(container.querySelectorAll("[data-tool-reading-box]")).toHaveLength(1);
      for (const line of output.split("\n")) {
        expect(container.querySelector("pre")).toHaveTextContent(line);
      }
      expect(screen.queryByText("Parameters")).not.toBeInTheDocument();
    },
  );

  // TRIUNE-FULL-AUDIT-981be2179ac4e5
  it.skip("keeps expanded output readable across streamed updates and caps parameters too", () => {
    const output = "line\n".repeat(100);
    const props = {
      name: "read",
      arguments: { path: "test.txt", detail: "input\n".repeat(100) },
      output,
      state: "output-available" as const,
    };
    const view = renderCard(props);
    fireEvent.click(
      view.container.querySelector<HTMLElement>('[data-slot="collapsible-trigger"]')!,
    );
    expect(view.container.querySelectorAll("[data-tool-reading-box]")).toHaveLength(2);
    const expands = screen.getAllByRole("button", { name: "Expand" });
    fireEvent.click(expands.at(-1)!);
    expect(screen.getByRole("button", { name: "Collapse" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    view.rerender(
      createElement(
        TooltipProvider,
        null,
        createElement(ToolCard, { ...props, output: output + "tail" }),
      ),
    );
    expect(screen.getByRole("button", { name: "Collapse" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(view.container.textContent).toContain("tail");
  });
  // TRIUNE-FULL-AUDIT-dc8be7d1580a79
  it.skip("renders the tool title and duration in the collapsed trigger row", () => {
    // WHY: the trigger row is the always-visible summary; an unknown tool name
    // falls back to `name(argsSummary)`, and a completed duration renders.
    renderCard({
      name: "my_tool",
      argsSummary: "x=1",
      arguments: { x: 1 },
      output: "done",
      state: "output-available",
      duration: 3.25,
    });
    expect(screen.getByText("my_tool(x=1)")).toBeInTheDocument();
    expect(screen.getByText("3.3s")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-2ed9297af268e1
  it.skip("expands to reveal the Parameters panel and output on click", () => {
    // WHY: clicking the trigger must reveal the parameters JSON and the output
    // section — the collapsed-by-default content path.
    const { container } = renderCard({
      name: "my_tool",
      argsSummary: "",
      arguments: { a: 2 },
      output: "the output text",
      state: "output-available",
    });
    const trigger = container.querySelector<HTMLElement>('[data-slot="collapsible-trigger"]')!;
    fireEvent.click(trigger);
    expect(screen.getAllByText("Parameters").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Output").length).toBeGreaterThan(0);
  });

  // TRIUNE-FULL-AUDIT-03a75619d66f17
  it.skip("renders a pending output placeholder while input-available with no output", () => {
    // WHY: a running tool (input-available, output null) shows the
    // waiting-for-output indicator, not an empty/error panel.
    const { container } = renderCard({
      name: "my_tool",
      arguments: {},
      output: null,
      state: "input-available",
    });
    fireEvent.click(container.querySelector<HTMLElement>('[data-slot="collapsible-trigger"]')!);
    expect(screen.getByText(/Waiting for output/)).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-b8d43ec6021044
  it.skip.each([
    ["cancelled", "Tool was cancelled before output arrived."],
    ["no-output", "No output was recorded for this tool call."],
    ["output-error", "Tool did not return output before the response failed."],
  ] as const)("renders the %s empty-output message", (state, message) => {
    // WHY: each terminal-without-output state maps to a distinct explanatory
    // message so the user understands why there's nothing to show.
    const { container } = renderCard({
      name: "my_tool",
      arguments: {},
      output: null,
      state,
    });
    fireEvent.click(container.querySelector<HTMLElement>('[data-slot="collapsible-trigger"]')!);
    expect(screen.getByText(message)).toBeInTheDocument();
  });

  it("makes a workspace file path clickable for file-path tools inside a FileViewer", () => {
    // WHY: sys_os_read with a relative path renders the path as a role="link"
    // that calls the FileViewer's openFile; clicking it must not toggle the
    // collapsible (stopPropagation).
    const openFile = vi.fn();
    renderFileToolCard(
      { openFile, workspaceRoot: null, workspaceHome: null },
      { name: "sys_os_read", arguments: { path: "src/a.ts" } },
    );
    const link = screen.getByRole("link", { name: "src/a.ts" });
    fireEvent.click(link);
    expect(openFile).toHaveBeenCalledWith("src/a.ts");
  });

  it.each([
    ["/home/u/ws/src/new.ts", "src/new.ts"],
    ["/etc/hosts", "/etc/hosts"],
  ])("opens a Claude Write of %s in the FileViewer as %s", (filePath, opened) => {
    // WHY: Claude Code's file tools pass an absolute `file_path`; a file the
    // agent creates must open like a chat file link — workspace-relative when
    // under the root, host-absolute otherwise.
    const openFile = vi.fn();
    renderFileToolCard(
      { openFile, workspaceRoot: "/home/u/ws", workspaceHome: "/home/u" },
      { name: "Write", arguments: { file_path: filePath, content: "x" } },
    );
    fireEvent.click(screen.getByRole("link", { name: filePath }));
    expect(openFile).toHaveBeenCalledWith(opened);
  });

  // TRIUNE-FULL-AUDIT-4fd0782e261e8c
  it.skip("keeps an absolute path plain text until the workspace root is known", () => {
    // WHY: with no root, inside vs outside the workspace is undecidable.
    renderFileToolCard(
      { openFile: vi.fn(), workspaceRoot: null, workspaceHome: null },
      { name: "sys_os_read", arguments: { path: "/etc/hosts" } },
    );
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByText("/etc/hosts")).toBeInTheDocument();
  });

  it("soft-wraps panel content by default so long lines never clip", () => {
    // WHY: a long single-line tool output used to keep `white-space: pre`
    // and could only be read by scrolling the panel horizontally.
    const { container } = renderCard({
      name: "my_tool",
      arguments: { limit: 5 },
      output: "y".repeat(2000),
      state: "output-available",
    });
    fireEvent.click(container.querySelector<HTMLElement>('[data-slot="collapsible-trigger"]')!);

    // Both the Parameters and Output panels default to wrapping.
    const pres = Array.from(container.querySelectorAll("pre"));
    expect(pres.length).toBeGreaterThan(1);
    for (const pre of pres) {
      expect(pre.className).toContain("whitespace-pre-wrap");
    }
  });

  it("word-wrap toggle restores the horizontal-scroll view per panel", () => {
    // WHY: column-aligned output (tables, diffs) sometimes reads better
    // unwrapped, so each panel's toggle must flip it back to `pre`.
    const { container } = renderCard({
      name: "my_tool",
      arguments: { limit: 5 },
      output: "the output",
      state: "output-available",
    });
    fireEvent.click(container.querySelector<HTMLElement>('[data-slot="collapsible-trigger"]')!);

    const toggles = screen.getAllByRole("button", { name: "Disable word wrap" });
    expect(toggles.length).toBe(2); // Parameters + Output
    fireEvent.click(toggles[0]);

    // Only the toggled panel unwraps; the other keeps the default.
    const wrapped = Array.from(container.querySelectorAll("pre")).filter((pre) =>
      pre.className.includes("whitespace-pre-wrap"),
    );
    expect(wrapped.length).toBe(1);
    expect(screen.getByRole("button", { name: "Enable word wrap" })).toBeInTheDocument();
  });
});

describe("ToolCard shell terminal panel", () => {
  it("reads a saved attachment failure from its shell exit code", () => {
    const { container } = renderCard({
      name: "shell",
      arguments: {
        command: "/bin/bash -lc 'triune attach-file /tmp/pendulum.html --session chat'",
      },
      state: "output-available",
      output: "Operation not permitted\n\n[exit code: 1]",
    });
    expect(screen.getByRole("button", { name: "Attach pendulum.html" })).toBeVisible();
    expect(container.querySelector("svg.text-destructive")).not.toBeNull();
  });

  function expand(container: HTMLElement) {
    fireEvent.click(container.querySelector<HTMLElement>('[data-slot="collapsible-trigger"]')!);
  }

  it("shows the unwrapped command terminal-style in the row and the panel", () => {
    // WHY: shell calls should read like a terminal, not a JSON payload with
    // the login-shell wrapper and escaped quotes.
    const { container } = renderCard({
      name: "shell",
      arguments: { command: "/bin/zsh -lc 'pnpm install'", cwd: "/repo/app" },
      output: "Done in 1.2s",
      state: "output-available",
    });
    const trigger = container.querySelector<HTMLElement>('[data-slot="collapsible-trigger"]')!;
    expect(trigger).not.toHaveAttribute("title");
    fireEvent.focus(trigger);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    expect(trigger.textContent).toBe("pnpm install");

    expand(container);
    const terminal = screen.getByTestId("shell-tool-terminal");
    expect(terminal.textContent).toContain("/repo/app");
    // The `$` prompt is CSS-only, so the text is the bare command.
    expect(terminal.textContent).toContain("pnpm install");
    expect(terminal.textContent).not.toContain("zsh -lc");
    expect(terminal.textContent).toContain("Done in 1.2s");
    expect(screen.queryByText("Parameters")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-66c0acbb0f7e0b
  it.skip("reveals the raw parameters and untouched output on demand", () => {
    // WHY: the original arguments and output stay available for debugging,
    // with control characters made visible instead of hidden or executed.
    const { container } = renderCard({
      name: "Bash",
      arguments: { command: "ls" },
      output: "\u001b[1ma.txt\u001b[0m",
      state: "output-available",
    });
    expand(container);
    fireEvent.click(screen.getByRole("button", { name: "Raw" }));
    expect(screen.getByText("Parameters")).toBeInTheDocument();
    expect(screen.getAllByText("Output").length).toBeGreaterThan(0);
    expect(container.textContent).toContain("\\u001b[1ma.txt\\u001b[0m");
  });

  // TRIUNE-FULL-AUDIT-a771d94369f387
  it.skip("reads the exit code in the output format of the tool that ran", () => {
    // WHY: the panel must hand the parser the tool's own format; the suffix
    // must not leak into the output.
    const { container } = renderCard({
      name: "shell",
      arguments: { command: "make" },
      output: "missing\n[exit code: 1]",
      state: "output-available",
    });
    expand(container);
    const terminal = screen.getByTestId("shell-tool-terminal");
    expect(screen.getByText("exit 1")).toBeInTheDocument();
    expect(terminal.textContent).not.toContain("[exit code");
  });

  it("copies the command as run and the output without escapes", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const { container } = renderCard({
      name: "shell",
      arguments: { command: "/bin/zsh -lc 'git diff --stat'" },
      output: "\u001b[32m+\u001b[m 1 file",
      state: "output-available",
    });
    expand(container);
    fireEvent.click(screen.getByRole("button", { name: "Copy command" }));
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith("git diff --stat"));
    fireEvent.click(screen.getByRole("button", { name: "Copy output" }));
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith("+ 1 file"));
  });

  // TRIUNE-FULL-AUDIT-35124dd36e6c4f
  it.skip("shows a Bash description in the row and the command in the panel", () => {
    const { container } = renderCard({
      name: "Bash",
      arguments: { command: "ls docs", description: "List docs directory" },
      output: "README.md",
      state: "output-available",
    });
    const trigger = container.querySelector<HTMLElement>('[data-slot="collapsible-trigger"]')!;
    expect(trigger.textContent).toContain("List docs directory");
    expand(container);
    expect(screen.getByTestId("shell-tool-terminal").textContent).toContain("ls docs");
  });

  // TRIUNE-FULL-AUDIT-261542e8ba9957
  it.skip("keeps focus on the wrap toggle when there is no working directory", () => {
    // WHY: the actions sit beside the command without a cwd line; toggling wrap
    // must restyle them in place, not remount them and drop keyboard focus.
    const { container } = renderCard({
      name: "Bash",
      arguments: { command: "make test" },
      output: "ok",
      state: "output-available",
    });
    expand(container);
    const toggle = screen.getByRole("button", { name: "Disable word wrap" });
    toggle.focus();
    fireEvent.click(toggle);
    expect(screen.getByRole("button", { name: "Enable word wrap" })).toBe(toggle);
    expect(document.activeElement).toBe(toggle);
  });

  it("shows a running status while the command has no output yet", () => {
    const { container } = renderCard({
      name: "Bash",
      arguments: { command: "sleep 5" },
      output: null,
      state: "input-available",
    });
    expand(container);
    const spinners = container.querySelectorAll<SVGElement>("svg.animate-spin");
    expect(spinners).toHaveLength(2);
    expect(spinners[0]).toHaveClass("text-muted-foreground");
    expect(screen.getByText("running")).toHaveClass("text-muted-foreground");
    expect(screen.getByText("running")).toContainElement(spinners[1]);
    expect(spinners[1]).not.toHaveClass("text-info");
  });

  // TRIUNE-FULL-AUDIT-673e1cbb5a2a76
  it.skip.each([
    ["output-error", "failed", "Tool did not return output before the response failed."],
    ["cancelled", "cancelled", "Tool was cancelled before output arrived."],
    ["no-output", "no output recorded", "No output was recorded for this tool call."],
  ] as const)("reports %s once, inside the terminal", (state, status, genericMessage) => {
    // WHY: the terminal's status line already says it; the generic box repeated it.
    const { container } = renderCard({
      name: "Bash",
      arguments: { command: "make" },
      output: null,
      state,
    });
    expand(container);
    expect(screen.getByText(status)).toBeInTheDocument();
    expect(screen.queryByText(genericMessage)).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-fbf518c3eabbed
  it.skip("shows the working directory sys_os_shell reports in its result", () => {
    // WHY: sys_os_shell has no cwd argument; its result carries the real one.
    const { container } = renderCard({
      name: "sys_os_shell",
      arguments: { command: "pwd" },
      output: JSON.stringify({ stdout: "/repo/web\n", stderr: "", exit_code: 0, cwd: "/repo/web" }),
      state: "output-available",
    });
    expand(container);
    expect(screen.getByTitle("/repo/web")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-9d9f3395d26be5
  it.skip("shows when sys_os_shell killed a command for timing out", () => {
    const { container } = renderCard({
      name: "sys_os_shell",
      arguments: { command: "sleep 99" },
      output: JSON.stringify({ stdout: "", stderr: "", exit_code: null, timed_out: true }),
      state: "output-available",
    });
    expand(container);
    expect(screen.getByText("timed out")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-dfd864079abbfa
  it.skip("dims a leading env assignment in the collapsed row", () => {
    // WHY: long PATH=... prefixes otherwise bury the program being run.
    const { container } = renderCard({
      name: "Bash",
      arguments: { command: 'PATH="/opt/bin:$PATH" pnpm test' },
      output: "",
      state: "output-available",
    });
    const dimmed = container.querySelector(".opacity-60");
    expect(dimmed?.textContent).toBe('PATH="/opt/bin:$PATH" ');
  });

  // TRIUNE-FULL-AUDIT-eec4e3b604ab1d
  it.skip("shows a multi-line script's first line and line count in the row", () => {
    // WHY: newlines collapsed into spaces made separate commands read as one.
    const { container } = renderCard({
      name: "Bash",
      arguments: { command: "git diff --check\ngit add a \\\n  b\ngit status" },
      output: "",
      state: "output-available",
    });
    const trigger = container.querySelector<HTMLElement>('[data-slot="collapsible-trigger"]')!;
    expect(trigger.textContent).toBe("git diff --check +3 lines");
  });
});

describe("ToolCard shell terminal theme", () => {
  afterEach(() => writeTerminalThemeMode("auto"));

  function renderExpandedShell() {
    const { container } = renderCard({
      name: "Bash",
      arguments: { command: "ls" },
      output: "README.md",
      state: "output-available",
    });
    fireEvent.click(container.querySelector<HTMLElement>('[data-slot="collapsible-trigger"]')!);
    return screen.getByTestId("shell-tool-terminal");
  }

  it("keeps the app palette when the terminal theme follows the app", () => {
    const terminal = renderExpandedShell();
    expect(terminal).toHaveAttribute("data-terminal-theme", "light");
    expect(terminal.style.getPropertyValue("--background")).toBe("");
  });

  it("repaints the block when the terminal theme pins the other scheme", () => {
    // WHY: Settings > Terminal theme applies to terminal-styled shell output,
    // not only to the terminal pane, and a change applies live.
    writeTerminalThemeMode("dark");
    const terminal = renderExpandedShell();
    expect(terminal).toHaveAttribute("data-terminal-theme", "dark");
    expect(terminal.style.getPropertyValue("--background")).toBe("#131517");
    // Selected text keeps the terminal's light text, not the light app's dark one.
    expect(terminal.style.getPropertyValue("--selection-foreground")).toBe("#e4e4e7");

    act(() => writeTerminalThemeMode("light"));
    expect(terminal).toHaveAttribute("data-terminal-theme", "light");
    expect(terminal.style.getPropertyValue("--background")).toBe("");
  });
});

describe("ToolGroupSummary", () => {
  function toolItem(callId: string, name: string): RenderItem {
    return {
      kind: "tool",
      execution: { callId, name, argsSummary: "", arguments: {} },
      output: "ok",
      state: "output-available",
      startedAt: null,
      duration: 1,
    } as unknown as RenderItem;
  }

  // TRIUNE-FULL-AUDIT-457f3e66441ab2
  it.skip("labels unrecognized hidden tools generically and renders children when expanded", () => {
    // WHY: several unrecognized tools get the generic "Called N tools",
    // and expanding mounts each tool card.
    const { container } = render(
      createElement(
        TooltipProvider,
        null,
        createElement(ToolGroupSummary, {
          tools: [toolItem("t1", "alpha_tool"), toolItem("t2", "beta_tool")],
        }),
      ),
    );
    expect(screen.getByText("Called 2 tools")).toBeInTheDocument();
    fireEvent.click(container.querySelector<HTMLElement>('[data-slot="collapsible-trigger"]')!);
    expect(screen.getByText("alpha_tool")).toBeInTheDocument();
    expect(screen.getByText("beta_tool")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-31e89f7922324a
  it.skip("uses the singular 'tool' for one hidden unrecognized tool", () => {
    render(
      createElement(
        TooltipProvider,
        null,
        createElement(ToolGroupSummary, { tools: [toolItem("t1", "solo_tool")] }),
      ),
    );
    expect(screen.getByText("Called 1 tool")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-cb4de8e171de78
  it.skip("labels recognized hidden tools with the semantic CLI-style phrase", () => {
    // WHY: recognized tool names (Claude Code's Bash/Read) replace the
    // bare count with the action summary the native CLI prints.
    const { rerender } = render(
      createElement(
        TooltipProvider,
        null,
        createElement(ToolGroupSummary, {
          tools: [toolItem("t1", "Read"), toolItem("t2", "Read")],
        }),
      ),
    );
    expect(screen.getByText("Read 2 files")).toBeInTheDocument();

    rerender(
      createElement(
        TooltipProvider,
        null,
        createElement(ToolGroupSummary, {
          tools: [toolItem("t1", "Bash"), toolItem("t2", "Read"), toolItem("t3", "Read")],
        }),
      ),
    );
    expect(screen.getByText("Ran 1 shell command, read 2 files")).toBeInTheDocument();
  });
});
