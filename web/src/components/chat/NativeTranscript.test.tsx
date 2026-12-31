// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { useMemo, useState } from "react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useChatStore, type ChatState, type TranscriptHistoryWindow } from "@/store/chatStore";
import { dispatchNativeAction, startNativeWorkspace } from "@/lib/nativeWorkspace";
import type { Bubble } from "@/lib/renderItems";
import { ContextReferenceNavigationContext } from "@/lib/contextReferenceNavigation";
import * as references from "@/lib/contextReferences";
import { nativeTranscriptRows } from "./NativeTranscriptRows";
import { SelectionPopup } from "./SelectionPopup";
import { useNativeTranscript } from "./useNativeTranscript";
import { Transcript } from "./Transcript";

const user: Extract<Bubble, { kind: "user" }> = {
  kind: "user",
  itemId: "input",
  userAuthored: true,
  content: [{ type: "input_text", text: "Please check" }],
};
const answer: Extract<Bubble, { kind: "assistant" }> = {
  kind: "assistant",
  responseId: "response",
  stableId: "response",
  lifecycle: "completed",
  error: null,
  items: [
    { kind: "text", itemId: "intro", text: "First", final: true },
    {
      kind: "tool",
      itemId: "run",
      execution: {
        name: "sys_os_read",
        arguments: { path: "private argument" },
        argsSummary: "private input",
        output: "private output",
        callId: "call",
        agentName: "agent",
        executedBy: "server",
      },
      output: "private output",
      state: "output-available",
      duration: 1,
      startedAt: null,
    },
    { kind: "text", itemId: "exact", text: "👋 **Reply** in `code`", final: true },
  ],
};
const options = {
  conversationId: "chat",
  selection: ["reply"],
  canFork: true,
  foldNarration: false,
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("projects only visible ordered data, keeping item anchors distinct from response boundaries", () => {
  const { rows, bindings } = nativeTranscriptRows([user, answer], options);
  expect(rows.map((row) => row.text)).toEqual([
    "Please check",
    "First",
    "Read 1 file",
    "👋 Reply in code",
  ]);
  expect(JSON.stringify(rows)).not.toContain("private");
  const last = rows[3];
  expect(last.spans).toEqual([
    { start: 3, length: 5, style: "bold" },
    { start: 12, length: 4, style: "code" },
  ]);
  expect(bindings.get(last.id)).toMatchObject({
    boundaryId: "response",
    itemId: "exact",
    forkId: "exact",
  });
  expect(last.actions).toEqual(["reply", "copy", "fork", "link"]);
  const hidden = nativeTranscriptRows([answer], {
    ...options,
    hidden: new Set([JSON.stringify(["chat", "response"])]),
  });
  expect(hidden.rows.map((row) => row.text)).toEqual(["Answer hidden"]);
});

it("retains stored rows across history regrouping, including two calls in one item", () => {
  const tool = answer.items[1];
  if (tool.kind !== "tool") throw new Error("Missing tool fixture");
  const earlier = { ...tool, execution: { ...tool.execution, callId: "earlier-call" } };
  const before = nativeTranscriptRows([answer], options);
  const after = nativeTranscriptRows(
    [{ ...answer, stableId: "earlier", items: [earlier, ...answer.items] }],
    options,
  );
  expect(after.rows.slice(1).map((row) => row.id)).toEqual(before.rows.map((row) => row.id));
  expect(after.bindings.get(before.rows[2].id)?.key).toBe("assistant:earlier");
});

it("keeps a stable live row and user promotion, excluding uncommitted quote and fork actions", () => {
  const live = (text: string) =>
    nativeTranscriptRows(
      [
        { ...user, itemId: "pending", pending: true },
        {
          ...answer,
          lifecycle: "streaming",
          items: [{ kind: "text", itemId: null, text, final: false }],
        },
      ],
      options,
    ).rows;
  const before = live("Hi");
  const after = live("Hi there");
  expect(before.map((row) => row.id)).toEqual(after.map((row) => row.id));
  expect(after[1].text).toBe("Hi there");
  expect(after[1].actions).not.toContain("fork");
  for (const row of after) expect(row.actions).not.toContain("reply");
  expect(nativeTranscriptRows([{ ...user, stableKey: "pending" }], options).rows[0].id).toBe(
    before[0].id,
  );
});

it("keeps list text, attachments and rich-message recovery without forwarding file or link payloads", () => {
  const { rows } = nativeTranscriptRows(
    [
      {
        ...answer,
        items: [
          {
            kind: "text",
            itemId: "list",
            final: true,
            text: "1. Open\n2. [Read](https://example.test/private)",
          },
          {
            kind: "text",
            itemId: "file",
            final: true,
            text: "",
            attachments: [{ filename: "notes.md", file_data: "private" }],
          },
          {
            kind: "text",
            itemId: "artifact",
            final: true,
            text: "```triune-artifact\nprivate\n```",
          },
        ],
      },
    ],
    options,
  );
  expect(rows[0].text).toBe("1. Open\n2. Read");
  expect(rows.map((row) => row.detail)).toEqual(["Open links", "notes.md", "View triune-artifact"]);
  expect(JSON.stringify(rows)).not.toContain("private");
});

async function bridge() {
  let receive!: (message: unknown) => Promise<boolean>;
  let epoch = "";
  let token = "";
  let state: { rows: ReturnType<typeof nativeTranscriptRows>["rows"]; older?: string } | null =
    null;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 390, 610),
  );
  vi.stubGlobal("triuneNative", {
    kind: "ios",
    workspaceVersion: 1,
    onWorkspaceCommand(listener: typeof receive) {
      receive = listener;
      return () => {};
    },
    postWorkspace(json: string) {
      const packet = JSON.parse(json);
      if (packet.kind === "ready") epoch = packet.epoch;
      if (packet.surface !== "transcript") return;
      if (packet.kind === "offer") {
        token = packet.token;
        state = packet.state;
      }
      if (packet.kind === "remove") state = null;
    },
  });
  const stop = startNativeWorkspace();
  const previous = useChatStore.getState();
  useChatStore.setState({
    conversationId: "chat",
    blocks: [],
    hasMoreHistory: true,
    oldestItemId: "cursor",
    loadingMoreHistory: false,
  });
  onTestFinished(() => {
    stop?.();
    useChatStore.setState(previous);
  });
  await receive({ kind: "ready", epoch, v: 1 });
  return {
    snapshot: () => state,
    accept: async () => {
      await waitFor(() => expect(state).not.toBeNull());
      await act(async () => {
        await receive({
          kind: "accept",
          epoch,
          v: 1,
          token,
          surface: "transcript",
          accepted: true,
        });
      });
    },
  };
}

async function mount(historyWindow?: TranscriptHistoryWindow) {
  const host = await bridge();
  const pageWindow = vi.fn(async () => true);
  const reply = vi.fn(),
    latest = vi.fn(),
    reveal = vi.fn(),
    remember = vi.fn();
  function Pane({ readOnly = false, focused = true }: { readOnly?: boolean; focused?: boolean }) {
    const navigation = useMemo(() => ({ openConversation: vi.fn(), createSubchat: vi.fn() }), []);
    const [pane, setPane] = useState<HTMLDivElement | null>(null);
    const ref = useMemo(() => ({ current: pane }), [pane]);
    const surface = useNativeTranscript({
      enabled: focused,
      scope: "view",
      conversationId: "chat",
      pane,
      readOnly,
      bubbles: [user, answer],
      awaiting: [],
      hasOlder: true,
      loading: false,
      pageWindow,
      historyWindow,
      latest,
      reveal,
      remember,
    });
    return (
      <ContextReferenceNavigationContext.Provider value={navigation}>
        <div ref={setPane} />
        <div ref={surface.setAnchor} />
        {surface.resume && (
          <button type="button" onClick={surface.resume}>
            Resume
          </button>
        )}
        {!readOnly && <SelectionPopup containerRef={ref} onReply={reply} />}
      </ContextReferenceNavigationContext.Provider>
    );
  }
  const view = render(<Pane />);
  await host.accept();
  await waitFor(() => expect(host.snapshot()?.rows.at(-1)?.actions).toContain("reply"));
  const id = host.snapshot()?.rows.at(-1)?.id;
  return {
    ...host,
    pageWindow,
    reply,
    latest,
    reveal,
    remember,
    id,
    update: (readOnly: boolean, focused = true) =>
      view.rerender(<Pane readOnly={readOnly} focused={focused} />),
  };
}

it("revalidates the selected range and denies stale, read-only and background commands", async () => {
  const host = await mount();
  const action = { type: "reply", id: host.id, index: 3, value: "Reply" };
  expect(await dispatchNativeAction("transcript", { ...action, index: 1 })).toBe(false);
  expect(await dispatchNativeAction("transcript", { ...action, value: "other" })).toBe(false);
  expect(await dispatchNativeAction("transcript", action)).toBe(true);
  expect(host.reply).toHaveBeenCalledExactlyOnceWith("Reply", {
    conversationId: "chat",
    itemId: "exact",
  });
  host.update(true);
  expect(await dispatchNativeAction("transcript", action)).toBe(false);
  host.update(false, false);
  expect(await dispatchNativeAction("transcript", { type: "web", id: host.id })).toBe(false);
});

it("captures a subchat only at the response boundary through the destination menu", async () => {
  const capture = vi.spyOn(references, "captureReference").mockReturnValue(new Promise(() => {}));
  const host = await mount();
  await act(async () => {
    expect(
      await dispatchNativeAction("transcript", {
        type: "ask",
        id: host.id,
        index: 3,
        value: "Reply",
      }),
    ).toBe(true);
  });
  expect(capture).toHaveBeenCalledExactlyOnceWith("chat", null, "quote", {
    boundary_id: "response",
    message_ids: ["response"],
    quote: "Reply",
  });
  expect(host.reply).not.toHaveBeenCalled();
});

it("opens Send to without creating a subchat and suspends the native surface", async () => {
  const search = vi
    .spyOn(references, "searchReferenceChats")
    .mockReturnValue(new Promise(() => {}));
  const host = await mount();
  await act(async () => {
    expect(
      await dispatchNativeAction("transcript", {
        type: "sendTo",
        id: host.id,
        index: 3,
        value: "Reply",
      }),
    ).toBe(true);
  });
  expect(search).toHaveBeenCalledTimes(1);
  expect(screen.getByLabelText("Send to")).toBeVisible();
  expect(await dispatchNativeAction("transcript", { type: "latest" })).toBe(false);
});

it("keeps a failed native Ask reachable and restores selection on cancellation", async () => {
  const capture = vi.spyOn(references, "captureReference").mockRejectedValue(new Error("Offline"));
  const host = await mount();
  const selection = { id: host.id, index: 3, value: "Reply" };
  await act(async () => {
    expect(await dispatchNativeAction("transcript", { ...selection, type: "ask" })).toBe(true);
  });
  const retry = await screen.findByRole("button", { name: "Retry capture" });
  expect(capture).toHaveBeenCalledOnce();
  expect(await dispatchNativeAction("transcript", { type: "latest" })).toBe(false);
  fireEvent.click(retry);
  await waitFor(() => expect(capture).toHaveBeenCalledTimes(2));
  expect(capture.mock.calls[1]).toEqual(capture.mock.calls[0]);
  fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(host.snapshot()?.rows.at(-1)?.actions).toContain("reply"));
  await act(async () => {
    expect(await dispatchNativeAction("transcript", { ...selection, type: "reply" })).toBe(true);
  });
  expect(host.reply).toHaveBeenCalledOnce();
  expect(capture).toHaveBeenCalledTimes(2);
});

it("serializes paging by live cursor, saves the reader, and aborts in-flight work on jump", async () => {
  const host = await mount();
  const load = vi.fn<ChatState["loadMoreHistory"]>(
    (_, request) =>
      new Promise<void>((resolve) => {
        request?.signal?.addEventListener("abort", () => resolve());
      }),
  );
  act(() => useChatStore.setState({ loadMoreHistory: load }));
  expect(
    await dispatchNativeAction("transcript", { type: "position", id: host.id, index: -28 }),
  ).toBe(true);
  expect(host.remember).toHaveBeenCalledWith(
    expect.objectContaining({
      anchorKey: "assistant:response",
      anchorItemId: "exact",
      anchorOffset: -28,
    }),
  );
  expect(await dispatchNativeAction("transcript", { type: "older", id: "wrong" })).toBe(false);
  const pending = dispatchNativeAction("transcript", { type: "older", id: "cursor" });
  expect(await dispatchNativeAction("transcript", { type: "older", id: "cursor" })).toBe(false);
  expect(load).toHaveBeenCalledTimes(1);
  expect(await dispatchNativeAction("transcript", { type: "latest" })).toBe(true);
  expect(await pending).toBe(false);
  expect(host.latest).toHaveBeenCalledTimes(1);
});

it("routes both edges of a restored history window to its owner instead of the live cursor", async () => {
  const ctx = { agent: null, depth: 0, turn: 1, timestamp: 1, responseId: "response" };
  const host = await mount({
    anchorId: "intro",
    hasOlder: true,
    hasNewer: true,
    loading: null,
    blocks: ["intro", "exact"].map((itemId) => ({
      type: "text_done",
      ctx: { ...ctx, itemId },
      fullText: itemId,
      hasCodeBlocks: false,
    })),
  });
  expect(await dispatchNativeAction("transcript", { type: "older", id: "cursor" })).toBe(false);
  expect(await dispatchNativeAction("transcript", { type: "older", id: "intro" })).toBe(true);
  expect(await dispatchNativeAction("transcript", { type: "newer", id: "exact" })).toBe(true);
  expect(host.pageWindow.mock.calls).toEqual([
    ["older", expect.any(Number), expect.any(AbortSignal)],
    ["newer", expect.any(Number), expect.any(AbortSignal)],
  ]);
});

it("reveals the requested message and offers a working return from web detail", async () => {
  const host = await mount();
  await act(async () => {
    expect(await dispatchNativeAction("transcript", { type: "web", id: host.id })).toBe(true);
  });
  expect(host.reveal).toHaveBeenCalledWith("assistant:response", "exact");
  expect(host.snapshot()).toBeNull();
  fireEvent.click(screen.getByText("Resume"));
  await host.accept();
});

it("only hides the mounted web transcript on acceptance and restores it during approval review", async () => {
  const host = await bridge();
  const client = new QueryClient();
  const ctx = {
    agent: null,
    depth: 0,
    turn: 1,
    timestamp: 1,
    responseId: "response",
    itemId: "exact",
  };
  const blocks = [
    { type: "text_done" as const, ctx, fullText: "Real reply", hasCodeBlocks: false },
  ];
  useChatStore.setState({ blocks, hasMoreHistory: false });
  function Chat() {
    const [el, setEl] = useState<HTMLDivElement | null>(null);
    return (
      <Transcript
        setConversationEl={setEl}
        containerEl={el}
        scroller={null}
        setScroller={() => {}}
        hasMoreHistory={false}
        loadingMoreHistory={false}
        isMobileViewport
        showsWorking={false}
        agentsError={null}
        sandboxLaunching={false}
      />
    );
  }
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <Chat />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  const pane = view.container.querySelector("[data-focused-transcript]");
  expect(pane).not.toHaveAttribute("inert");
  await host.accept();
  expect(pane).toHaveAttribute("inert");
  act(() =>
    useChatStore.setState({
      blocks: [
        ...blocks,
        {
          type: "elicitation",
          ctx: { ...ctx, itemId: "request" },
          elicitationId: "request",
          phase: "tool",
          policyName: "approval",
          message: "Review",
          contentPreview: "",
          requestedSchema: {},
          status: "pending",
          response: null,
        },
      ],
    }),
  );
  expect(pane).not.toHaveAttribute("inert");
  expect(host.snapshot()).toBeNull();
  client.clear();
});
