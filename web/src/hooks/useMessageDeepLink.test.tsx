// Modified for Triune; inherited notices remain applicable.
import type * as ConversationModule from "@/components/ai-elements/conversation";
import { act, fireEvent, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { useState, type ReactNode } from "react";
import { TerminalFirstContextProvider } from "@/shell/TerminalFirstContext";
import { useChatStore } from "@/store/chatStore";
import type * as ChatStoreModule from "@/store/chatStore";
import { useMessageDeepLink, useMessageDeepLinkChatView } from "./useMessageDeepLink";
import { requestQuote, useQuoteTarget } from "./useQuoteNavigation";

const releaseScrollLock = vi.hoisted(() => vi.fn());
const revealHistory = vi.hoisted(() => vi.fn());
vi.mock("@/store/chatStore", async (importOriginal) => ({
  ...(await importOriginal<typeof ChatStoreModule>()),
  revealConversationHistoryItem: revealHistory,
}));
vi.mock("@/components/ai-elements/conversation", async (importOriginal) => {
  const actual = await importOriginal<typeof ConversationModule>();
  return {
    ...actual,
    releaseConversationScrollLock: releaseScrollLock,
  };
});

if (!("scrollIntoView" in Element.prototype)) {
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    writable: true,
    value: () => {},
  });
}

const SETTLE_MS = 200;

function wrapperFor(path: string) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/c/:conversationId" element={children} />
          <Route path="/c/:conversationId/m/:messageId" element={children} />
        </Routes>
      </MemoryRouter>
    );
  };
}

function terminalWrapperFor(path: string) {
  const Router = wrapperFor(path);
  return function Wrapper({ children }: { children: ReactNode }) {
    const [view, setView] = useState<"chat" | "terminal">("terminal");
    return (
      <Router>
        <TerminalFirstContextProvider
          value={{
            isClaudeNative: false,
            isNativeWrapper: false,
            isTerminalFirst: true,
            isShellView: false,
            view,
            setView,
            terminalViewKey: null,
            terminalsAvailable: true,
            terminalStartingUp: false,
          }}
        >
          {children}
          {view === "chat" ? (
            <>
              <div data-message-id="msg_1">hello</div>
              <button type="button" onClick={() => setView("terminal")}>
                Terminal
              </button>
            </>
          ) : (
            <div>Terminal view</div>
          )}
        </TerminalFirstContextProvider>
      </Router>
    );
  };
}

describe("useMessageDeepLink", () => {
  let scrollSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    releaseScrollLock.mockClear();
    revealHistory.mockReset().mockResolvedValue(false);
    scrollSpy = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    useChatStore.setState({
      flashItemId: null,
      loadingConversation: false,
      hasMoreHistory: false,
      loadingMoreHistory: false,
      historyGeneration: 0,
    });
    document.body.innerHTML = "";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    scrollSpy.mockRestore();
    document.body.innerHTML = "";
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it.each(["/c/conv_1/m/msg_1", "/c/conv_1?message=msg_1"])("opens the message from %s", (path) => {
    document.body.innerHTML = `<div data-message-id="msg_1">hello</div>`;
    renderHook(() => useMessageDeepLink("conv_1"), {
      wrapper: wrapperFor(path),
    });

    expect(scrollSpy).toHaveBeenCalledOnce();
    expect(releaseScrollLock).toHaveBeenCalledOnce();
    const target = scrollSpy.mock.contexts[0] as Element;
    expect(target.getAttribute("data-message-id")).toBe("msg_1");
    act(() => vi.advanceTimersByTime(SETTLE_MS));
    expect(useChatStore.getState().flashItemId).toBe("msg_1");
  });

  it("reacquires a virtual message displaced by row measurement without flashing early", () => {
    document.body.innerHTML =
      '<div id="container"><div class="transcript-hide-native-scrollbar" style="overflow-y:auto"></div></div>';
    const container = document.getElementById("container")!;
    const scroller = container.firstElementChild as HTMLElement;
    const target = document.createElement("div");
    target.dataset.messageId = "msg_1";
    scroller.getBoundingClientRect = () => new DOMRect(0, 0, 400, 400);
    target.getBoundingClientRect = () => new DOMRect(0, 600 - scroller.scrollTop, 400, 40);
    const mount = vi.fn(() => {
      scroller.append(target);
      return true;
    });
    renderHook(() => useMessageDeepLink("conv_1", { container, ensureMessageVisible: mount }), {
      wrapper: wrapperFor("/c/conv_1?message=msg_1"),
    });
    expect(mount).toHaveBeenCalledOnce();
    target.remove();
    act(() => vi.advanceTimersByTime(100));
    expect(mount).toHaveBeenCalledTimes(2);
    expect(useChatStore.getState().flashItemId).toBeNull();
    act(() => vi.advanceTimersByTime(SETTLE_MS + 48));
    expect(scroller.scrollTop).toBe(420);
    expect(useChatStore.getState().flashItemId).toBe("msg_1");
  });

  it("mounts the response row, aligns its exact excerpt and expires only its own mark without replaying the old URL", () => {
    const marks = new Map<string, { range: Range }>();
    vi.stubGlobal("CSS", { escape: CSS.escape, highlights: marks });
    vi.stubGlobal(
      "Highlight",
      class {
        range: Range;
        constructor(range: Range) {
          this.range = range;
        }
      },
    );
    document.body.innerHTML =
      '<div id="scroller" style="overflow-y:auto"><p>reader selection</p></div><div data-message-id="old">old URL</div>';
    const scroller = document.getElementById("scroller")!;
    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 400, 400));
    const createRange = document.createRange.bind(document);
    const selection = document.getSelection()!;
    const selected = createRange();
    selected.selectNodeContents(scroller.firstElementChild!);
    selection.removeAllRanges();
    selection.addRange(selected);
    const rangeFactory = vi.spyOn(document, "createRange").mockImplementation(() => {
      const range = createRange();
      range.getBoundingClientRect = () => new DOMRect(0, 910 - scroller.scrollTop, 60, 20);
      return range;
    });
    const ensureMessageVisible = vi.fn(() => true);
    const reveal = vi.fn();
    const target = {
      conversationId: "conv_1",
      itemId: "section",
      viewId: "pane",
      text: "exact text",
    };
    requestQuote(target);
    const { rerender } = renderHook(
      () => {
        const quote = useQuoteTarget("conv_1", "pane", "old");
        useMessageDeepLink("conv_1", {
          quote,
          ensureMessageVisible,
          reveal,
          sources: [{ itemId: "section", rowId: "response", text: "Some **exact** text here." }],
        });
      },
      { wrapper: wrapperFor("/c/conv_1?message=old") },
    );
    expect(ensureMessageVisible).toHaveBeenCalledWith("response", false);
    expect(reveal).toHaveBeenCalledWith("section");
    expect(revealHistory).not.toHaveBeenCalled();
    scroller.insertAdjacentHTML(
      "beforeend",
      '<div data-message-id="response"><div data-search-item-id="section"><p class="message-markdown">Some <strong>exact</strong> text here.</p></div></div>',
    );
    rerender();
    act(() => vi.advanceTimersByTime(SETTLE_MS));
    expect(scroller.scrollTop).toBe(720);
    expect(marks.get("quote-source")?.range.toString()).toBe("exact text");
    expect(selection.toString()).toBe("reader selection");
    act(() => vi.advanceTimersByTime(1100));
    act(() => requestQuote({ ...target }));
    expect(marks.has("quote-source")).toBe(false);
    act(() => vi.advanceTimersByTime(1000));
    expect(marks.get("quote-source")?.range.toString()).toBe("exact text");
    act(() => vi.advanceTimersByTime(16_000));
    expect(marks.has("quote-source")).toBe(false);
    expect(scrollSpy).not.toHaveBeenCalled();
    expect(useChatStore.getState().flashItemId).toBeNull();
    rangeFactory.mockRestore();
  });

  // TRIUNE-FULL-AUDIT-04393e563fc526
  it.skip("consumes a pending URL target when search supersedes it, without replaying on close", () => {
    useChatStore.setState({ hasMoreHistory: true });
    const { rerender } = renderHook(
      ({ superseded }) => useMessageDeepLink("conv_1", { superseded }),
      {
        initialProps: { superseded: true },
        wrapper: wrapperFor("/c/conv_1?message=old"),
      },
    );
    rerender({ superseded: false });
    expect(revealHistory).not.toHaveBeenCalled();
    expect(scrollSpy).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-3945fb67c50703
  it.skip("releases the stick-to-bottom lock before scrolling a tall transcript", () => {
    // Multi-message DOM: target is not the last bubble (the open lands at bottom).
    document.body.innerHTML = `
      <div data-message-id="msg_old">older</div>
      <div data-message-id="msg_mid">middle</div>
      <div data-message-id="msg_new">newest</div>
    `;
    renderHook(() => useMessageDeepLink("conv_1"), {
      wrapper: wrapperFor("/c/conv_1?message=msg_old"),
    });

    expect(releaseScrollLock).toHaveBeenCalledOnce();
    const target = scrollSpy.mock.contexts[0] as Element;
    expect(target.getAttribute("data-message-id")).toBe("msg_old");
    act(() => vi.advanceTimersByTime(SETTLE_MS));
    expect(useChatStore.getState().flashItemId).toBe("msg_old");
  });

  // TRIUNE-FULL-AUDIT-1f555f43bf7b2a
  it.skip("does not restart virtual index navigation for an already mounted message", () => {
    document.body.innerHTML = '<div data-message-id="msg_1">hello</div>';
    const ensureMessageVisible = vi.fn(() => true);
    renderHook(() => useMessageDeepLink("conv_1", { ensureMessageVisible }), {
      wrapper: wrapperFor("/c/conv_1?message=msg_1"),
    });
    expect(scrollSpy).toHaveBeenCalledOnce();
    expect(ensureMessageVisible).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-fe09d07b3f9cdb
  it.skip("requests one bounded reader load per URL target", async () => {
    revealHistory.mockImplementation(async () => {
      useChatStore.setState({ loadingMoreHistory: false, hasMoreHistory: false });
      document.body.innerHTML = `<div data-message-id="old_msg">older</div>`;
      useChatStore.setState((s) => ({ historyGeneration: s.historyGeneration + 1 }));
    });
    useChatStore.setState({
      hasMoreHistory: true,
    });

    const { rerender } = renderHook(() => useMessageDeepLink("conv_1"), {
      wrapper: wrapperFor("/c/conv_1?message=old_msg"),
    });

    expect(revealHistory).toHaveBeenCalledExactlyOnceWith(
      "conv_1",
      "old_msg",
      expect.any(AbortSignal),
    );
    await act(async () => {
      await revealHistory.mock.results[0]?.value;
    });
    // Re-run after history lands.
    rerender();
    expect(scrollSpy).toHaveBeenCalled();
    expect(releaseScrollLock).toHaveBeenCalled();
    const target = scrollSpy.mock.contexts.at(-1) as Element;
    expect(target.getAttribute("data-message-id")).toBe("old_msg");
    expect(revealHistory).toHaveBeenCalledOnce();
  });

  // TRIUNE-FULL-AUDIT-35a5f8c99d205a
  it.skip("does not reissue an unresolved message request on geometry or history changes", async () => {
    useChatStore.setState({ hasMoreHistory: true });
    const { rerender, unmount } = renderHook(
      ({ rangeNonce }) => useMessageDeepLink("conv_1", { rangeNonce }),
      { initialProps: { rangeNonce: 0 }, wrapper: wrapperFor("/c/conv_1?message=missing") },
    );
    await act(async () => {});
    rerender({ rangeNonce: 1 });
    act(() => useChatStore.setState({ historyGeneration: 1 }));
    expect(revealHistory).toHaveBeenCalledOnce();
    const signal = revealHistory.mock.calls[0]![2] as AbortSignal;
    expect(signal.aborted).toBe(false);
    unmount();
    expect(signal.aborted).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-30d4c4c8acecfc
  it.skip("realigns after a virtual-window correction moves the mounted target offscreen", () => {
    document.body.innerHTML =
      '<div id="scroller" style="overflow-y:auto"><div data-message-id="msg_1">hello</div></div>';
    const scroller = document.querySelector<HTMLElement>("#scroller")!;
    const target = document.querySelector<HTMLElement>("[data-message-id]")!;
    let contentTop = 600;
    vi.spyOn(scroller, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(0, 0, 400, 400),
    );
    vi.spyOn(target, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(0, contentTop - scroller.scrollTop, 400, 40),
    );
    renderHook(() => useMessageDeepLink("conv_1"), {
      wrapper: wrapperFor("/c/conv_1?message=msg_1"),
    });
    expect(scroller.scrollTop).toBe(420);
    contentTop += 450;
    act(() => vi.advanceTimersByTime(32));
    expect(scroller.scrollTop).toBe(870);
    act(() => vi.advanceTimersByTime(SETTLE_MS));
    expect(useChatStore.getState().flashItemId).toBe("msg_1");
    expect(scrollSpy).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-96d7e19413fcb5
  it.skip("does nothing when ?message= is absent", () => {
    document.body.innerHTML = `<div data-message-id="msg_1">hello</div>`;
    renderHook(() => useMessageDeepLink("conv_1"), {
      wrapper: wrapperFor("/c/conv_1"),
    });
    expect(scrollSpy).not.toHaveBeenCalled();
    expect(releaseScrollLock).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-95b6e0d16b0a58
  it.skip("waits for the virtualizer and mounts a loaded target before paging history", () => {
    const ensureMessageVisible = vi.fn(() => true);
    useChatStore.setState({ hasMoreHistory: true });
    const { rerender } = renderHook(
      ({ ready, rangeNonce }) =>
        useMessageDeepLink("conv_1", { ready, rangeNonce, ensureMessageVisible }),
      {
        initialProps: { ready: false, rangeNonce: 0 },
        wrapper: wrapperFor("/c/conv_1?message=response_1"),
      },
    );
    expect(ensureMessageVisible).not.toHaveBeenCalled();
    expect(revealHistory).not.toHaveBeenCalled();
    rerender({ ready: true, rangeNonce: 0 });
    expect(ensureMessageVisible).toHaveBeenCalledWith("response_1", false);
    expect(revealHistory).not.toHaveBeenCalled();
    expect(scrollSpy).not.toHaveBeenCalled();

    document.body.innerHTML = '<div data-message-id="response_1">older reply</div>';
    rerender({ ready: true, rangeNonce: 1 });
    expect(scrollSpy).toHaveBeenCalledOnce();
    act(() => vi.advanceTimersByTime(SETTLE_MS));
    expect(useChatStore.getState().flashItemId).toBe("response_1");
  });

  // TRIUNE-FULL-AUDIT-0b9325650e8327
  it.skip("opens Chat before resolving the message, then permits returning to Terminal", () => {
    useChatStore.setState({ hasMoreHistory: true });
    renderHook(
      () => {
        useMessageDeepLinkChatView("conv_1");
        useMessageDeepLink("conv_1");
      },
      {
        wrapper: terminalWrapperFor("/c/conv_1?message=msg_1"),
      },
    );

    expect(screen.getByText("hello")).toBeInTheDocument();
    expect(revealHistory).not.toHaveBeenCalled();
    expect(scrollSpy).toHaveBeenCalledOnce();
    act(() => vi.advanceTimersByTime(SETTLE_MS));
    expect(useChatStore.getState().flashItemId).toBe("msg_1");

    fireEvent.click(screen.getByRole("button", { name: "Terminal" }));
    expect(screen.getByText("Terminal view")).toBeInTheDocument();
    expect(scrollSpy).toHaveBeenCalledOnce();
  });

  // TRIUNE-FULL-AUDIT-6f1c7fb94ea75b
  it.skip("preserves Terminal view without a message link", () => {
    renderHook(
      () => {
        useMessageDeepLinkChatView("conv_1");
        useMessageDeepLink("conv_1");
      },
      {
        wrapper: terminalWrapperFor("/c/conv_1"),
      },
    );
    expect(screen.getByText("Terminal view")).toBeInTheDocument();
    expect(scrollSpy).not.toHaveBeenCalled();
  });
});
