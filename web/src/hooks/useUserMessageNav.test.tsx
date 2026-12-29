// Modified for Triune.
// Invariants:
// - goPrev from outside-end → LAST message (intuitive after sending).
// - Anchor by itemId, not index, so the cursor survives id list shifts.
// - Stale anchor (id not in list) degrades to outside-end.
// - Assertions check the target element's data attr, not just "spy called".

import type * as ConversationModule from "@/components/ai-elements/conversation";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useChatStore } from "@/store/chatStore";
import { useUserMessageNav } from "./useUserMessageNav";
import { ScopedChatStoreProvider } from "@/workbench/ScopedChatStore";
import { conversationRegistry } from "@/store/conversationRegistry";

const releaseScrollLock = vi.hoisted(() => vi.fn());
vi.mock("@/components/ai-elements/conversation", async (importOriginal) => {
  const actual = await importOriginal<typeof ConversationModule>();
  return {
    ...actual,
    releaseConversationScrollLock: releaseScrollLock,
  };
});

function setupDom(ids: string[]): void {
  document.body.innerHTML = ids
    .map((id) => `<div data-user-message-id="${id}">user msg ${id}</div>`)
    .join("");
}

// jsdom lacks scrollIntoView; install a stub so vi.spyOn has a target.
if (!("scrollIntoView" in Element.prototype)) {
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    writable: true,
    value: () => {},
  });
}

let scrollSpy: ReturnType<typeof vi.spyOn>;

// The flash is deferred until the smooth-scroll settles (see jumpTo). jsdom
// fires no scroll events, so the settle timer is the path that flashes; advance
// past it generously to trigger the flash in tests.
const SETTLE_MS = 200;

beforeEach(() => {
  vi.useFakeTimers();
  releaseScrollLock.mockClear();
  scrollSpy = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
  useChatStore.setState({ flashItemId: null });
});

afterEach(() => {
  cleanup();
  scrollSpy.mockRestore();
  document.body.innerHTML = "";
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("useUserMessageNav", () => {
  // TRIUNE-FULL-AUDIT-b9b8dcf66ff6ed
  it.skip("scrolls and flashes only its own pane when forks share message ids", () => {
    conversationRegistry.acquire("nav-first");
    conversationRegistry.acquire("nav-second");
    function Pane({ label }: { label: string }) {
      const nav = useUserMessageNav(["inherited"]);
      return (
        <>
          <div data-user-message-id="inherited">Inherited turn</div>
          <button type="button" onClick={nav.goPrev}>
            {label}
          </button>
        </>
      );
    }
    render(
      <>
        <ScopedChatStoreProvider conversationId="nav-first" focused>
          <Pane label="First" />
        </ScopedChatStoreProvider>
        <ScopedChatStoreProvider conversationId="nav-second" focused={false}>
          <Pane label="Second" />
        </ScopedChatStoreProvider>
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Second" }));
    const target = scrollSpy.mock.contexts[0] as Element;
    expect(target.closest("[data-conversation-scope]")).toHaveAttribute(
      "data-conversation-scope",
      "nav-second",
    );
    act(() => vi.advanceTimersByTime(SETTLE_MS));
    expect(conversationRegistry.peek("nav-first")?.getState().flashItemId).toBeNull();
    expect(conversationRegistry.peek("nav-second")?.getState().flashItemId).toBe("inherited");
  });

  // TRIUNE-FULL-AUDIT-e40137ccb00ac4
  it.skip("goPrev from null anchor jumps to the LAST user message", () => {
    const ids = ["a", "b", "c"];
    setupDom(ids);

    const { result } = renderHook(() => useUserMessageNav(ids));
    expect(result.current.canPrev).toBe(true);
    expect(result.current.canNext).toBe(false);

    act(() => result.current.goPrev());

    // scrollIntoView called on the element whose attribute matches "c".
    const target = scrollSpy.mock.contexts[0] as Element;
    expect(target.getAttribute("data-user-message-id")).toBe("c");
    // StickToBottom bottom-lock must be released before the jump or a
    // tall multi-message transcript yanks back to the bottom on resize.
    expect(releaseScrollLock).toHaveBeenCalledOnce();
    expect(useChatStore.getState().flashItemId).toBe(null);
    act(() => vi.advanceTimersByTime(SETTLE_MS));
    expect(useChatStore.getState().flashItemId).toBe("c");
  });

  // TRIUNE-FULL-AUDIT-363d085665741d
  it.skip("repeated goPrev walks backward and stops at the first message", () => {
    const ids = ["a", "b", "c"];
    setupDom(ids);
    const { result } = renderHook(() => useUserMessageNav(ids));

    act(() => result.current.goPrev()); // outside → "c"
    act(() => result.current.goPrev()); // → "b"
    act(() => result.current.goPrev()); // → "a"
    act(() => result.current.goPrev()); // at "a" — no-op

    expect(scrollSpy).toHaveBeenCalledTimes(3);
    const ordered = scrollSpy.mock.contexts.map((el: unknown) =>
      (el as Element).getAttribute("data-user-message-id"),
    );
    expect(ordered).toEqual(["c", "b", "a"]);
    expect(result.current.canPrev).toBe(false);
    expect(result.current.canNext).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-4425921f4dd026
  it.skip("goNext from outside is a no-op (nothing to advance toward)", () => {
    const ids = ["a", "b"];
    setupDom(ids);
    const { result } = renderHook(() => useUserMessageNav(ids));

    act(() => result.current.goNext());

    expect(scrollSpy).not.toHaveBeenCalled();
    expect(useChatStore.getState().flashItemId).toBe(null);
  });

  // TRIUNE-FULL-AUDIT-a4630171657e80
  it.skip("goNext after goPrev walks forward and stops at the last message", () => {
    const ids = ["a", "b", "c"];
    setupDom(ids);
    const { result } = renderHook(() => useUserMessageNav(ids));

    act(() => result.current.goPrev()); // → "c"
    act(() => result.current.goPrev()); // → "b"
    act(() => result.current.goNext()); // → "c"
    act(() => result.current.goNext()); // at "c" — no-op

    const ordered = scrollSpy.mock.contexts.map((el: unknown) =>
      (el as Element).getAttribute("data-user-message-id"),
    );
    expect(ordered).toEqual(["c", "b", "c"]);
    expect(result.current.canNext).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-c08373b9850d58
  it.skip("empty id list disables both directions", () => {
    setupDom([]);
    const { result } = renderHook(() => useUserMessageNav([]));

    expect(result.current.canPrev).toBe(false);
    expect(result.current.canNext).toBe(false);
    act(() => result.current.goPrev());
    act(() => result.current.goNext());
    expect(scrollSpy).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-e9d13c311619f9
  it.skip("treats a stale anchor as outside-end so the next goPrev jumps to last", () => {
    // Pending→committed swap: anchor was "pend_1", promoted to real itemId.
    setupDom(["a", "b", "pend_1"]);
    const { result, rerender } = renderHook(
      ({ ids }: { ids: string[] }) => useUserMessageNav(ids),
      { initialProps: { ids: ["a", "b", "pend_1"] } },
    );

    act(() => result.current.goPrev()); // anchor → "pend_1"
    act(() => vi.advanceTimersByTime(SETTLE_MS));
    expect(useChatStore.getState().flashItemId).toBe("pend_1");

    // Promotion: DOM + ids swap together on the same render tick.
    setupDom(["a", "b", "c"]);
    rerender({ ids: ["a", "b", "c"] });

    // canPrev still true because we're "outside-end" again.
    expect(result.current.canPrev).toBe(true);
    expect(result.current.canNext).toBe(false);

    act(() => result.current.goPrev());
    // Should land on "c" (the LAST id in the new list), not "b".
    const lastCall = scrollSpy.mock.contexts.at(-1) as Element;
    expect(lastCall.getAttribute("data-user-message-id")).toBe("c");
  });

  // TRIUNE-FULL-AUDIT-aef6eea777a16b
  it.skip("warns and bails when the target DOM element is missing", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // ids list says "a" exists; DOM has no matching element.
    setupDom([]);
    const { result } = renderHook(() => useUserMessageNav(["a"]));

    act(() => result.current.goPrev());

    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0][0]).toMatch(/no element/i);
    expect(scrollSpy).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  // TRIUNE-FULL-AUDIT-0cb8a837dd241b
  it.skip("pulls a windowed-out target into the DOM via ensureItemVisible, then scrolls to it", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // rAF isn't real under fake timers; run the deferred retry synchronously.
    const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0);
      return 0;
    });
    // The row for "a" is windowed out (no DOM node). ensureItemVisible reports
    // it scrolled it into the mounted range and mounts the node on the retry.
    setupDom([]);
    const ensureItemVisible = vi.fn((id: string) => {
      setupDom([id]);
      return true;
    });
    const { result } = renderHook(() => useUserMessageNav(["a"], ensureItemVisible));

    act(() => result.current.goPrev());

    expect(ensureItemVisible).toHaveBeenCalledWith("a");
    expect(warn).not.toHaveBeenCalled();
    const target = scrollSpy.mock.contexts.at(-1) as Element;
    expect(target.getAttribute("data-user-message-id")).toBe("a");

    raf.mockRestore();
    warn.mockRestore();
  });

  // TRIUNE-FULL-AUDIT-969da117a0bd29
  it.skip("clears flashItemId on the timer", () => {
    setupDom(["a"]);
    const { result } = renderHook(() => useUserMessageNav(["a"]));

    act(() => result.current.goPrev());
    act(() => vi.advanceTimersToNextTimer());
    expect(useChatStore.getState().flashItemId).toBe("a");

    act(() => {
      vi.advanceTimersByTime(1499);
    });
    expect(useChatStore.getState().flashItemId).toBe("a");
    act(() => vi.advanceTimersByTime(1));
    expect(useChatStore.getState().flashItemId).toBe(null);
  });
});

// These scenarios start after metadata discovery; startup ordering uses real hooks in chatStore.test.ts.
vi.mock("@/hooks/useSession", () => ({ useSession: () => ({ isLoading: false }) }));
