// Modified for Triune.
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { appendDraftText, registerQuoteDestination } from "@/lib/quoteDraftDestinations";
import { Profiler } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ConversationScopeContext } from "@/components/chat/conversationScope";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bubble } from "@/lib/renderItems";
import { handleSessionEvent, useChatStore, type ChatState } from "@/store/chatStore";
import { conversationRegistry } from "@/store/conversationRegistry";
import { ForkDialogContextProvider } from "@/shell/ForkDialogContext";
import {
  BubbleView,
  bubbleKey,
  buildPendingBubbles,
  containsMermaidDiagram,
  useTranscriptBubbles,
  useConfirmedCaptureBubbles,
  WorkingIndicator,
} from "./chatBubbleParts";
import { MemoryRouter } from "react-router-dom";
import type { MessageCommunication } from "@/lib/messageCommunication";
import { itemsToBlocks } from "@/lib/itemsToBlocks";
import { buildBubbles } from "@/lib/renderItems";
import type { ConversationItem, ErrorItem, MessageItem } from "@/lib/conversationItems";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { ElicitationBlock } from "@/lib/blocks";

const fetchMock = vi.fn();
const initialStoreState = useChatStore.getState();
const continuation = "Please continue from where you left off.";

it("confirms runner capture candidates once per visible chat and refreshes only on new evidence", async () => {
  const answer = (turnId: string, revision: string): Extract<Bubble, { kind: "assistant" }> => ({
    kind: "assistant",
    responseId: `response-${turnId}`,
    stableId: turnId,
    lifecycle: "completed",
    error: null,
    items: [],
    captureCandidate: { turnId, revision },
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const first = answer("human-first", "call-1");
  const noDiff = answer("human-no-diff", "call-2");
  const omitted = answer("human-omitted", "call-3");
  const native: Bubble = {
    ...answer("native", ""),
    captureCandidate: undefined,
    capturedTurnId: "native",
  };
  const initial = [first, noDiff, omitted];
  const linked = (bubbles: Bubble[]) =>
    bubbles.flatMap((bubble) =>
      bubble.kind === "assistant" && bubble.capturedTurnId ? [bubble.capturedTurnId] : [],
    );
  fetchMock.mockResolvedValueOnce(
    jsonResponse({
      source: "agent",
      turns: [
        { id: "human-first", has_changes: true },
        { id: "human-no-diff", has_changes: false },
        { id: "unrelated", has_changes: true, initiating_message: { item_id: "human-omitted" } },
      ],
    }),
  );
  const { result, rerender } = renderHook(
    ({ bubbles, visible }) => ({
      first: useConfirmedCaptureBubbles("capture-chat", bubbles, visible),
      second: useConfirmedCaptureBubbles("capture-chat", bubbles, visible),
    }),
    { wrapper, initialProps: { bubbles: initial, visible: false } },
  );
  expect(fetchMock).not.toHaveBeenCalled();
  expect(linked(result.current.first)).toEqual([]);
  rerender({ bubbles: initial, visible: true });
  await waitFor(() => expect(linked(result.current.first)).toEqual(["human-first"]));
  expect(linked(result.current.second)).toEqual(["human-first"]);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[0]?.[0]).toContain(
    "/v1/sessions/capture-chat/resources/environments/default/changes?",
  );
  rerender({ bubbles: [...initial], visible: true });
  expect(fetchMock).toHaveBeenCalledTimes(1);

  fetchMock.mockResolvedValueOnce(
    jsonResponse({
      source: "agent",
      turns: [
        { id: "human-first", has_changes: true },
        { id: "human-no-diff", has_changes: true },
      ],
    }),
  );
  rerender({
    bubbles: [first, answer("human-no-diff", "call-2-plus-late"), omitted],
    visible: true,
  });
  await waitFor(() =>
    expect(linked(result.current.first)).toEqual(["human-first", "human-no-diff"]),
  );
  expect(fetchMock).toHaveBeenCalledTimes(2);
  const receipts = Array.from({ length: 65 }, (_, i) => ({
    ...native,
    capturedTurnId: `native-${i}`,
  }));
  fetchMock.mockImplementation(async (input: string) => {
    const url = new URL(input, "http://local");
    const ids: string[] = JSON.parse(url.searchParams.get("capture_turn_ids")!);
    return jsonResponse({
      source: "agent",
      available_turn_ids: ids.filter((id) => id === "native-0" || id === "native-64"),
    });
  });
  rerender({ bubbles: [...receipts, receipts[1]], visible: true });
  expect(linked(result.current.first)).toEqual([]);
  await waitFor(() => expect(linked(result.current.first)).toEqual(["native-0", "native-64"]));
  expect(linked(result.current.second)).toEqual(["native-0", "native-64"]);
  rerender({ bubbles: receipts, visible: true });
  expect(fetchMock).toHaveBeenCalledTimes(4);
  expect(
    fetchMock.mock.calls
      .slice(2)
      .map(
        ([input]) =>
          JSON.parse(new URL(input, "http://local").searchParams.get("capture_turn_ids")!).length,
      ),
  ).toEqual([64, 1]);
});

it("moves a quiet historical notice to its peer receipt when the older page is visible", () => {
  const conversationId = "legacy-child";
  const receiptId = "a".repeat(32);
  const legacy: ErrorItem = {
    id: "legacy-error",
    type: "error",
    code: "startup_input_failed",
    source: "execution",
    message: "The peer input was rejected before submission.",
    position: 2,
    response_id: `startup_${receiptId}`,
    status: "failed",
    data: { peer_delivery_issue: receiptId },
  };
  const answer: MessageItem = {
    id: "saved-answer",
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text: "The original answer completed." }],
    position: 1,
    response_id: "original-turn",
    status: "completed",
  };
  const receipt: MessageItem = {
    id: receiptId,
    type: "message",
    role: "user",
    content: [{ type: "input_text", text: "The peer follow-up" }],
    position: 0,
    response_id: "pending_input",
    status: "failed",
    communication: {
      kind: "peer",
      message_id: receiptId,
      source_conversation_id: "peer-sender",
      destination_conversation_id: conversationId,
      delivery_state: "unknown",
    },
  };

  function Window({ items }: { items: ConversationItem[] }) {
    const bubbles = useTranscriptBubbles({
      conversationId,
      blocks: itemsToBlocks(items),
      pendingUserMessages: [],
      startupReceipts: [],
      activeResponse: null,
      interruptedResponseIds: [],
      sessionStatus: "failed",
      subagentRoutingOverride: null,
    });
    return bubbles.map((bubble) => <BubbleView key={bubbleKey(bubble)} bubble={bubble} />);
  }
  const view = (items: ConversationItem[]) => (
    <MemoryRouter>
      <TooltipProvider>
        <Window items={items} />
      </TooltipProvider>
    </MemoryRouter>
  );
  const genuine = { ...legacy, id: "real-error", position: 3, data: undefined };
  const current = render(view([answer, legacy, genuine]));
  const notice = screen.getByTestId("peer-delivery-notice");
  expect(notice.querySelector("[data-level='info']")).toHaveTextContent("Delivery failed");
  expect(
    screen.getByText("The original answer completed.").compareDocumentPosition(notice) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(screen.getAllByTestId("error-pill").map((pill) => pill.dataset.level)).toEqual([
    "info",
    "error",
  ]);
  current.rerender(view([receipt, answer, legacy, genuine]));
  expect(screen.queryByTestId("peer-delivery-notice")).toBeNull();
  expect(screen.getAllByText("Delivery failed")).toHaveLength(1);
  expect(screen.getByTestId("peer-message")).toHaveTextContent("Delivery failed");
  expect(screen.getByText("The original answer completed.")).toBeVisible();
  expect(screen.getByTestId("error-pill")).toHaveAttribute("data-level", "error");
});

it("shows only the confirmed rate-limit label for the active turn", () => {
  const conversationId = "conv_rate_limit";
  useChatStore.setState({ conversationId });
  const replyId = "codex_active";
  const label = "Rate limited. Retrying ...";
  const event = {
    type: "session_turn_retry" as const,
    conversationId,
    reason: "rate_limit" as const,
    responseId: replyId,
  };
  handleSessionEvent({
    type: "session_status",
    conversationId,
    responseId: replyId,
    status: "running",
  });
  const view = render(<WorkingIndicator />);
  try {
    act(() => handleSessionEvent({ ...event, responseId: "codex_stale" }));
    expect(screen.queryByText(label)).toBeNull();
    act(() => handleSessionEvent(event));
    expect(screen.getByTestId("working-indicator").textContent?.trim()).toBe(label);
    expect(screen.getByRole("status").textContent?.trim()).toBe(label);
    expect(useChatStore.getState().activeResponse?.state).toBe("streaming");
    act(() => handleSessionEvent({ ...event, reason: null }));
    expect(screen.queryByText(label)).toBeNull();
    act(() => {
      handleSessionEvent(event);
      handleSessionEvent({ type: "session_interrupted", requestedAt: 0, responseId: replyId });
      handleSessionEvent(event);
    });
    expect(screen.queryByText(label)).toBeNull();
  } finally {
    view.unmount();
    useChatStore.setState(initialStoreState);
  }
});

it.each([false, true])("renders one exact interruption marker in scoped pane: %s", (scoped) => {
  const childId = "interrupt-child";
  const client = new QueryClient();
  const partial = {
    type: "message" as const,
    id: "partial",
    role: "assistant" as const,
    response_id: "interrupted-turn",
    status: "completed" as const,
    interrupted: true,
    content: [{ type: "output_text" as const, text: "Partial work" }],
  };
  const marker = {
    type: "message" as const,
    id: "marker",
    role: "user" as const,
    response_id: "interrupted-turn",
    status: "completed" as const,
    is_meta: true,
    content: [{ type: "input_text" as const, text: "[System: interrupted]" }],
  };
  const view = (human: boolean, responseId = "interrupted-turn") => {
    const blocks = itemsToBlocks([
      partial,
      {
        ...marker,
        is_meta: !human,
        user_authored: human,
        response_id: responseId,
        ...(!human
          ? {
              communication: {
                kind: "system" as const,
                message_id: "marker",
                destination_conversation_id: scoped ? childId : "conv_retry",
                delivery_state: "confirmed" as const,
              },
            }
          : {}),
      },
    ]);
    if (scoped) conversationRegistry.acquire(childId).setState({ blocks, sessionStatus: "idle" });
    else useChatStore.setState({ blocks, sessionStatus: "idle" });
    return (
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <ConversationScopeContext.Provider value={scoped ? childId : null}>
            {buildBubbles(blocks, null).map((bubble) => (
              <BubbleView key={bubbleKey(bubble)} bubble={bubble} />
            ))}
          </ConversationScopeContext.Provider>
        </MemoryRouter>
      </QueryClientProvider>
    );
  };
  try {
    const rendered = render(view(false));
    expect(screen.getAllByTestId("system-message")).toHaveLength(1);
    expect(screen.queryByTestId("assistant-interrupted-indicator")).not.toBeInTheDocument();
    rendered.rerender(view(true));
    expect(screen.getByTestId("assistant-interrupted-indicator")).toBeInTheDocument();
    expect(screen.getAllByTestId("system-message")).toHaveLength(1);
    rendered.rerender(view(false, "different-turn"));
    expect(screen.getByTestId("assistant-interrupted-indicator")).toBeInTheDocument();
    expect(screen.getAllByTestId("system-message")).toHaveLength(2);
  } finally {
    cleanup();
    conversationRegistry.clear();
    client.clear();
  }
});

describe("question batch composition", () => {
  // TRIUNE-FULL-AUDIT-4ac4ad8afecdd5
  it.skip.each(["pending", "responded"] as const)(
    "keeps a %s shared card free of the outer message footer",
    (status) => {
      const block: ElicitationBlock = {
        type: "elicitation",
        ctx: {
          agent: null,
          depth: 0,
          turn: 0,
          timestamp: 0,
          responseId: "question-turn",
          itemId: "question-item",
          createdAtS: 1_700_000_000,
        },
        elicitationId: "question-batch",
        message: "",
        phase: "codex_request_user_input",
        policyName: "codex_native_request_user_input",
        contentPreview: "",
        requestedSchema: {},
        askUserQuestion: {
          questions: [
            {
              id: "choice",
              question: "Which source?",
              options: [{ label: "Current chat" }],
              multiSelect: false,
            },
          ],
        },
        status,
        ...(status === "responded"
          ? { response: { action: "accept" as const, content: { choice: "Current chat" } } }
          : { response: null }),
      };
      const [bubble] = buildBubbles([block], null);
      if (!bubble) throw new Error("Missing question bubble");
      render(
        <MemoryRouter>
          <QueryClientProvider client={new QueryClient()}>
            <ForkDialogContextProvider value={{ canFork: true, openForkDialog: vi.fn() }}>
              <BubbleView bubble={bubble} />
            </ForkDialogContextProvider>
          </QueryClientProvider>
        </MemoryRouter>,
      );
      expect(screen.getByText(status === "pending" ? "Needs input" : "Answered")).toBeVisible();
      expect(screen.queryByTestId("fork-from-response")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Copy link" })).not.toBeInTheDocument();
      expect(screen.queryByTestId("message-timestamp")).not.toBeInTheDocument();
    },
  );
});

describe("input attribution", () => {
  function renderInput(item: MessageItem) {
    const [bubble] = buildBubbles(itemsToBlocks([item]), null);
    if (!bubble) throw new Error("Missing input bubble");
    return render(
      <MemoryRouter>
        <QueryClientProvider
          client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
        >
          <TooltipProvider>
            <ConversationScopeContext.Provider value="recipient">
              <BubbleView bubble={bubble} />
            </ConversationScopeContext.Provider>
          </TooltipProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
  }

  const input: MessageItem = {
    id: "input-id",
    response_id: "response",
    type: "message",
    status: "completed",
    role: "user",
    created_by: "account@example.com",
    content: [{ type: "input_text", text: continuation }],
  };
  const system: MessageCommunication = {
    kind: "system",
    message_id: input.id,
    destination_conversation_id: "recipient",
    source_title: "Recovery",
    delivery_state: "confirmed",
  };

  // TRIUNE-FULL-AUDIT-f6f650bcf743f9
  it.skip.each([
    "[System: timer build fired]",
    "[Request interrupted by user for tool use]",
    continuation,
    '<agent-message from="reviewer">Ready</agent-message>',
    "This session is being continued from a previous conversation that ran out of context.",
  ])("keeps an exact human quotation human: %s", (text) => {
    renderInput({ ...input, user_authored: true, content: [{ type: "input_text", text }] });
    expect(screen.getByTestId("message-bubble")).toHaveAttribute("data-role", "user");
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.queryByTestId("system-message")).not.toBeInTheDocument();
  });

  it("shows unknown input as External even with an authenticated account and system-shaped text", () => {
    const text = "[System: interrupted]";
    renderInput({ ...input, content: [{ type: "input_text", text }] });
    expect(screen.getByTestId("message-bubble")).toHaveAttribute("data-role", "external");
    expect(screen.getByText("External input")).toBeInTheDocument();
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.queryByTestId("message-author")).not.toBeInTheDocument();
    expect(screen.queryByTestId("system-message")).not.toBeInTheDocument();
  });

  it("formats typed recovery as System with source navigation and no message footer", () => {
    renderInput({
      ...input,
      user_authored: true,
      communication: { ...system, source_conversation_id: "source" },
    });
    expect(screen.getByTestId("system-message")).toHaveTextContent(/System.*Recovery/);
    fireEvent.click(screen.getByRole("button", { name: "Expand activity" }));
    expect(screen.getByText(continuation)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Recovery" })).toHaveAttribute("href", "/c/source");
    expect(screen.queryByRole("button", { name: "Copy" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Copy link" })).not.toBeInTheDocument();
    expect(screen.queryByTestId("message-author")).not.toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-b39336318795ed
  it.skip.each([undefined, "external", "system"] as const)(
    "preserves files, images and mentions for %s input",
    (kind) => {
      fetchMock.mockResolvedValue(
        jsonResponse({ name: "notes.txt", metadata: { bytes: 12, content_type: "text/plain" } }),
      );
      renderInput({
        ...input,
        ...(kind ? { communication: { ...system, kind } } : {}),
        content: [
          { type: "input_text", text: `${continuation}\n[Attached: src/main.ts]` },
          { type: "input_file", file_id: "file", filename: "notes.txt" },
          {
            type: "input_image",
            image_url: "data:image/png;base64,aGVsbG8=",
            filename: "shot.png",
          },
        ],
      });
      expect(screen.getByTestId("message-bubble")).toHaveAttribute(
        "data-role",
        kind === "system" ? "system" : "external",
      );
      if (kind === "system")
        fireEvent.click(screen.getByRole("button", { name: "Expand activity" }));
      expect(screen.getByText(continuation)).toBeInTheDocument();
      expect(screen.getByTestId("chat-attachment")).toHaveTextContent("notes.txt");
      expect(screen.getByRole("img", { name: "shot.png" })).toBeInTheDocument();
      expect(screen.getByText("src/main.ts")).toHaveAttribute("title", "src/main.ts");
      if (kind === "system")
        expect(screen.queryByRole("button", { name: "Copy link" })).not.toBeInTheDocument();
      else expect(screen.getByRole("button", { name: "Copy link" })).toBeEnabled();
    },
  );

  // TRIUNE-FULL-AUDIT-8f116b4b07d7d2
  it.skip("keeps text-only System file mentions visible", () => {
    renderInput({
      ...input,
      communication: system,
      content: [{ type: "input_text", text: "[Attached: src/main.ts]" }],
    });
    fireEvent.click(screen.getByRole("button", { name: "Expand activity" }));
    expect(screen.getByText("src/main.ts")).toHaveAttribute("title", "src/main.ts");
  });
});

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function errorBubble(code = "rate_limit_exceeded"): Extract<Bubble, { kind: "assistant" }> {
  return {
    kind: "assistant",
    responseId: "resp_failed",
    stableId: "error_failed",
    lifecycle: "failed",
    error: null,
    items: [
      {
        kind: "error",
        itemId: "error_failed",
        message: "API Error: Request rejected (429): workspace input tokens per minute rate limit",
        source: "execution",
        code,
      },
    ],
  };
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  useChatStore.setState({
    conversationId: "conv_retry",
    sessionStatus: "failed",
    status: "idle",
    activeResponse: null,
    blocks: [],
    pendingUserMessages: [],
    failedSendDraft: null,
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useChatStore.setState(initialStoreState);
});

it("places explicit user attachments after the message text", async () => {
  fetchMock.mockResolvedValue(
    jsonResponse({ name: "notes.txt", metadata: { bytes: 12, content_type: "text/plain" } }),
  );
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <TooltipProvider>
        <BubbleView
          bubble={{
            kind: "user",
            userAuthored: true,
            itemId: "user_file",
            content: [
              { type: "input_file", file_id: "original-file", filename: "notes.txt" },
              { type: "input_text", text: "Review these notes." },
            ],
          }}
          isLastAssistant={false}
        />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  const text = screen.getByText("Review these notes.");
  const attachment = screen.getByTestId("chat-attachment");
  expect(text.compareDocumentPosition(attachment) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  await waitFor(() => expect(attachment).toHaveTextContent("12 B"));
  expect(attachment).toHaveTextContent("notes.txt");
  expect(attachment).not.toHaveTextContent("text/plain");
  expect(screen.getByRole("button", { name: "Download notes.txt" })).toBeEnabled();
});

it("keeps scoped assistant bubbles unchanged for unrelated text and primary updates", () => {
  const first = conversationRegistry.acquire("first");
  const second = conversationRegistry.acquire("second");
  const commits = { first: vi.fn(), second: vi.fn() };
  const bubble = errorBubble();
  try {
    render(
      <>
        {(["first", "second"] as const).map((id) => (
          <ConversationScopeContext.Provider key={id} value={id}>
            <Profiler id={id} onRender={commits[id]}>
              <BubbleView bubble={bubble} isLastAssistant />
            </Profiler>
          </ConversationScopeContext.Provider>
        ))}
      </>,
    );
    const initial = {
      first: commits.first.mock.calls.length,
      second: commits.second.mock.calls.length,
    };
    const text = {
      type: "text_done" as const,
      ctx: { agent: null, depth: 0, turn: 0, timestamp: 0, responseId: "another", itemId: "text" },
      fullText: "another bubble's text",
      hasCodeBlocks: false,
    };
    act(() => first.setState({ blocks: [text], tokensUsed: 20 }));
    act(() => second.setState({ blocks: [{ ...text, fullText: "second conversation" }] }));
    act(() => useChatStore.setState({ conversationId: "third", sessionStatus: "running" }));
    expect(commits.first).toHaveBeenCalledTimes(initial.first);
    expect(commits.second).toHaveBeenCalledTimes(initial.second);

    act(() => first.setState({ sessionStatus: "waiting" }));
    expect(commits.first.mock.calls.length).toBeGreaterThan(initial.first);
    expect(commits.second).toHaveBeenCalledTimes(initial.second);
  } finally {
    cleanup();
    conversationRegistry.clear();
  }
});

describe("Mermaid diagram width", () => {
  it("uses the full chat column for a Mermaid fence", () => {
    const items = [
      { kind: "text" as const, itemId: "diagram", text: "```mermaid\nA-->B\n```", final: true },
    ];
    expect(containsMermaidDiagram(items)).toBe(true);
    const bubble: Extract<Bubble, { kind: "assistant" }> = {
      kind: "assistant",
      responseId: "resp_diagram",
      stableId: "diagram",
      lifecycle: "completed",
      error: null,
      items,
    };
    render(
      <QueryClientProvider client={new QueryClient()}>
        <BubbleView bubble={bubble} isLastAssistant={false} />
      </QueryClientProvider>,
    );

    expect(screen.getByTestId("message-bubble")).toHaveClass("max-w-full");
    expect(screen.getByTestId("message-bubble").firstElementChild).toHaveClass("w-full");
  });

  it("ignores Mermaid mentioned outside a fence", () => {
    expect(
      containsMermaidDiagram([
        { kind: "text", itemId: "prose", text: "A Mermaid diagram would help.", final: true },
      ]),
    ).toBe(false);
  });
});

describe("AssistantBubble fork source", () => {
  const bubble: Extract<Bubble, { kind: "assistant" }> = {
    kind: "assistant",
    responseId: "resp_side_reply",
    stableId: "side_reply",
    lifecycle: "completed",
    error: null,
    items: [{ kind: "text", itemId: "side_text", text: "Side reply", final: true }],
  };

  it("captures the committed item before an interrupted preview", () => {
    const openForkDialog = vi.fn();
    const interrupted: typeof bubble = {
      ...bubble,
      lifecycle: "cancelled",
      items: [
        ...bubble.items,
        { kind: "text", itemId: "live:later", text: "partial", final: false },
      ],
    };
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ForkDialogContextProvider value={{ canFork: true, openForkDialog }}>
          <BubbleView bubble={interrupted} isLastAssistant={false} />
        </ForkDialogContextProvider>
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByTestId("fork-from-response"));
    expect(openForkDialog).toHaveBeenCalledWith(
      expect.objectContaining({ upToItemId: "side_text" }),
    );
  });

  it("disables the message fork without hiding its explanation", () => {
    const openForkDialog = vi.fn();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ForkDialogContextProvider
          value={{
            canFork: true,
            disabledReason: "Forking this sandbox session is not supported yet.",
            openForkDialog,
          }}
        >
          <BubbleView bubble={bubble} isLastAssistant={false} />
        </ForkDialogContextProvider>
      </QueryClientProvider>,
    );
    const fork = screen.getByTestId("fork-from-response");
    expect(fork).toBeDisabled();
    expect(fork.parentElement).toHaveAttribute("tabindex", "0");
    fireEvent.click(fork);
    fireEvent.keyDown(fork.parentElement!, { key: "Enter" });
    expect(openForkDialog).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "side chat",
      scope: "conv_side_child",
      expected: {
        sourceSessionId: "conv_side_child",
        upToItemId: "side_text",
      },
    },
    {
      name: "main chat",
      scope: null,
      expected: { sourceSessionId: undefined, upToItemId: "side_text" },
    },
  ])("opens from the $name session", ({ scope, expected }) => {
    const openForkDialog = vi.fn();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ForkDialogContextProvider value={{ canFork: true, openForkDialog }}>
          <ConversationScopeContext.Provider value={scope}>
            <BubbleView bubble={bubble} isLastAssistant={false} />
          </ConversationScopeContext.Provider>
        </ForkDialogContextProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByTestId("fork-from-response"));

    expect(openForkDialog).toHaveBeenCalledOnce();
    expect(openForkDialog).toHaveBeenCalledWith(expected);
  });
});

describe("message navigation highlight", () => {
  const text = "Highlight only this message content";
  const messageId = "highlight_target";
  const createdAtS = 1_700_000_000;
  const bubbles: Bubble[] = [
    {
      kind: "user",
      userAuthored: true,
      itemId: messageId,
      content: [{ type: "input_text", text }],
      createdAtS,
    },
    {
      kind: "assistant",
      responseId: messageId,
      stableId: "highlight_assistant",
      lifecycle: "completed",
      error: null,
      items: [{ kind: "text", itemId: "highlight_text", text, final: true }],
      createdAtS,
    },
  ];

  it.each(bubbles)("keeps the $kind highlight inside the content bubble", (bubble) => {
    useChatStore.setState({ flashItemId: null });
    const { container } = render(
      <QueryClientProvider client={new QueryClient()}>
        <BubbleView bubble={bubble} isLastAssistant={false} />
      </QueryClientProvider>,
    );
    const highlightSelector = ".animate-message-highlight";
    expect(container.querySelector(highlightSelector)).toBeNull();

    act(() => useChatStore.setState({ flashItemId: messageId }));

    const highlight = screen.getByText(text).closest(highlightSelector);
    expect(highlight).not.toBeNull();
    expect(container.querySelectorAll(highlightSelector)).toHaveLength(1);
    expect(screen.getByTestId("message-bubble")).not.toHaveClass("animate-message-highlight");
    expect(screen.getByTestId("message-timestamp").closest(highlightSelector)).toBeNull();
    for (const button of screen.getAllByRole("button")) {
      expect(button.closest(highlightSelector)).toBeNull();
    }

    act(() => useChatStore.setState({ flashItemId: "another_message" }));
    expect(container.querySelector(highlightSelector)).toBeNull();

    act(() => useChatStore.setState({ flashItemId: messageId }));
    expect(screen.getByText(text).closest(highlightSelector)).not.toBeNull();
    act(() => useChatStore.setState({ flashItemId: null }));
    expect(container.querySelector(highlightSelector)).toBeNull();
  });
});

describe("UserBubble literal text", () => {
  it.each(["", "[Attached: docs/a.md]\n\n", "[Attached file: docs/a.md]\r\n\r\n"])(
    "keeps indented bullets as siblings after stripping %j",
    (preamble) => {
      render(
        <BubbleView
          bubble={{
            kind: "user",
            userAuthored: true,
            itemId: "user_list",
            content: [{ type: "input_text", text: `${preamble}  - first\n  - second` }],
          }}
          isLastAssistant={false}
        />,
      );

      expect(screen.getAllByRole("list")).toHaveLength(1);
      const items = screen.getAllByRole("listitem");
      expect(items).toHaveLength(2);
      expect(items[0].parentElement).toBe(items[1].parentElement);
    },
  );

  // TRIUNE-FULL-AUDIT-cfa7cb10851e15
  it.skip.each([
    [
      "unfinished placeholder",
      "how about to reduce the output you can do like\n• ••\n" +
        "<exact line(s) that needs to be seen without edit\n" +
        "so for any matching line in the output which shows it, dont edit it or excerpt it, " +
        "if any of the line shows important info",
    ],
    ["complete placeholder", "Keep <exact lines> visible."],
    ["HTML example", '<div class="example">Keep this text</div>'],
    ["HTML comment", "Keep <!-- this comment --> visible."],
    ["multiline HTML", "<div>\n  first line\n  second line\n</div>"],
  ])("preserves %s", (_name, text) => {
    render(
      <BubbleView
        bubble={{
          kind: "user",
          userAuthored: true,
          itemId: "user_literal",
          content: [{ type: "input_text", text }],
        }}
        isLastAssistant={false}
      />,
    );

    const bubble = screen.getByTestId("message-bubble");
    for (const line of text.split("\n")) {
      expect(bubble).toHaveTextContent(line.trim());
    }
  });

  // TRIUNE-FULL-AUDIT-36a1899b413617
  it.skip("keeps Markdown formatting and inline code alongside literal tags", () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <BubbleView
          bubble={{
            kind: "user",
            userAuthored: true,
            itemId: "user_markdown",
            content: [
              {
                type: "input_text",
                text: "**Keep** <exact lines> and `<code>`\n\n- first\n- second",
              },
            ],
          }}
          isLastAssistant={false}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByText("Keep")).toHaveAttribute("data-streamdown", "strong");
    expect(screen.getByText("<code>").tagName).toBe("CODE");
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    expect(screen.getByTestId("message-bubble")).toHaveTextContent("<exact lines>");
  });
});

describe("AssistantBubble error retry", () => {
  it("submits one continuation for a rate limit without replaying the original input", async () => {
    let finishRetry: ((response: Response) => void) | undefined;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finishRetry = resolve;
        }),
    );
    const draft = { conversationId: "conv_retry", text: "My unsent draft", files: [] };
    useChatStore.setState({ failedSendDraft: draft });
    render(<BubbleView bubble={errorBubble()} isLastAssistant />);

    const retry = screen.getByRole("button", { name: "Retry" });
    fireEvent.click(retry);
    fireEvent.click(retry);

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/v1/sessions/conv_retry/events");
    expect(JSON.parse(init.body as string)).toEqual({
      type: "message",
      data: {
        role: "user",
        continuation_of: "resp_failed",
        content: [{ type: "input_text", text: continuation }],
      },
    });
    expect(useChatStore.getState().failedSendDraft).toBe(draft);

    await act(async () => {
      finishRetry?.(jsonResponse({ queued: true, pending_id: "pending_retry" }));
    });

    expect(screen.queryByTestId("error-pill")).toBeNull();
    expect(useChatStore.getState().failedSendDraft).toBe(draft);
  });

  it("continues a transient upstream failure in place instead of resuming the runner", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ queued: true, pending_id: "pending_retry" }));
    render(<BubbleView bubble={errorBubble("transient_upstream_error")} isLastAssistant />);

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/v1/sessions/conv_retry/events");
    expect(JSON.parse(init.body as string)).toEqual({
      type: "message",
      data: {
        role: "user",
        continuation_of: "resp_failed",
        content: [{ type: "input_text", text: continuation }],
      },
    });
  });

  it("continues a dropped harness stream in place instead of resuming the runner", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ queued: true, pending_id: "pending_retry" }));
    render(<BubbleView bubble={errorBubble("connection_error")} isLastAssistant />);

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/v1/sessions/conv_retry/events");
    expect(JSON.parse(init.body as string)).toEqual({
      type: "message",
      data: {
        role: "user",
        continuation_of: "resp_failed",
        content: [{ type: "input_text", text: continuation }],
      },
    });
  });

  it("coalesces retry clicks from separate rate-limit cards in the same turn", async () => {
    let finishRetry: ((response: Response) => void) | undefined;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finishRetry = resolve;
        }),
    );
    const bubble = errorBubble();
    bubble.items.push({
      kind: "error",
      itemId: "error_second",
      code: "rate_limit_exceeded",
      source: "execution",
      message: "Too many requests: request rate limit exceeded",
    });
    render(<BubbleView bubble={bubble} isLastAssistant />);

    const retryButtons = screen.getAllByRole("button", { name: "Retry" });
    expect(retryButtons).toHaveLength(2);
    fireEvent.click(retryButtons[0]!);
    fireEvent.click(retryButtons[1]!);

    expect(fetchMock).toHaveBeenCalledOnce();

    await act(async () => {
      finishRetry?.(jsonResponse({ queued: true, pending_id: "pending_retry" }));
    });

    expect(screen.queryAllByTestId("error-pill")).toHaveLength(0);
  });

  it.each([
    {
      response: () =>
        jsonResponse({ error: { code: "runner_unavailable", message: "Host is offline" } }, 503),
      message: "Host is offline",
    },
    {
      response: () => jsonResponse({ queued: false, denied: true }),
      message: "The retry was blocked by a policy",
    },
  ])("preserves the card and composer draft when retry fails: $message", async (testCase) => {
    fetchMock.mockResolvedValueOnce(testCase.response());
    const draft = { conversationId: "conv_retry", text: "Keep this draft", files: [] };
    useChatStore.setState({ failedSendDraft: draft });
    render(<BubbleView bubble={errorBubble()} isLastAssistant />);

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(`Retry failed: ${testCase.message}`),
    );
    expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
    expect(useChatStore.getState().failedSendDraft).toBe(draft);
  });

  it.each<Partial<ChatState>>([
    { sessionStatus: "launching" },
    { sessionStatus: "running" },
    { sessionStatus: "waiting" },
    { status: "streaming" },
    {
      pendingUserMessages: [
        {
          tempId: "pending_user",
          content: [{ type: "input_text", text: "A new request" }],
          createdAtS: 1,
        },
      ],
    },
  ])("does not queue a continuation while the session is busy: %o", async (state) => {
    useChatStore.setState(state);
    render(<BubbleView bubble={errorBubble()} isLastAssistant />);

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(
        "Wait for the current turn to finish before retrying",
      ),
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not continue an old failed turn after a newer assistant response", async () => {
    render(<BubbleView bubble={errorBubble()} isLastAssistant={false} />);

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(
        "Only the latest failed turn can be retried",
      ),
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not send a stale click to a newly selected session", async () => {
    render(<BubbleView bubble={errorBubble()} isLastAssistant />);
    const current = useChatStore.getState();
    vi.spyOn(useChatStore, "getState").mockReturnValue({
      ...current,
      conversationId: "conv_other",
    });

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent("The selected session has changed"),
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps infrastructure-error retry on the runner recovery path", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ queued: false, recovered: true, recovery: "native_terminal_ready" }),
    );
    render(<BubbleView bubble={errorBubble("required_terminal_exited")} />);

    fireEvent.click(screen.getByRole("button", { name: "Resume session" }));

    await waitFor(() => expect(screen.queryByTestId("error-pill")).toBeNull());
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/v1/sessions/conv_retry/events");
    expect(JSON.parse(init.body as string)).toEqual({ type: "retry_session", data: {} });
  });
});

describe("AssistantBubble error-only role", () => {
  // The reconnect journey counts [data-role="assistant"] bubbles as Claude
  // replies. An undelivered-message notice is a standalone error item with no
  // prose, so it must not carry the assistant role and inflate that count.
  it("tags an undelivered-message notice as an error bubble, not an assistant reply", () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <BubbleView
          bubble={{
            kind: "assistant",
            responseId: "resp_undelivered",
            stableId: "undelivered_notice",
            lifecycle: "failed",
            error: null,
            items: [
              {
                kind: "error",
                itemId: "undelivered_notice",
                message: "Message not delivered. Try sending it again.",
                source: "runtime",
                code: "native_prompt_not_recorded",
              },
            ],
          }}
          isLastAssistant={false}
        />
      </QueryClientProvider>,
    );

    const bubble = screen.getByTestId("message-bubble");
    expect(bubble).toHaveAttribute("data-role", "error");
    expect(bubble).toHaveTextContent("Message not delivered. Try sending it again.");
  });

  it.each<{ name: string; nonError: Extract<Bubble, { kind: "assistant" }>["items"][number] }>([
    {
      name: "a prose reply carrying a trailing error",
      nonError: { kind: "text", itemId: "reply_text", text: "the answer is 42", final: true },
    },
    {
      name: "a failed turn with reasoning but no prose",
      nonError: {
        kind: "reasoning",
        itemId: "thinking",
        text: "Weighing the options.",
        duration: 1,
      },
    },
  ])("keeps $name on the assistant role", ({ nonError }) => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <BubbleView
          bubble={{
            kind: "assistant",
            responseId: "resp_mixed_failure",
            stableId: "mixed_failure",
            lifecycle: "failed",
            error: null,
            items: [
              nonError,
              {
                kind: "error",
                itemId: "mixed_error",
                message: "API Error: Request rejected (429): rate limit",
                source: "execution",
                code: "rate_limit_exceeded",
              },
            ],
          }}
          isLastAssistant={false}
        />
      </QueryClientProvider>,
    );

    const bubble = screen.getByTestId("message-bubble");
    expect(bubble).toHaveAttribute("data-role", "assistant");
  });
});

describe("AssistantBubble sealed side-chat recovery", () => {
  // TRIUNE-FULL-AUDIT-d170b7471240b8
  it.skip("removes recovery actions when the side chat is sealed but keeps the error", () => {
    const view = render(
      <BubbleView bubble={errorBubble("required_terminal_exited")} recoveryDisabled />,
    );

    expect(screen.queryByRole("button", { name: "Resume session" })).toBeNull();
    expect(screen.getByTestId("error-pill")).toHaveTextContent("The agent's terminal exited");

    view.rerender(<BubbleView bubble={errorBubble("required_terminal_exited")} />);

    expect(screen.getByRole("button", { name: "Resume session" })).toBeInTheDocument();
  });

  it.each([null, "conv_child"])(
    "refreshes the resumed session's labels (scope=%s)",
    async (scope) => {
      const client = new QueryClient();
      const invalidate = vi.spyOn(client, "invalidateQueries");
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ error: { code: "conflict", message: "This side chat has ended." } }, 409),
      );
      render(
        <QueryClientProvider client={client}>
          <ConversationScopeContext.Provider value={scope}>
            <BubbleView bubble={errorBubble("required_terminal_exited")} />
          </ConversationScopeContext.Provider>
        </QueryClientProvider>,
      );

      fireEvent.click(screen.getByRole("button", { name: "Resume session" }));

      await waitFor(() =>
        expect(invalidate).toHaveBeenCalledWith({ queryKey: ["session", scope ?? "conv_retry"] }),
      );
      expect(fetchMock.mock.calls[0]?.[0]).toBe(`/v1/sessions/${scope ?? "conv_retry"}/events`);
      expect(screen.getByRole("status")).toHaveTextContent("This side chat has ended.");
    },
  );

  // TRIUNE-FULL-AUDIT-aec41a2171bc1a
  it.skip("preserves the error when rendered without a query provider", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ error: { code: "conflict", message: "This side chat has ended." } }, 409),
    );
    render(<BubbleView bubble={errorBubble("required_terminal_exited")} />);

    fireEvent.click(screen.getByRole("button", { name: "Resume session" }));

    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent("This side chat has ended."),
    );
  });
});

describe("UserBubble shell prompts", () => {
  it("preserves shell syntax and attachment-like text literally", () => {
    const command = "printf '%s\\n' '**hi**' '[Attached: /tmp/file]' '`pwd`'\necho done";
    const bubble: Extract<Bubble, { kind: "user" }> = {
      kind: "user",
      userAuthored: true,
      itemId: "shell-input",
      content: [{ type: "input_text", text: `!${command}` }],
      shellCommand: command,
    };
    render(<BubbleView bubble={bubble} />);

    const prompt = screen.getByTestId("message-bubble");
    expect(prompt).toHaveAttribute("data-role", "user");
    expect(prompt).toHaveAttribute("data-user-message-id", "shell-input");
    expect(prompt.querySelector("pre")?.textContent).toBe(`!${command}`);
    expect(screen.getByTestId("copy-message-link")).toBeEnabled();
  });
});

describe("UserBubble long-prompt collapse", () => {
  const COLLAPSE_THRESHOLD = 12000;
  const TAIL = "UNIQUE_TAIL";

  // Overflowing ASCII characters followed by the tail
  const LONG_TEXT = "a".repeat(COLLAPSE_THRESHOLD) + TAIL;
  const EMOJI_AT_BOUNDARY = "a".repeat(COLLAPSE_THRESHOLD - 1) + "🔥" + "b".repeat(100);
  const SHORT_TEXT = "Hello, world!";

  function userBubble(text: string): Extract<Bubble, { kind: "user" }> {
    return {
      kind: "user",
      userAuthored: true,
      itemId: "user_collapse_test",
      content: [{ type: "input_text", text }],
    };
  }

  // TRIUNE-FULL-AUDIT-cd277243731098
  it.skip("renders a short prompt fully without a collapse button", () => {
    render(<BubbleView bubble={userBubble(SHORT_TEXT)} isLastAssistant={false} />);

    expect(screen.getByTestId("message-bubble")).toHaveTextContent(SHORT_TEXT);
    expect(screen.queryByRole("button", { name: /show full prompt/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /collapse prompt/i })).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-b2302b13c99107
  it.skip("hides the tail when collapsed, shows it when expanded, hides it again when re-collapsed", () => {
    render(<BubbleView bubble={userBubble(LONG_TEXT)} isLastAssistant={false} />);

    const bubble = screen.getByTestId("message-bubble");

    // Initially collapsed
    expect(bubble).not.toHaveTextContent(TAIL);
    expect(screen.getByRole("button", { name: /show full prompt/i })).toBeInTheDocument();

    // After expanding
    fireEvent.click(screen.getByRole("button", { name: /show full prompt/i }));
    expect(bubble).toHaveTextContent(TAIL);

    // After collapsing again
    fireEvent.click(screen.getByRole("button", { name: /collapse prompt/i }));
    expect(bubble).not.toHaveTextContent(TAIL);
  });

  it("Copy always writes the full text to the clipboard regardless of collapse state", async () => {
    const writtenTexts: string[] = [];
    vi.stubGlobal("navigator", {
      clipboard: {
        writeText: vi.fn((text: string) => {
          writtenTexts.push(text);
          return Promise.resolve();
        }),
      },
    });

    render(<BubbleView bubble={userBubble(LONG_TEXT)} isLastAssistant={false} />);

    const copyButton = screen.getByRole("button", { name: /^copy$/i });
    fireEvent.click(copyButton);

    await waitFor(() => expect(writtenTexts).toHaveLength(1));
    expect(writtenTexts[0]).toBe(LONG_TEXT);
    expect(writtenTexts[0]).toContain(TAIL);
  });

  // TRIUNE-FULL-AUDIT-fe8cd43b1ab519
  it.skip("does not corrupt an emoji at slice boundary", () => {
    render(<BubbleView bubble={userBubble(EMOJI_AT_BOUNDARY)} isLastAssistant={false} />);

    const bubble = screen.getByTestId("message-bubble");

    expect(screen.getByRole("button", { name: /show full prompt/i })).toBeInTheDocument();

    expect(bubble).not.toHaveTextContent("🔥");
    expect(bubble).not.toHaveTextContent(""); // make sure it's not corrupted
    expect(bubble).toHaveTextContent("a".repeat(COLLAPSE_THRESHOLD - 1));
  });
});

describe("AssistantBubble copy", () => {
  const MARKDOWN = "## Findings\n\nA **bold** claim and `code`.";

  function assistantBubble(text: string): Extract<Bubble, { kind: "assistant" }> {
    return {
      kind: "assistant",
      responseId: "resp_copy",
      stableId: "copy_assistant",
      lifecycle: "completed",
      error: null,
      items: [{ kind: "text", itemId: "copy_text", text, final: true }],
      createdAtS: 1_700_000_000,
    };
  }

  it("offers rendered HTML alongside the markdown so a rich-text paste keeps formatting", async () => {
    const write = vi.fn().mockResolvedValue(undefined);
    class FakeClipboardItem {
      items: Record<string, Blob>;

      constructor(items: Record<string, Blob>) {
        this.items = items;
      }
    }

    vi.stubGlobal("ClipboardItem", FakeClipboardItem);
    vi.stubGlobal("navigator", { clipboard: { write } });

    render(
      <QueryClientProvider client={new QueryClient()}>
        <BubbleView bubble={assistantBubble(MARKDOWN)} isLastAssistant={false} />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: /^copy$/i }));

    await waitFor(() => expect(write).toHaveBeenCalledTimes(1));

    const [item] = write.mock.calls[0][0] as FakeClipboardItem[];
    expect(await item.items["text/plain"].text()).toBe(MARKDOWN);
    expect(await item.items["text/html"].text()).toBe(
      "<h2>Findings</h2>\n<p>A <strong>bold</strong> claim and <code>code</code>.</p>",
    );
  });
});

it("renders a restored pending peer with attribution instead of a human bubble", () => {
  const communication: MessageCommunication = {
    kind: "peer",
    message_id: "peer-id",
    source_conversation_id: "source",
    source_title: "Reviewer",
    destination_conversation_id: "recipient",
    delivery_state: "unknown",
    receipt: "accepted",
  };
  const [bubble] = buildPendingBubbles(
    [
      {
        tempId: "pending-peer",
        communication,
        content: [{ type: "input_text", text: "Review result" }],
      },
    ],
    "human-account",
  );
  expect(bubble).toMatchObject({ communication, pending: true });
  render(
    <MemoryRouter>
      <ConversationScopeContext.Provider value="recipient">
        <BubbleView bubble={bubble!} isLastAssistant={false} />
      </ConversationScopeContext.Provider>
    </MemoryRouter>,
  );
  expect(screen.getByText("Reviewer", { selector: "strong" })).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Reviewer" })).toHaveAttribute("href", "/c/source");
  expect(screen.queryByText(/Unconfirmed|accepted/)).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Copy link" })).not.toBeInTheDocument();
  expect(screen.queryByText("human-account")).not.toBeInTheDocument();
});

it.each([
  ["cancelled_before_sending", "Cancelled before sending"],
  ["delivery_unknown", "Stopped while sending"],
] as const)("restores %s to its scoped draft without submitting", (state, label) => {
  const text = "  retain this exactly  \n";
  const content = [{ type: "input_text" as const, text }];
  const bubble: Bubble = {
    kind: "user",
    itemId: "stable",
    userAuthored: true,
    content,
    startupReceipt: {
      state,
      reason: "interrupt",
      item_id: "stable",
      position: 8,
      created_at: 1,
      cancelled_at: 2,
      content,
    },
  };
  const insert = vi.fn();
  const unregister = registerQuoteDestination("receipt-child", insert);
  const send = vi.spyOn(useChatStore.getState(), "send");
  try {
    render(
      <MemoryRouter>
        <QueryClientProvider client={new QueryClient()}>
          <TooltipProvider>
            <ConversationScopeContext.Provider value="receipt-child">
              <BubbleView bubble={bubble} />
            </ConversationScopeContext.Provider>
          </TooltipProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    expect(screen.getByText(label)).toBeVisible();
    expect(screen.getByTestId("message-bubble")).toHaveAttribute("data-input-receipt", state);
    fireEvent.click(screen.getByRole("button", { name: "Restore text to draft" }));
    expect(insert).toHaveBeenCalledWith(text, false);
    expect(appendDraftText("", text, false)).toBe(text);
    expect(appendDraftText("existing", text, false)).toBe("existing\n\n" + text);
    expect(send).not.toHaveBeenCalled();
  } finally {
    unregister();
    send.mockRestore();
  }
});
