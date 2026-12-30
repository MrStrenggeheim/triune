// Modified for Triune; inherited notices remain applicable.
import {
  clearSessionDrafts,
  getSessionDraft,
  initializeSessionDraftPersistence,
  setSessionDraft,
  waitForSessionDraftSave,
} from "@/lib/sessionDrafts";
import { IDBFactory } from "fake-indexeddb";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createPortal } from "react-dom";
import { StrictMode, useState } from "react";
import { MemoryRouter } from "react-router-dom";
import { insertQuoteDraft } from "@/lib/quoteDraftDestinations";
import { SidebarDataProvider } from "@/hooks/useSidebarData";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { ComposerMicButtonProps } from "@/components/ComposerMicButton";
import { toast } from "@/lib/notifications";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { writeAlwaysSteer } from "@/lib/alwaysSteerPreferences";
import * as filesApi from "@/lib/filesApi";
import * as identity from "@/lib/identity";
import { readQueuedMessages } from "@/lib/queuedMessagePersistence";
import { CapabilitiesProvider } from "@/lib/CapabilitiesContext";
import * as capabilities from "@/lib/capabilities";
import { serializeReplyDraft, type StoredReplyDraft } from "@/lib/replyDraft";
import { ATTACHMENT_SIZE_LIMITS_MB } from "@/lib/attachments";
import * as sessionsApi from "@/lib/sessionsApi";
import type * as ChatStoreModule from "@/store/chatStore";
import type { ConversationBranch } from "@/lib/conversationBranches";
import { initChatStore, useChatStore, type ChatState } from "@/store/chatStore";
import { conversationRegistry } from "@/store/conversationRegistry";
import { itemsToBlocks } from "@/lib/itemsToBlocks";
import { ComposerFocusContext } from "@/workbench/WorkbenchContext";
import { useSessionComposerFocus } from "@/workbench/useSessionComposerFocus";
import { SideChatPane } from "./SideChatPane";

vi.mock("@/store/chatStore", async (importOriginal) => ({
  ...(await importOriginal<typeof ChatStoreModule>()),
  ensureConversationStreamed: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/components/composer/ComposerAddMenu", () => ({ ComposerAddMenu: () => null }));
const mic = vi.hoisted(() => ({ current: null as ComposerMicButtonProps | null }));
vi.mock("@/components/ComposerMicButton", () => ({
  ComposerMicButton: (props: ComposerMicButtonProps) => {
    mic.current = props;
    return null;
  },
}));
const sessionLabels = vi.hoisted(() => ({ current: {} as Record<string, string> }));
const sessionBranch = vi.hoisted(() => ({ current: null as ConversationBranch | null }));
// A conversation id whose snapshot the mock should report as still loading.
const loadingSession = vi.hoisted(() => ({ id: null as string | null }));
vi.mock("@/hooks/useSession", () => ({
  useSession: (id?: string | null) => ({
    session:
      id == null
        ? null
        : {
            id,
            harness: conversationRegistry.peek(id)?.getState().sessionHarness,
            labels: sessionLabels.current,
            branch: sessionBranch.current,
          },
    isLoading: id != null && id === loadingSession.id,
    error: null,
  }),
}));
vi.mock("@/hooks/useWorkingLabelTick", () => ({ useWorkingLabelTick: () => 0 }));
const skillsFixture = vi.hoisted(() => ({
  current: {
    skills: [] as { name: string; description: string }[],
    skillsStatus: null as string | null,
  },
  lastOptions: null as { target: unknown; enabled?: boolean; starting?: boolean } | null,
}));
vi.mock("@/hooks/useSkills", () => ({
  useSkills: (options: { target: unknown; enabled?: boolean; starting?: boolean }) => {
    skillsFixture.lastOptions = options;
    return { ...skillsFixture.current, refetch: vi.fn() };
  },
}));

const initialStoreState = useChatStore.getState();
const send = vi.fn<ChatState["send"]>();
const sendSlashCommand = vi.fn<ChatState["sendSlashCommand"]>();
const childId = "conv_side_child";
const queryClient = new QueryClient();
const renderPane = (ui: ReactNode) =>
  render(ui, {
    wrapper: ({ children }) => (
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <SidebarDataProvider identityReady={false}>{children}</SidebarDataProvider>
        </QueryClientProvider>
      </MemoryRouter>
    ),
  });

beforeEach(() => {
  clearSessionDrafts();
  sessionStorage.clear();
  sessionLabels.current = {};
  sessionBranch.current = null;
  loadingSession.id = null;
  conversationRegistry.clear();
  send.mockReset().mockImplementation(async (_text, _agentId, _files, options) => {
    options?.onAdmitted?.();
  });
  sendSlashCommand.mockReset().mockResolvedValue(undefined);
  skillsFixture.current = { skills: [], skillsStatus: null };
  skillsFixture.lastOptions = null;
  vi.spyOn(sessionsApi, "interrupt").mockResolvedValue({ queued: true });
  vi.spyOn(sessionsApi, "stopSession").mockResolvedValue({ queued: true });
  vi.spyOn(toast, "error").mockReturnValue("interrupt_error");
  useChatStore.setState({
    ...initialStoreState,
    conversationId: "conv_main",
    sessionStatus: "idle",
    status: "idle",
    blockedOn: null,
    backgroundTaskCount: 0,
    sideChatDrafts: {},
    sideChatComposers: {},
    send,
    sendSlashCommand,
  });
  conversationRegistry.acquire(childId).setState({
    sessionHarness: "codex-native",
    boundAgentId: "agent_side",
    sessionStatus: "running",
    loadingConversation: false,
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  conversationRegistry.clear();
  useChatStore.setState(initialStoreState);
  localStorage.clear();
});

it.each(["Unfinished side draft", "  \n "])(
  "keeps Up Arrow as native caret navigation in side composer: %j",
  (text) => {
    localStorage.setItem(
      `triune:prompt-history:${childId}`,
      JSON.stringify(["Previous side prompt"]),
    );
    renderPane(<SideChatPane childId={childId} />);
    const input = screen.getByTestId("side-chat-input") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: text } });
    input.setSelectionRange(0, 0);
    expect(fireEvent.keyDown(input, { key: "ArrowUp" })).toBe(true);
    expect(input).toHaveValue(text);
  },
);

it("restores a multiword side mention and sends its parent-workspace marker in place", async () => {
  const id = "pending:mention";
  useChatStore.setState({ sessionHarness: "codex-native" });
  queryClient.setQueryData(["workspace-all-files", "conv_main", ""], {
    available: true,
    data: [{ path: "release notes.md", name: "release notes.md", type: "file" }],
  });
  const onStart = vi.fn().mockResolvedValue(undefined);
  const pane = <SideChatPane childId={id} selectionParentId="conv_main" onStart={onStart} />;
  const first = renderPane(pane);
  const input = screen.getByTestId("side-chat-input");
  input.focus();
  fireEvent.change(input, {
    target: { value: "Read @release today", selectionStart: 13, selectionEnd: 13 },
  });
  fireEvent.change(input, {
    target: { value: "Read @release notes today", selectionStart: 19, selectionEnd: 19 },
  });
  fireEvent.click(await screen.findByRole("button", { name: "release notes.md" }));
  expect(screen.getByTestId("side-chat-input")).toHaveTextContent("Read release notes.md today");
  first.unmount();
  useChatStore.setState({ sideChatComposers: {} });
  renderPane(pane);
  expect(await screen.findByRole("button", { name: "Remove release notes.md" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Send side question" }));
  await waitFor(() =>
    expect(onStart).toHaveBeenCalledWith("Read [Attached file: release notes.md] today"),
  );
  await waitFor(() => expect(getSessionDraft(id)).toBeUndefined());
});

it.each([false, true])(
  "focuses an explicitly opened side chat only without intervening input (%s)",
  async (intervene) => {
    let resolveFork!: () => void;
    const fork = new Promise<void>((resolve) => {
      resolveFork = resolve;
    });
    setSessionDraft(childId, { text: "Retained side draft", files: [] });
    function Rail() {
      const { value } = useSessionComposerFocus({
        scopeKey: "conv_main",
        active: true,
        href: "/c/conv_main",
        legacyRail: true,
      });
      const [opened, setOpened] = useState(false);
      return (
        <ComposerFocusContext.Provider value={value}>
          <button
            type="button"
            onClick={() => {
              const canFocus = value.capture();
              void fork.then(() => {
                if (!canFocus()) return;
                value.requestSideChat(childId);
                setOpened(true);
              });
            }}
          >
            New subchat
          </button>
          <input aria-label="Parent draft" defaultValue="Parent draft stays here" />
          {opened && <SideChatPane childId={childId} />}
        </ComposerFocusContext.Provider>
      );
    }
    renderPane(<Rail />);
    const parent = screen.getByRole("textbox", { name: "Parent draft" });
    fireEvent.click(screen.getByRole("button", { name: "New subchat" }));
    expect(screen.queryByTestId("side-chat-input")).toBeNull();
    if (intervene) {
      fireEvent.pointerDown(parent);
      parent.focus();
    }
    await act(async () => resolveFork());
    if (intervene) {
      expect(screen.queryByTestId("side-chat-input")).toBeNull();
    } else {
      const side = await screen.findByTestId("side-chat-input");
      expect(side).toHaveValue("Retained side draft");
      await waitFor(() => expect(side).toHaveFocus());
      parent.focus();
    }
    await act(async () =>
      conversationRegistry.acquire(childId).setState({ sessionStatus: "idle" }),
    );
    expect(parent).toHaveFocus();
    expect(parent).toHaveValue("Parent draft stays here");
  },
);

describe("side-chat working indicator", () => {
  it.each([true, false])("keeps child rows after cold hydration (known boundary: %s)", (known) => {
    const entry = conversationRegistry.acquire(childId);
    entry.setState({
      sessionHarness: "openai-agents",
      loadingConversation: true,
      sessionStatus: "idle",
    });
    if (known)
      sessionBranch.current = {
        source_conversation_id: "parent",
        reference_only: false,
        recovery: "replay",
        inherited_last_item_id: "inherited",
        inherited_item_count: 1,
      };
    renderPane(<SideChatPane childId={childId} />);
    act(() =>
      entry.setState({
        loadingConversation: false,
        blocks: itemsToBlocks(
          ["inherited", "child-first", "child-second"].map((id, position) => ({
            id,
            position,
            type: "message",
            role: "assistant",
            response_id: "turn",
            status: "completed",
            content: [{ type: "output_text", text: id }],
          })),
        ),
        pendingUserMessages: [
          {
            tempId: "pending-input",
            content: [{ type: "input_text", text: "Interjection" }],
            anchor: { afterItemId: "child-first", afterPosition: 1, sequence: 1 },
          },
        ],
      }),
    );
    const rows = screen.getAllByTestId("message-bubble");
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveTextContent("child-first");
    expect(rows[1]).toHaveTextContent("Interjection");
    expect(rows[2]).toHaveTextContent("child-second");
    if (known) expect(screen.queryByText("inherited")).toBeNull();
    else expect(screen.getByText("inherited")).toBeVisible();
  });
  it("groups unread inputs below working", () => {
    const entry = conversationRegistry.acquire(childId);
    const pending = ["first", "second"].map((tempId) => ({
      tempId,
      sentMidTurn: true,
      content: [{ type: "input_text" as const, text: tempId }],
    }));
    entry.setState({ pendingUserMessages: pending });
    renderPane(<SideChatPane childId={childId} />);
    const group = screen.getByTestId("awaiting-agent-messages");
    expect(screen.getAllByTestId("message-awaiting-agent")).toHaveLength(1);
    expect(
      screen.getByTestId("working-indicator").compareDocumentPosition(group) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(group.querySelectorAll('[data-role="user"]')).toHaveLength(2);
    act(() => entry.setState({ pendingUserMessages: [pending[1]!] }));
    expect(group.querySelectorAll('[data-role="user"]')).toHaveLength(1);
    act(() =>
      entry.setState({
        pendingUserMessages: [],
        blocks: itemsToBlocks([
          {
            id: "consumed-bottom",
            response_id: "bottom-turn",
            type: "message",
            role: "user",
            user_authored: true,
            status: "completed",
            content: [{ type: "input_text", text: "Consumed bottom message" }],
          },
        ]),
      }),
    );
    expect(screen.queryByTestId("message-awaiting-agent")).not.toBeInTheDocument();
    expect(screen.getByTestId("working-indicator")).toBeVisible();
    act(() => entry.setState({ sessionStatus: "idle", activeResponse: null, status: "idle" }));
    expect(screen.queryByTestId("working-indicator")).not.toBeInTheDocument();
    expect(screen.getByText("Consumed bottom message")).toBeVisible();
  });
  it("shows progress before a native child's first transcript bubble arrives", () => {
    renderPane(<SideChatPane childId={childId} />);

    expect(screen.getByTestId("working-indicator")).toHaveTextContent("Working…");
    expect(screen.queryByText("What should we work on?")).toBeNull();

    act(() => conversationRegistry.acquire(childId).setState({ sessionStatus: "idle" }));

    expect(screen.queryByTestId("working-indicator")).toBeNull();
    expect(screen.getByText("What should we work on?")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-402233d7db058a
  it.skip.each([
    { blockedOn: "dialog open", backgroundTaskCount: 0 },
    { blockedOn: null, backgroundTaskCount: 1 },
  ])("does not inherit the parent's blocked/background state: %o", (parentState) => {
    useChatStore.setState(parentState);
    renderPane(<SideChatPane childId={childId} />);

    expect(screen.getByTestId("working-indicator")).toHaveTextContent("Working…");
  });

  it("updates the working label from the child's own blocked state", () => {
    renderPane(<SideChatPane childId={childId} />);

    act(() =>
      conversationRegistry.acquire(childId).setState({
        // A terminal prompt parks an active turn. `waiting` signals turn completion.
        sessionStatus: "running",
        status: "streaming",
        blockedOn: "tool approval",
        activeResponse: { responseId: "codex_turn_side", state: "streaming", error: null },
      }),
    );

    expect(screen.getByTestId("working-indicator")).toHaveTextContent(
      "Waiting for you in the agent's terminal (tool approval).",
    );
    expect(screen.getByTestId("side-chat-interrupt")).toBeEnabled();
  });

  it("shows progress while creating a fork and restores the draft after failure", async () => {
    let rejectStart: ((error: Error) => void) | undefined;
    const onStart = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectStart = reject;
        }),
    );
    useChatStore.setState({ blockedOn: "dialog open", backgroundTaskCount: 1 });
    const pane = (
      <SideChatPane childId="pending:side" selectionParentId="conv_main" onStart={onStart} />
    );
    const view = renderPane(pane);
    const input = screen.getByTestId("side-chat-input");
    fireEvent.change(input, { target: { value: "Explain the approach" } });
    fireEvent.click(screen.getByTestId("side-chat-send"));

    expect(onStart).toHaveBeenCalledExactlyOnceWith("Explain the approach");
    expect(screen.getByTestId("working-indicator")).toHaveTextContent("Working…");
    expect(screen.queryByTestId("side-chat-interrupt")).toBeNull();
    expect(input).toBeDisabled();
    expect(useChatStore.getState().sideChatSelectionTarget).toBeNull();

    view.unmount();
    renderPane(pane);
    expect(screen.getByTestId("side-chat-input")).toBeDisabled();
    expect(useChatStore.getState().sideChatSelectionTarget).toBeNull();

    await act(async () => rejectStart?.(new Error("Fork creation failed")));

    expect(screen.queryByTestId("working-indicator")).toBeNull();
    expect(screen.getByTestId("side-chat-input")).toBeEnabled();
    expect(screen.getByTestId("side-chat-input")).toHaveValue("Explain the approach");
    expect(useChatStore.getState().sideChatSelectionTarget?.childId).toBe("pending:side");
    expect(screen.getByTestId("side-chat-send")).toBeEnabled();
  });
});

describe("side chat opened from a text selection", () => {
  it.each([false, true])("preserves list indentation when sending (pending: %s)", (pending) => {
    const onStart = vi.fn().mockResolvedValue(undefined);
    const id = pending ? "pending:side" : childId;
    conversationRegistry.acquire(childId).setState({ sessionStatus: "idle" });
    renderPane(<SideChatPane childId={id} onStart={onStart} />);
    const text = "  - First\n  - Second";
    fireEvent.change(screen.getByTestId("side-chat-input"), { target: { value: text } });
    fireEvent.click(screen.getByTestId("side-chat-send"));
    if (pending) {
      expect(onStart).toHaveBeenCalledExactlyOnceWith(text);
    } else {
      expect(send).toHaveBeenCalledExactlyOnceWith(
        text,
        "agent_side",
        undefined,
        expect.objectContaining({ pinnedConversationId: childId }),
      );
    }
  });

  it("quotes the selection in the pending tab and sends it with the question", async () => {
    const onStart = vi.fn().mockResolvedValue(undefined);
    useChatStore.setState({ sideChatDrafts: { "pending:quoted": "restore the row" } });
    renderPane(<SideChatPane childId="pending:quoted" onStart={onStart} />);

    expect(screen.getByTestId("composer-reply-quote")).toHaveTextContent("restore the row");
    expect(screen.getByTestId("side-chat-input")).toHaveFocus();
    fireEvent.change(screen.getByTestId("side-chat-input"), { target: { value: "why?" } });
    fireEvent.click(screen.getByTestId("side-chat-send"));

    expect(onStart).toHaveBeenCalledExactlyOnceWith("> restore the row\n\nwhy?");
    await waitFor(() => expect(useChatStore.getState().sideChatDrafts).toEqual({}));
  });

  it("moves a seeded quote into text, undoes it, and retains attached files", () => {
    const id = "pending:moving";
    const file = new File(["data"], "notes.txt", { type: "text/plain" });
    useChatStore.setState({
      sideChatDrafts: { [id]: "Seed quotation" },
      sideChatComposers: { [id]: { text: "before after", files: [file] } },
    });
    renderPane(<SideChatPane childId={id} onStart={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Move quote 1" }), { detail: 0 });
    const tail = screen.getByTestId("side-chat-input") as HTMLTextAreaElement;
    tail.setSelectionRange(7, 7);
    fireEvent.keyDown(tail, { key: "Enter" });
    const moved = useChatStore.getState().sideChatComposers[id]!;
    expect(moved.text).toBe("after");
    expect(moved.quotes?.[0]).toMatchObject({
      id: "seed",
      before: "before ",
      text: "Seed quotation",
    });
    expect(moved.files[0]).toBe(file);
    expect(useChatStore.getState().sideChatDrafts[id]).toBeUndefined();
    fireEvent.keyDown(tail, { key: "z", ctrlKey: true });
    expect(useChatStore.getState().sideChatComposers[id]!.text).toBe("before after");
    fireEvent.click(screen.getByRole("button", { name: "Remove quote" }));
    expect(useChatStore.getState().sideChatComposers[id]!.quotes).toHaveLength(0);
    expect(useChatStore.getState().sideChatComposers[id]!.files[0]).toBe(file);
  });

  it("preserves surrounding replies when quote cards are removed", () => {
    conversationRegistry.acquire(childId).setState({ sessionStatus: "idle" });
    useChatStore.setState({
      sideChatComposers: {
        [childId]: {
          text: "why?",
          files: [],
          quotes: [
            { id: "first", before: "Introduction", text: "first selection" },
            { id: "second", before: "First answer", text: "second selection" },
          ],
        },
      },
    });
    renderPane(<SideChatPane childId={childId} selectionParentId="conv_main" />);

    expect(useChatStore.getState().sideChatSelectionTarget).toEqual({
      childId,
      parentId: "conv_main",
    });
    expect(screen.getAllByTestId("composer-reply-quote")).toHaveLength(2);
    expect(send).not.toHaveBeenCalled();
    fireEvent.click(screen.getAllByRole("button", { name: "Remove quote" })[0]);
    expect(screen.getByRole("textbox", { name: "Reply text before quote 1" })).toHaveValue(
      "Introduction\n\nFirst answer",
    );
    fireEvent.click(screen.getByRole("button", { name: "Remove quote" }));
    expect(screen.getByTestId("side-chat-input")).toHaveValue(
      "Introduction\n\nFirst answer\n\nwhy?",
    );
    fireEvent.click(screen.getByTestId("side-chat-send"));
    expect(send).toHaveBeenCalledWith(
      "Introduction\n\nFirst answer\n\nwhy?",
      "agent_side",
      undefined,
      expect.objectContaining({ pinnedConversationId: childId }),
    );
    expect(useChatStore.getState().sideChatComposers[childId]).toBeUndefined();
  });

  it("clears the selection target when the pane is hidden or read-only", () => {
    const view = renderPane(<SideChatPane childId={childId} selectionParentId="conv_main" />);
    expect(useChatStore.getState().sideChatSelectionTarget?.childId).toBe(childId);
    view.rerender(<SideChatPane childId={childId} />);
    expect(useChatStore.getState().sideChatSelectionTarget).toBeNull();
    view.rerender(<SideChatPane childId={childId} selectionParentId="conv_main" readOnly />);
    expect(useChatStore.getState().sideChatSelectionTarget).toBeNull();
  });

  it("drops the quote when its card is removed", () => {
    const onStart = vi.fn().mockResolvedValue(undefined);
    useChatStore.setState({ sideChatDrafts: { "pending:quoted": "restore the row" } });
    renderPane(<SideChatPane childId="pending:quoted" onStart={onStart} />);

    fireEvent.click(screen.getByRole("button", { name: "Remove quote" }));
    fireEvent.change(screen.getByTestId("side-chat-input"), { target: { value: "why?" } });
    fireEvent.click(screen.getByTestId("side-chat-send"));

    expect(screen.queryByTestId("composer-reply-quote")).toBeNull();
    expect(onStart).toHaveBeenCalledExactlyOnceWith("why?");
  });
});

describe("side-chat selection reply", () => {
  function selectText(element: HTMLElement) {
    const range = document.createRange();
    range.selectNodeContents(element);
    range.getBoundingClientRect = () => new DOMRect(10, 30, 80, 20);
    range.getClientRects = () => [] as unknown as DOMRectList;
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    fireEvent(document, new Event("selectionchange"));
  }

  afterEach(() => window.getSelection()?.removeAllRanges());

  it("cancels dictation without reverting other reply edits, quotes, or attachments", () => {
    conversationRegistry.acquire(childId).setState({ sessionStatus: "idle" });
    useChatStore.setState({
      sideChatComposers: {
        [childId]: {
          text: "Tail answer",
          files: [],
          quotes: [
            { id: "quote", before: "Earlier answer", text: "Quoted passage" },
            { id: "remove", before: "", text: "Remove this passage" },
          ],
        },
      },
    });
    renderPane(<SideChatPane childId={childId} />);
    const earlier = screen.getByRole("textbox", {
      name: "Reply text before quote 1",
    }) as HTMLTextAreaElement;
    const tail = screen.getByTestId("side-chat-input");
    act(() => earlier.focus());
    earlier.setSelectionRange(earlier.value.length, earlier.value.length);
    act(() => mic.current!.onVoiceStart!());
    act(() => mic.current!.onTranscript("spoken addition"));
    expect(earlier).toHaveValue("Earlier answer spoken addition");
    const file = new File(["notes"], "notes.txt", { type: "text/plain" });
    fireEvent.change(document.querySelector('input[type="file"]')!, {
      target: { files: [file] },
    });
    act(() => tail.focus());
    fireEvent.change(tail, { target: { value: "Edited tail answer" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Remove quote" })[1]);
    const selectedText = "What should we work on?";
    selectText(screen.getByText(selectedText));
    fireEvent.click(screen.getByRole("menuitem", { name: "Reply" }));
    fireEvent.change(tail, { target: { value: "After the added quote" } });
    act(() => mic.current!.onVoiceDiscard!());

    expect(earlier).toHaveValue("Earlier answer");
    expect(tail).toHaveValue("After the added quote");
    expect(screen.getByRole("textbox", { name: "Reply text before quote 2" })).toHaveValue(
      "Edited tail answer",
    );
    expect(screen.getAllByTestId("composer-reply-quote").map((card) => card.textContent)).toEqual([
      "Quoted passage",
      selectedText,
    ]);
    expect(getSessionDraft(childId)?.files ?? []).toEqual([file]);
    expect(screen.getByText("notes.txt")).toBeInTheDocument();
  });

  it("cancels dictated tail text after a new quote moves it into an earlier field", () => {
    conversationRegistry.acquire(childId).setState({ sessionStatus: "idle" });
    useChatStore.setState({
      sideChatComposers: {
        [childId]: {
          text: "Tail answer",
          files: [],
          quotes: [{ id: "quote", before: "Earlier answer", text: "Quoted passage" }],
        },
      },
    });
    renderPane(<SideChatPane childId={childId} />);
    const tail = screen.getByTestId("side-chat-input") as HTMLTextAreaElement;
    act(() => tail.focus());
    tail.setSelectionRange(tail.value.length, tail.value.length);
    act(() => mic.current!.onVoiceStart!());
    act(() => mic.current!.onTranscript("spoken addition"));
    expect(tail).toHaveValue("Tail answer spoken addition");
    selectText(screen.getByText("What should we work on?"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Reply" }));
    fireEvent.change(tail, { target: { value: "After the added quote" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Reply text before quote 1" }), {
      target: { value: "Edited earlier answer" },
    });
    act(() => mic.current!.onVoiceDiscard!());

    expect(screen.getByRole("textbox", { name: "Reply text before quote 1" })).toHaveValue(
      "Edited earlier answer",
    );
    expect(screen.getByRole("textbox", { name: "Reply text before quote 2" })).toHaveValue(
      "Tail answer",
    );
    expect(screen.getAllByTestId("composer-reply-quote")).toHaveLength(2);
    expect(tail).toHaveValue("After the added quote");
  });

  it("does not restore a quote removed during dictation", () => {
    useChatStore.setState({
      sideChatComposers: {
        [childId]: {
          text: "Tail answer",
          files: [],
          quotes: [{ id: "quote", before: "Earlier answer", text: "Quoted passage" }],
        },
      },
    });
    renderPane(<SideChatPane childId={childId} />);
    const earlier = screen.getByRole("textbox", {
      name: "Reply text before quote 1",
    }) as HTMLTextAreaElement;
    act(() => earlier.focus());
    earlier.setSelectionRange(earlier.value.length, earlier.value.length);
    act(() => mic.current!.onVoiceStart!());
    act(() => mic.current!.onTranscript("spoken addition"));
    fireEvent.click(screen.getByRole("button", { name: "Remove quote" }));
    fireEvent.change(screen.getByTestId("side-chat-input"), {
      target: { value: "Edited after removing the quote" },
    });
    act(() => mic.current!.onVoiceDiscard!());

    expect(screen.queryByTestId("composer-reply-quote")).toBeNull();
    expect(screen.getByTestId("side-chat-input")).toHaveValue("Edited after removing the quote");
  });

  it("cancels dictation in every field used during the recording", () => {
    useChatStore.setState({
      sideChatComposers: {
        [childId]: {
          text: "Tail answer",
          files: [],
          quotes: [{ id: "quote", before: "Earlier answer", text: "Quoted passage" }],
        },
      },
    });
    renderPane(<SideChatPane childId={childId} />);
    const earlier = screen.getByRole("textbox", {
      name: "Reply text before quote 1",
    }) as HTMLTextAreaElement;
    const tail = screen.getByTestId("side-chat-input") as HTMLTextAreaElement;
    act(() => earlier.focus());
    earlier.setSelectionRange(earlier.value.length, earlier.value.length);
    act(() => mic.current!.onVoiceStart!());
    act(() => mic.current!.onTranscript("first addition"));
    act(() => tail.focus());
    tail.setSelectionRange(tail.value.length, tail.value.length);
    act(() => mic.current!.onTranscript("second addition"));
    expect(earlier).toHaveValue("Earlier answer first addition");
    expect(tail).toHaveValue("Tail answer second addition");
    act(() => mic.current!.onVoiceDiscard!());

    expect(earlier).toHaveValue("Earlier answer");
    expect(tail).toHaveValue("Tail answer");
  });

  it.each(["merge preceding comments", "edit away and back"])(
    "preserves user changes to a dictated field on cancel: %s",
    (edit) => {
      useChatStore.setState({
        sideChatComposers: {
          [childId]: {
            text: "Tail answer",
            files: [],
            quotes: [
              { id: "preceding", before: "Keep introduction", text: "First passage" },
              { id: "target", before: "Earlier answer", text: "Second passage" },
            ],
          },
        },
      });
      renderPane(<SideChatPane childId={childId} />);
      const target = screen.getByRole("textbox", {
        name: "Reply text before quote 2",
      }) as HTMLTextAreaElement;
      act(() => target.focus());
      target.setSelectionRange(target.value.length, target.value.length);
      act(() => mic.current!.onVoiceStart!());
      act(() => mic.current!.onTranscript("spoken addition"));
      expect(target).toHaveValue("Earlier answer spoken addition");
      if (edit === "merge preceding comments") {
        fireEvent.click(screen.getAllByRole("button", { name: "Remove quote" })[0]);
      } else {
        fireEvent.change(target, { target: { value: "Temporary edit" } });
        fireEvent.change(target, { target: { value: "Earlier answer spoken addition" } });
      }
      const editedText = target.value;
      act(() => mic.current!.onVoiceDiscard!());

      expect(target).toHaveValue(editedText);
      if (edit === "merge preceding comments")
        expect(target).toHaveValue("Keep introduction\n\nEarlier answer spoken addition");
      expect(screen.getByTestId("side-chat-input")).toHaveValue("Tail answer");
    },
  );

  it("keeps answers between selected quotes across a remount", () => {
    conversationRegistry.acquire(childId).setState({
      sessionStatus: "idle",
      blocks: itemsToBlocks(
        ["First passage", "Second passage"].map((text, index) => ({
          id: `passage-${index}`,
          response_id: `turn-${index}`,
          type: "message" as const,
          role: "user" as const,
          status: "completed" as const,
          content: [{ type: "input_text" as const, text }],
        })),
      ),
    });
    const pane = <SideChatPane childId={childId} />;
    const view = renderPane(pane);
    selectText(screen.getByText("First passage"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Reply" }));
    fireEvent.change(screen.getByTestId("side-chat-input"), {
      target: { value: "First answer" },
    });
    selectText(screen.getByText("Second passage"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Reply" }));

    const between = screen.getByRole("textbox", { name: "Reply text before quote 2" });
    expect(between).toHaveValue("First answer");
    expect(screen.getByTestId("side-chat-input")).toHaveValue("");
    act(() => between.focus());
    fireEvent.change(between, { target: { value: "Edited first answer" } });
    expect(between).toHaveFocus();
    fireEvent.change(screen.getByTestId("side-chat-input"), {
      target: { value: "Second answer" },
    });
    view.unmount();
    renderPane(pane);

    expect(screen.getByRole("textbox", { name: "Reply text before quote 2" })).toHaveValue(
      "Edited first answer",
    );
    expect(screen.getByTestId("side-chat-input")).toHaveValue("Second answer");
    fireEvent.click(screen.getByTestId("side-chat-send"));
    expect(send).toHaveBeenCalledExactlyOnceWith(
      "> First passage\n\nEdited first answer\n\n> Second passage\n\nSecond answer",
      "agent_side",
      undefined,
      expect.objectContaining({ pinnedConversationId: childId }),
    );
  });

  it.each([false, true])("attaches a clipboard image (between quotes: %s)", (between) => {
    conversationRegistry.acquire(childId).setState({ sessionStatus: "idle" });
    if (between)
      useChatStore.setState({
        sideChatComposers: {
          [childId]: {
            text: "",
            files: [],
            quotes: [
              { id: "first", before: "", text: "First passage" },
              { id: "second", before: "Keep answer", text: "Second passage" },
            ],
          },
        },
      });
    renderPane(<SideChatPane childId={childId} />);
    const input = between
      ? screen.getByRole("textbox", { name: "Reply text before quote 2" })
      : screen.getByTestId("side-chat-input");
    expect(fireEvent.paste(input, { clipboardData: { items: [] } })).toBe(true);
    const file = new File([new Uint8Array(10)], "shot.png", { type: "image/png" });
    expect(
      fireEvent.paste(input, {
        clipboardData: {
          items: [{ kind: "file", type: file.type, getAsFile: () => file }],
        },
      }),
    ).toBe(false);
    expect(screen.getByAltText("shot.png")).toBeInTheDocument();
    expect(input).toHaveValue(between ? "Keep answer" : "");
    fireEvent.click(screen.getByTestId("side-chat-send"));
    expect(send).toHaveBeenCalledExactlyOnceWith(
      between ? "> First passage\n\nKeep answer\n\n> Second passage" : "",
      "agent_side",
      [file],
      expect.objectContaining({ pinnedConversationId: childId }),
    );
  });

  it.each([false, true])(
    "keeps browser uploads after model policy loads (remounted: %s)",
    (remount) => {
      const view = renderPane(
        <CapabilitiesProvider info="loading">
          <SideChatPane childId={childId} />
        </CapabilitiesProvider>,
      );
      const notes = new File(["notes"], "notes.txt", { type: "text/plain" });
      const zip = new File([new Uint8Array(4)], "bundle.zip", { type: "application/zip" });
      fireEvent.paste(screen.getByTestId("side-chat-input"), {
        clipboardData: {
          items: [notes, zip].map((file) => ({
            kind: "file",
            type: file.type,
            getAsFile: () => file,
          })),
        },
      });
      expect(getSessionDraft(childId)?.files ?? []).toEqual([notes, zip]);
      expect(screen.getByText("bundle.zip")).toBeInTheDocument();
      const restrictedPane = (
        <CapabilitiesProvider
          info={{
            ...capabilities.FALLBACK_SERVER_INFO,
            filesystem_attachments: { extensions: [], all_types: false },
          }}
        >
          <SideChatPane childId={childId} />
        </CapabilitiesProvider>
      );
      if (remount) {
        view.unmount();
        renderPane(restrictedPane);
      } else view.rerender(restrictedPane);

      expect(getSessionDraft(childId)?.files ?? []).toEqual([notes, zip]);
      expect(screen.getByText("bundle.zip")).toBeInTheDocument();
      expect(screen.getByText("notes.txt")).toBeInTheDocument();
      expect(toast.error).not.toHaveBeenCalled();
    },
  );

  it("explains that attachments need a started side chat and preserves its question", () => {
    renderPane(<SideChatPane childId="pending:side" />);
    const input = screen.getByTestId("side-chat-input");
    fireEvent.change(input, { target: { value: "Keep this question" } });
    const file = new File([new Uint8Array(10)], "shot.png", { type: "image/png" });
    expect(
      fireEvent.paste(input, {
        clipboardData: { items: [{ kind: "file", type: file.type, getAsFile: () => file }] },
      }),
    ).toBe(false);
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      "Send a text question to start the side chat before attaching files.",
    );
    expect(input).toHaveValue("Keep this question");
    expect(screen.queryByAltText("shot.png")).toBeNull();
  });

  it("quotes selected side-chat text in its own composer and preserves the draft", () => {
    conversationRegistry.acquire(childId).setState({ sessionStatus: "idle" });
    useChatStore.setState({
      sideChatComposers: {
        [childId]: {
          text: "my follow-up",
          files: [],
          quotes: [{ id: "existing", before: "", text: "existing quote" }],
        },
      },
    });
    renderPane(<SideChatPane childId={childId} />);
    selectText(screen.getByText("What should we work on?"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Reply" }));

    expect(getSessionDraft(childId)?.replyDraft).toMatchObject({
      text: "",
      quotes: [
        { before: "", text: "existing quote" },
        { before: "my follow-up", text: "What should we work on?" },
      ],
    });
    expect(screen.getByTestId("side-chat-input")).toHaveFocus();
    expect(screen.queryByRole("menuitem", { name: "Reply" })).toBeNull();
    expect(useChatStore.getState().sideChatToOpen).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it("does not offer Reply in a read-only side chat", () => {
    renderPane(<SideChatPane childId={childId} readOnly />);
    selectText(screen.getByText("This side chat has ended and can’t be continued."));
    expect(screen.queryByRole("menuitem", { name: "Reply" })).toBeNull();
  });

  it("does not offer Reply while a side chat is starting", () => {
    useChatStore.setState({
      sideChatComposers: { "pending:starting": { text: "Question", files: [], starting: true } },
    });
    renderPane(<SideChatPane childId="pending:starting" />);
    selectText(screen.getByTestId("working-indicator"));
    expect(screen.queryByRole("menuitem", { name: "Reply" })).toBeNull();
  });
});

describe("side-chat interrupt", () => {
  beforeEach(() => {
    conversationRegistry.acquire(childId).setState({
      activeResponse: { responseId: "codex_turn_side", state: "streaming", error: null },
    });
  });

  it("waits for an observed native turn while showing immediate follow-up progress", async () => {
    conversationRegistry.acquire(childId).setState({
      sessionStatus: "idle",
      status: "streaming",
      activeResponse: null,
    });
    renderPane(<SideChatPane childId={childId} />);

    expect(screen.getByTestId("working-indicator")).toHaveTextContent("Working…");
    const interrupt = screen.getByTestId("side-chat-interrupt");
    expect(interrupt).toBeDisabled();
    fireEvent.click(interrupt);
    expect(sessionsApi.interrupt).not.toHaveBeenCalled();

    act(() =>
      conversationRegistry.acquire(childId).setState({
        activeResponse: { responseId: "codex_turn_followup", state: "streaming", error: null },
      }),
    );

    expect(interrupt).toBeEnabled();
    fireEvent.click(interrupt);
    expect(sessionsApi.interrupt).toHaveBeenCalledExactlyOnceWith(
      childId,
      "codex_turn_followup",
      expect.any(String),
    );
    await waitFor(() => expect(interrupt).toBeEnabled());
  });

  it("keeps generic side chats interruptible before a response ID arrives", async () => {
    conversationRegistry.acquire(childId).setState({
      sessionHarness: "claude-native",
      sessionStatus: "idle",
      status: "streaming",
      activeResponse: null,
    });
    renderPane(<SideChatPane childId={childId} />);

    expect(screen.getByTestId("working-indicator")).toHaveTextContent("Working…");
    const interrupt = screen.getByTestId("side-chat-interrupt");
    expect(interrupt).toBeEnabled();
    fireEvent.click(interrupt);
    expect(sessionsApi.interrupt).toHaveBeenCalledExactlyOnceWith(
      childId,
      undefined,
      expect.any(String),
    );
    await waitFor(() => expect(interrupt).toBeEnabled());
  });

  it("does not target a completed native response while the session status settles", () => {
    conversationRegistry.acquire(childId).setState({
      activeResponse: { responseId: "codex_turn_side", state: "completed", error: null },
    });
    renderPane(<SideChatPane childId={childId} />);

    const interrupt = screen.getByTestId("side-chat-interrupt");
    expect(interrupt).toBeDisabled();
    fireEvent.click(interrupt);
    expect(sessionsApi.interrupt).not.toHaveBeenCalled();
  });

  it("targets the native child's active response rather than the parent's response", async () => {
    useChatStore.setState({
      sessionStatus: "running",
      activeResponse: { responseId: "resp_main", state: "streaming", error: null },
    });
    renderPane(<SideChatPane childId={childId} />);

    fireEvent.click(screen.getByTestId("side-chat-interrupt"));

    expect(sessionsApi.interrupt).toHaveBeenCalledExactlyOnceWith(
      childId,
      "codex_turn_side",
      expect.any(String),
    );
    await waitFor(() => expect(screen.getByTestId("side-chat-interrupt")).toBeEnabled());
    expect(useChatStore.getState().activeResponse?.responseId).toBe("resp_main");
  });

  it("interrupts only the child, coalesces repeats, and preserves the unsent draft", async () => {
    let finishInterrupt: ((result: sessionsApi.PostEventResponse) => void) | undefined;
    vi.mocked(sessionsApi.interrupt).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishInterrupt = resolve;
        }),
    );
    useChatStore.setState({ sessionStatus: "running" });
    renderPane(<SideChatPane childId={childId} />);
    const input = screen.getByTestId("side-chat-input");
    const interrupt = screen.getByTestId("side-chat-interrupt");
    fireEvent.click(interrupt);
    fireEvent.click(interrupt);
    expect(interrupt).toBeDisabled();
    fireEvent.change(input, { target: { value: "Keep this follow-up" } });
    fireEvent.keyDown(input, { key: "Escape" });

    expect(sessionsApi.interrupt).toHaveBeenCalledExactlyOnceWith(
      childId,
      "codex_turn_side",
      expect.any(String),
    );
    expect(input).toHaveValue("Keep this follow-up");
    expect(send).not.toHaveBeenCalled();
    expect(useChatStore.getState().sessionStatus).toBe("running");

    await act(async () => finishInterrupt?.({ queued: true }));
    act(() => conversationRegistry.acquire(childId).setState({ sessionStatus: "idle" }));

    expect(screen.queryByTestId("side-chat-interrupt")).toBeNull();
    expect(input).toHaveValue("Keep this follow-up");
    fireEvent.click(screen.getByTestId("side-chat-send"));
    expect(send).toHaveBeenCalledExactlyOnceWith(
      "Keep this follow-up",
      "agent_side",
      undefined,
      expect.objectContaining({ pinnedConversationId: childId }),
    );
    expect(useChatStore.getState().sessionStatus).toBe("running");
  });

  it("interrupts from Escape and keeps the draft", () => {
    renderPane(<SideChatPane childId={childId} />);
    const input = screen.getByTestId("side-chat-input");
    fireEvent.change(input, { target: { value: "Keep this draft" } });
    fireEvent.keyDown(input, { key: "Escape" });

    expect(sessionsApi.interrupt).toHaveBeenCalledExactlyOnceWith(
      childId,
      "codex_turn_side",
      expect.any(String),
    );
    expect(send).not.toHaveBeenCalled();
    expect(input).toHaveValue("Keep this draft");
  });

  it("steers a follow-up into the running side chat when Always steer is on", async () => {
    writeAlwaysSteer(true);
    renderPane(<SideChatPane childId={childId} />);
    const input = screen.getByTestId("side-chat-input");
    fireEvent.change(input, { target: { value: "Steer this side answer" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(send).toHaveBeenCalledExactlyOnceWith(
      "Steer this side answer",
      "agent_side",
      undefined,
      expect.objectContaining({ pinnedConversationId: childId }),
    );
    await waitFor(() => expect(input).toHaveValue(""));
    expect(sessionsApi.interrupt).not.toHaveBeenCalled();
  });

  it("allows explicit recovery during silent discovery and targets the recovered turn on tap", async () => {
    const child = conversationRegistry.acquire(childId);
    child.setState({ activeResponse: null });
    const found = {
      id: childId,
      status: "running",
      activeResponseId: "codex_found",
    } as Awaited<ReturnType<typeof sessionsApi.getSessionSlim>>;
    let finishDiscovery!: (value: typeof found) => void;
    const refresh = vi
      .spyOn(sessionsApi, "getSessionSlim")
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishDiscovery = resolve;
          }),
      )
      .mockResolvedValue(found);
    renderPane(<SideChatPane childId={childId} />);
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    const stop = screen.getByTestId("side-chat-interrupt");
    expect(stop).toBeEnabled();
    fireEvent.click(stop);
    const retry = await screen.findByRole("button", { name: "Retry Stop" });
    await act(async () => finishDiscovery({ ...found, activeResponseId: "codex_stale" }));
    expect(sessionsApi.interrupt).not.toHaveBeenCalled();
    fireEvent.click(retry);
    expect(sessionsApi.interrupt).toHaveBeenCalledExactlyOnceWith(
      childId,
      "codex_found",
      expect.any(String),
    );
  });

  it("reports a failed interrupt and allows retry without clearing the draft", async () => {
    vi.mocked(sessionsApi.interrupt).mockRejectedValueOnce(new Error("Host unavailable"));
    const refresh = vi.spyOn(sessionsApi, "getSessionSlim").mockRejectedValue(new Error("Offline"));
    renderPane(<SideChatPane childId={childId} />);
    const input = screen.getByTestId("side-chat-input");
    fireEvent.change(input, { target: { value: "Keep this draft" } });
    fireEvent.keyDown(input, { key: "Escape" });

    await waitFor(
      () =>
        expect(conversationRegistry.peek(childId)?.getState().interruptRequest?.phase).toBe(
          "unconfirmed",
        ),
      { timeout: 3000 },
    );
    expect(screen.getByText(/Interrupt could not be confirmed/)).toBeVisible();
    await act(async () => {});
    expect(input).toHaveValue("Keep this draft");
    expect(send).not.toHaveBeenCalled();

    refresh.mockResolvedValueOnce({
      id: childId,
      status: "running",
      activeResponseId: "codex_turn_side",
    } as Awaited<ReturnType<typeof sessionsApi.getSessionSlim>>);
    fireEvent.click(screen.getByRole("button", { name: "Check active turn" }));
    expect(await screen.findByRole("button", { name: "Retry Stop" })).toBeVisible();
    expect(sessionsApi.interrupt).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => expect(sessionsApi.interrupt).toHaveBeenCalledTimes(2));
  });

  async function enableLocalQueue(storage = true) {
    // Without a server queue, the composer waits for the viewer's IndexedDB backup.
    const child = conversationRegistry.acquire(childId).getState();
    vi.stubGlobal("indexedDB", storage ? new IDBFactory() : undefined);
    vi.spyOn(identity, "getCurrentUserId").mockReturnValue("side-writer");
    initChatStore(queryClient);
    conversationRegistry.acquire(childId).setState(child);
    onTestFinished(async () => {
      clearSessionDrafts();
      await waitForSessionDraftSave();
      initializeSessionDraftPersistence(null);
      vi.unstubAllGlobals();
      initChatStore(queryClient);
    });
    await waitForSessionDraftSave();
  }

  it("queues a follow-up while the side chat runs and sends it when the turn ends", async () => {
    await enableLocalQueue();
    renderPane(<SideChatPane childId={childId} />);
    const input = screen.getByTestId("side-chat-input");
    expect(screen.queryByTestId("side-chat-send")).toBeNull();
    fireEvent.change(input, { target: { value: "Also check the tests" } });
    expect(screen.queryByTestId("side-chat-interrupt")).toBeNull();
    fireEvent.click(screen.getByTestId("side-chat-send"));

    expect(send).not.toHaveBeenCalled();
    await waitFor(() => expect(input).toHaveValue(""));
    expect(screen.getByRole("list", { name: "Queued messages" })).toHaveTextContent(
      "Also check the tests",
    );
    expect(screen.getByTestId("side-chat-interrupt")).toBeEnabled();
    expect(useChatStore.getState().queuedMessages).toEqual([
      expect.objectContaining({ conversationId: childId, agentId: "agent_side" }),
    ]);
    expect(await readQueuedMessages(sessionsApi.sessionMetadataAuthority())).toEqual([
      expect.objectContaining({ conversationId: childId, text: "Also check the tests" }),
    ]);

    act(() => conversationRegistry.acquire(childId).setState({ sessionStatus: "idle" }));
    await waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(send).toHaveBeenCalledWith(
      "Also check the tests",
      "agent_side",
      undefined,
      expect.objectContaining({ pinnedConversationId: childId }),
    );
    expect(screen.queryByRole("list", { name: "Queued messages" })).toBeNull();
  });

  it.each(["keep this follow-up", "/compact"])(
    "retains %s after two attempts without either queue owner",
    async (text) => {
      await enableLocalQueue(false);
      renderPane(<SideChatPane childId={childId} />);
      const input = screen.getByTestId("side-chat-input");
      fireEvent.change(input, { target: { value: text } });
      const attempt = async () => {
        await act(async () => {
          fireEvent.keyDown(input, { key: "Enter" });
        });
        expect(input).toHaveValue(text);
        expect(getSessionDraft(childId)?.text).toBe(text);
        expect(useChatStore.getState().queuedMessages).toEqual([]);
      };
      await attempt();
      await attempt();
      expect(toast.error).toHaveBeenCalledTimes(2);
      await act(async () => {
        conversationRegistry.acquire(childId).setState({ sessionStatus: "idle" });
      });
      expect(send).not.toHaveBeenCalled();
    },
  );

  it("waits for the child server queue receipt when browser storage is absent", async () => {
    await enableLocalQueue(false);
    vi.spyOn(capabilities, "getCachedServerInfo").mockReturnValue({
      ...capabilities.FALLBACK_SERVER_INFO,
      durable_message_queue: true,
    });
    queryClient.setQueryData(["session", childId], { id: childId, queueBinding: "child" });
    onTestFinished(() => queryClient.removeQueries({ queryKey: ["session", childId] }));
    const path = `/v1/sessions/${childId}/queued-messages`;
    const posts: RequestInit[] = [];
    let acknowledge!: () => void;
    let rows: unknown[] = [];
    vi.spyOn(identity, "authenticatedFetch").mockImplementation(async (url, init) => {
      if (String(url) !== path) throw new Error(`Unexpected request to ${url}`);
      if (init?.method !== "POST") return Response.json({ data: rows });
      posts.push(init);
      await new Promise<void>((resolve) => {
        acknowledge = resolve;
      });
      rows = [JSON.parse(String(init.body))];
      return Response.json({ data: rows });
    });
    renderPane(<SideChatPane childId={childId} />);
    const input = screen.getByTestId("side-chat-input");
    fireEvent.change(input, { target: { value: "wait for receipt" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(new Headers(posts[0].headers).get("X-Triune-Expected-Queue-Binding")).toBe("child");
    expect(input).toHaveValue("wait for receipt");
    fireEvent.keyDown(input, { key: "Enter" });
    await act(async () => acknowledge());
    await waitFor(() => expect(input).toHaveValue(""));
    expect(useChatStore.getState().queuedMessages).toMatchObject([
      { conversationId: childId, text: "wait for receipt", serverState: "accepted" },
    ]);
    expect(posts).toHaveLength(1);
    expect(send).not.toHaveBeenCalled();
  });

  it("drains a queued follow-up after its side-chat tab unmounts", async () => {
    await enableLocalQueue();
    const view = renderPane(<SideChatPane childId={childId} />);
    const input = screen.getByTestId("side-chat-input");
    fireEvent.change(input, { target: { value: "Send after I switch tabs" } });
    fireEvent.keyDown(input, { key: "Enter" });
    view.unmount();
    await waitFor(() =>
      expect(useChatStore.getState().queuedMessages).toMatchObject([
        { conversationId: childId, text: "Send after I switch tabs" },
      ]),
    );
    expect(getSessionDraft(childId)).toBeUndefined();
    const [saved] = await readQueuedMessages(sessionsApi.sessionMetadataAuthority());
    expect(saved).toMatchObject({ conversationId: childId, text: "Send after I switch tabs" });
    expect(send).not.toHaveBeenCalled();

    conversationRegistry.acquire(childId).setState({ sessionStatus: "idle" });
    await waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(send).toHaveBeenCalledWith(
      "Send after I switch tabs",
      "agent_side",
      undefined,
      expect.objectContaining({ pinnedConversationId: childId, stableId: saved.stableId }),
    );
    expect(useChatStore.getState().queuedMessages).toEqual([]);
  });

  it("edits, steers, and steers all queued follow-ups like the main composer", async () => {
    await enableLocalQueue();
    renderPane(<SideChatPane childId={childId} />);
    const input = screen.getByTestId("side-chat-input");
    const queueFollowUp = async (text: string) => {
      fireEvent.change(input, { target: { value: text } });
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() => expect(input).toHaveValue(""));
    };
    await queueFollowUp("first");
    await queueFollowUp("second");
    await queueFollowUp("third");
    const rows = () => screen.getAllByRole("listitem");
    expect(rows().map((row) => row.textContent)).toEqual([
      expect.stringMatching(/^first/),
      expect.stringMatching(/^second/),
      expect.stringMatching(/^third/),
    ]);

    fireEvent.click(within(rows()[2]!).getByRole("button", { name: "Edit queued message" }));
    expect(input).toHaveValue("third");
    fireEvent.click(within(rows()[0]!).getByRole("button", { name: "Send queued message now" }));
    expect(send).toHaveBeenCalledExactlyOnceWith(
      "first",
      "agent_side",
      undefined,
      expect.objectContaining({ pinnedConversationId: childId }),
    );

    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    await waitFor(() =>
      expect(send.mock.calls.map(([text]) => text)).toEqual(["first", "second", "third"]),
    );
    await waitFor(() => expect(input).toHaveValue(""));
    expect(useChatStore.getState().queuedMessages).toEqual([]);
  });

  it("restores a queued follow-up's quote when it is edited", async () => {
    await enableLocalQueue();
    useChatStore.setState({
      sideChatComposers: {
        [childId]: {
          text: "Follow up",
          files: [],
          quotes: [{ id: "quote", before: "Earlier answer", text: "Quoted passage" }],
        },
      },
    });
    renderPane(<SideChatPane childId={childId} />);
    const input = screen.getByTestId("side-chat-input");
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(screen.queryByRole("textbox", { name: "Reply text before quote 1" })).toBeNull(),
    );

    fireEvent.click(screen.getByRole("button", { name: "Edit queued message" }));
    expect(screen.getByRole("textbox", { name: "Reply text before quote 1" })).toHaveValue(
      "Earlier answer",
    );
    expect(getSessionDraft(childId)?.replyDraft).toMatchObject({
      text: "Follow up",
      quotes: [{ before: "Earlier answer", text: "Quoted passage" }],
    });
    expect(input).toHaveValue("Follow up");
    expect(useChatStore.getState().queuedMessages).toEqual([]);
  });

  it("queues /compact for a running Codex side chat with Always steer off", async () => {
    await enableLocalQueue();
    renderPane(<SideChatPane childId={childId} />);
    const input = screen.getByTestId("side-chat-input");
    fireEvent.change(input, { target: { value: "/compact" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(input).toHaveValue("/compact");
    await waitFor(() => expect(input).toHaveValue(""));
    expect(await readQueuedMessages(sessionsApi.sessionMetadataAuthority())).toMatchObject([
      { text: "/compact", command: "compact", conversationId: childId },
    ]);
    expect(send).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(useChatStore.getState().queuedMessages).toEqual([
      expect.objectContaining({ text: "/compact", command: "compact", conversationId: childId }),
    ]);
  });

  it("keeps a /compact draft that a running Codex side chat refuses to steer", () => {
    writeAlwaysSteer(true);
    renderPane(<SideChatPane childId={childId} />);
    const input = screen.getByTestId("side-chat-input");
    fireEvent.change(input, { target: { value: "/compact" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(send).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      "Compact is disabled while a chat is in progress",
      { richColors: true },
    );
    expect(input).toHaveValue("/compact");
  });

  it("queues a running side chat draft and steers the FIFO head on empty Enter", async () => {
    await enableLocalQueue();
    writeAlwaysSteer(false);
    renderPane(<SideChatPane childId={childId} />);
    const input = screen.getByTestId("side-chat-input");
    fireEvent.change(input, { target: { value: "Wait for this turn" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input).toHaveValue("Wait for this turn");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(send).not.toHaveBeenCalled();
    await waitFor(() => expect(input).toHaveValue(""));
    expect(useChatStore.getState().queuedMessages).toEqual([
      expect.objectContaining({ conversationId: childId, text: "Wait for this turn" }),
    ]);
    fireEvent.keyDown(input, { key: "Enter", repeat: true });
    expect(send).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(send).toHaveBeenCalledWith(
      "Wait for this turn",
      expect.anything(),
      undefined,
      expect.objectContaining({ pinnedConversationId: childId }),
    );
  });

  it.each([
    { name: "idle", id: childId, readOnly: false, sessionStatus: "idle" as const },
    { name: "pending", id: "pending:side", readOnly: false, sessionStatus: "running" as const },
    { name: "read-only", id: childId, readOnly: true, sessionStatus: "running" as const },
  ])("has no interrupt button for a $name side chat", ({ id, readOnly, sessionStatus }) => {
    conversationRegistry.acquire(childId).setState({ sessionStatus });
    useChatStore.setState({ sessionStatus: "running" });

    renderPane(<SideChatPane childId={id} readOnly={readOnly} />);

    expect(screen.queryByTestId("side-chat-interrupt")).toBeNull();
    expect(sessionsApi.interrupt).not.toHaveBeenCalled();
    expect(sessionsApi.stopSession).not.toHaveBeenCalled();
  });
});

describe("seeded /side question survives an unmount before the child binds", () => {
  // Switching rail tabs (or crossing the mobile breakpoint) unmounts this pane.
  // The question must not die with it: it stays in the store until the send
  // actually dispatches, which needs the child's agent binding.
  it("defers the send while unbound, then sends exactly once on remount", async () => {
    conversationRegistry.acquire(childId).setState({ boundAgentId: null });
    useChatStore.setState({ sideChatDrafts: { [childId]: "why backoff?" } });

    const first = renderPane(<SideChatPane childId={childId} />);
    expect(send).not.toHaveBeenCalled();
    // Unmount before the binding arrives (drawer closed / tab switched).
    first.unmount();
    expect(useChatStore.getState().sideChatDrafts[childId]).toBe("why backoff?");

    // Remount with the binding known: the held question goes out, once.
    conversationRegistry.acquire(childId).setState({ boundAgentId: "agent_side" });
    renderPane(<SideChatPane childId={childId} />);

    await waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(send).toHaveBeenCalledWith(
      "why backoff?",
      "agent_side",
      undefined,
      expect.objectContaining({ pinnedConversationId: childId }),
    );
    // Consumed, so a later remount can't send it a second time.
    expect(useChatStore.getState().sideChatDrafts[childId]).toBeUndefined();
    cleanup();
    renderPane(<SideChatPane childId={childId} />);
    await waitFor(() => expect(send).toHaveBeenCalledOnce());
  });

  it("sends once under StrictMode's replayed mount effect", async () => {
    // React StrictMode runs mount effects twice in development. The send must
    // consume the live store draft, not the one captured at render, or the
    // question goes out twice.
    useChatStore.setState({ sideChatDrafts: { [childId]: "why?" } });

    renderPane(
      <StrictMode>
        <SideChatPane childId={childId} />
      </StrictMode>,
    );

    await waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(useChatStore.getState().sideChatDrafts[childId]).toBeUndefined();
  });

  it("sends once when the binding arrives while still mounted", async () => {
    conversationRegistry.acquire(childId).setState({ boundAgentId: null });
    useChatStore.setState({ sideChatDrafts: { [childId]: "why?" } });
    renderPane(<SideChatPane childId={childId} />);
    expect(send).not.toHaveBeenCalled();

    act(() => conversationRegistry.acquire(childId).setState({ boundAgentId: "agent_side" }));

    await waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(useChatStore.getState().sideChatDrafts[childId]).toBeUndefined();
  });
});

describe("unsent composer state survives the pane moving", () => {
  // The pane mounts in the desktop rail OR the mobile drawer's portal, so
  // crossing the `md` breakpoint (a phone rotating) moves it between subtrees
  // and unmounts it — as does switching rail tabs. Its text and attachments
  // must not go with it, so they live in the store keyed by child id.
  function Host({ mobile }: { mobile: boolean }) {
    const pane = <SideChatPane childId={childId} />;
    return (
      <>
        <div data-testid="rail">{mobile ? <div data-testid="files" /> : pane}</div>
        {mobile && createPortal(<div data-testid="drawer">{pane}</div>, document.body)}
      </>
    );
  }

  it("keeps text and attachments across the mobile/desktop breakpoint", () => {
    const view = renderPane(<Host mobile />);
    fireEvent.change(screen.getByTestId("side-chat-input"), {
      target: { value: "half-typed question" },
    });
    const file = new File(["x"], "notes.txt", { type: "text/plain" });
    // The attach input is hidden (the "+" tray proxies to it), so no test id.
    fireEvent.change(document.querySelector('input[type="file"]')!, {
      target: { files: [file] },
    });
    expect(screen.getByText("notes.txt")).toBeInTheDocument();

    // Rotate to landscape: the rail takes over and the portal goes away.
    act(() => view.rerender(<Host mobile={false} />));

    expect(screen.getByTestId("side-chat-input")).toHaveValue("half-typed question");
    expect(screen.getByText("notes.txt")).toBeInTheDocument();

    // And back to portrait.
    act(() => view.rerender(<Host mobile />));
    expect(screen.getByTestId("side-chat-input")).toHaveValue("half-typed question");
  });

  it("drops only its own draft once sent", async () => {
    // Idle, so the trailing button is Send rather than Interrupt.
    conversationRegistry.acquire(childId).setState({ sessionStatus: "idle" });
    setSessionDraft("other-pane", { text: "keep me", files: [] });
    renderPane(<SideChatPane childId={childId} />);
    fireEvent.change(screen.getByTestId("side-chat-input"), { target: { value: "ask this" } });
    expect(getSessionDraft(childId)?.text).toBe("ask this");
    fireEvent.click(screen.getByTestId("side-chat-send"));

    await waitFor(() => expect(screen.getByTestId("side-chat-input")).toHaveValue(""));
    expect(getSessionDraft(childId)).toBeUndefined();
    expect(send).toHaveBeenCalledExactlyOnceWith(
      "ask this",
      "agent_side",
      undefined,
      expect.objectContaining({ pinnedConversationId: childId }),
    );
    expect(getSessionDraft("other-pane")?.text).toBe("keep me");
  });
});

describe("side chat sealed by the server", () => {
  it("keeps a restored durable Codex subchat editable in the legacy rail", () => {
    sessionLabels.current = { "triune.subchat.conversation_id": childId };
    renderPane(<SideChatPane childId={childId} readOnly />);
    expect(screen.getByTestId("side-chat-input")).toBeVisible();
    expect(screen.queryByText("This side chat has ended and can’t be continued.")).toBeNull();
  });

  it("is read-only once the server marks the child closed", () => {
    sessionLabels.current = { "triune.closed": "true" };
    renderPane(<SideChatPane childId={childId} />);

    expect(
      screen.getByText("This side chat has ended and can’t be continued."),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("side-chat-input")).toBeNull();
    expect(sessionsApi.stopSession).not.toHaveBeenCalled();
  });

  it("re-reads the child's labels after the opening /side send settles", async () => {
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    useChatStore.setState({ sideChatDrafts: { [childId]: "why?" } });
    renderPane(<SideChatPane childId={childId} />);

    await waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        "why?",
        "agent_side",
        undefined,
        expect.objectContaining({ pinnedConversationId: childId }),
      ),
    );
    await waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ["session", childId] }),
    );
  });

  it("re-reads the child's labels after a send settles", async () => {
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    act(() => conversationRegistry.acquire(childId).setState({ sessionStatus: "idle" }));
    renderPane(<SideChatPane childId={childId} />);

    fireEvent.change(screen.getByTestId("side-chat-input"), { target: { value: "hi" } });
    fireEvent.keyDown(screen.getByTestId("side-chat-input"), { key: "Enter" });

    await waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ["session", childId] }),
    );
  });
});

describe("side-chat composer auto-grow", () => {
  // TRIUNE-FULL-AUDIT-7e361843e24155
  it.skip("shows the full reply after a seeded pending quote", () => {
    useChatStore.setState({ sideChatDrafts: { "pending:quoted": "Quoted passage" } });
    renderPane(<SideChatPane childId="pending:quoted" />);
    const input = screen.getByTestId("side-chat-input");
    input.style.lineHeight = "20px";
    input.style.padding = "0px";
    Object.defineProperty(input, "scrollHeight", { value: 500 });
    fireEvent.change(input, { target: { value: "Long answer\n".repeat(25) } });
    expect(input).toHaveStyle({ height: "500px" });
  });

  // TRIUNE-FULL-AUDIT-ede66d680e0c19
  it.skip("applies auto-grow to the text input so it grows with its content", () => {
    renderPane(<SideChatPane childId={childId} />);
    const input = screen.getByTestId("side-chat-input") as HTMLTextAreaElement;
    // useAutoGrowTextarea sets style.height="auto" during its initial measure
    // when scrollHeight is 0 (jsdom has no layout). A textarea that doesn't
    // have auto-grow wired up keeps style.height="" (the browser default).
    expect(input.style.height).toBe("auto");
  });
});

describe("side-chat slash commands", () => {
  const review = { name: "review", description: "Review code" };

  function typeSlash(value: string) {
    const input = screen.getByTestId("side-chat-input");
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value } });
    return input as HTMLTextAreaElement;
  }

  it("offers the child's skills when typing / in a live side chat", () => {
    conversationRegistry.acquire(childId).setState({ sessionHarness: "claude-sdk" });
    skillsFixture.current = { skills: [review], skillsStatus: "ready" };
    renderPane(<SideChatPane childId={childId} />);
    const input = typeSlash("/");
    const row = screen.getByTestId("slash-menu-item-review");
    expect(row).toBeVisible();
    // The menu lists the local /help built-in alongside the session's skills.
    expect(screen.getByTestId("slash-menu-item-help")).toBeVisible();
    // Choosing a row completes the command into the draft instead of sending.
    fireEvent.click(row);
    expect(input.value.startsWith("/review")).toBe(true);
    expect(send).not.toHaveBeenCalled();
    expect(sendSlashCommand).not.toHaveBeenCalled();
  });

  it.each(["idle", "running"] as const)(
    "routes a known skill through the slash_command path on an in-process harness (%s)",
    (sessionStatus) => {
      conversationRegistry
        .acquire(childId)
        .setState({ sessionHarness: "claude-sdk", sessionStatus });
      skillsFixture.current = { skills: [review], skillsStatus: "ready" };
      renderPane(<SideChatPane childId={childId} />);
      typeSlash("/review 123");
      fireEvent.click(screen.getByTestId("side-chat-send"));
      expect(sendSlashCommand).toHaveBeenCalledExactlyOnceWith(
        "review",
        "123",
        "agent_side",
        expect.objectContaining({ pinnedConversationId: childId }),
      );
      expect(send).not.toHaveBeenCalled();
      expect(useChatStore.getState().sideChatComposers[childId]).toBeUndefined();
    },
  );

  it("prefers a multi-word skill over a built-in matching only its first word", () => {
    conversationRegistry
      .acquire(childId)
      .setState({ sessionHarness: "claude-sdk", sessionStatus: "idle" });
    const helpDesk = { name: "help desk", description: "Open a help-desk ticket" };
    skillsFixture.current = { skills: [helpDesk], skillsStatus: "ready" };
    renderPane(<SideChatPane childId={childId} />);
    typeSlash("/help desk summarize");
    fireEvent.click(screen.getByTestId("side-chat-send"));
    // "/help desk" is a catalog skill whose first word collides with the /help
    // built-in; the multi-word skill wins and dispatches instead of showing help.
    expect(sendSlashCommand).toHaveBeenCalledExactlyOnceWith(
      "help desk",
      "summarize",
      "agent_side",
      expect.objectContaining({ pinnedConversationId: childId }),
    );
    expect(send).not.toHaveBeenCalled();
    expect(screen.queryByText(/Show available slash commands/)).toBeNull();
  });

  it("shows the built-in /help, not a skill that collides with its exact name", () => {
    conversationRegistry
      .acquire(childId)
      .setState({ sessionHarness: "claude-sdk", sessionStatus: "idle" });
    // A catalog skill literally named "help" can never run — the built-in wins —
    // so the menu must advertise the built-in, not the skill's description.
    skillsFixture.current = {
      skills: [{ name: "help", description: "Run the help skill" }],
      skillsStatus: "ready",
    };
    renderPane(<SideChatPane childId={childId} />);
    typeSlash("/");
    expect(screen.getByTestId("slash-menu-item-help")).toHaveTextContent(
      "Show available slash commands",
    );
    expect(screen.queryByText(/Run the help skill/)).toBeNull();
    // Submitting /help runs the built-in locally; the skill is never dispatched.
    typeSlash("/help");
    fireEvent.click(screen.getByTestId("side-chat-send"));
    expect(screen.getAllByText(/Show available slash commands/).length).toBeGreaterThan(0);
    expect(sendSlashCommand).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("treats a still-loading parent lookup as skill discovery in flight", () => {
    conversationRegistry
      .acquire(childId)
      .setState({ sessionHarness: "claude-sdk", sessionStatus: "idle" });
    // The child names its parent, but that snapshot is still loading, so the skill
    // target is unresolved. Reporting discovery as in-flight (not "unavailable")
    // is what later gates a quickly typed /skill from going out as plaintext.
    sessionLabels.current = { "triune.side_chat.source_id": "conv_parent" };
    loadingSession.id = "conv_parent";
    skillsFixture.current = { skills: [], skillsStatus: "loading" };
    renderPane(<SideChatPane childId={childId} />);
    expect(skillsFixture.lastOptions?.starting).toBe(true);
    // Submitting a lone command while discovery is in flight holds it locally
    // instead of leaking "/review" to the agent as plaintext.
    typeSlash("/review");
    fireEvent.click(screen.getByTestId("side-chat-send"));
    expect(send).not.toHaveBeenCalled();
    expect(sendSlashCommand).not.toHaveBeenCalled();
  });

  it("sends a lone command with a quote even while skill discovery loads", () => {
    conversationRegistry
      .acquire(childId)
      .setState({ sessionHarness: "claude-sdk", sessionStatus: "idle" });
    useChatStore.setState({
      sideChatComposers: {
        [childId]: {
          text: "",
          files: [],
          quotes: [{ id: "selection", before: "", text: "a selection" }],
        },
      },
    });
    skillsFixture.current = { skills: [], skillsStatus: "loading" };
    renderPane(<SideChatPane childId={childId} selectionParentId="conv_main" />);
    typeSlash("/review");
    // A quote always routes as an ordinary message, so the discovery hold must
    // not swallow it: the command goes out with the quote instead of stalling.
    fireEvent.click(screen.getByTestId("side-chat-send"));
    expect(send).toHaveBeenCalledExactlyOnceWith(
      "> a selection\n\n/review",
      "agent_side",
      undefined,
      expect.objectContaining({ pinnedConversationId: childId }),
    );
    expect(sendSlashCommand).not.toHaveBeenCalled();
  });

  it.each([
    { label: "a typed skill", input: "/review 123", menuTestId: "slash-menu-item-review" },
    { label: "/help", input: "/help", menuTestId: "slash-menu-item-help" },
  ])("runs $label through the shared native composer", ({ input, menuTestId }) => {
    // beforeEach binds the child to codex-native: the vendor TUI reads the typed
    // text itself, so no menu opens and neither local path runs.
    conversationRegistry.acquire(childId).setState({ sessionStatus: "idle" });
    skillsFixture.current = { skills: [review], skillsStatus: "ready" };
    renderPane(<SideChatPane childId={childId} />);
    typeSlash(input);
    if (input === "/help") {
      expect(screen.getByTestId(menuTestId)).toBeVisible();
      fireEvent.click(screen.getByTestId("side-chat-send"));
      expect(send).not.toHaveBeenCalled();
      expect(sendSlashCommand).not.toHaveBeenCalled();
      return;
    }
    expect(screen.queryByTestId(menuTestId)).toBeNull();
    fireEvent.click(screen.getByTestId("side-chat-send"));
    expect(send).toHaveBeenCalledExactlyOnceWith(
      input,
      "agent_side",
      undefined,
      expect.objectContaining({ pinnedConversationId: childId }),
    );
    expect(sendSlashCommand).not.toHaveBeenCalled();
  });

  it("handles /help locally instead of forwarding it to the agent", () => {
    conversationRegistry
      .acquire(childId)
      .setState({ sessionHarness: "claude-sdk", sessionStatus: "idle" });
    skillsFixture.current = { skills: [review], skillsStatus: "ready" };
    renderPane(<SideChatPane childId={childId} />);
    typeSlash("/help");
    fireEvent.click(screen.getByTestId("side-chat-send"));
    expect(send).not.toHaveBeenCalled();
    expect(sendSlashCommand).not.toHaveBeenCalled();
    expect(screen.getAllByText(/Show available slash commands/).length).toBeGreaterThan(0);
  });

  it("runs /help locally when its menu row is chosen, without sending", () => {
    conversationRegistry
      .acquire(childId)
      .setState({ sessionHarness: "claude-sdk", sessionStatus: "idle" });
    skillsFixture.current = { skills: [review], skillsStatus: "ready" };
    renderPane(<SideChatPane childId={childId} />);
    typeSlash("/help");
    fireEvent.click(screen.getByTestId("slash-menu-item-help"));
    // Choosing the built-in row runs it in place: the menu closes to the local
    // notice and neither send path is used.
    expect(screen.queryByTestId("slash-menu-item-help")).toBeNull();
    expect(screen.getAllByText(/Show available slash commands/).length).toBeGreaterThan(0);
    expect(send).not.toHaveBeenCalled();
    expect(sendSlashCommand).not.toHaveBeenCalled();
  });

  it("fills the draft with a built-in on Tab instead of running it", () => {
    conversationRegistry.acquire(childId).setState({ sessionHarness: "claude-sdk" });
    skillsFixture.current = { skills: [review], skillsStatus: "ready" };
    renderPane(<SideChatPane childId={childId} />);
    const input = typeSlash("/help");
    expect(screen.getByTestId("slash-menu-item-help")).toBeVisible();
    fireEvent.keyDown(input, { key: "Tab" });
    // Running /help would clear the draft; Tab instead leaves the completed
    // command text so the user can edit it before sending.
    expect(input.value.startsWith("/help")).toBe(true);
    expect(send).not.toHaveBeenCalled();
    expect(sendSlashCommand).not.toHaveBeenCalled();
  });

  it("keeps the menu closed on a pending tab that has no session yet", () => {
    skillsFixture.current = { skills: [review], skillsStatus: "ready" };
    renderPane(
      <SideChatPane childId="pending:side" onStart={vi.fn().mockResolvedValue(undefined)} />,
    );
    typeSlash("/");
    expect(screen.queryByTestId("slash-menu-item-review")).toBeNull();
  });
});

it("restores failed sends with their original attachments and quotes", async () => {
  const entry = conversationRegistry.acquire(childId);
  const file = new File(["notes"], "notes.txt", { type: "text/plain" });
  const replyDraft: StoredReplyDraft = {
    version: 1,
    quotes: [{ before: "Introduction", text: "Quoted" }],
    text: "Retry this",
  };
  const text = serializeReplyDraft(replyDraft);
  const failed = {
    conversationId: childId,
    text,
    replyDraft,
    files: [file],
    stableId: "retry-stable",
  };
  entry.setState({
    sessionStatus: "idle",
    abortController: new AbortController(),
    failedSendDraft: failed,
  });
  useChatStore.setState({ send: initialStoreState.send });
  renderPane(
    <StrictMode>
      <SideChatPane childId={childId} />
    </StrictMode>,
  );
  expect(screen.getByTestId("side-chat-input")).toHaveValue("Retry this");
  expect(screen.getByTestId("composer-reply-quote")).toHaveTextContent("Quoted");
  expect(entry.getState().failedSendDraft).toBeNull();
  expect(getSessionDraft(childId)?.files ?? []).toEqual([file]);
  const verifyTarget = vi.spyOn(sessionsApi, "getSessionSlim").mockResolvedValue({
    id: childId,
    status: "idle",
  } as Awaited<ReturnType<typeof sessionsApi.getSessionSlim>>);
  vi.spyOn(filesApi, "uploadFile").mockResolvedValue({
    id: "uploaded",
    filename: file.name,
    bytes: 5,
    created_at: 0,
  });
  const post = vi.spyOn(sessionsApi, "postEvent").mockResolvedValue({ queued: true });
  act(() => entry.setState({ abortController: new AbortController() }));
  fireEvent.click(screen.getByTestId("side-chat-send"));
  await waitFor(() => expect(post).toHaveBeenCalledOnce());
  expect(verifyTarget).toHaveBeenCalledWith(childId);
  expect(post.mock.calls[0][0]).toBe(childId);
  expect(post.mock.calls[0][1]).toMatchObject({
    data: {
      stable_id: "retry-stable",
      content: [
        { type: "input_file", file_id: "uploaded" },
        { type: "input_text", text },
      ],
    },
  });
  expect(screen.getByTestId("side-chat-input")).toHaveValue("");
});

function oversizedFile(): File {
  const file = new File(["bad"], "oversized.bin", { type: "application/octet-stream" });
  Object.defineProperty(file, "size", {
    value: ATTACHMENT_SIZE_LIMITS_MB.file * 1024 * 1024 + 1,
  });
  return file;
}

it.each(["none", "text", "files", "quote", "rejected-file"] as const)(
  "retracts a delivered draft only while unchanged: %s",
  (edit) => {
    const entry = conversationRegistry.acquire(childId);
    const file = new File(["notes"], "notes.txt", { type: "text/plain" });
    const replyDraft: StoredReplyDraft = {
      version: 1,
      quotes: [{ before: "", text: "Quoted passage" }],
      text: "Retry",
    };
    entry.setState({
      failedSendDraft: {
        conversationId: childId,
        text: serializeReplyDraft(replyDraft),
        replyDraft,
        files: edit === "rejected-file" ? [oversizedFile()] : [file],
        stableId: "stable",
      },
    });
    renderPane(<SideChatPane childId={childId} />);
    expect(screen.getByTestId("side-chat-input")).toHaveValue("Retry");
    expect(screen.getByTestId("composer-reply-quote")).toHaveTextContent("Quoted passage");
    expect(getSessionDraft(childId)?.files).toEqual(edit === "rejected-file" ? [] : [file]);
    if (edit === "text")
      fireEvent.change(screen.getByTestId("side-chat-input"), { target: { value: "Edited" } });
    if (edit === "files")
      fireEvent.click(screen.getByRole("button", { name: /remove.*notes.txt/i }));
    if (edit === "quote") act(() => insertQuoteDraft(childId, "New quote", true));
    const restored = entry.getState().restoredSendDraft;
    expect(restored).toMatchObject({ stableId: "stable", delivered: false });
    act(() => entry.setState({ restoredSendDraft: { ...restored!, delivered: true } }));

    if (edit === "none" || edit === "rejected-file") {
      expect(screen.getByTestId("side-chat-input")).toHaveValue("");
      expect(screen.queryByTestId("composer-reply-quote")).toBeNull();
      expect(getSessionDraft(childId)).toBeUndefined();
    } else {
      expect(screen.getByTestId("side-chat-input")).toHaveValue(
        { text: "Edited", files: "Retry", quote: "" }[edit],
      );
      expect(
        screen.getAllByTestId("composer-reply-quote").map((quote) => quote.textContent),
      ).toEqual(edit === "quote" ? ["Quoted passage", "New quote"] : ["Quoted passage"]);
      expect(getSessionDraft(childId)).toMatchObject({
        text: {
          text: "> Quoted passage\n\nEdited",
          files: "> Quoted passage\n\nRetry",
          quote: "> Quoted passage\n\nRetry\n\n> New quote",
        }[edit],
        files: edit === "files" ? [] : [file],
      });
    }
    expect(entry.getState().restoredSendDraft).toBeNull();
  },
);

it.each([false, true])(
  "revalidates recovered files and preserves newer quoted drafts: %s",
  async (hasNewDraft) => {
    const entry = conversationRegistry.acquire(childId);
    const rejectedFile = oversizedFile();
    entry.setState({ sessionStatus: "idle", abortController: new AbortController() });
    useChatStore.setState({ send: initialStoreState.send });
    renderPane(<SideChatPane childId={childId} />);
    if (hasNewDraft) act(() => insertQuoteDraft(childId, "New quote", true));
    act(() =>
      entry.setState({
        failedSendDraft: {
          conversationId: childId,
          text: "Retry",
          files: [rejectedFile],
          stableId: "stable",
        },
      }),
    );
    expect(screen.getByTestId("side-chat-input")).toHaveValue(hasNewDraft ? "" : "Retry");
    expect(getSessionDraft(childId)?.files ?? []).toEqual([]);
    expect(entry.getState().pendingRetryStableId).toBeNull();
    if (hasNewDraft)
      expect(screen.getByTestId("composer-reply-quote")).toHaveTextContent("New quote");
    else {
      expect(screen.getByText(/oversized\.bin.*too large/)).toBeInTheDocument();
      const post = vi.spyOn(sessionsApi, "postEvent").mockResolvedValue({ queued: true });
      fireEvent.click(screen.getByTestId("side-chat-send"));
      await waitFor(() => expect(post).toHaveBeenCalledOnce());
      expect(post.mock.calls[0][1]).toMatchObject({ data: { stable_id: expect.any(String) } });
      expect(post.mock.calls[0][1]).not.toMatchObject({ data: { stable_id: "stable" } });
    }
  },
);
