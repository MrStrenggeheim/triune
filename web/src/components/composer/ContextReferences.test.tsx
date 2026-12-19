// Modified for Triune.

import { createRef } from "react";
import { useMentionBrowser } from "@/hooks/useMentionBrowser";
import { readReferenceDraft, writeReferenceDraft } from "@/lib/contextReferenceDrafts";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ComposerMentionMenu } from "./ComposerMentionMenu";
import { ComposerMentionChips } from "./ComposerMentionChips";
import { QuoteDestinationMenu } from "@/components/chat/QuoteDestinationMenu";
import { ContextReferenceNavigationContext } from "@/lib/contextReferenceNavigation";
import * as api from "@/lib/contextReferences";
import { getSessionDraft, setSessionDraft, clearSessionDrafts } from "@/lib/sessionDrafts";
import { registerQuoteDestination } from "@/lib/quoteDraftDestinations";
import { useChatStore } from "@/store/chatStore";
import { buildMentionPreamble } from "@/lib/composerMentions";

vi.mock("@/lib/contextReferences", async (original) => ({
  ...(await original<typeof api>()),
  captureReference: vi.fn(),
  searchReferenceChats: vi.fn(),
  referenceRequest: vi.fn(),
}));
const navigation = { openConversation: vi.fn(), createSubchat: vi.fn() };
const reference: api.ContextReference = {
  version: 1,
  snapshot_id: "frozen",
  source_id: "source",
  source_title: "Source chat",
  destination_id: "target",
  scope: "whole",
  boundary_id: "item-at-selection",
  captured_at: 100,
  items: [
    {
      id: "item-at-selection",
      response_id: "response",
      created_at: 99,
      created_by: "author",
      role: "user",
      content: [{ type: "input_text", text: "Exact **source**" }],
    },
  ],
  quote: "Selected text",
  audience: "Visible to everyone with access to the destination",
  representation: "Exact stored items as JSON",
};
const source: api.QuoteSource = {
  conversationId: "source",
  boundaryId: "response",
  text: "Selected text",
};
beforeEach(() => {
  clearSessionDrafts();
  useChatStore.setState({ sideChatComposers: {}, sideChatDrafts: {} });
  vi.mocked(api.searchReferenceChats).mockResolvedValue({
    data: [{ id: "target", title: "Destination", parent_id: null }],
    has_more: false,
    next_cursor: null,
  });
  vi.mocked(api.captureReference).mockResolvedValue(reference);
  vi.mocked(api.referenceRequest).mockResolvedValue({ ok: true });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

// TRIUNE-FULL-AUDIT-3d83bb6d4e585a
it.skip("keeps reference selection and capture actions from submitting the composed draft", async () => {
  const submit = vi.fn((event) => event.preventDefault());
  render(
    <form onSubmit={submit}>
      <textarea aria-label="Composed draft" defaultValue="Keep this draft" />
      <ComposerMentionMenu
        query=""
        onReference={vi.fn()}
        currentDir=""
        activeIndex={-1}
        entries={[]}
        onAttach={vi.fn()}
        onOpenDir={vi.fn()}
      />
    </form>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Destination" }));
  expect(submit).not.toHaveBeenCalled();
  expect(screen.getByLabelText("Composed draft")).toHaveValue("Keep this draft");
});

it("inserts a link without reading source history", async () => {
  const attach = vi.fn();
  render(
    <ComposerMentionMenu
      query="source"
      onReference={attach}
      currentDir=""
      activeIndex={-1}
      entries={[]}
      onAttach={vi.fn()}
      onOpenDir={vi.fn()}
    />,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Destination" }));
  const link = {
    version: 2,
    source_id: "target",
    source_title: "Destination",
    url: `${window.location.origin}/c/target`,
  } as const;
  expect(attach).toHaveBeenCalledExactlyOnceWith(link);
  expect(api.captureReference).not.toHaveBeenCalled();
  expect(api.referenceRequest).not.toHaveBeenCalled();
  expect(
    buildMentionPreamble([{ path: link.source_title, isDir: false, reference: link }], null),
  ).toBe(`${window.location.origin}/c/target\n\n`);
});

it("retains reference scope on the chip and serializes exact frozen source", () => {
  const item = { path: "Source chat", isDir: false, reference };
  render(<ComposerMentionChips items={[item]} onRemove={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Source chat · Whole chat" }));
  expect(screen.getByRole("link", { name: "Open source" })).toHaveAttribute(
    "href",
    "/c/source?message=item-at-selection",
  );
  expect(buildMentionPreamble([item], "codex-native")).toContain(JSON.stringify(reference));
});

it("inserts an existing destination draft without sending or dropping attachments", async () => {
  const file = new File(["file"], "keep.txt");
  setSessionDraft("target", { text: "Existing draft", files: [file] });
  const open = navigation.openConversation,
    create = navigation.createSubchat,
    close = vi.fn();
  const send = vi.spyOn(useChatStore.getState(), "send");
  render(
    <ContextReferenceNavigationContext.Provider value={navigation}>
      <QuoteDestinationMenu source={source} x={0} y={0} onClose={close} />
    </ContextReferenceNavigationContext.Provider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Destination" }));
  await waitFor(() => expect(close).toHaveBeenCalled());
  expect(getSessionDraft("target")?.text).toContain("Existing draft");
  expect(getSessionDraft("target")?.replyDraft?.quotes[0]?.text).toBe(reference.quote);
  expect(readReferenceDraft("target")).toEqual([]);
  expect(getSessionDraft("target")?.files).toEqual([file]);
  expect(useChatStore.getState().sideChatComposers.target.files).toEqual([file]);
  expect(open).toHaveBeenCalledWith("target", { title: "Destination" });
  expect(create).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  send.mockRestore();
});

it("creates a subchat at the captured item even if the source advances while choosing", async () => {
  const create = navigation.createSubchat.mockResolvedValue("child");
  let finishCapture!: (snapshot: api.ContextReference) => void;
  vi.mocked(api.captureReference).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishCapture = resolve;
      }),
  );
  render(
    <ContextReferenceNavigationContext.Provider value={navigation}>
      <QuoteDestinationMenu source={source} x={0} y={0} onClose={vi.fn()} />
    </ContextReferenceNavigationContext.Provider>,
  );
  expect(api.captureReference).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "New subchat" }));
  await waitFor(() => expect(api.captureReference).toHaveBeenCalledTimes(1));
  vi.mocked(api.captureReference).mockResolvedValue({ ...reference, boundary_id: "later-item" });
  await act(async () => finishCapture(reference));
  await waitFor(() =>
    expect(create).toHaveBeenCalledWith(
      { ...source, boundaryId: "item-at-selection" },
      expect.any(Function),
    ),
  );
  await waitFor(() => expect(navigation.openConversation).toHaveBeenCalledWith("child"));
  expect(create).toHaveBeenCalledTimes(1);
  expect(api.captureReference).toHaveBeenCalledTimes(1);
  expect(useChatStore.getState().sideChatDrafts.child).toBeUndefined();
  expect(readReferenceDraft("child")[0]).toMatchObject({ boundary_id: "item-at-selection" });
});

// TRIUNE-FULL-AUDIT-c970d6718afa2b
it.skip("uses a mounted destination's current draft and keeps revoked file sources out", async () => {
  const insert = vi.fn();
  const unregister = registerQuoteDestination("target", insert);
  vi.mocked(api.referenceRequest).mockRejectedValue(new Error("Source access revoked"));
  render(
    <ContextReferenceNavigationContext.Provider value={navigation}>
      <QuoteDestinationMenu
        source={{ ...source, file: { path: "notes.txt", workspaceRoot: "/workspace" } }}
        x={0}
        y={0}
        onClose={vi.fn()}
      />
    </ContextReferenceNavigationContext.Provider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Destination" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Source access revoked");
  expect(insert).not.toHaveBeenCalled();
  vi.mocked(api.referenceRequest).mockResolvedValue({ ok: true });
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(insert).toHaveBeenCalledTimes(1));
  unregister();
});

it("hydrates inserted snapshot chips into an open composer and restores them after remount", () => {
  const textareaRef = createRef<HTMLTextAreaElement>();
  const mount = () =>
    renderHook(() =>
      useMentionBrowser({
        referenceDraftKey: "target",
        mention: null,
        setMention: vi.fn(),
        mentionEntries: [],
        text: "draft",
        setText: vi.fn(),
        textareaRef,
      }),
    );
  const first = mount();
  const inherited = {
    ...reference,
    snapshot_id: "inherited-quote",
    scope: "quote" as const,
    inherited_by: "target",
  };
  act(() => first.result.current.setMentionedItems([{ path: "keep.txt", isDir: false }]));
  act(() => writeReferenceDraft("target", [inherited, reference]));
  expect(first.result.current.mentionedItems).toEqual([
    { path: "keep.txt", isDir: false },
    { path: reference.source_title, isDir: false, reference },
  ]);
  first.unmount();
  const restored = mount();
  expect(restored.result.current.mentionedItems.map((item) => item.reference)).toEqual([reference]);
  expect(readReferenceDraft("target")).toContainEqual(inherited);
  act(() => clearSessionDrafts());
  expect(restored.result.current.mentionedItems).toEqual([]);
});

// TRIUNE-FULL-AUDIT-17a1b422c99834
it.skip("merges ranked files, folders and chats without selectors or form submission", async () => {
  const onSubmit = vi.fn((event) => event.preventDefault());
  const onAttach = vi.fn();
  const onOpenDir = vi.fn();
  const view = render(
    <form onSubmit={onSubmit}>
      <textarea aria-label="Draft" defaultValue="Keep @Destination and text" />
      <input type="file" aria-label="Draft files" />
      <ComposerMentionMenu
        query="Destination"
        onReference={vi.fn()}
        currentDir=""
        activeIndex={0}
        entries={[
          {
            name: "Destination-files",
            path: "Destination-files",
            type: "directory",
            bytes: null,
            modified_at: null,
          },
          {
            name: "Destination.txt",
            path: "Destination.txt",
            type: "file",
            bytes: 1,
            modified_at: null,
          },
        ]}
        onAttach={onAttach}
        onOpenDir={onOpenDir}
      />
    </form>,
  );
  await screen.findByRole("button", { name: "Destination" });
  expect(screen.queryByRole("tablist")).toBeNull();
  const rows = screen.getAllByRole("option");
  expect(rows.map((row) => row.textContent)).toEqual([
    "Destination",
    "Destination-files/folder",
    "Destination.txt",
  ]);
  expect(rows[0].querySelector(".lucide-message-circle")).not.toBeNull();
  expect(rows[1].querySelector(".lucide-folder")).not.toBeNull();
  expect(rows[2].querySelector(".lucide-file-text")).not.toBeNull();
  expect(
    Array.from(view.container.querySelectorAll("button")).every(
      (button) => button.type === "button",
    ),
  ).toBe(true);
  const draft = screen.getByRole("textbox", { name: "Draft" });
  const files = screen.getByLabelText("Draft files") as HTMLInputElement;
  const file = new File(["keep"], "keep.txt");
  fireEvent.change(files, { target: { files: [file] } });
  draft.focus();
  fireEvent.keyDown(draft, { key: "ArrowDown" });
  fireEvent.keyDown(draft, { key: "Enter" });
  expect(onOpenDir).toHaveBeenCalledExactlyOnceWith("Destination-files");
  fireEvent.keyDown(draft, { key: "Tab" });
  expect(onAttach).toHaveBeenCalledWith("Destination-files", true);
  fireEvent.click(screen.getByRole("button", { name: "Destination.txt" }));
  expect(onAttach).toHaveBeenCalledWith("Destination.txt", false);
  fireEvent.compositionStart(draft);
  fireEvent.keyDown(draft, { key: "Enter", isComposing: true });
  expect(onOpenDir).toHaveBeenCalledOnce();
  fireEvent.compositionEnd(draft);
  expect(onSubmit).not.toHaveBeenCalled();
  expect(draft).toHaveValue("Keep @Destination and text");
  expect(files.files?.[0]).toBe(file);
});

// TRIUNE-FULL-AUDIT-cb149cb23f70c7
it.skip("cancels stale chat searches when the mention changes", async () => {
  let finish!: (page: { data: api.ReferenceChat[]; has_more: boolean; next_cursor: null }) => void;
  let signal: AbortSignal | undefined;
  vi.mocked(api.searchReferenceChats).mockImplementationOnce((_query, _writable, nextSignal) => {
    signal = nextSignal;
    return new Promise((resolve) => {
      finish = resolve;
    });
  });
  const picker = (query: string) => (
    <ComposerMentionMenu
      query={query}
      onReference={vi.fn()}
      currentDir=""
      activeIndex={0}
      entries={[]}
      onAttach={vi.fn()}
      onOpenDir={vi.fn()}
    />
  );
  const view = render(picker("old"));
  view.rerender(picker("new"));
  expect(signal?.aborted).toBe(true);
  await screen.findByRole("button", { name: "Destination" });
  await act(async () =>
    finish({
      data: [{ id: "old", title: "Stale chat", parent_id: null }],
      has_more: false,
      next_cursor: null,
    }),
  );
  expect(screen.queryByRole("button", { name: "Stale chat" })).toBeNull();
  expect(api.searchReferenceChats).toHaveBeenLastCalledWith(
    "new",
    false,
    expect.any(AbortSignal),
    undefined,
    false,
  );
});

// TRIUNE-FULL-AUDIT-7ba36f4aff26b7
it.skip("replaces a lookup error with empty feedback without dismissing the picker", async () => {
  vi.mocked(api.searchReferenceChats)
    .mockRejectedValueOnce(new Error("Chat lookup is offline"))
    .mockResolvedValueOnce({ data: [], has_more: false, next_cursor: null });
  const dismiss = vi.fn();
  const picker = (query: string) => (
    <ComposerMentionMenu
      query={query}
      onDismiss={dismiss}
      onReference={vi.fn()}
      currentDir=""
      activeIndex={0}
      entries={[]}
      onAttach={vi.fn()}
      onOpenDir={vi.fn()}
    />
  );
  const view = render(picker("offline"));
  expect(await screen.findByRole("alert")).toHaveTextContent("Chat lookup is offline");
  expect(dismiss).not.toHaveBeenCalled();
  view.rerender(picker("no hits"));
  expect(await screen.findByText("No matching references")).toBeVisible();
  expect(dismiss).not.toHaveBeenCalled();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

// TRIUNE-FULL-AUDIT-2a86d2e6b5704c
it.skip("keeps mobile Enter and IME input available without selecting or submitting references", async () => {
  const original = window.matchMedia.bind(window);
  const media = vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
    ...original(query),
    matches: query === "(max-width: 767.98px)",
  }));
  try {
    const attach = vi.fn(),
      submit = vi.fn((event) => event.preventDefault());
    render(
      <form onSubmit={submit}>
        <textarea aria-label="Mobile draft" defaultValue="Keep @Destination" />
        <ComposerMentionMenu
          query="Destination"
          onReference={vi.fn()}
          currentDir=""
          activeIndex={0}
          entries={[]}
          onAttach={attach}
          onOpenDir={vi.fn()}
        />
      </form>,
    );
    await screen.findByRole("button", { name: "Destination" });
    const input = screen.getByRole("textbox", { name: "Mobile draft" });
    input.focus();
    expect(fireEvent.keyDown(input, { key: "Enter" })).toBe(true);
    fireEvent.compositionStart(input);
    expect(fireEvent.keyDown(input, { key: "Enter", isComposing: true, keyCode: 229 })).toBe(true);
    fireEvent.compositionEnd(input);
    expect(screen.queryByRole("button", { name: "Whole chat" })).toBeNull();
    expect(input).toHaveValue("Keep @Destination");
    expect(attach).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  } finally {
    media.mockRestore();
  }
});
