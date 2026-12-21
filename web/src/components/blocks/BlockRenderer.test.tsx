// Modified for Triune.
// BlockRenderer dispatch wiring. The kind→component switch is easy
// to break by removing a case — neither the walker nor the
// individual card tests catch that. Drive it directly here.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { useMemo, type ComponentProps, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildBubbles, type RenderItem } from "@/lib/renderItems";
import { parentTranscriptActivity, withoutAgentWaitCards } from "@/lib/parentTranscriptActivity";
import { WorkingIndicator } from "@/components/chat/chatBubbleParts";
import type { AnyBlock } from "@/lib/blocks";
import { itemsToBlocks } from "@/lib/itemsToBlocks";
import { ConversationScrollLockContext } from "@/components/ai-elements/conversation";
import { FileViewerContext } from "@/shell/FileViewerContext";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ConversationScopeContext } from "@/components/chat/conversationScope";
import { normalizeExplicitMathDelimiters } from "@/components/ai-elements/mathMarkdown";
import {
  TranscriptReaderContext,
  transcriptReaderScope,
  rememberTranscriptReaderCheckpoint,
} from "@/lib/transcriptReaderCheckpoint";
import { ChatSearchRevealContext } from "@/lib/chatSearchHighlights";
import { AttachmentPreviewContext } from "@/components/ChatAttachment";
import { ToolGroupSummary } from "./ToolCard";
import { BlockRenderer, rendersOnlyWorkedFold } from "./BlockRenderer";

function ReaderTestScope({
  conversationId,
  viewId,
  children,
}: {
  conversationId: string;
  viewId: string;
  children: ReactNode;
}) {
  const scope = transcriptReaderScope();
  const owner = useMemo(() => ({ conversationId, viewId, scope }), [conversationId, viewId, scope]);
  return (
    <TranscriptReaderContext.Provider value={owner}>{children}</TranscriptReaderContext.Provider>
  );
}

const activityGroupReveal = {
  revealedItems: new Set(["returned"]),
  originalSources: new Map<string, string>(),
  revealRequest: { itemId: "returned", revision: 1 },
  reveal: vi.fn(),
  showOriginal: vi.fn(),
};

afterEach(cleanup);

it("groups mixed activities once per child, preserves disclosure on status updates and reveals exact aliases", async () => {
  const context = (itemId: string) => ({
    agent: null,
    depth: 0,
    turn: 0,
    timestamp: 0,
    responseId: "parent-turn",
    itemId,
  });
  const shells: AnyBlock = {
    type: "tool_group",
    ctx: context("shells"),
    iteration: 0,
    executions: ["echo one", "echo two", "echo three", "ls /repo"].map((command, index) => ({
      name: "Bash",
      arguments: { command },
      argsSummary: command,
      callId: `shell-${index}`,
      agentName: "parent",
      executedBy: "server",
      output: "ok",
    })),
  };
  const activity = (id: string, dispatch: string, returned = false): AnyBlock => ({
    type: "native_tool",
    ctx: context(id),
    toolType: "subagent_activity",
    label: "Agent activity",
    data: {
      id,
      type: "resource_event",
      conversation_id: "parent",
      resource_type: "session",
      event_type: returned ? "session.subagent.returned" : "session.subagent.delegated",
      resource_id: "child",
      resource: {
        title: "Peirce",
        agent_name: "Peirce",
        agent_name_source: "native",
        task_summary: "Review the implementation",
        dispatch_id: dispatch,
        status: returned ? "completed" : "running",
      },
    },
  });
  const assigned = activity("assigned", "first");
  const steered = activity("steered", "second");
  const answer: AnyBlock = {
    type: "text_done",
    ctx: context("answer"),
    fullText: "The final answer.",
    hasCodeBlocks: false,
    phase: "final_answer",
  };
  const items = (settled: boolean) => {
    const bubbles = buildBubbles(
      [
        shells,
        assigned,
        steered,
        ...(settled ? [activity("returned", "second", true)] : []),
        answer,
      ],
      null,
    );
    expect(bubbles).toHaveLength(1);
    const bubble = bubbles[0]!;
    expect(bubble.kind).toBe("assistant");
    if (bubble.kind !== "assistant") throw new Error("Expected the parent work bubble");
    expect(bubble.items.filter((item) => item.kind === "subagent_activity")).toHaveLength(1);
    return bubble.items;
  };
  const view = (settled: boolean, final = false) => (
    <MemoryRouter>
      <ChatSearchRevealContext.Provider value={final ? activityGroupReveal : null}>
        <BlockRenderer
          items={items(settled)}
          sessionStatus={final ? "idle" : "running"}
          turnLifecycle={final ? "completed" : "streaming"}
        />
      </ChatSearchRevealContext.Provider>
    </MemoryRouter>
  );
  const { rerender } = render(view(false));
  const prefix = "Ran 3 shell commands, listed 1 directory, 1 subagent";
  const trigger = screen.getByRole("button", { name: prefix });
  expect(trigger).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByTestId("subagent-activity")).toBeNull();
  fireEvent.click(trigger);
  expect(screen.getAllByTestId("subagent-activity")).toHaveLength(1);
  rerender(view(true));
  expect(screen.getByRole("button", { name: prefix })).toHaveAttribute("aria-expanded", "true");
  expect(screen.getAllByTestId("subagent-activity")).toHaveLength(1);
  expect(screen.getByText("The final answer.")).toBeDefined();
  rerender(view(true, true));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Worked" })).toHaveAttribute("aria-expanded", "true"),
  );
  expect(screen.getByRole("button", { name: prefix })).toHaveAttribute("aria-expanded", "true");
  expect(screen.getAllByTestId("subagent-activity")).toHaveLength(1);
  expect(screen.getByText("The final answer.")).toBeDefined();
});

// Stick-to-bottom lock fixture for the fold's expand snap. Module scope so
// the provider value is a constant (jsx-no-constructed-context-values);
// reset inside the test that uses it.
const lockState = { isAtBottom: true, escapedFromLock: false };
const lockStopScroll = vi.fn();
const lockValue = { stopScroll: lockStopScroll, state: lockState };

const settledTaskReveal = {
  revealedItems: new Set(["n1"]),
  originalSources: new Map(),
  reveal: vi.fn(),
  showOriginal: vi.fn(),
};

const FILE_VIEWER_NOOP = {
  openFile: () => {},
  openGithubTab: () => {},
  isChangedPath: () => false,
  conversationId: undefined,
  workspaceRoot: null,
  workspaceHome: null,
};

const renderMarkdownText = (text: string) =>
  render(
    <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
      <BlockRenderer
        items={[{ kind: "text", itemId: "t1", text, final: true }]}
        sessionStatus="idle"
      />
    </FileViewerContext.Provider>,
  );

describe("BlockRenderer dispatch", () => {
  // TRIUNE-FULL-AUDIT-5b2051173a825c
  it.skip("renders a slash_command RenderItem via SlashCommandCard", () => {
    const items: RenderItem[] = [
      {
        kind: "slash_command",
        itemId: "sc_1",
        slashKind: "skill",
        name: "dev-productivity:simplify",
        arguments: "",
        output: null,
      },
    ];
    render(<BlockRenderer items={items} sessionStatus="idle" />);
    expect(screen.getByText("Skill")).toBeDefined();
    expect(screen.getByText("dev-productivity:simplify")).toBeDefined();
  });

  // TRIUNE-FULL-AUDIT-aea867589d9372
  it.skip("passes slashKind='command' through to the card prefix", () => {
    // Guards against the dispatch dropping the slashKind→kind prop;
    // removing the kind={item.slashKind} prop on the card would make
    // SlashCommandCard's destructure throw at render time.
    const items: RenderItem[] = [
      {
        kind: "slash_command",
        itemId: "sc_2",
        slashKind: "command",
        name: "effort",
        arguments: "high",
        output: null,
      },
    ];
    render(<BlockRenderer items={items} sessionStatus="idle" />);
    expect(screen.getByText("Command")).toBeDefined();
    expect(screen.getByText("effort")).toBeDefined();
  });

  // TRIUNE-FULL-AUDIT-04b18ff16aeca6
  it.skip("renders a terminal_command input RenderItem via TerminalCommandCard", () => {
    const items: RenderItem[] = [
      {
        kind: "terminal_command",
        itemId: "tc_1",
        terminalKind: "input",
        input: "pwd",
        stdout: null,
        stderr: null,
      },
    ];
    render(<BlockRenderer items={items} sessionStatus="idle" />);
    const card = screen.getByTestId("terminal-command-card");
    expect(card.getAttribute("data-terminal-kind")).toBe("input");
    expect(screen.getByText("pwd")).toBeDefined();
  });

  // TRIUNE-FULL-AUDIT-cdf1e0818d40af
  it.skip("renders a terminal_command output RenderItem via TerminalCommandCard", () => {
    const items: RenderItem[] = [
      {
        kind: "terminal_command",
        itemId: "tc_2",
        terminalKind: "output",
        input: null,
        stdout: "/home/user",
        stderr: "",
      },
    ];
    render(<BlockRenderer items={items} sessionStatus="idle" />);
    const card = screen.getByTestId("terminal-command-card");
    expect(card.getAttribute("data-terminal-kind")).toBe("output");
  });

  it("renders error diagnostics with local wrapping and preserved line breaks", () => {
    const message = [
      "Required terminal exited unexpectedly; the session runtime is no longer available.",
      "Lifecycle diagnostics:",
      "terminal: required-runtime:main",
      "command: runtime-worker (10 args; argv omitted because terminal args may contain secrets)",
      "cwd: /workspace/project",
      "last captured output:",
      "  - first diagnostic line",
      "  - second diagnostic line",
    ].join("\n");
    const items: RenderItem[] = [
      {
        kind: "error",
        itemId: null,
        source: "",
        code: "required_terminal_exited",
        message,
      },
    ];

    render(<BlockRenderer items={items} sessionStatus="idle" />);

    const toggle = screen.getByRole("button", { name: /terminal exited unexpectedly/i });
    const pill = toggle.parentElement!.parentElement as HTMLElement;
    expect(pill).toHaveClass("w-[560px]", "max-w-full");

    fireEvent.click(toggle);
    const expandedRegion = screen
      .getByTestId("error-message-content")
      .closest("section")?.parentElement;
    expect(expandedRegion).not.toBeNull();
    expect(expandedRegion).toHaveClass("min-w-0");
    expect(expandedRegion).toHaveClass("overflow-hidden");

    const messageNode = screen.getByTestId("error-message-content");
    expect(messageNode).toHaveClass("whitespace-pre-wrap");
    expect(messageNode).toHaveClass("break-words");
    expect(messageNode.textContent).toContain("Required terminal exited unexpectedly");
    expect(messageNode.textContent).not.toContain("terminal: required-runtime:main");

    fireEvent.click(screen.getByRole("button", { name: "View diagnostics" }));
    expect(screen.getByTestId("error-diagnostics-content").textContent).toContain(
      "terminal: required-runtime:main",
    );
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Last captured output" }));
    expect(screen.getAllByTestId("error-diagnostics-content").at(-1)?.textContent).toContain(
      "  - first diagnostic line\n  - second diagnostic line",
    );
  });

  // TRIUNE-FULL-AUDIT-410350a3ac1d51
  it.skip("suppresses the runner's unavailable last-output diagnostics tab", () => {
    const items: RenderItem[] = [
      {
        kind: "error",
        itemId: null,
        source: "execution",
        code: "required_terminal_exited",
        message: [
          "Required terminal exited unexpectedly; the session runtime is no longer available.",
          "Terminal diagnostics:",
          "terminal: required-runtime:main",
          "Last captured terminal output: unavailable. The process exited before Omnigent captured a pane snapshot.",
        ].join("\n"),
      },
    ];

    render(<BlockRenderer items={items} sessionStatus="idle" />);
    fireEvent.click(screen.getByRole("button", { name: /terminal exited unexpectedly/i }));
    fireEvent.click(screen.getByRole("button", { name: "View diagnostics" }));
    expect(screen.queryByRole("tab", { name: "Last captured output" })).toBeNull();
    expect(screen.getByTestId("error-diagnostics-content")).toHaveTextContent(
      "terminal: required-runtime:main",
    );
  });

  // TRIUNE-FULL-AUDIT-6dd0a13bc1caf8
  it.skip("renders a friendly failure card when the error is classified", () => {
    const items: RenderItem[] = [
      {
        kind: "error",
        itemId: null,
        source: "",
        code: "required_terminal_exited",
        title: "Claude Code can't run as root",
        cause:
          "The agent terminal exited immediately because Claude Code refuses the flag as root.",
        remediation: "Run the host as a non-root user (uid != 0).",
        message: "Claude Code can't run as root\n\nTerminal diagnostics:\ncommand: claude",
      },
    ];

    render(<BlockRenderer items={items} sessionStatus="idle" />);

    // Headline is the friendly title, not the raw code.
    expect(screen.getByText("Claude Code can't run as root")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: /Claude Code can't run as root/i }));
    // Cause is shown in plain English.
    expect(screen.getByText(/refuses the flag as root/)).toBeDefined();
    // Remediation is surfaced.
    expect(screen.getByText(/Run the host as a non-root user/)).toBeDefined();
    // Raw diagnostics are folded away behind a nested disclosure.
    expect(screen.getByRole("button", { name: "View diagnostics" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    // The raw enum is NOT the visible headline.
    expect(screen.queryByText(/Error · required_terminal_exited/)).toBeNull();
  });

  it("forwards retryable errors once without inventing input replay", async () => {
    let resolveRetry: (() => void) | undefined;
    const onRetryError = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveRetry = resolve;
        }),
    );
    const item: Extract<RenderItem, { kind: "error" }> = {
      kind: "error",
      itemId: null,
      source: "execution",
      code: "required_terminal_exited",
      message: "Terminal stopped",
    };

    render(<BlockRenderer items={[item]} sessionStatus="idle" onRetryError={onRetryError} />);
    const retry = screen.getByRole("button", { name: "Resume session" });
    fireEvent.click(retry);
    fireEvent.click(retry);

    expect(onRetryError).toHaveBeenCalledTimes(1);
    expect(onRetryError).toHaveBeenCalledWith(item);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent(/^Reconnecting$/);
    expect(screen.queryByRole("button", { name: "Resume session" })).toBeNull();
    resolveRetry?.();
    await waitFor(() => {
      expect(screen.queryByRole("status")).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
    });
  });

  it("dispatches a related disconnect through session recovery", async () => {
    const onRetryError = vi.fn(async () => {});
    const item: Extract<RenderItem, { kind: "error" }> = {
      kind: "error",
      itemId: "runner-error",
      source: "execution",
      code: "runner_error",
      message: "Runner setup failed.",
      relatedErrors: [
        {
          itemId: "runner-disconnected",
          source: "execution",
          code: "runner_disconnected",
          message: "Runner disconnected.",
        },
      ],
    };

    render(<BlockRenderer items={[item]} sessionStatus="idle" onRetryError={onRetryError} />);
    fireEvent.click(screen.getByRole("button", { name: "Resume session" }));

    await waitFor(() =>
      expect(onRetryError).toHaveBeenCalledWith({
        kind: "error",
        itemId: "runner-disconnected",
        source: "execution",
        code: "runner_disconnected",
        message: "Runner disconnected.",
      }),
    );
  });

  it("keeps rate-limit retry distinct from related session recovery", async () => {
    const onRetryError = vi.fn(async () => {});
    const item: Extract<RenderItem, { kind: "error" }> = {
      kind: "error",
      itemId: "rate-limit",
      source: "llm",
      code: "rate_limit_exceeded",
      message: "Rate limited.",
      relatedErrors: [
        {
          itemId: "runner-disconnected",
          source: "execution",
          code: "runner_disconnected",
          message: "Runner disconnected.",
        },
      ],
    };

    render(<BlockRenderer items={[item]} sessionStatus="idle" onRetryError={onRetryError} />);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    await waitFor(() => expect(onRetryError).toHaveBeenCalledWith(item));
  });

  // TRIUNE-FULL-AUDIT-1eea4d269ef62c
  it.skip("falls back to a code→sentence description for an unclassified failure", () => {
    const items: RenderItem[] = [
      {
        kind: "error",
        itemId: null,
        source: "",
        code: "runner_error",
        message: "",
      },
    ];

    render(<BlockRenderer items={items} sessionStatus="idle" />);

    // Even with an empty message, the known code reads as an English headline
    // instead of the raw enum.
    expect(screen.getByText("Something went wrong setting up the turn on the host.")).toBeDefined();
    expect(screen.queryByText(/runner_error/)).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-c6ca7a17c0aeca
  it.skip("treats a trailing reasoning item as streaming when sessionStatus is running", () => {
    const items: RenderItem[] = [
      { kind: "reasoning", itemId: null, text: "thinking", duration: undefined },
    ];
    render(<BlockRenderer items={items} sessionStatus="running" />);
    expect(screen.getByText("Thinking...")).toBeDefined();
  });

  // TRIUNE-FULL-AUDIT-e954daaa3fbfd3
  it.skip("renders a captured live edge without its thinking animation", () => {
    const items: RenderItem[] = [
      { kind: "text", itemId: "partial", text: "Captured reply", final: false },
      { kind: "reasoning", itemId: "reasoning", text: "Captured reasoning", duration: undefined },
    ];
    const view = (suppressLiveActivity: boolean) => (
      <BlockRenderer
        items={items}
        sessionStatus="running"
        turnLifecycle="streaming"
        suppressLiveActivity={suppressLiveActivity}
      />
    );
    const { rerender } = render(view(false));
    expect(screen.getByText("Thinking...")).toBeVisible();
    rerender(view(true));
    expect(screen.getByText("Captured reply")).toBeVisible();
    expect(screen.queryByText("Thinking...")).not.toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-0a45368135e974
  it.skip("does NOT treat a reasoning item as streaming when sessionStatus is idle", () => {
    const items: RenderItem[] = [
      { kind: "reasoning", itemId: null, text: "thinking", duration: undefined },
    ];
    render(<BlockRenderer items={items} sessionStatus="idle" />);
    expect(screen.queryByText("Thinking...")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-17652be988b20a
  it.skip("does NOT treat reasoning as streaming once a text item follows it", () => {
    const items: RenderItem[] = [
      { kind: "reasoning", itemId: null, text: "thinking", duration: undefined },
      { kind: "text", itemId: "t1", text: "hello", final: false },
    ];
    render(<BlockRenderer items={items} sessionStatus="running" />);
    expect(screen.queryByText("Thinking...")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-d8af9a0907a73c
  it.skip("hides a live turn's reasoning duration after assistant text arrives", () => {
    const items: RenderItem[] = [
      { kind: "reasoning", itemId: "live-reasoning", text: "still working", duration: 5 },
      { kind: "text", itemId: "live-text", text: "Partial answer", final: false },
    ];

    render(<BlockRenderer items={items} sessionStatus="running" isLastAssistant showsWorking />);

    expect(screen.queryByText(/Thought for \d/)).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-50cf17321e3cd4
  it.skip("keeps an earlier turn settled while the next turn reasons", () => {
    const settledItems: RenderItem[] = [
      { kind: "reasoning", itemId: "settled-reasoning", text: "finished", duration: undefined },
      { kind: "text", itemId: "settled-text", text: "First answer", final: true },
    ];
    const liveItems: RenderItem[] = [
      { kind: "reasoning", itemId: "live-reasoning", text: "working", duration: undefined },
    ];

    render(
      <>
        <BlockRenderer items={settledItems} sessionStatus="running" />
        <BlockRenderer items={liveItems} sessionStatus="running" isLastAssistant showsWorking />
      </>,
    );

    expect(screen.getByText("Thought for a few seconds")).toBeInTheDocument();
    expect(screen.getAllByText("Thinking...")).toHaveLength(1);
  });

  // TRIUNE-FULL-AUDIT-687d82813990c6
  it.skip("renders settled assistant text in static markdown mode", () => {
    const { container } = renderMarkdownText("*settled");

    expect(screen.getByText("*settled")).toBeInTheDocument();
    expect(container.querySelector("em")).toBeNull();
  });

  it("uses streaming markdown mode only for the live trailing text item", () => {
    const items: RenderItem[] = [
      { kind: "text", itemId: "t1", text: "*settled", final: true },
      { kind: "text", itemId: "t2", text: "*streaming", final: false },
    ];
    const { container } = render(
      <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
        <BlockRenderer items={items} sessionStatus="running" />
      </FileViewerContext.Provider>,
    );

    const sections = container.querySelectorAll<HTMLElement>(
      '[data-testid="assistant-text-section"]',
    );
    expect(sections).toHaveLength(2);
    expect(sections[0]).toHaveTextContent("*settled");
    expect(sections[0]!.querySelector("em")).toBeNull();
    expect(sections[1]!.querySelector("em")).toHaveTextContent("streaming");
  });

  it("shows a non-persisted interruption notice only for a live native preview", () => {
    const view = (item: RenderItem) => (
      <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
        <BlockRenderer items={[item]} sessionStatus="running" />
      </FileViewerContext.Provider>
    );
    const { rerender } = render(
      view({
        kind: "text",
        itemId: "live:m1",
        text: "Earlier text",
        final: true,
        previewInterrupted: true,
      }),
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      "Live output interrupted. Full response will appear when complete.",
    );
    expect(screen.getByTestId("assistant-text-section")).toHaveTextContent("Earlier text");

    rerender(view({ kind: "text", itemId: "ci_1", text: "Complete answer", final: true }));
    expect(screen.queryByTestId("stream-interruption-notice")).toBeNull();
  });

  it("adds subtle separation between adjacent assistant text items", async () => {
    const items: RenderItem[] = [
      { kind: "text", itemId: "t1", text: "First message.", final: true },
      { kind: "text", itemId: "t2", text: "Second **markdown** message.", final: true },
    ];

    const { container } = render(
      <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
        <BlockRenderer items={items} sessionStatus="idle" />
      </FileViewerContext.Provider>,
    );

    const sections = container.querySelectorAll<HTMLElement>(
      '[data-testid="assistant-text-section"]',
    );
    expect(sections).toHaveLength(2);
    expect(sections[0]!).not.toHaveClass("mt-2");
    expect(sections[1]!).toHaveClass("mt-2");
    expect(screen.getByText("First message.")).toBeDefined();
    expect(screen.getByText(/Second/)).toBeDefined();

    const strong = await screen.findByText("markdown", {
      selector: '[data-streamdown="strong"]',
    });
    expect(sections[1]!.contains(strong)).toBe(true);
  });

  it("does not add adjacent-text spacing across tool items", () => {
    // Keep the tool run expanded so both adjacent text sections can be
    // inspected together.
    const items: RenderItem[] = [
      { kind: "text", itemId: "t1", text: "Before tool.", final: true },
      {
        kind: "tool",
        itemId: "fc_1",
        execution: {
          name: "read_file",
          arguments: {},
          argsSummary: "",
          callId: "call_1",
          agentName: "test",
          executedBy: "server",
          output: "ok",
        },
        output: "ok",
        state: "output-available",
        startedAt: null,
        duration: undefined,
      },
      { kind: "text", itemId: "t2", text: "After tool.", final: true },
    ];

    const { container } = render(
      <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
        <BlockRenderer items={items} sessionStatus="running" />
      </FileViewerContext.Provider>,
    );

    const sections = container.querySelectorAll<HTMLElement>(
      '[data-testid="assistant-text-section"]',
    );
    expect(sections).toHaveLength(2);
    expect(sections[0]!).not.toHaveClass("mt-2");
    expect(sections[1]!).not.toHaveClass("mt-2");
  });

  // TRIUNE-FULL-AUDIT-f5cded4455a350
  it.skip.each([false, true])(
    "labels the fold with only the hidden count while the tail streams (notice after = %s)",
    (noticeAfter) => {
      // The most-recent tools render as a visible tail OUTSIDE the fold, so
      // the fold line describes only what's hidden ("Called 2 tools") — a
      // whole-run count would double-count the tool cards visible below.
      // A sub-agent notice landing after the run doesn't end that live edge.
      const tool = (n: number): RenderItem => ({
        kind: "tool",
        itemId: `fc_${n}`,
        execution: {
          name: `tool_${n}`,
          arguments: {},
          argsSummary: "",
          callId: `c_${n}`,
          agentName: "nessie",
          executedBy: "server",
          output: "ok",
        },
        output: "ok",
        state: "output-available",
        startedAt: null,
        duration: undefined,
      });
      const items: RenderItem[] = [
        { kind: "text", itemId: "m0", text: "Dispatching.", final: true },
        tool(1),
        tool(2),
        tool(3),
        tool(4),
        tool(5),
        ...(noticeAfter
          ? [{ kind: "subagent_activity", itemId: "n1", data: {} } satisfies RenderItem]
          : []),
      ];
      render(
        <MemoryRouter>
          <BlockRenderer items={items} sessionStatus="running" />
        </MemoryRouter>,
      );
      expect(screen.getByText(noticeAfter ? "Called 3 tools" : "Called 2 tools")).toBeDefined();
      expect(screen.queryByText("Called 5 tools")).toBeNull();
      // The recent tools must be visible as a tail OUTSIDE the collapsed
      // group — the most-recent tool renders (the collapsed group's content
      // is unmounted), while an older one stays folded. Guards against a
      // regression that folds everything.
      expect(screen.getByText(/tool_5/)).toBeDefined();
      expect(screen.queryByText(/tool_1/)).toBeNull();
    },
  );

  describe("settled-turn process fold (Worked row)", () => {
    const tool = (n: number, name = `tool_${n}`): RenderItem => ({
      kind: "tool",
      itemId: `fc_${n}`,
      execution: {
        name,
        arguments: {},
        argsSummary: "",
        callId: `c_${n}`,
        agentName: "nessie",
        executedBy: "server",
        output: "ok",
      },
      output: "ok",
      state: "output-available",
      startedAt: null,
      duration: undefined,
    });

    it("keeps command review outside the fold and never follows a tool-supplied path", () => {
      const request = tool(2, "mcp__omnigent__sys_vault_run");
      if (request.kind !== "tool") throw new Error("Missing tool fixture");
      request.output = JSON.stringify([
        {
          type: "text",
          text: JSON.stringify({
            requires_approval: true,
            request_id: "id",
            review_path: "https://other.invalid",
          }),
        },
      ]);
      render(
        <MemoryRouter>
          <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
            <BlockRenderer
              items={[
                tool(1),
                request,
                tool(3),
                { kind: "text", itemId: "m1", text: "Waiting", final: true },
              ]}
              sessionStatus="idle"
            />
          </FileViewerContext.Provider>
        </MemoryRouter>,
      );
      expect(screen.getByRole("link", { name: "Review in Vault" })).toHaveAttribute(
        "href",
        "/settings/vault",
      );
    });

    it("keeps an assistant message visible before a folded tool run", () => {
      const items: RenderItem[] = [
        { kind: "text", itemId: "m0", text: "Planning the run.", final: true },
        tool(1, "Bash"),
        tool(2, "Bash"),
        tool(3),
        tool(4),
        tool(5),
        { kind: "text", itemId: "m1", text: "All done here.", final: true },
      ];
      render(
        <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
          <BlockRenderer items={items} sessionStatus="idle" />
        </FileViewerContext.Provider>,
      );
      expect(screen.getByTestId("turn-worked-fold")).toBeDefined();
      expect(screen.getByText("Worked")).toBeDefined();
      // A completed assistant message may already be the answer.
      expect(screen.getByText("All done here.")).toBeDefined();
      expect(screen.getByText("Planning the run.")).toBeDefined();
      expect(screen.queryByText(/Ran 2 shell commands/)).toBeNull();

      fireEvent.click(screen.getByText("Worked"));
      const runLabel = screen.getByText("Ran 2 shell commands, called 3 other tools");
      const runTrigger = runLabel.closest("button");
      expect(runTrigger?.firstElementChild).toBe(runLabel);
      expect(runTrigger?.lastElementChild?.tagName.toLowerCase()).toBe("svg");
      expect(runTrigger).toHaveClass("text-chat");
      expect(runTrigger).not.toHaveClass("text-sm");
      fireEvent.click(runTrigger!);
      const individualToolTrigger = screen.getByText(/tool_3/).closest("button");
      expect(individualToolTrigger).toHaveClass("text-chat");
      expect(individualToolTrigger).not.toHaveClass("text-sm");
      // The answer remains visible after expansion too.
      expect(screen.getByText("All done here.")).toBeDefined();
    });

    it("keeps the answer and follow-up between chronological work intervals", () => {
      const items: RenderItem[] = [
        { kind: "reasoning", itemId: "r0", text: "Considering the request.", duration: 4 },
        tool(1, "Bash"),
        { kind: "text", itemId: "m0", text: "Here is the substantive answer.", final: true },
        tool(2, "Agent"),
        { kind: "text", itemId: "m1", text: "Quick tick: the check passed.", final: true },
      ];
      render(<BlockRenderer items={items} sessionStatus="idle" workedForS={128} />);

      const [fold, later] = screen.getAllByRole("button", { name: "Worked" });
      expect(screen.getAllByTestId("turn-worked-fold")).toHaveLength(2);
      expect(
        screen
          .getAllByTestId("turn-worked-fold")
          .map((row) => JSON.parse(row.dataset.convergenceMembers!)),
      ).toEqual([["r0", "fc_1"], ["fc_2"]]);
      const answer = screen.getByText("Here is the substantive answer.");
      const followUp = screen.getByText("Quick tick: the check passed.");
      expect(fold).toHaveAttribute("aria-expanded", "false");
      expect(fold.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(
        answer.compareDocumentPosition(followUp) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(screen.queryByText("Considering the request.")).toBeNull();
      expect(answer.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(
        later.compareDocumentPosition(followUp) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      fireEvent.click(fold);
      fireEvent.click(later);
      expect(document.querySelector('[data-convergence-item-id="r0"]')).toBeVisible();
      expect(fold).toHaveAttribute("aria-expanded", "true");
      expect(screen.getByText("Ran 1 shell command")).toBeVisible();
      fireEvent.click(screen.getByText(/Thought for/));
      expect(screen.getByText("Considering the request.")).toBeDefined();
      expect(answer).toBeVisible();
      expect(followUp).toBeVisible();
    });

    it("starts a response containing a user interjection expanded", () => {
      const items: RenderItem[] = [
        { kind: "text", itemId: "m0", text: "Checking.", final: true },
        tool(1, "Bash"),
        { kind: "text", itemId: "m1", text: "No conflict.", final: true },
        tool(2, "Bash"),
        { kind: "text", itemId: "m2", text: "Merged.", final: true },
      ];
      render(<BlockRenderer items={items} sessionStatus="idle" defaultExpanded />);

      const [fold, later] = screen.getAllByRole("button", { name: "Worked" });
      expect(later).toHaveAttribute("aria-expanded", "true");
      expect(fold).toHaveAttribute("aria-expanded", "true");
      expect(screen.getByText("Checking.")).toBeDefined();
      expect(screen.getByText("No conflict.")).toBeDefined();
      expect(screen.getByText("Merged.")).toBeDefined();

      fireEvent.click(fold);
      expect(fold).toHaveAttribute("aria-expanded", "false");
      expect(screen.getByText("No conflict.")).toBeDefined();
      expect(screen.getByText("Merged.")).toBeDefined();
    });

    it("honors late interjection detection without overriding a user collapse", () => {
      const items: RenderItem[] = [
        { kind: "text", itemId: "m0", text: "Checking.", final: true },
        tool(1, "Bash"),
        { kind: "text", itemId: "m1", text: "No conflict.", final: true },
        tool(2, "Bash"),
        { kind: "text", itemId: "m2", text: "Merged.", final: true },
      ];
      const view = render(<BlockRenderer items={items} sessionStatus="idle" />);
      const [fold, later] = screen.getAllByRole("button", { name: "Worked" });
      expect(later).toHaveAttribute("aria-expanded", "false");
      expect(fold).toHaveAttribute("aria-expanded", "false");

      view.rerender(<BlockRenderer items={items} sessionStatus="idle" defaultExpanded />);
      expect(fold).toHaveAttribute("aria-expanded", "true");

      fireEvent.click(fold);
      expect(fold).toHaveAttribute("aria-expanded", "false");
      view.rerender(<BlockRenderer items={items} sessionStatus="idle" defaultExpanded />);
      expect(fold).toHaveAttribute("aria-expanded", "false");
    });

    // TRIUNE-FULL-AUDIT-efdbeba4bccb1c
    it.skip("labels the Worked row with the turn duration when provided", () => {
      const items: RenderItem[] = [
        tool(1),
        { kind: "text", itemId: "m1", text: "Done.", final: true },
      ];
      render(<BlockRenderer items={items} sessionStatus="idle" workedForS={106} />);
      expect(screen.getByText("Worked for 1m 46s")).toBeDefined();
    });

    it("uses a compact accessible trigger and pins expanded work to a vertical line", () => {
      const items: RenderItem[] = [
        tool(1),
        { kind: "text", itemId: "m1", text: "Done.", final: true },
      ];
      render(<BlockRenderer items={items} sessionStatus="idle" />);

      const trigger = screen.getByRole("button", { name: "Worked" });
      expect(trigger).toHaveAttribute("type", "button");
      expect(trigger).toHaveAttribute("aria-expanded", "false");
      expect(trigger).toHaveClass("gap-2", "py-1");
      expect(trigger).toHaveClass("text-chat");
      expect(trigger).not.toHaveClass("text-sm");
      expect(trigger).not.toHaveClass("w-full");
      expect(trigger.querySelector(".border-t")).toBeNull();
      expect(trigger.firstElementChild).toBe(screen.getByText("Worked"));
      expect(trigger.lastElementChild?.tagName.toLowerCase()).toBe("svg");

      trigger.focus();
      expect(document.activeElement).toBe(trigger);
      fireEvent.click(trigger);

      expect(trigger).toHaveAttribute("aria-expanded", "true");
      expect(trigger).toHaveAttribute("aria-controls");
      const pinLine = screen.getByTestId("turn-worked-fold-pin-line");
      expect(pinLine).toHaveAttribute("aria-hidden", "true");
      expect(pinLine).toHaveClass("top-2", "bottom-0", "left-1", "w-px", "bg-border");
      expect(pinLine.parentElement).toHaveClass("relative", "gap-1", "pt-2", "pl-4");
      expect(screen.getByText("Called 1 tool")).toBeDefined();

      fireEvent.click(trigger);
      expect(trigger).toHaveAttribute("aria-expanded", "false");
      expect(screen.queryByTestId("turn-worked-fold-pin-line")).toBeNull();
    });

    // TRIUNE-FULL-AUDIT-32afc75dd9d304
    it.skip("preserves an expanded Worked section when its duration updates", () => {
      const items: RenderItem[] = [
        tool(1),
        { kind: "text", itemId: "m1", text: "Done.", final: true },
      ];
      const view = (workedForS: number) => (
        <BlockRenderer items={items} sessionStatus="idle" workedForS={workedForS} />
      );
      const { rerender } = render(view(106));

      fireEvent.click(screen.getByRole("button", { name: "Worked for 1m 46s" }));
      expect(screen.getByText("Called 1 tool")).toBeDefined();

      rerender(view(107));
      expect(screen.getByRole("button", { name: "Worked for 1m 47s" })).toHaveAttribute(
        "aria-expanded",
        "true",
      );
      expect(screen.getByTestId("turn-worked-fold-pin-line")).toBeDefined();
      expect(screen.getByText("Called 1 tool")).toBeDefined();
    });

    describe("with foldNarration", () => {
      it("folds narration and work on each side of the final message", () => {
        const items: RenderItem[] = [
          { kind: "text", itemId: "m0", text: "I'll write the placeholder first.", final: true },
          tool(1, "Bash"),
          { kind: "text", itemId: "m1", text: "Encrypting it now.", final: true },
          tool(2, "Bash"),
          { kind: "reasoning", itemId: "r0", text: "Checking the output.", duration: 2 },
          { kind: "text", itemId: "m2", text: "Lorem ipsum dolor sit amet.", final: true },
          { kind: "reasoning", itemId: "r1", text: "Wrapping up.", duration: 1 },
        ];
        render(<BlockRenderer items={items} sessionStatus="idle" workedForS={24} foldNarration />);

        const [fold, tail] = screen.getAllByRole("button", { name: "Worked" });
        expect(screen.getAllByTestId("turn-worked-fold")).toHaveLength(2);
        const answer = screen.getByText("Lorem ipsum dolor sit amet.");
        expect(
          answer.compareDocumentPosition(tail) & Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
        expect(
          fold.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
        expect(screen.queryByText("I'll write the placeholder first.")).toBeNull();
        expect(screen.queryByText("Encrypting it now.")).toBeNull();

        fireEvent.click(fold);
        const first = screen.getByText("I'll write the placeholder first.");
        const second = screen.getByText("Encrypting it now.");
        expect(
          first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
        expect(
          second.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
      });

      // TRIUNE-FULL-AUDIT-c4c4cc7b589fa5
      it.skip("folds progress messages in a turn without tool calls", () => {
        const items: RenderItem[] = [
          { kind: "text", itemId: "m0", text: "I'll show a few progress updates.", final: true },
          { kind: "text", itemId: "m1", text: "Read the message.", final: true },
          { kind: "text", itemId: "m2", text: "Final placeholder answer.", final: true },
        ];
        const view = render(<BlockRenderer items={items} sessionStatus="idle" />);
        expect(screen.queryByTestId("turn-worked-fold")).toBeNull();
        expect(screen.getByText("Read the message.")).toBeDefined();

        view.rerender(<BlockRenderer items={items} sessionStatus="idle" foldNarration />);
        return waitFor(() => {
          expect(screen.getByRole("button", { name: "Worked" })).toBeDefined();
          expect(screen.queryByText("Read the message.")).toBeNull();
          expect(screen.getByText("Final placeholder answer.")).toBeDefined();
        });
      });

      it("leaves trailing reasoning after the final message", () => {
        const items: RenderItem[] = [
          { kind: "text", itemId: "m0", text: "Gathering context.", final: true },
          { kind: "text", itemId: "m1", text: "Final placeholder answer.", final: true },
          { kind: "reasoning", itemId: "r0", text: "Wrapping up.", duration: 1 },
        ];
        render(<BlockRenderer items={items} sessionStatus="idle" foldNarration />);
        expect(screen.getAllByTestId("turn-worked-fold")).toHaveLength(2);
        const [fold, tail] = screen.getAllByRole("button", { name: "Worked" });
        const answer = screen.getByText("Final placeholder answer.");
        expect(
          answer.compareDocumentPosition(tail) & Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
        expect(
          fold.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
        expect(screen.queryByText("Gathering context.")).toBeNull();
      });

      // TRIUNE-FULL-AUDIT-27751d28937924
      it.skip("leaves a single-message turn and a live turn unfolded until it settles", () => {
        const answerOnly: RenderItem[] = [
          { kind: "text", itemId: "m0", text: "Just the answer.", final: true },
        ];
        const view = render(
          <BlockRenderer items={answerOnly} sessionStatus="idle" foldNarration />,
        );
        expect(screen.queryByTestId("turn-worked-fold")).toBeNull();

        const live: RenderItem[] = [
          { kind: "text", itemId: "m0", text: "Starting.", final: true },
          tool(1, "Bash"),
          { kind: "text", itemId: "m1", text: "Still going.", final: true },
        ];
        view.rerender(
          <BlockRenderer
            items={live}
            sessionStatus="running"
            turnLifecycle="streaming"
            foldNarration
          />,
        );
        expect(screen.queryByTestId("turn-worked-fold")).toBeNull();
        expect(screen.getByText("Starting.")).toBeDefined();

        view.rerender(
          <BlockRenderer
            items={live}
            sessionStatus="idle"
            turnLifecycle="completed"
            foldNarration
          />,
        );
        return waitFor(() => {
          expect(screen.getByRole("button", { name: "Worked" })).toBeDefined();
          expect(screen.queryByText("Starting.")).toBeNull();
          expect(screen.getByText("Still going.")).toBeDefined();
        });
      });

      it("keeps a terminal error turn and pending approvals visible", () => {
        const failed: RenderItem[] = [
          { kind: "text", itemId: "m0", text: "Trying the build.", final: true },
          tool(1, "Bash"),
          { kind: "text", itemId: "m1", text: "Build output looked odd.", final: true },
          { kind: "error", itemId: null, source: "", code: "server_error", message: "Failed." },
        ];
        const view = render(<BlockRenderer items={failed} sessionStatus="idle" foldNarration />);
        expect(screen.queryByTestId("turn-worked-fold")).toBeNull();
        expect(screen.getByText("Trying the build.")).toBeDefined();
        view.unmount();

        const parked: RenderItem[] = [
          { kind: "text", itemId: "m0", text: "Need approval.", final: true },
          tool(1, "Bash"),
          elicitation("pending", null),
          { kind: "text", itemId: "m1", text: "Waiting on you.", final: true },
        ];
        const parkedView = render(
          <BlockRenderer items={parked} sessionStatus="idle" foldNarration />,
        );
        expect(screen.getByRole("button", { name: "Worked" })).toBeDefined();
        expect(screen.queryByText("Need approval.")).toBeNull();
        expect(screen.getByText("Waiting on you.")).toBeDefined();
        expect(screen.getByText("Claude wants to call Bash", { exact: false })).toBeDefined();

        // A fold that has shown stays latched, so mount the parked turn fresh.
        parkedView.unmount();
        render(
          <BlockRenderer
            items={parked}
            sessionStatus="idle"
            isLastAssistant
            hasPendingElicitation
            foldNarration
          />,
        );
        expect(screen.queryByTestId("turn-worked-fold")).toBeNull();
        expect(screen.getByText("Need approval.")).toBeDefined();
      });

      // TRIUNE-FULL-AUDIT-825f44fe388db9
      it.skip("keeps narration visible in a turn that failed or hit a denial", () => {
        const denied: RenderItem[] = [
          { kind: "text", itemId: "m0", text: "Trying the deploy.", final: true },
          tool(1, "Bash"),
          { kind: "policy_denied", itemId: null, reason: "Blocked.", phase: "request" },
          { kind: "text", itemId: "m1", text: "Deploy was blocked.", final: true },
        ];
        const view = render(<BlockRenderer items={denied} sessionStatus="idle" foldNarration />);
        expect(screen.getAllByTestId("turn-worked-fold")).toHaveLength(1);
        expect(screen.getByText("Trying the deploy.")).toBeDefined();
        expect(screen.getByText("Deploy was blocked.")).toBeDefined();

        const items: RenderItem[] = [
          { kind: "text", itemId: "m0", text: "Starting the build.", final: true },
          tool(1, "Bash"),
          { kind: "text", itemId: "m1", text: "Partial output.", final: true },
        ];
        for (const turnLifecycle of ["failed", "cancelled", "incomplete"] as const) {
          view.rerender(
            <BlockRenderer
              items={items}
              sessionStatus="idle"
              turnLifecycle={turnLifecycle}
              foldNarration
            />,
          );
          expect(screen.getAllByTestId("turn-worked-fold")).toHaveLength(1);
          expect(screen.getByText("Starting the build.")).toBeDefined();
        }
      });

      // TRIUNE-FULL-AUDIT-9d692b266ced84
      it.skip("still folds narration after a retry that succeeded", () => {
        const items: RenderItem[] = [
          { kind: "text", itemId: "m0", text: "Calling the model.", final: true },
          { kind: "retry", itemId: null, source: "", attempt: 1, maxAttempts: 3, delaySeconds: 1 },
          tool(1, "Bash"),
          { kind: "text", itemId: "m1", text: "All done.", final: true },
        ];
        render(<BlockRenderer items={items} sessionStatus="idle" foldNarration />);
        expect(screen.getAllByTestId("turn-worked-fold")).toHaveLength(1);
        expect(screen.queryByText("Calling the model.")).toBeNull();
        expect(screen.getByText("All done.")).toBeDefined();
      });

      it("keeps a continued bubble's last message visible", () => {
        // A later bubble may answer a wake or a question card, not this turn.
        const items: RenderItem[] = [
          { kind: "text", itemId: "m0", text: "Dispatching sub-agents.", final: true },
          tool(1, "Agent"),
          { kind: "text", itemId: "m1", text: "Here is the answer.", final: true },
        ];
        const inputs = { items, sessionStatus: "idle" as const, continued: true };
        expect(rendersOnlyWorkedFold({ ...inputs, foldNarration: true })).toBe(false);
        render(<BlockRenderer {...inputs} foldNarration />);
        expect(screen.getAllByTestId("turn-worked-fold")).toHaveLength(1);
        expect(screen.getByText("Here is the answer.")).toBeDefined();
        expect(screen.queryByText("Dispatching sub-agents.")).toBeNull();

        const textOnly = { ...inputs, items: [items[0]!, items[2]!] };
        expect(rendersOnlyWorkedFold({ ...textOnly, foldNarration: true })).toBe(false);
      });

      // TRIUNE-FULL-AUDIT-0963f30771014f
      it.skip("keeps the last non-blank message as the answer", () => {
        const items: RenderItem[] = [
          { kind: "text", itemId: "m0", text: "Looking into it.", final: true },
          tool(1, "Bash"),
          { kind: "text", itemId: "m1", text: "The real answer.", final: true },
          { kind: "text", itemId: "m2", text: "  \n", final: true },
        ];
        render(<BlockRenderer items={items} sessionStatus="idle" foldNarration />);
        expect(screen.getAllByTestId("turn-worked-fold")).toHaveLength(1);
        expect(screen.getByText("The real answer.")).toBeDefined();
        expect(screen.queryByText("Looking into it.")).toBeNull();
      });
    });

    describe("expand reader ownership", () => {
      // jsdom has no scrollIntoView — install a spy so the scroll path is
      // observable (and its absence provable).
      const scrollSpy = vi.fn();
      beforeEach(() => {
        (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView = scrollSpy;
      });
      afterEach(() => {
        scrollSpy.mockReset();
        delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
      });

      const settledItems = (): RenderItem[] => [
        tool(1),
        { kind: "text", itemId: "m1", text: "Done.", final: true },
      ];

      it("grows below the row on a user expand", () => {
        // Growing the trace never keeps the row put on its own: the
        // stick-to-bottom scroller re-pins the bottom on the last turn,
        // and native scroll anchoring pins the answer elsewhere. Every
        // user expand snaps the row to the top so the trace reads from
        // its beginning.
        render(
          <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
            <BlockRenderer items={settledItems()} sessionStatus="idle" />
          </FileViewerContext.Provider>,
        );
        fireEvent.click(screen.getByText("Worked"));
        expect(screen.getByText("Called 1 tool")).toBeDefined();
        expect(scrollSpy).not.toHaveBeenCalled();
      });

      it("releases the stick-to-bottom lock before disclosure", () => {
        // Viewing the last turn the view is pinned; without the release
        // the library's resize-driven scrollToBottom overrides the snap
        // (isAtBottom is still true from the pre-click view) and the
        // click appears to do nothing.
        lockState.isAtBottom = true;
        lockState.escapedFromLock = false;
        lockStopScroll.mockReset();
        render(
          <ConversationScrollLockContext.Provider value={lockValue}>
            <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
              <BlockRenderer items={settledItems()} sessionStatus="idle" />
            </FileViewerContext.Provider>
          </ConversationScrollLockContext.Provider>,
        );
        fireEvent.click(screen.getByText("Worked"));
        expect(lockStopScroll).toHaveBeenCalledTimes(1);
        expect(lockState.isAtBottom).toBe(false);
        expect(lockState.escapedFromLock).toBe(true);
        expect(scrollSpy).not.toHaveBeenCalled();
      });

      // TRIUNE-FULL-AUDIT-ca0b337804a31c
      it.skip("parks the scroller's scroll anchoring for the expand animation", () => {
        // Even a fits-on-screen expand grows the trace over the 200ms
        // height animation; with anchoring live, the browser pins the
        // answer below and glides the row off the top. The scroller
        // must run with overflow-anchor: none for the hold window.
        vi.useFakeTimers();
        try {
          render(
            <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
              <div style={{ overflowY: "auto" }} data-testid="scroller">
                <BlockRenderer items={settledItems()} sessionStatus="idle" />
              </div>
            </FileViewerContext.Provider>,
          );
          const scroller = screen.getByTestId("scroller");
          fireEvent.click(screen.getByText("Worked"));
          expect(scroller.style.overflowAnchor).toBe("none");
          act(() => {
            vi.advanceTimersByTime(400);
          });
          expect(scroller.style.overflowAnchor).toBe("");
        } finally {
          vi.useRealTimers();
        }
      });

      it("never scrolls on the animateCollapse mount-close cycle", async () => {
        // The fold appearing over a watched settle mounts OPEN and closes
        // a frame later — programmatic, not a user expand; scrolling
        // there would yank the reader away from the answer.
        const { rerender } = render(
          <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
            <BlockRenderer items={settledItems()} sessionStatus="idle" turnLifecycle="streaming" />
          </FileViewerContext.Provider>,
        );
        rerender(
          <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
            <BlockRenderer items={settledItems()} sessionStatus="idle" turnLifecycle="completed" />
          </FileViewerContext.Provider>,
        );
        await waitFor(() => expect(screen.getByTestId("turn-worked-fold")).toBeDefined());
        await waitFor(() => expect(screen.queryByText("Called 1 tool")).toBeNull());
        expect(scrollSpy).not.toHaveBeenCalled();
      });
    });

    // TRIUNE-FULL-AUDIT-9f36ca951fb0c6
    it.skip("trusts turnLifecycle over sessionStatus for liveness", async () => {
      const items: RenderItem[] = [
        { kind: "text", itemId: "m0", text: "Looking around.", final: true },
        tool(1),
        { kind: "text", itemId: "m1", text: "Answer text.", final: false },
      ];
      // Streaming turn: stays expanded even though the session status
      // lags (e.g. a stale snapshot said idle).
      const { rerender } = render(
        <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
          <BlockRenderer items={items} sessionStatus="idle" turnLifecycle="streaming" />
        </FileViewerContext.Provider>,
      );
      expect(screen.queryByTestId("turn-worked-fold")).toBeNull();
      expect(screen.getByText("Looking around.")).toBeDefined();

      // Completed turn folds even while the SESSION is still running
      // (a later turn is the live one, not this bubble) — after the
      // settle debounce.
      rerender(
        <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
          <BlockRenderer items={items} sessionStatus="running" turnLifecycle="completed" />
        </FileViewerContext.Provider>,
      );
      await waitFor(() => expect(screen.getByTestId("turn-worked-fold")).toBeDefined());
      // The trace collapses a frame later (it mounts open to animate away).
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Worked" })).toHaveAttribute(
          "aria-expanded",
          "false",
        ),
      );
      expect(screen.getByText("Looking around.")).toBeDefined();
      expect(screen.getByText("Answer text.")).toBeDefined();
    });

    // TRIUNE-FULL-AUDIT-c02acc437bf6c8
    it.skip("keeps persistent dispatch cards visible outside the fold", () => {
      const dispatch: RenderItem = {
        kind: "tool",
        itemId: "fc_send",
        execution: {
          name: "sys_session_send",
          arguments: { agent: "deep_thought", title: "q1" },
          argsSummary: "",
          callId: "c_send",
          agentName: "nessie",
          executedBy: "server",
          output: "ok",
        },
        output: "ok",
        state: "output-available",
        startedAt: null,
        duration: undefined,
      };
      const items: RenderItem[] = [
        { kind: "text", itemId: "m0", text: "Dispatching.", final: true },
        dispatch,
        tool(1),
        { kind: "text", itemId: "m1", text: "Relayed.", final: true },
      ];
      render(
        <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
          <BlockRenderer items={items} sessionStatus="idle" />
        </FileViewerContext.Provider>,
      );
      // The dispatch card and both assistant messages stay visible.
      expect(screen.getByText(/sys_session_send/)).toBeDefined();
      expect(screen.getByText("Dispatching.")).toBeDefined();
      expect(screen.queryByText(/tool_1/)).toBeNull();
      expect(screen.getByText("Relayed.")).toBeDefined();
    });

    const slashReceipt = (name = "dev-productivity:simplify"): RenderItem => ({
      kind: "slash_command",
      itemId: "sc_turn",
      slashKind: "skill",
      name,
      arguments: "",
      output: null,
    });

    // TRIUNE-FULL-AUDIT-1c69370258025b
    it.skip("keeps a slash-command receipt visible after the turn settles", () => {
      // A skill invocation's receipt is a durable record of what the
      // user ran. When the agent's reply lands in the same bubble it
      // must stay visible, not fold behind the Worked row with it.
      const items: RenderItem[] = [
        slashReceipt(),
        { kind: "text", itemId: "m1", text: "Acknowledged.", final: true },
      ];
      render(
        <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
          <BlockRenderer items={items} sessionStatus="idle" />
        </FileViewerContext.Provider>,
      );
      expect(screen.queryByTestId("turn-worked-fold")).toBeNull();
      expect(screen.getByText("Skill")).toBeDefined();
      expect(screen.getByText("dev-productivity:simplify")).toBeDefined();
      expect(screen.getByText("Acknowledged.")).toBeDefined();
    });

    // TRIUNE-FULL-AUDIT-34c534d8b74403
    it.skip("keeps a slash-command receipt visible outside a folded work run", () => {
      const items: RenderItem[] = [
        slashReceipt(),
        tool(1),
        tool(2),
        { kind: "text", itemId: "m1", text: "Acknowledged.", final: true },
      ];
      render(
        <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
          <BlockRenderer items={items} sessionStatus="idle" />
        </FileViewerContext.Provider>,
      );
      // The tool run folds, but the receipt and the answer stay visible.
      expect(screen.getByTestId("turn-worked-fold")).toBeDefined();
      expect(screen.getByText("Skill")).toBeDefined();
      expect(screen.getByText("dev-productivity:simplify")).toBeDefined();
      expect(screen.queryByText(/tool_1/)).toBeNull();
      expect(screen.getByText("Acknowledged.")).toBeDefined();
    });

    const elicitation = (
      status: "pending" | "responded",
      response: { action: "accept" } | null,
    ): RenderItem => ({
      kind: "elicitation",
      itemId: "el_1",
      elicitationId: "elc_1",
      message: "Claude wants to call Bash",
      phase: "pre_tool",
      policyName: "claude_native_permission",
      contentPreview: "",
      requestedSchema: {},
      status,
      response,
    });

    // TRIUNE-FULL-AUDIT-c4da9742ce16b5
    it.skip("folds resolved approval cards inside the trace", () => {
      // A responded approval is part of the work's history — it folds
      // in document order with the rest of the trace instead of
      // dangling between the Worked row and the answer.
      const items: RenderItem[] = [
        { kind: "text", itemId: "m0", text: "Requesting approval.", final: true },
        elicitation("responded", { action: "accept" }),
        tool(1),
        { kind: "text", itemId: "m1", text: "All done.", final: true },
      ];
      render(
        <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
          <BlockRenderer items={items} sessionStatus="idle" />
        </FileViewerContext.Provider>,
      );
      expect(screen.getByTestId("turn-worked-fold")).toBeDefined();
      expect(screen.queryByTestId("approval-card")).toBeNull();
      expect(screen.getByText("All done.")).toBeDefined();

      fireEvent.click(screen.getByText("Worked"));
      const card = screen.getByTestId("approval-card");
      expect(card.getAttribute("data-state")).toBe("responded");
      expect(screen.getByText("Requesting approval.")).toBeDefined();
    });

    // TRIUNE-FULL-AUDIT-93c959a3d1a7a2
    it.skip("keeps a pending elicitation visible outside the fold", () => {
      // Defensive: ChatPage normally floats pending cards to the page
      // bottom, but if one reaches the renderer it must never be
      // hidden behind a click — it is actionable.
      const items: RenderItem[] = [
        { kind: "text", itemId: "m0", text: "Requesting approval.", final: true },
        elicitation("pending", null),
        tool(1),
        { kind: "text", itemId: "m1", text: "All done.", final: true },
      ];
      render(
        <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
          <BlockRenderer items={items} sessionStatus="idle" />
        </FileViewerContext.Provider>,
      );
      expect(screen.getByTestId("turn-worked-fold")).toBeDefined();
      expect(screen.getByTestId("approval-card").getAttribute("data-state")).toBe("pending");
      expect(screen.getByText("Requesting approval.")).toBeDefined();
    });

    // TRIUNE-FULL-AUDIT-16252f8a43bb8c
    it.skip("keeps an earlier assistant message visible when the turn ends on tools", () => {
      const items: RenderItem[] = [
        { kind: "text", itemId: "m0", text: "Starting work.", final: true },
        tool(1),
        tool(2),
      ];
      render(
        <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
          <BlockRenderer items={items} sessionStatus="idle" />
        </FileViewerContext.Provider>,
      );
      expect(screen.getByTestId("turn-worked-fold")).toBeDefined();
      expect(screen.getByText("Starting work.")).toBeDefined();
      expect(screen.queryByText("Called 2 tools")).toBeNull();
    });

    // TRIUNE-FULL-AUDIT-c8b6a5afa7c783
    it.skip("folds trailing bookkeeping tools (turn_diff) instead of blocking the fold", () => {
      // codex-native appends a `turn_diff` mirror AFTER the final
      // message; the answer detection must look past it so codex
      // turns still demarcate, and the diff folds as process.
      const turnDiff: RenderItem = {
        kind: "tool",
        itemId: "fc_diff",
        execution: {
          name: "turn_diff",
          arguments: {},
          argsSummary: "",
          callId: "c_diff",
          agentName: "codex",
          executedBy: "server",
          output: "diff",
        },
        output: "diff",
        state: "output-available",
        startedAt: null,
        duration: undefined,
      };
      const items: RenderItem[] = [
        { kind: "text", itemId: "m0", text: "Editing the file.", final: true },
        tool(1, "shell"),
        { kind: "text", itemId: "m1", text: "Edit landed.", final: true },
        turnDiff,
      ];
      render(
        <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
          <BlockRenderer items={items} sessionStatus="idle" />
        </FileViewerContext.Provider>,
      );
      const [before, after] = screen.getAllByRole("button", { name: "Worked" });
      expect(screen.getByText("Edit landed.")).toBeDefined();
      expect(screen.getByText("Editing the file.")).toBeDefined();
      expect(screen.queryByText(/turn_diff/)).toBeNull();

      expect(
        before.compareDocumentPosition(screen.getByText("Edit landed.")) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      fireEvent.click(after);
      expect(screen.getByText("Editing the file.")).toBeDefined();
      const runLabel = screen.getByText("Called 1 tool");
      fireEvent.click(runLabel);
      expect(screen.getByText(/turn_diff/)).toBeDefined();
    });

    // TRIUNE-FULL-AUDIT-84fd0dc3c6c991
    it.skip("keeps narration visible when a continued turn yields to sub-agents", () => {
      const items: RenderItem[] = [
        { kind: "text", itemId: "m0", text: "Dispatching two sub-agents.", final: true },
        tool(1, "Agent"),
        tool(2, "Agent"),
      ];
      render(
        <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
          <BlockRenderer items={items} sessionStatus="idle" continued workedForS={42} />
        </FileViewerContext.Provider>,
      );
      expect(screen.getByText("Worked for 42s")).toBeDefined();
      expect(screen.getByText("Dispatching two sub-agents.")).toBeDefined();
      expect(screen.queryByText("Called 2 tools")).toBeNull();

      fireEvent.click(screen.getByText("Worked for 42s"));
      expect(screen.getByText("Dispatching two sub-agents.")).toBeDefined();
      expect(screen.getByText("Called 2 tools")).toBeDefined();
    });

    describe("sub-agent notices", () => {
      const notice = (itemId: string, phase: "delegated" | "returned"): RenderItem => ({
        kind: "subagent_activity",
        itemId,
        data: {
          id: itemId,
          type: "resource_event",
          event_type: `session.subagent.${phase}`,
          resource_type: "session",
          resource_id: "conv_child",
          resource: {
            title: "Peirce",
            agent_name: "Peirce",
            task_summary: "Record a clip",
            dispatch_id: "dispatch-1",
            ...(phase === "returned"
              ? { status: "completed", result_text: "Peirce's verified result." }
              : {}),
          },
        },
      });
      const text = (itemId: string, value: string): RenderItem => ({
        kind: "text",
        itemId,
        text: value,
        final: true,
      });
      const renderTurn = (items: RenderItem[], continued = false) =>
        render(
          <MemoryRouter>
            <BlockRenderer items={items} sessionStatus="idle" continued={continued} />
          </MemoryRouter>,
        );
      const noticeLabels = () =>
        [
          ...document.querySelectorAll(
            '[data-testid="subagent-activity"], [data-testid="subagent-reply"]',
          ),
        ].map((node) =>
          node.getAttribute("data-phase") === "returned" ? "Completed Peirce" : "Started Peirce",
        );

      const expandedNotices = () => {
        for (const trigger of screen.queryAllByRole("button", { name: /\d+ subagents?/i })) {
          if (trigger.getAttribute("aria-expanded") === "false") fireEvent.click(trigger);
        }
        return noticeLabels();
      };

      it("folds task and reply cards with process work behind one row", () => {
        renderTurn([
          tool(1, "spawn_agent"),
          notice("n1", "delegated"),
          tool(2, "wait"),
          notice("n2", "returned"),
          text("m1", "Peirce finished the recording."),
        ]);
        expect(screen.getByText("Peirce finished the recording.")).toBeDefined();
        expect(screen.getAllByRole("button", { name: "Worked" })).toHaveLength(1);
        expect(noticeLabels()).toEqual([]);

        fireEvent.click(screen.getByRole("button", { name: "Worked" }));
        expect(expandedNotices()).toEqual(["Started Peirce", "Completed Peirce"]);
      });

      it.each([false, true])(
        "folds settled trailing tasks unless the turn continues (continued = %s)",
        (continued) => {
          renderTurn(
            [text("m1", "Starting Peirce."), tool(1, "spawn_agent"), notice("n1", "delegated")],
            continued,
          );
          expect(screen.getAllByRole("button", { name: "Worked" })).toHaveLength(1);
          expect(expandedNotices()).toEqual(continued ? ["Started Peirce"] : []);
        },
      );

      it.each([
        {
          shape: "between two messages",
          continued: false,
          items: [
            tool(1, "spawn_agent"),
            text("m1", "Peirce is recording."),
            notice("n1", "returned"),
            text("m2", "Peirce finished."),
          ],
          labels: ["Completed Peirce"],
        },
        {
          shape: "before a wake marker",
          continued: true,
          items: [
            tool(1, "spawn_agent"),
            notice("n1", "delegated"),
            text("m1", "Waiting on Peirce."),
            notice("n2", "returned"),
            {
              kind: "reasoning",
              itemId: null,
              text: "Reading the result.",
              duration: 2,
            } satisfies RenderItem,
          ],
          labels: ["Started Peirce", "Completed Peirce"],
        },
        {
          shape: "opening a woken response",
          continued: false,
          items: [
            notice("n1", "returned"),
            text("m1", "Peirce reported back."),
            tool(1, "Bash"),
            text("m2", "The clip checks out."),
          ],
          labels: ["Completed Peirce"],
        },
      ])(
        "folds settled replies but keeps continued wake boundaries, $shape",
        ({ continued, items, labels }) => {
          render(
            <MemoryRouter>
              <BlockRenderer
                items={items}
                sessionStatus="idle"
                continued={continued}
                workedForS={42}
              />
            </MemoryRouter>,
          );
          expect(expandedNotices()).toEqual(
            continued ? labels.filter((label) => label === "Completed Peirce") : [],
          );
          for (const fold of screen.getAllByRole("button", { name: /^Worked(?: for 42s)?$/ })) {
            fireEvent.click(fold);
          }
          expect(expandedNotices()).toEqual(labels);
        },
      );

      it("folds settled task replies even when they are the only process work", () => {
        renderTurn([
          text("m1", "Peirce is recording."),
          notice("n1", "returned"),
          text("m2", "Peirce finished."),
        ]);
        expect(screen.getAllByTestId("turn-worked-fold")).toHaveLength(1);
        expect(noticeLabels()).toEqual([]);
        fireEvent.click(screen.getByRole("button", { name: "Worked" }));
        expect(expandedNotices()).toEqual(["Completed Peirce"]);
      });

      it("opens the shared fold when exact reveal targets a settled task card", () => {
        render(
          <MemoryRouter>
            <ChatSearchRevealContext.Provider value={settledTaskReveal}>
              <BlockRenderer
                items={[notice("n1", "returned"), text("m1", "Peirce finished.")]}
                sessionStatus="idle"
              />
            </ChatSearchRevealContext.Provider>
          </MemoryRouter>,
        );
        expect(screen.getByRole("button", { name: "Worked" })).toHaveAttribute(
          "aria-expanded",
          "true",
        );
        expect(expandedNotices()).toEqual(["Completed Peirce"]);
      });

      it("keeps a terminal error unfolded when a notice lands after it", () => {
        renderTurn([
          text("m0", "Trying the build."),
          tool(1, "Bash"),
          { kind: "error", itemId: "err_1", source: "", code: "server_error", message: "Failed." },
          notice("n1", "returned"),
        ]);
        expect(screen.queryByTestId("turn-worked-fold")).toBeNull();
        expect(expandedNotices()).toEqual(["Completed Peirce"]);
      });

      it("streams a woken lead's unnamed output after its settled fold", () => {
        const settled = [tool(1, "spawn_agent"), text("m1", "Waiting on Peirce.")];
        // A native bubble's lifecycle always reads completed; only the session status moves.
        const view = (items: RenderItem[], sessionStatus: "idle" | "running") => (
          <MemoryRouter>
            <BlockRenderer
              items={items}
              sessionStatus={sessionStatus}
              turnLifecycle="completed"
              isLastAssistant
            />
          </MemoryRouter>
        );
        const { rerender } = render(view(settled, "idle"));
        expect(screen.getByRole("button", { name: "Worked" })).toBeDefined();
        // The result wakes the lead, whose first reasoning has no committed item yet.
        const reasoning: RenderItem = {
          kind: "reasoning",
          itemId: null,
          text: "Reading Peirce's result.",
          duration: undefined,
        };
        rerender(view([...settled, notice("n1", "returned"), reasoning], "running"));
        expect(screen.getByRole("button", { name: "Worked" })).toHaveAttribute(
          "aria-expanded",
          "false",
        );
        expect(expandedNotices()).toEqual(["Completed Peirce"]);
        expect(screen.getByText("Reading Peirce's result.")).toBeDefined();
      });
    });

    // TRIUNE-FULL-AUDIT-dec6a3f96154e4
    it.skip("never folds the last assistant bubble while the session is running", async () => {
      // A mid-turn (re)connect can miss the edge that names the turn, so
      // the LIVE turn's lifecycle reads "completed" — folding it made the
      // trace collapse and reopen as its tail alternated between text and
      // tools (the codex flicker). While the session runs, the last
      // bubble stays expanded; the terminal status edge folds it.
      const items: RenderItem[] = [
        { kind: "text", itemId: "m0", text: "Checking the CLI.", final: true },
        tool(1, "Bash"),
        { kind: "text", itemId: "m1", text: "Found it.", final: true },
      ];
      const view = (status: "running" | "idle") => (
        <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
          <BlockRenderer
            items={items}
            sessionStatus={status}
            turnLifecycle="completed"
            isLastAssistant
          />
        </FileViewerContext.Provider>
      );
      const { rerender } = render(view("running"));
      expect(screen.queryByTestId("turn-worked-fold")).toBeNull();
      expect(screen.getByText("Checking the CLI.")).toBeDefined();

      // The session's terminal edge lands → the fold forms (after the
      // settle debounce).
      rerender(view("idle"));
      await waitFor(() => expect(screen.getByTestId("turn-worked-fold")).toBeDefined());
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Worked" })).toHaveAttribute(
          "aria-expanded",
          "false",
        ),
      );
      expect(screen.getByText("Checking the CLI.")).toBeDefined();
    });

    // TRIUNE-FULL-AUDIT-cbd2017b364e41
    it.skip("keeps a shown fold through a scheduled wake's running edge", async () => {
      // A /loop iteration ends, folds, and minutes later a cron/wakeup
      // firing flips the session to running while this settled bubble is
      // still the last one (the new turn has no items yet). The shown
      // fold must hold through that item-less gap instead of popping
      // open every iteration.
      const items: RenderItem[] = [
        { kind: "text", itemId: "m0", text: "Polling CI.", final: true },
        tool(1, "Bash"),
        { kind: "text", itemId: "m1", text: "All green this round.", final: true },
      ];
      const view = (status: "running" | "idle") => (
        <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
          <BlockRenderer
            items={items}
            sessionStatus={status}
            turnLifecycle="completed"
            isLastAssistant
            showsWorking={status === "running"}
          />
        </FileViewerContext.Provider>
      );
      const { rerender } = render(view("idle"));
      await waitFor(() => expect(screen.getByTestId("turn-worked-fold")).toBeDefined());
      expect(screen.getByRole("button", { name: "Worked" })).toHaveAttribute(
        "aria-expanded",
        "false",
      );

      rerender(view("running"));
      expect(screen.getByRole("button", { name: "Worked" })).toHaveAttribute(
        "aria-expanded",
        "false",
      );
      // Structural, not timing: the fold stays across further renders.
      rerender(view("running"));
      expect(screen.getByRole("button", { name: "Worked" })).toHaveAttribute(
        "aria-expanded",
        "false",
      );
      expect(screen.getByText("Polling CI.")).toBeDefined();
    });

    // TRIUNE-FULL-AUDIT-980b8b01200b5f
    it.skip("a revive clears the latch and restores live-turn suppression", async () => {
      // If this bubble's OWN turn goes live again (a stray idle's
      // revive), the trace re-expands, and a later mid-turn settled
      // misread goes back to being suppressed — the latch must not
      // carry across a revive and resurrect the codex flicker.
      const items: RenderItem[] = [
        { kind: "text", itemId: "m0", text: "Working through it.", final: true },
        tool(1, "Bash"),
        { kind: "text", itemId: "m1", text: "Done for now.", final: true },
      ];
      const view = (lifecycle: "completed" | "streaming", status: "running" | "idle") => (
        <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
          <BlockRenderer
            items={items}
            sessionStatus={status}
            turnLifecycle={lifecycle}
            isLastAssistant
          />
        </FileViewerContext.Provider>
      );
      const { rerender } = render(view("completed", "idle"));
      await waitFor(() => expect(screen.getByTestId("turn-worked-fold")).toBeDefined());

      // The turn revives — trace expands immediately.
      rerender(view("streaming", "running"));
      expect(screen.queryByTestId("turn-worked-fold")).toBeNull();
      expect(screen.getByText("Working through it.")).toBeDefined();

      // A settled misread while the session still runs stays suppressed.
      rerender(view("completed", "running"));
      await new Promise((resolve) => {
        setTimeout(resolve, 700);
      });
      expect(screen.queryByTestId("turn-worked-fold")).toBeNull();
    });

    it("holds the mount fold over a just-active trace so a live edge can cancel it", () => {
      // A reload can land inside a step-wise turn's between-step gap,
      // where the snapshot reads settled although the turn continues.
      // Folding instantly then unfolding on the next step's running edge
      // was the reported flash — a recent trace waits out the longer
      // mount debounce instead.
      vi.useFakeTimers();
      try {
        const items: RenderItem[] = [
          { kind: "text", itemId: "m0", text: "Checking the CLI.", final: true },
          tool(1, "Bash"),
          { kind: "text", itemId: "m1", text: "Approved; continuing.", final: true },
        ];
        const view = (status: "idle" | "running") => (
          <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
            <BlockRenderer
              items={items}
              sessionStatus={status}
              turnLifecycle="completed"
              isLastAssistant
              lastActivityAtS={Date.now() / 1000 - 2}
            />
          </FileViewerContext.Provider>
        );
        const { rerender } = render(view("idle"));
        // No instant fold, and none 1s in — the mount debounce is holding.
        expect(screen.queryByTestId("turn-worked-fold")).toBeNull();
        act(() => vi.advanceTimersByTime(1_000));
        expect(screen.queryByTestId("turn-worked-fold")).toBeNull();

        // The next step's running edge lands → the fold is cancelled.
        rerender(view("running"));
        act(() => vi.advanceTimersByTime(5_000));
        expect(screen.queryByTestId("turn-worked-fold")).toBeNull();
        expect(screen.getByText("Checking the CLI.")).toBeDefined();
      } finally {
        vi.useRealTimers();
      }
    });

    // TRIUNE-FULL-AUDIT-16a868bf1c8cbb
    it.skip("folds a just-active trace after the mount debounce when nothing follows", () => {
      vi.useFakeTimers();
      try {
        const items: RenderItem[] = [
          { kind: "text", itemId: "m0", text: "Narration.", final: true },
          tool(1),
          { kind: "text", itemId: "m1", text: "The answer.", final: true },
        ];
        render(
          <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
            <BlockRenderer
              items={items}
              sessionStatus="idle"
              turnLifecycle="completed"
              isLastAssistant
              lastActivityAtS={Date.now() / 1000 - 2}
            />
          </FileViewerContext.Provider>,
        );
        expect(screen.queryByTestId("turn-worked-fold")).toBeNull();
        act(() => vi.advanceTimersByTime(3_500));
        expect(screen.getByTestId("turn-worked-fold")).toBeDefined();
      } finally {
        vi.useRealTimers();
      }
    });

    // TRIUNE-FULL-AUDIT-da0b0b986a26cd
    it.skip("mounts an OLD settled trace already folded, with no delay", () => {
      const items: RenderItem[] = [
        { kind: "text", itemId: "m0", text: "Narration.", final: true },
        tool(1),
        { kind: "text", itemId: "m1", text: "The answer.", final: true },
      ];
      render(
        <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
          <BlockRenderer
            items={items}
            sessionStatus="idle"
            turnLifecycle="completed"
            isLastAssistant
            lastActivityAtS={Date.now() / 1000 - 3600}
          />
        </FileViewerContext.Provider>,
      );
      expect(screen.getByTestId("turn-worked-fold")).toBeDefined();
      expect(screen.getByRole("button", { name: "Worked" })).toHaveAttribute(
        "aria-expanded",
        "false",
      );
      expect(screen.getByText("Narration.")).toBeDefined();
    });

    it("never folds the last bubble while an elicitation is parked, even if all else reads settled", async () => {
      // Reload while parked on an approval: a step-wise turn's snapshot
      // names the STEP id (not the items' thread id), so the trace's
      // lifecycle reads "completed" AND the session status can read
      // settled — but the pending card proves the turn is still in
      // flight. Folding here collapsed the partial work into a
      // premature "Worked for" row.
      const items: RenderItem[] = [
        { kind: "text", itemId: "m0", text: "Checking the CLI.", final: true },
        tool(1, "Bash"),
        { kind: "text", itemId: "m1", text: "Need approval next.", final: true },
      ];
      const view = (parked: boolean) => (
        <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
          <BlockRenderer
            items={items}
            sessionStatus="idle"
            turnLifecycle="completed"
            isLastAssistant
            hasPendingElicitation={parked}
          />
        </FileViewerContext.Provider>
      );
      const { rerender } = render(view(true));
      expect(screen.queryByTestId("turn-worked-fold")).toBeNull();
      expect(screen.getByText("Checking the CLI.")).toBeDefined();

      // Card answered and the turn settles → the fold forms.
      rerender(view(false));
      await waitFor(() => expect(screen.getByTestId("turn-worked-fold")).toBeDefined());
    });

    // TRIUNE-FULL-AUDIT-dede521afc95b3
    it.skip("folds an earlier (non-last) settled bubble even while the session runs", () => {
      // Only the LAST bubble can be the live turn; prior turns fold as
      // usual while a later turn streams.
      const items: RenderItem[] = [
        { kind: "text", itemId: "m0", text: "Old narration.", final: true },
        tool(1),
        { kind: "text", itemId: "m1", text: "Old answer.", final: true },
      ];
      render(
        <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
          <BlockRenderer
            items={items}
            sessionStatus="running"
            turnLifecycle="completed"
            isLastAssistant={false}
          />
        </FileViewerContext.Provider>,
      );
      expect(screen.getByTestId("turn-worked-fold")).toBeDefined();
    });

    // TRIUNE-FULL-AUDIT-2c7a6a59ffa2af
    it.skip("folds a turn whose reasoning burst lands after the answer", () => {
      // Codex opens a reasoning section as the turn ends, so the item
      // arrives AFTER the final message. Reasoning is process, never the
      // answer — without peeling it the turn stayed expanded live while a
      // reload (where the transient item is absent) folded the same turn.
      const items: RenderItem[] = [
        { kind: "text", itemId: "m0", text: "Checking the CLI.", final: true },
        tool(1, "Bash"),
        { kind: "text", itemId: "m1", text: "Server started on 8838.", final: true },
        { kind: "reasoning", itemId: null, text: "Finishing checks.", duration: undefined },
      ];
      render(
        <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
          <BlockRenderer items={items} sessionStatus="idle" turnLifecycle="completed" />
        </FileViewerContext.Provider>,
      );
      const [, tail] = screen.getAllByRole("button", { name: "Worked" });
      // Both messages stay visible while the tool and trailing reasoning fold.
      expect(screen.getByText("Server started on 8838.")).toBeDefined();
      expect(screen.getByText("Checking the CLI.")).toBeDefined();
      expect(screen.queryByText("Finishing checks.")).toBeNull();
      fireEvent.click(tail);
      fireEvent.click(screen.getByText(/Thought/));
      expect(screen.getByText("Finishing checks.")).toBeDefined();
    });

    // TRIUNE-FULL-AUDIT-7da9858255a220
    it.skip("never folds a bubble made only of streaming artifacts", () => {
      // Codex splits an in-flight turn into fragments: a reasoning burst
      // (no item id yet) plus a `live:` narration preview. Their
      // synthetic response id never matches activeResponse, so the
      // walker labels them "completed" and this one folded mid-turn —
      // then the fold vanished when the authoritative item replaced the
      // preview. That flicker is what oscillated on screen.
      const items: RenderItem[] = [
        { kind: "reasoning", itemId: null, text: "Planning server startup", duration: 1 },
        { kind: "text", itemId: "live:msg_1", text: "I'll check the CLI shape.", final: false },
      ];
      render(
        <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
          <BlockRenderer items={items} sessionStatus="running" turnLifecycle="completed" />
        </FileViewerContext.Provider>,
      );
      expect(screen.queryByTestId("turn-worked-fold")).toBeNull();
      expect(screen.getByText("I'll check the CLI shape.")).toBeDefined();
    });

    // TRIUNE-FULL-AUDIT-ae6a9c7663e09a
    it.skip("leaves a continued fragment that ran nothing expanded", () => {
      // Streaming splits a turn into fragments (a reasoning burst, a
      // narration preview) that are `continued` by the rest of the turn.
      // Folding those produced a lone "Worked" row with nothing behind
      // it — and they flipped folded/unfolded as fragments merged away.
      const items: RenderItem[] = [
        { kind: "reasoning", itemId: "r0", text: "Thinking it over.", duration: 1 },
      ];
      render(
        <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
          <BlockRenderer items={items} sessionStatus="idle" continued />
        </FileViewerContext.Provider>,
      );
      expect(screen.queryByTestId("turn-worked-fold")).toBeNull();
    });

    // TRIUNE-FULL-AUDIT-2a6fb02043097e
    it.skip("still leaves a tool-only, uncontinued turn expanded", () => {
      const items: RenderItem[] = [tool(1, "Agent")];
      render(
        <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
          <BlockRenderer items={items} sessionStatus="idle" continued={false} />
        </FileViewerContext.Provider>,
      );
      expect(screen.queryByTestId("turn-worked-fold")).toBeNull();
      expect(screen.getByText("Called 1 tool")).toBeDefined();
    });

    // TRIUNE-FULL-AUDIT-3b706f03125e1e
    it.skip("mounts the fold OPEN when the turn settles on screen, then closes it", async () => {
      // The smooth-collapse contract: a turn that settles while the user
      // watches keeps its trace mounted for one frame so it can animate
      // into the row, instead of a tall block vanishing instantly.
      const items: RenderItem[] = [
        { kind: "text", itemId: "m0", text: "Looking around.", final: true },
        tool(1),
        { kind: "text", itemId: "m1", text: "All done.", final: true },
      ];
      const view = (lifecycle: "streaming" | "completed") => (
        <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
          <BlockRenderer items={items} sessionStatus="running" turnLifecycle={lifecycle} />
        </FileViewerContext.Provider>
      );
      const { rerender } = render(view("streaming"));
      expect(screen.queryByTestId("turn-worked-fold")).toBeNull();

      rerender(view("completed"));
      // The fold waits out the settle debounce (absorbing transient
      // settled reads), then appears — trace still on screen until it
      // mounts open and closes itself.
      expect(screen.queryByTestId("turn-worked-fold")).toBeNull();
      expect(screen.getByText("Looking around.")).toBeDefined();
      await waitFor(() => expect(screen.getByTestId("turn-worked-fold")).toBeDefined());
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Worked" })).toHaveAttribute(
          "aria-expanded",
          "false",
        ),
      );
      expect(screen.getByText("Looking around.")).toBeDefined();
      expect(screen.getByText("All done.")).toBeDefined();
    });

    // TRIUNE-FULL-AUDIT-035d8f6244a4a9
    it.skip("mounts settled history already collapsed (nothing to animate)", () => {
      const items: RenderItem[] = [
        { kind: "text", itemId: "m0", text: "Looking around.", final: true },
        tool(1),
        { kind: "text", itemId: "m1", text: "All done.", final: true },
      ];
      render(
        <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
          <BlockRenderer items={items} sessionStatus="idle" turnLifecycle="completed" />
        </FileViewerContext.Provider>,
      );
      expect(screen.getByTestId("turn-worked-fold")).toBeDefined();
      expect(screen.getByRole("button", { name: "Worked" })).toHaveAttribute(
        "aria-expanded",
        "false",
      );
      expect(screen.getByText("Looking around.")).toBeDefined();
    });

    // TRIUNE-FULL-AUDIT-decc9539b4dedd
    it.skip("does not fold an all-text turn", () => {
      const items: RenderItem[] = [
        { kind: "text", itemId: "m0", text: "Just an answer.", final: true },
      ];
      render(
        <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
          <BlockRenderer items={items} sessionStatus="idle" />
        </FileViewerContext.Provider>,
      );
      expect(screen.queryByTestId("turn-worked-fold")).toBeNull();
      expect(screen.getByText("Just an answer.")).toBeDefined();
    });
  });

  describe("math rendering", () => {
    it("normalizes explicit TeX delimiters outside code", () => {
      expect(normalizeExplicitMathDelimiters(String.raw`中文 \(\sqrt{x}\) 文本`)).toBe(
        String.raw`中文 $$\sqrt{x}$$ 文本`,
      );
      expect(normalizeExplicitMathDelimiters(String.raw`\[\sqrt{x}\]`)).toBe(
        String.raw`$$\sqrt{x}$$`,
      );
      expect(normalizeExplicitMathDelimiters(String.raw`\`\(\sqrt{x}\)\``)).toBe(
        String.raw`\`\(\sqrt{x}\)\``,
      );
      expect(
        normalizeExplicitMathDelimiters(["```", String.raw`\(\sqrt{x}\)`, "```"].join("\n")),
      ).toBe(["```", String.raw`\(\sqrt{x}\)`, "```"].join("\n"));
    });

    it("leaves LaTeX line breaks inside existing display math untouched", () => {
      // `\\[1em]` is a spaced line break, not an explicit display-math opener;
      // converting its `\[` to `$$` would corrupt the already-`$$`-delimited block.
      const aligned = String.raw`$$\begin{aligned} a &= b \\[1em] c &= d \end{aligned}$$`;
      expect(normalizeExplicitMathDelimiters(aligned)).toBe(aligned);
    });

    it("does not convert delimiters already inside a dollar-math span", () => {
      const span = String.raw`$$\[x\]$$`;
      expect(normalizeExplicitMathDelimiters(span)).toBe(span);
    });

    it("skips normalization inside multi-backtick inline code", () => {
      const doubleTick = "``" + String.raw`\(x\)` + "``";
      expect(normalizeExplicitMathDelimiters(doubleTick)).toBe(doubleTick);
    });

    it("leaves prose dollar amounts verbatim", () => {
      expect(normalizeExplicitMathDelimiters("it costs $5 or $10")).toBe("it costs $5 or $10");
      // Delimiters after the currency text still normalize — the lone `$` didn't
      // flip the math-span toggle.
      expect(normalizeExplicitMathDelimiters(String.raw`$5 then \(x\)`)).toBe(
        String.raw`$5 then $$x$$`,
      );
    });

    it("does not double-escape an already-escaped dollar", () => {
      expect(normalizeExplicitMathDelimiters(String.raw`\$5`)).toBe(String.raw`\$5`);
    });

    it("detects indented code fences per CommonMark", () => {
      const indentedFence = ["   ```", String.raw`\(\sqrt{x}\)`, "   ```"].join("\n");
      expect(normalizeExplicitMathDelimiters(indentedFence)).toBe(indentedFence);
    });

    it("keeps a mismatched fence marker inside a code block as literal text", () => {
      // A `~~~` line inside a ``` block does not close it (CommonMark requires
      // the same fence char), so delimiters there must stay verbatim.
      const block = ["```", "~~~", String.raw`\(\sqrt{x}\)`, "```"].join("\n");
      expect(normalizeExplicitMathDelimiters(block)).toBe(block);
    });

    it("loads required Streamdown and KaTeX styles at the app entrypoint", () => {
      // KaTeX's DOM is mostly positioned spans. Without its stylesheet, radicals
      // and fractions can leave only the root bar/outer shell visible while the
      // radicand appears missing. Keep this as a source-level guard because
      // jsdom cannot catch visual CSS layout failures. Resolve relative to this
      // file (not process.cwd()) so the test is independent of the runner's dir.
      const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
      const entrypoints = ["main.tsx", "embed.tsx"].map((file) =>
        readFileSync(path.join(srcDir, file), "utf8"),
      );
      const indexCss = readFileSync(path.join(srcDir, "index.css"), "utf8");

      for (const source of entrypoints) {
        expect(source).toContain('import "katex/dist/katex.min.css"');
        expect(source).toContain('import "streamdown/styles.css"');
      }
      expect(indexCss).toContain('@source "../node_modules/streamdown/dist/*.js"');
    });

    // TRIUNE-FULL-AUDIT-26d3ab890c1ef0
    it.skip("renders prose dollars as literal text, not math", async () => {
      // `$/PR` and `$/session` are the shape that broke: a `$` before a slash is
      // neither currency-with-a-digit nor a SCREAMING_CASE variable, so the old
      // escaping heuristics missed them and single-dollar math paired them up,
      // rendering the words between as letter-by-letter math soup.
      const prose = "Costs $/PR versus $/session, a 60% saving on $LLM_API_KEY calls.";
      const { container } = renderMarkdownText(prose);

      await waitFor(() => expect(container.textContent).toContain("60%"));
      expect(container.querySelector(".katex")).toBeNull();
      expect(container.textContent).toContain(prose);
    });

    // TRIUNE-FULL-AUDIT-32998bf6dd43f9
    it.skip("renders an explicit inline TeX span inline, not as a display block", async () => {
      // `\(…\)` normalizes to `$$…$$`, which is a display block only when it
      // opens its own line; mid-paragraph it must stay inline math.
      const { container } = renderMarkdownText(
        String.raw`the value \(\color{red}{\underline{\textbf{example}}}\) costs $5 and uses $PATH`,
      );

      await waitFor(() => expect(container.querySelector(".katex")).not.toBeNull());
      expect(container.querySelector(".katex-display")).toBeNull();
      expect(container.textContent).toContain("the value");
      expect(container.querySelector(".katex")?.textContent).toContain("example");
      expect(container.textContent).toContain("costs $5 and uses $PATH");
    });

    // TRIUNE-FULL-AUDIT-f05569c0ad13ef
    it.skip("renders radicals, fractions, and superscripts without dropping the radicand", async () => {
      const { container } = renderMarkdownText(
        String.raw`$$x = \frac{-b \pm \sqrt{b^2 - 4ac}}{2a}$$`,
      );

      await waitFor(() => expect(container.querySelector(".katex")).not.toBeNull());
      const katex = container.querySelector(".katex") as HTMLElement;

      expect(katex.querySelector(".mfrac")).not.toBeNull();
      expect(katex.querySelector(".sqrt")).not.toBeNull();
      expect(katex.querySelector(".vlist")).not.toBeNull();
      expect(katex.textContent).toContain("b");
      expect(katex.textContent).toContain("2");
      expect(katex.textContent).toContain("4");
      expect(katex.textContent).toContain("a");
      expect(katex.textContent).toContain("c");
    });

    // TRIUNE-FULL-AUDIT-b0f8e04e539338
    it.skip("renders multi-term square roots used by distance formulas", async () => {
      const { container } = renderMarkdownText(
        String.raw`$$d = \sqrt{(x_2 - x_1)^2 + (y_2 - y_1)^2}$$`,
      );

      await waitFor(() => expect(container.querySelector(".katex")).not.toBeNull());
      const katex = container.querySelector(".katex") as HTMLElement;

      expect(katex.querySelector(".sqrt")).not.toBeNull();
      expect(katex.textContent).toContain("x");
      expect(katex.textContent).toContain("y");
      expect(katex.textContent).toContain("1");
      expect(katex.textContent).toContain("2");
    });

    // TRIUNE-FULL-AUDIT-771698977409bb
    it.skip("keeps invalid math visible instead of swallowing the message", async () => {
      const { container } = renderMarkdownText(String.raw`$$\sqrt{$$`);

      await waitFor(() => {
        expect(container.textContent).toContain("\\sqrt");
      });
      expect(container.textContent).not.toBe("");
    });

    // TRIUNE-FULL-AUDIT-b8951bc95cca47
    it.skip("recovers from an incomplete streamed radical to the final KaTeX output", async () => {
      const streamingItem = (text: string): RenderItem[] => [
        { kind: "text", itemId: null, text, final: false },
      ];
      const renderStreamingMath = (text: string) => (
        <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
          <BlockRenderer items={streamingItem(text)} sessionStatus="running" />
        </FileViewerContext.Provider>
      );

      const { container, rerender } = render(renderStreamingMath(String.raw`$$\sqrt{`));
      await waitFor(() => expect(container.textContent).toContain("\\sqrt"));

      rerender(renderStreamingMath(String.raw`$$\sqrt{x + 1}$$`));

      await waitFor(() => expect(container.querySelector(".katex")).not.toBeNull());
      const katex = container.querySelector(".katex") as HTMLElement;
      expect(katex.querySelector(".sqrt")).not.toBeNull();
      expect(katex.textContent).toContain("x");
      expect(katex.textContent).toContain("1");
    });
  });

  // Proves the markdown throttle is actually wired into the render path (not
  // just unit-tested in isolation): a regression that drops `useThrottledValue`
  // from `FilePathAwareMessageResponse` would let the live bubble re-parse on
  // every commit, turning the "not yet CHARLIE" assertion red.
  describe("streaming markdown throttle", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    // A streaming text item (itemId null → stable `text:<index>` key, so the
    // same throttle instance persists across re-renders as the text grows).
    const streamingText = (text: string): RenderItem[] => [
      { kind: "text", itemId: null, text, final: false },
    ];
    const renderStreaming = (text: string) => (
      <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
        <BlockRenderer items={streamingText(text)} sessionStatus="running" />
      </FileViewerContext.Provider>
    );

    // TRIUNE-FULL-AUDIT-e0ae58d0c667ab
    it.skip("defers re-parse of a within-window change, then converges to the latest", () => {
      const { rerender, container } = render(renderStreaming("ALPHA"));
      expect(container.textContent).toContain("ALPHA");

      // First change after mount emits immediately (snappy first-token paint).
      act(() => {
        rerender(renderStreaming("ALPHA BRAVO"));
      });
      expect(container.textContent).toContain("BRAVO");

      // A further change within the throttle window must NOT re-parse yet —
      // this is the assertion that fails if the throttle is removed (the bubble
      // would re-parse on the commit and show CHARLIE immediately).
      act(() => {
        rerender(renderStreaming("ALPHA BRAVO CHARLIE"));
        vi.advanceTimersByTime(20);
      });
      expect(container.textContent).toContain("BRAVO");
      expect(container.textContent).not.toContain("CHARLIE");

      // Past the window → the trailing flush re-parses with the latest text.
      act(() => {
        vi.advanceTimersByTime(100);
      });
      expect(container.textContent).toContain("CHARLIE");
    });
  });

  // A text block carrying a ~50KB unbroken base64 data URL (an
  // image block accidentally serialized into the text stream) froze the tab —
  // the full markdown pipeline parsed it and the browser tried to lay out one
  // unbreakable ~50K-char line. The renderer now routes a pathological block to
  // a plain, break-anywhere fallback that bypasses markdown.
  describe("pathological text guard", () => {
    const renderText = (text: string) =>
      render(
        <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
          <BlockRenderer
            items={[{ kind: "text", itemId: "t1", text, final: true }]}
            sessionStatus="idle"
          />
        </FileViewerContext.Provider>,
      );

    it("renders a giant unbroken token via the break-anywhere fallback", () => {
      // A long base64-ish token with no whitespace — exactly the freezing
      // blob shape. It must land in the plain fallback (a `break-all` element), not
      // the markdown pipeline, so the layout engine has break opportunities.
      const blob = `data:image/png;base64,${"A".repeat(10_000)}`;
      const { container } = renderText(blob);

      const el = container.querySelector(".break-all");
      expect(el).not.toBeNull();
      // The text is shown in full (under the 200K display cap) — no elision.
      expect(el!.textContent).toContain(blob);
      expect(el!.textContent).not.toContain("more characters not shown");
    });

    it("elides a payload past the plaintext display cap", () => {
      // 250K is chosen to sit above the 200K MAX_PLAINTEXT_DISPLAY_LENGTH cap so
      // it exercises the elision path: the DOM node must not grow without bound,
      // so the tail past 200K is dropped and an elision marker appended.
      const blob = "x".repeat(250_000);
      const { container } = renderText(blob);

      const el = container.querySelector(".break-all");
      expect(el).not.toBeNull();
      expect(el!.textContent).toContain("more characters not shown");
      // Painted text is 200K shown + a short marker — strictly less than the
      // full 250K input. A regression that dropped the cap would render all 250K.
      expect(el!.textContent!.length).toBeLessThan(250_000);
    });

    it("leaves normal prose on the markdown path (no fallback)", async () => {
      // A short, whitespace-broken string is NOT pathological — it must still
      // flow through markdown. The `**bold**` proves it: Streamdown renders the
      // emphasis as a `data-streamdown="strong"` span, which the plain break-all
      // fallback never would. So this fails both if the fallback wrongly fires
      // AND if the guard somehow routed normal prose to plaintext.
      const { container } = renderText("This is a **perfectly** normal message.");

      expect(container.querySelector(".break-all")).toBeNull();
      // Wait for Streamdown to parse the markdown, then confirm the emphasis
      // became its strong span (proving the markdown path actually ran).
      const strong = await screen.findByText("perfectly", {
        selector: '[data-streamdown="strong"]',
      });
      expect(strong).not.toBeNull();
    });
  });

  // TRIUNE-FULL-AUDIT-167bd7b1859805
  it.skip("renders fenced code blocks inside a <pre> wrapper", async () => {
    // Regression: the file-path-aware override used to live in Streamdown's
    // `code` slot, which fires for both inline AND fenced blocks. The block
    // fallback returned a bare <code>, stripping the <pre> wrapper and
    // collapsing whitespace. The override now lives in the `inlineCode`
    // slot so fenced blocks keep Streamdown's default rendering.
    const items: RenderItem[] = [
      {
        kind: "text",
        itemId: "t1",
        text: "Here is some code:\n\n```python\ndef foo():\n    return 1\n```\n",
        final: true,
      },
    ];
    render(
      <FileViewerContext.Provider value={FILE_VIEWER_NOOP}>
        <BlockRenderer items={items} sessionStatus="idle" />
      </FileViewerContext.Provider>,
    );
    // Wait for Streamdown to finish parsing the (streamed) markdown.
    const pre = await screen.findByText(/def foo/, { selector: "pre, pre *" });
    expect(pre.closest("pre")).not.toBeNull();
  });
});

// ── Inline file-path linkification ───────────────────────────────────────────
// Captured paths belong to their source message, independently of the selected
// workspace and its changed-files list.

const EXISTING_PATH = "projects/dais-2026-outlines/foo.md";

interface TestFileViewerContext {
  openFile: (path: string) => void;
  openGithubTab: () => void;
  isChangedPath: (path: string) => boolean;
  conversationId: string | undefined;
  workspaceRoot: string | null;
  workspaceHome: string | null;
}

function TestProviders({
  children,
  queryClient,
  fileViewerContext,
}: {
  children: ReactNode;
  queryClient: QueryClient;
  fileViewerContext: TestFileViewerContext;
}) {
  return (
    <QueryClientProvider client={queryClient}>
      <FileViewerContext.Provider value={fileViewerContext}>
        <TooltipProvider>{children}</TooltipProvider>
      </FileViewerContext.Provider>
    </QueryClientProvider>
  );
}

function renderMessage(
  message: string | RenderItem[],
  ctx: {
    openFile: (path: string) => void;
    isChangedPath: (path: string) => boolean;
    conversationId: string | undefined;
    workspaceRoot?: string | null;
    workspaceHome?: string | null;
  },
  itemId: string | null = "original-item",
  sourceSessionId = "conv_1",
  previewContext: ComponentProps<typeof AttachmentPreviewContext.Provider>["value"] = {},
) {
  const fullCtx: TestFileViewerContext = {
    openGithubTab: () => {},
    workspaceRoot: null,
    workspaceHome: null,
    ...ctx,
  };
  const items: RenderItem[] =
    typeof message === "string" ? [{ kind: "text", itemId, text: message, final: true }] : message;
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(
    <TestProviders queryClient={qc} fileViewerContext={fullCtx}>
      <ConversationScopeContext.Provider value={sourceSessionId}>
        <AttachmentPreviewContext.Provider value={previewContext}>
          <BlockRenderer
            items={items}
            sessionStatus="idle"
            turnLifecycle="completed"
            foldNarration
          />
        </AttachmentPreviewContext.Provider>
      </ConversationScopeContext.Provider>
    </TestProviders>,
  );
  return qc;
}

describe("BlockRenderer inline file-path linkification", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  function mockReference(citedPath: string, kind = "file", sessionId = "conv_1") {
    const contentUrl = `/v1/sessions/${sessionId}/attachments/references/original-item?${new URLSearchParams({ path: citedPath })}`;
    const metadataUrl = contentUrl.replace("?", "/metadata?");
    fetchMock.mockImplementation(async (url: string) => {
      if (url === metadataUrl)
        return new Response(
          JSON.stringify({
            kind,
            path: citedPath,
            workspace: {
              id: "original-workspace",
              host_id: "original-host",
              target_kind: "host",
              root: "/original/workspace",
              capabilities: ["files"],
            },
          }),
          { headers: { "Content-Type": "application/json" } },
        );
      if (url === contentUrl)
        return new Response("Captured file contents", {
          headers: { "Content-Type": "text/plain" },
        });
      throw new Error(`Unexpected reference request: ${url}`);
    });
    return { contentUrl, metadataUrl };
  }

  it("opens a captured reference in its original conversation and message instead of the selected FileViewer", async () => {
    const { metadataUrl } = mockReference("/original/workspace/notes.txt", "file", "original-chat");
    const openFile = vi.fn();
    const openAttachment = vi.fn();
    renderMessage(
      "Read [the notes](/original/workspace/notes.txt).",
      {
        openFile,
        isChangedPath: () => true,
        conversationId: "selected-chat",
        workspaceRoot: "/selected/workspace",
        workspaceHome: "/home/agent",
      },
      "original-item",
      "original-chat",
      { openAttachment },
    );
    const chip = await screen.findByRole("button", { name: "the notes" });
    expect(chip).toHaveTextContent(/^the notes$/);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      metadataUrl,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    fireEvent.click(chip);
    expect(openAttachment).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        sessionId: "original-chat",
        itemId: "original-item",
        reference: "/original/workspace/notes.txt",
      }),
      { placement: "default" },
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(openFile).not.toHaveBeenCalled();
  });

  it("preserves a structured Markdown attachment beside a chip for the same upload", async () => {
    const file = { file_id: "notes", filename: "workflow-notes.md" };
    const openAttachment = vi.fn();
    fetchMock.mockImplementation(
      async () => new Response(JSON.stringify({ name: file.filename, metadata: { bytes: 143 } })),
    );
    const items: RenderItem[] = [
      {
        kind: "text",
        itemId: "receipt",
        phase: "commentary",
        text: "",
        attachments: [file],
        final: true,
      },
      {
        kind: "text",
        itemId: "answer",
        phase: "final_answer",
        text: "[the notes](attachment:notes)",
        attachments: [file],
        final: true,
      },
    ];
    renderMessage(
      items,
      { openFile: vi.fn(), isChangedPath: () => false, conversationId: "other-chat" },
      null,
      "chat",
      { openAttachment },
    );
    expect(await screen.findByRole("button", { name: "the notes" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: file.filename }));
    expect(screen.getAllByRole("button", { name: "Download workflow-notes.md" })).toHaveLength(1);
    expect(openAttachment).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "chat", itemId: "answer", attachment: file }),
      { placement: "default" },
    );
  });

  it.each([
    ["card", '```triune-file\n{"file_id":"asset","name":"report.pdf"}\n```', "report.pdf"],
    ["chip", "[the report](attachment:asset)", "the report"],
  ])("keeps the explicit %s in the answer and the upload in Worked", async (_, text, label) => {
    const openAttachment = vi.fn();
    fetchMock.mockImplementation(
      async () => new Response(JSON.stringify({ name: "report.pdf", metadata: { bytes: 42 } })),
    );
    const turn = { response_id: "turn", status: "completed" };
    const blocks = itemsToBlocks([
      {
        ...turn,
        type: "function_call",
        id: "call",
        name: "upload_file",
        call_id: "upload",
        arguments: JSON.stringify({ path: "/workspace/report.pdf" }),
      },
      {
        ...turn,
        type: "function_call_output",
        id: "result",
        call_id: "upload",
        output: JSON.stringify({ file_id: "asset", filename: "report.pdf" }),
      },
      {
        ...turn,
        type: "message",
        id: "answer",
        role: "assistant",
        phase: "final_answer",
        content: [{ type: "output_text", text }],
      },
    ]);
    const [bubble] = buildBubbles(blocks, null);
    if (bubble.kind !== "assistant") throw new Error("Missing assistant answer");
    expect(bubble.items).toMatchObject([
      { kind: "tool" },
      { kind: "text", phase: "commentary", attachments: [{ file_id: "asset" }] },
      { kind: "text", phase: "final_answer" },
    ]);
    renderMessage(
      bubble.items,
      { openFile: vi.fn(), isChangedPath: () => false, conversationId: "other-chat" },
      null,
      "chat",
      { openAttachment },
    );
    fireEvent.click(await screen.findByRole("button", { name: label }));
    expect(openAttachment).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "chat", itemId: "answer" }),
      { placement: "default" },
    );
    fireEvent.click(screen.getByText(/Worked/));
    expect(screen.getByTestId("turn-worked-fold")).toHaveTextContent(/attach/i);
    expect(screen.getAllByTestId("chat-attachment")).toHaveLength(1);
  });

  it.each([
    [EXISTING_PATH, "foo.md", false],
    ["src/app/main.ts", "main.ts", true],
    ["~/ws/foo.md", "foo.md", false],
    ["/home/u/ws/src/app.ts", "app.ts", false],
    ["/etc/hosts", "hosts", false],
  ] as const)(
    "resolves %s at its source (%s, selected workspace changed=%s)",
    async (citedPath, filename, changed) => {
      const { metadataUrl } = mockReference(citedPath);
      const openFile = vi.fn();
      const openAttachment = vi.fn();
      renderMessage(
        `See \`${citedPath}\`.`,
        {
          openFile,
          isChangedPath: () => changed,
          conversationId: "different-chat",
          workspaceRoot: "/different/workspace",
          workspaceHome: "/different/home",
        },
        "original-item",
        "conv_1",
        { openAttachment },
      );
      const chip = await screen.findByRole("button", { name: filename });
      expect(chip).toHaveTextContent(filename);
      expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
        metadataUrl,
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      fireEvent.click(chip);
      expect(openAttachment).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          sessionId: "conv_1",
          itemId: "original-item",
          reference: citedPath,
          filename,
        }),
        { placement: "default" },
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(openFile).not.toHaveBeenCalled();
    },
  );

  it.each(["missing", "directory"])(
    "keeps a %s captured reference as code despite a selected-workspace change",
    async (kind) => {
      const citedPath = "projects/ghost/missing.md";
      const { metadataUrl } = mockReference(citedPath, kind);
      const openFile = vi.fn();
      const qc = renderMessage(`See \`${citedPath}\`.`, {
        openFile,
        isChangedPath: () => true,
        conversationId: "different-chat",
      });
      await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
      await waitFor(() => expect(qc.isFetching()).toBe(0));
      expect(screen.getByText(citedPath).tagName).toBe("CODE");
      expect(screen.queryByRole("button", { name: "missing.md" })).toBeNull();
      expect(fetchMock).toHaveBeenCalledWith(
        metadataUrl,
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      expect(openFile).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["git status", "original-item"],
    ["src/app/main.ts", null],
  ])("keeps unresolvable code %s inert without a current-workspace lookup", (text, itemId) => {
    const openFile = vi.fn();
    renderMessage(
      `Run \`${text}\` to check.`,
      {
        openFile,
        isChangedPath: () => true,
        conversationId: "different-chat",
      },
      itemId,
    );
    expect(screen.getByText(text).tagName).toBe("CODE");
    expect(screen.queryByRole("button")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(openFile).not.toHaveBeenCalled();
  });
});

describe("authoritative message phase folding", () => {
  it("replays a running parent across a native child wait, resumed reasoning and final output", () => {
    const response = { responseId: "parent", state: "streaming" as const, error: null };
    const ctx = {
      responseId: "parent",
      itemId: null,
      agent: null,
      depth: 0,
      timestamp: 0,
      turn: 0,
    };
    const blocks: AnyBlock[] = itemsToBlocks([
      {
        type: "message",
        id: "comment",
        response_id: "parent",
        status: "completed",
        role: "assistant",
        phase: "commentary",
        content: [{ type: "output_text", text: "Progress" }],
      },
      {
        type: "function_call",
        id: "call",
        response_id: "parent",
        status: "completed",
        call_id: "wait",
        name: "wait_agent",
        arguments: JSON.stringify({ targets: ["child"] }),
      },
    ]);
    function view() {
      const bubbles = buildBubbles(blocks, response, undefined, [], true);
      const activity = parentTranscriptActivity(bubbles, response, "running", undefined);
      return (
        <MemoryRouter>
          {withoutAgentWaitCards(bubbles).map(
            (bubble) =>
              bubble.kind === "assistant" && (
                <BlockRenderer
                  key={bubble.stableId}
                  items={bubble.items}
                  sessionStatus="running"
                  turnLifecycle={bubble.lifecycle}
                  foldNarration
                />
              ),
          )}
          {!activity?.ready && (
            <WorkingIndicator activityLabel={activity?.label} waiting={activity?.waiting} />
          )}
        </MemoryRouter>
      );
    }
    const mounted = render(view());
    expect(screen.getByTestId("working-indicator")).toHaveTextContent("Waiting for a child agent");
    expect(screen.queryByRole("button", { name: /wait_agent/i })).toBeNull();
    expect(screen.queryByText("Thinking...")).toBeNull();
    blocks.push(
      ...itemsToBlocks([
        {
          type: "function_call_output",
          id: "result",
          response_id: "parent",
          status: "completed",
          call_id: "wait",
          output: "",
        },
      ]),
    );
    mounted.rerender(view());
    expect(screen.getByTestId("working-indicator")).toHaveTextContent("Working…");
    blocks.push(
      { type: "reasoning_start", ctx },
      { type: "reasoning_chunk", ctx, text: "Further analysis" },
    );
    mounted.rerender(view());
    expect(screen.getByText("Thinking...")).toBeVisible();
    blocks.push({
      type: "text_done",
      ctx: { ...ctx, itemId: "final" },
      phase: "final_answer",
      fullText: "Final report",
      hasCodeBlocks: false,
    });
    mounted.rerender(view());
    expect(screen.getByText("Final report")).toBeVisible();
    expect(screen.queryByTestId("working-indicator")).toBeNull();
    expect(screen.queryByText("Thinking...")).toBeNull();
  });

  it.each([true, false])(
    "keeps a previous final table visible during a new turn (explicit phase=%s)",
    async (explicit) => {
      const ctx = {
        agent: null,
        depth: 0,
        turn: 0,
        timestamp: 0,
        responseId: "first",
        itemId: "table",
      };
      const blocks: AnyBlock[] = [
        {
          type: "text_done",
          ctx: { ...ctx, itemId: "note" },
          phase: "commentary",
          fullText: "Checking figures",
          hasCodeBlocks: false,
        },
        {
          type: "text_done",
          ctx,
          fullText: "| Item | Count |\n| --- | --- |\n| Apples | 17 |",
          hasCodeBlocks: false,
          ...(explicit && { phase: "final_answer" as const }),
        },
        { type: "response_end", ctx, status: "completed", response: null },
      ];
      const view = (responseId: string, status: "running" | "waiting" | "idle") =>
        buildBubbles(blocks, {
          responseId,
          state: status === "idle" ? "completed" : "streaming",
          error: null,
        }).map(
          (bubble) =>
            bubble.kind === "assistant" && (
              <BlockRenderer
                key={bubble.stableId}
                items={bubble.items}
                sessionStatus={status}
                turnLifecycle={bubble.lifecycle}
                foldNarration
                isLastAssistant
              />
            ),
        );
      const rendered = render(<>{view("first", "waiting")}</>);
      expect(await screen.findByRole("cell", { name: "Apples" })).toBeVisible();
      expect(screen.queryByText("Checking figures")).toBeNull();
      blocks.push({
        type: "native_tool",
        toolType: "subagent_activity",
        label: "Child returned",
        ctx: { ...ctx, itemId: "returned" },
        data: {
          id: "returned",
          type: "resource_event",
          resource_type: "session",
          resource_id: "child",
          event_type: "session.subagent.returned",
          resource: { dispatch_id: "dispatch", status: "completed", agent_name: "Scout" },
        },
      });
      rendered.rerender(<>{view("first", "running")}</>);
      expect(screen.getByRole("table")).toBeVisible();
      blocks.push({
        type: "text_done",
        ctx: { ...ctx, itemId: "second-progress", responseId: "second" },
        phase: "commentary",
        fullText: "Checking the next batch",
        hasCodeBlocks: false,
      });
      rendered.rerender(<>{view("second", "running")}</>);
      expect(screen.getByRole("table")).toBeVisible();
      rendered.rerender(<>{view("second", "idle")}</>);
      await waitFor(() => expect(screen.queryByText("Checking the next batch")).toBeNull());
      expect(screen.getByRole("cell", { name: "Apples" })).toBeVisible();
    },
  );

  // TRIUNE-FULL-AUDIT-f296bfc5427923
  it.skip("folds completed commentary previews and preserves every final answer with narration enabled", () => {
    const items: RenderItem[] = [
      {
        kind: "text",
        itemId: "progress",
        text: "Progress preview",
        final: true,
        phase: "commentary",
      },
      {
        kind: "text",
        itemId: "final-one",
        text: "Final preview one",
        final: true,
        phase: "final_answer",
      },
      {
        kind: "text",
        itemId: "final-two",
        text: "Final preview two",
        final: true,
        phase: "final_answer",
      },
    ];
    render(
      <BlockRenderer items={items} sessionStatus="idle" turnLifecycle="completed" foldNarration />,
    );
    expect(screen.queryByText("Progress preview")).toBeNull();
    expect(screen.getByText("Final preview one")).toBeVisible();
    expect(screen.getByText("Final preview two")).toBeVisible();
    fireEvent.click(screen.getByText("Worked"));
    expect(screen.getByText("Progress preview")).toBeVisible();
  });

  // TRIUNE-FULL-AUDIT-8383f3ec8487b9
  it.skip("folds a commentary-only fragment separated from its final by an interjection after completion", async () => {
    const blocks = itemsToBlocks([
      {
        type: "message",
        id: "progress",
        role: "assistant",
        response_id: "turn",
        status: "completed",
        phase: "commentary",
        content: [{ type: "output_text", text: "Progress preview" }],
      },
      {
        type: "message",
        id: "interjection",
        role: "user",
        user_authored: true,
        response_id: "turn",
        status: "completed",
        content: [{ type: "input_text", text: "Keep going" }],
      },
      {
        type: "message",
        id: "final",
        role: "assistant",
        response_id: "turn",
        status: "completed",
        phase: "final_answer",
        content: [{ type: "output_text", text: "Final preview" }],
      },
    ]);
    const renderTurn = (streaming: boolean) =>
      buildBubbles(
        blocks,
        streaming ? { responseId: "turn", state: "streaming", error: null } : null,
      ).map((bubble) =>
        bubble.kind === "assistant" ? (
          <BlockRenderer
            key={bubble.stableId}
            items={bubble.items}
            foldNarration
            turnLifecycle={bubble.lifecycle}
            sessionStatus={streaming ? "running" : "idle"}
            continued={bubble.continued}
          />
        ) : null,
      );
    const view = render(<>{renderTurn(true)}</>);
    expect(screen.getByText("Progress preview")).toBeVisible();
    expect(screen.queryByText("Worked")).toBeNull();
    view.rerender(<>{renderTurn(false)}</>);
    await waitFor(() => expect(screen.queryByText("Progress preview")).toBeNull());
    expect(screen.getByText("Final preview")).toBeVisible();
    fireEvent.click(screen.getByText("Worked"));
    expect(screen.getByText("Progress preview")).toBeVisible();
    view.rerender(<>{renderTurn(false)}</>);
    expect(screen.getByText("Progress preview")).toBeVisible();
  });
});

// TRIUNE-FULL-AUDIT-692ccd73250022
it.skip("restores manual Worked choices after remount without reapplying a retained search reveal", () => {
  const items: RenderItem[] = [
    { kind: "text", itemId: "manual-work", text: "Earlier narration", final: true },
    { kind: "text", itemId: "manual-answer", text: "Final answer", final: true },
  ];
  const reveals = [1, 2, 3].map((revision) => ({
    ...activityGroupReveal,
    revealedItems: new Set(["manual-work"]),
    revealRequest: { itemId: "manual-work", revision },
  }));
  const tree = (viewId: string, request = 0) => (
    <ReaderTestScope conversationId="manual-reader" viewId={viewId}>
      <ChatSearchRevealContext.Provider value={reveals[request]!}>
        <BlockRenderer items={items} sessionStatus="idle" foldNarration />
      </ChatSearchRevealContext.Provider>
    </ReaderTestScope>
  );
  let view = render(tree("view-a"));
  expect(screen.getByTestId("turn-worked-fold")).toHaveAttribute("data-state", "open");
  fireEvent.click(screen.getByText("Worked"));
  view.unmount();
  view = render(tree("view-a"));
  expect(screen.getByTestId("turn-worked-fold")).toHaveAttribute("data-state", "closed");
  view.rerender(tree("view-a", 1));
  expect(screen.getByTestId("turn-worked-fold")).toHaveAttribute("data-state", "open");
  fireEvent.click(screen.getByText("Worked"));
  view.unmount();
  view = render(tree("view-a", 1));
  expect(screen.getByTestId("turn-worked-fold")).toHaveAttribute("data-state", "closed");
  fireEvent.click(screen.getByText("Worked"));
  view.unmount();
  view = render(tree("view-a", 1));
  expect(screen.getByTestId("turn-worked-fold")).toHaveAttribute("data-state", "open");
  fireEvent.click(screen.getByText("Worked"));
  view.unmount();
  rememberTranscriptReaderCheckpoint("manual-reader", { snapshot: { atBottom: true } }, "view-a");
  view = render(tree("brand-new-view", 1));
  expect(screen.getByTestId("turn-worked-fold")).toHaveAttribute("data-state", "closed");
  view.unmount();
  render(tree("brand-new-view", 2));
  expect(screen.getByTestId("turn-worked-fold")).toHaveAttribute("data-state", "open");
});

it("keeps grouped tool choices through regrouping and reopen using canonical call identities", () => {
  const item = (id: string): RenderItem => ({
    kind: "tool",
    itemId: id,
    execution: {
      name: `tool_${id}`,
      argsSummary: "",
      arguments: { key: id },
      callId: id,
      agentName: "agent",
      executedBy: "server",
      output: `output ${id}`,
    },
    output: `output ${id}`,
    state: "output-available",
    startedAt: null,
    duration: undefined,
  });
  const first = item("first");
  const second = item("second");
  const tree = (tools: RenderItem[]) => (
    <ReaderTestScope conversationId="tools-reader" viewId="tools-view">
      <ToolGroupSummary tools={tools} />
    </ReaderTestScope>
  );
  let view = render(tree([first, second]));
  const group = () => view.container.querySelector('[data-slot="collapsible"]')!;
  const groupTrigger = () =>
    group().querySelector<HTMLButtonElement>('[data-slot="collapsible-trigger"]')!;
  expect(group()).toHaveAttribute("data-state", "closed");
  fireEvent.click(groupTrigger());
  fireEvent.click(screen.getByText("tool_first").closest("button")!);
  expect(screen.getByText("output first")).toBeVisible();
  view.rerender(tree([first]));
  expect(group()).toHaveAttribute("data-state", "open");
  view.unmount();
  view = render(tree([first, second]));
  expect(group()).toHaveAttribute("data-state", "open");
  expect(screen.getByText("output first")).toBeVisible();
  expect(screen.queryByText("output second")).toBeNull();
  fireEvent.click(groupTrigger());
  view.unmount();
  view = render(tree([first]));
  expect(group()).toHaveAttribute("data-state", "closed");
  fireEvent.click(groupTrigger());
  expect(group()).toHaveAttribute("data-state", "open");
  // A different canonical item owns its own group and call, even if a call ID is reused.
  if (second.kind !== "tool") throw new Error("Expected a tool");
  second.execution.callId = "first";
  view.rerender(tree([second]));
  expect(group()).toHaveAttribute("data-state", "closed");
  fireEvent.click(groupTrigger());
  expect(screen.queryByText("output second")).toBeNull();
});

it.each(
  (["tool", "group", "worked"] as const).flatMap((surface) => [
    { surface, provisionalItemId: null },
    { surface, provisionalItemId: "reused-call" },
  ]),
)(
  "preserves manual $surface disclosure from $provisionalItemId through canonical promotion and remount without sharing reused calls",
  ({ surface, provisionalItemId }) => {
    const tree = (responseId: string, itemId: string | null, viewId = "promotion-view") => {
      const bubbles = buildBubbles(
        [
          {
            type: "tool_group",
            ctx: { agent: null, depth: 0, turn: 0, timestamp: 1, responseId, itemId },
            executions: [
              {
                name: "promotion_tool",
                argsSummary: "",
                arguments: {},
                callId: "reused-call",
                agentName: "agent",
                executedBy: "server",
                output: "retained output",
              },
            ],
            iteration: 0,
          },
        ],
        null,
      );
      const bubble = bubbles.find((candidate) => candidate.kind === "assistant");
      if (!bubble || bubble.kind !== "assistant") throw new Error("Expected assistant tools");
      return (
        <ReaderTestScope
          conversationId={`promotion-${surface}-${provisionalItemId ?? "null"}`}
          viewId={viewId}
        >
          {surface === "group" ? (
            <ToolGroupSummary tools={bubble.items} />
          ) : (
            <BlockRenderer
              items={bubble.items}
              sessionStatus={surface === "worked" ? "idle" : "running"}
            />
          )}
        </ReaderTestScope>
      );
    };
    let view = render(tree("response-a", provisionalItemId));
    const disclosure = () => view.container.querySelector('[data-slot="collapsible"]')!;
    const trigger = () =>
      disclosure().querySelector<HTMLButtonElement>('[data-slot="collapsible-trigger"]')!;
    expect(disclosure()).toHaveAttribute("data-state", "closed");
    fireEvent.click(trigger());
    expect(disclosure()).toHaveAttribute("data-state", "open");
    view.rerender(tree("response-a", "canonical-a"));
    expect(disclosure()).toHaveAttribute("data-state", "open");
    view.unmount();
    view = render(tree("response-a", "canonical-a"));
    expect(disclosure()).toHaveAttribute("data-state", "open");
    view.rerender(tree("response-b", "canonical-b"));
    expect(disclosure()).toHaveAttribute("data-state", "closed");
    view.unmount();
    view = render(tree("response-b", "canonical-b"));
    expect(disclosure()).toHaveAttribute("data-state", "closed");
    view.unmount();
    view = render(tree("response-a", "canonical-a", "independent-view"));
    expect(disclosure()).toHaveAttribute("data-state", "closed");
    view.unmount();
    view = render(tree("response-a", "canonical-a"));
    expect(disclosure()).toHaveAttribute("data-state", "open");
  },
);
