// Modified for Triune; inherited notices remain applicable.
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { Profiler, useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UserMessageBlock } from "@/lib/blocks";
import {
  TRANSCRIPT_JUMP_TO_LATEST_EVENT,
  TRANSCRIPT_SCROLLBAR_DRAG_EVENT,
} from "@/lib/chatScrollPreference";
import { useChatStore } from "@/store/chatStore";
import { HistoryAutoLoader, JumpToTopButton, LatestTurnSpacer } from "./ChatPage";

const stickContext = vi.hoisted(() => ({
  scrollRef: { current: null as HTMLElement | null },
  contentRef: { current: null as HTMLElement | null },
  isAtBottom: false,
  scrollToBottom: vi.fn(),
  state: { isAtBottom: false, escapedFromLock: true },
  stopScroll: undefined as (() => void) | undefined,
}));

vi.mock("use-stick-to-bottom", () => ({
  useStickToBottomContext: () => stickContext,
}));

const originalLoadMoreHistory = useChatStore.getState().loadMoreHistory;

function userBlock(id: string, text = id, isMeta = false): UserMessageBlock {
  return {
    type: "user_message",
    userAuthored: !isMeta,
    isMeta,
    ctx: {
      agent: null,
      depth: 0,
      turn: 0,
      timestamp: 0,
      responseId: id,
      itemId: id,
    },
    content: [{ type: "input_text", text }],
  };
}

/**
 * Installs mutable layout metrics on a jsdom element.
 *
 * @param el - Scroll container element used by the mocked StickToBottom context.
 * @param metrics - Mutable scroll state that the test can inspect and update.
 *     `clientHeight` defaults to 0 (jsdom default) so the viewport-fill guard
 *     stays dormant unless a test opts in.
 */
function setScrollMetrics(
  el: HTMLElement,
  metrics: { scrollTop: number; scrollHeight: number; clientHeight?: number },
) {
  Object.defineProperty(el, "scrollTop", {
    configurable: true,
    get: () => metrics.scrollTop,
    set: (value: number) => {
      metrics.scrollTop = value;
    },
  });
  Object.defineProperty(el, "scrollHeight", {
    configurable: true,
    get: () => metrics.scrollHeight,
  });
  Object.defineProperty(el, "clientHeight", {
    configurable: true,
    get: () => metrics.clientHeight ?? 0,
  });
}

/** Drag toward older messages and let post-lift movement settle. */
function fingerDragUpAndSettle(el: HTMLElement) {
  fireEvent.touchStart(el, { touches: [{ clientY: 300 }] });
  fireEvent.touchMove(el, { touches: [{ clientY: 360 }] });
  fireEvent.touchEnd(el, { touches: [] });
  act(() => {
    vi.advanceTimersByTime(200);
  });
}

describe("HistoryAutoLoader", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    stickContext.scrollRef.current = null;
    useChatStore.setState({
      blocks: [userBlock("user_1"), userBlock("user_2")],
      conversationId: "session-1",
      hasMoreHistory: false,
      loadingMoreHistory: false,
      oldestItemId: "item_2",
      historyGeneration: 0,
    });
  });

  afterEach(() => {
    cleanup();
    useChatStore.setState({ loadMoreHistory: originalLoadMoreHistory });
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  // TRIUNE-FULL-AUDIT-8873cc46c2f80c
  it.skip("renders no visible control", () => {
    const { container } = render(<HistoryAutoLoader rowCount={1} />);

    expect(container).toBeEmptyDOMElement();
  });

  // Position across a prepend belongs to the transcript's own hold
  // (VirtualBubbleList), never to this loader: an imperative scrollTop write
  // here cancels in-flight momentum, so a page landing mid-flick used to yank
  // the transcript out from under the reader. These pin it to writing nothing.
  // TRIUNE-FULL-AUDIT-88000a7aea73b8
  it.skip("leaves the scroll offset alone when a page prepends", () => {
    const loadMoreHistory = vi.fn(async () => {
      useChatStore.setState({ loadingMoreHistory: true });
    });
    useChatStore.setState({ hasMoreHistory: true, loadMoreHistory });
    const scrollRoot = document.createElement("div");
    const metrics = { scrollTop: 500, scrollHeight: 1400, clientHeight: 500 };
    setScrollMetrics(scrollRoot, metrics);
    stickContext.scrollRef.current = scrollRoot;

    render(<HistoryAutoLoader rowCount={1} />);
    // Wheel up near the top to trigger an older-history fetch.
    fireEvent.wheel(scrollRoot, { deltaY: -120 });
    metrics.scrollTop = 24;
    fireEvent.scroll(scrollRoot);
    metrics.scrollHeight = 180;
    act(() => {
      useChatStore.setState({
        hasMoreHistory: false,
        loadingMoreHistory: false,
        oldestItemId: "item_1",
      });
    });

    expect(metrics.scrollTop).toBe(24);
  });

  // TRIUNE-FULL-AUDIT-af30a194c201df
  it.skip("leaves the offset alone when the user scrolls again during the request", () => {
    const loadMoreHistory = vi.fn(async () => {
      useChatStore.setState({ loadingMoreHistory: true });
    });
    useChatStore.setState({ hasMoreHistory: true, loadMoreHistory });
    const scrollRoot = document.createElement("div");
    const metrics = { scrollTop: 500, scrollHeight: 1400, clientHeight: 500 };
    setScrollMetrics(scrollRoot, metrics);
    stickContext.scrollRef.current = scrollRoot;

    render(<HistoryAutoLoader rowCount={1} />);
    fireEvent.wheel(scrollRoot, { deltaY: -120 });
    metrics.scrollTop = 499;
    fireEvent.scroll(scrollRoot);
    fireEvent.wheel(scrollRoot, { deltaY: -120 });
    metrics.scrollTop = 0;
    fireEvent.scroll(scrollRoot);

    metrics.scrollHeight = 1800;
    act(() => {
      useChatStore.setState({
        hasMoreHistory: false,
        loadingMoreHistory: false,
        oldestItemId: "item_1",
      });
    });

    expect(metrics.scrollTop).toBe(0);
  });

  // TRIUNE-FULL-AUDIT-71739a692f9fcc
  it.skip("leaves the offset alone across skeleton insertion and removal", () => {
    const scrollRoot = document.createElement("div");
    const metrics = { scrollTop: 500, scrollHeight: 1000 };
    setScrollMetrics(scrollRoot, metrics);
    stickContext.scrollRef.current = scrollRoot;
    const loadMoreHistory = vi.fn(async () => {
      // The loading skeleton prepends 100px before the request settles.
      metrics.scrollHeight = 1100;
      useChatStore.setState({ loadingMoreHistory: true });
    });
    useChatStore.setState({ hasMoreHistory: true, loadMoreHistory });

    render(<HistoryAutoLoader rowCount={1} />);
    fireEvent.wheel(scrollRoot, { deltaY: -120 });
    metrics.scrollTop = 499;
    fireEvent.scroll(scrollRoot);
    expect(metrics.scrollTop).toBe(499);

    // Then replace the 100px skeleton with a page that leaves the content
    // 400px taller overall — still not the loader's to compensate for.
    metrics.scrollTop = 20;
    fireEvent.scroll(scrollRoot);
    metrics.scrollHeight = 1500;
    act(() => {
      useChatStore.setState({
        hasMoreHistory: false,
        loadingMoreHistory: false,
        oldestItemId: "item_1",
      });
    });

    expect(metrics.scrollTop).toBe(20);
  });

  // TRIUNE-FULL-AUDIT-0fa2e983ba13b2
  it.skip("loads older history when the reader wheels up near the top", () => {
    const loadMoreHistory = vi.fn(async () => {});
    useChatStore.setState({ hasMoreHistory: true, loadMoreHistory });
    const scrollRoot = document.createElement("div");
    const metrics = { scrollTop: 500, scrollHeight: 1400, clientHeight: 500 };
    setScrollMetrics(scrollRoot, metrics);
    stickContext.scrollRef.current = scrollRoot;

    render(<HistoryAutoLoader rowCount={1} />);
    fireEvent.wheel(scrollRoot, { deltaY: -120 });
    metrics.scrollTop = 499;
    fireEvent.scroll(scrollRoot);

    expect(loadMoreHistory).toHaveBeenCalledTimes(1);
  });

  it("leaves a nested tool reader in control until its gesture reaches the transcript", () => {
    const loadMoreHistory = vi.fn<typeof originalLoadMoreHistory>(async () => {});
    useChatStore.setState({ hasMoreHistory: true, loadMoreHistory });
    const pane = document.createElement("div");
    const tool = pane.appendChild(document.createElement("div"));
    tool.style.overflowY = "auto";
    setScrollMetrics(pane, { scrollTop: 40, scrollHeight: 1400, clientHeight: 500 });
    setScrollMetrics(tool, { scrollTop: 50, scrollHeight: 400, clientHeight: 120 });
    render(<HistoryAutoLoader scrollElement={pane} rowCount={20} />);

    fireEvent.wheel(tool, { deltaY: -10 });
    fingerDragUpAndSettle(tool);
    expect(loadMoreHistory).not.toHaveBeenCalled();
    tool.scrollTop = 0;
    fireEvent.wheel(tool, { deltaY: -10 });
    expect(loadMoreHistory).toHaveBeenCalledOnce();
  });

  it("requests a reader page three pane heights ahead, only after explicit input", () => {
    const loadMoreHistory = vi.fn<typeof originalLoadMoreHistory>(async () => {});
    useChatStore.setState({ hasMoreHistory: true, loadMoreHistory });
    const pane = document.createElement("div");
    const metrics = { scrollTop: 9000, scrollHeight: 20000, clientHeight: 2000 };
    setScrollMetrics(pane, metrics);
    const renders = vi.fn();
    render(
      <Profiler id="history" onRender={renders}>
        <HistoryAutoLoader scrollElement={pane} rowCount={20} />
      </Profiler>,
    );
    for (const top of [5000, 1000, 6001]) {
      metrics.scrollTop = top;
      fireEvent.scroll(pane);
    }
    fireEvent.wheel(pane, { deltaY: -120, ctrlKey: true });
    fireEvent.wheel(pane, { deltaY: -1, deltaX: 120 });
    fireEvent.wheel(pane, { deltaY: -120 });
    expect(loadMoreHistory).not.toHaveBeenCalled();
    metrics.scrollTop = 6000;
    fireEvent.scroll(pane);
    expect(loadMoreHistory).toHaveBeenCalledTimes(1);
    expect(loadMoreHistory.mock.calls[0][1]?.limit).toBe(100);
    expect(renders).toHaveBeenCalledTimes(1);
  });

  it.each(["older", "newer"] as const)(
    "prepares a historical %s page and switches direction after abort",
    (side) => {
      const pane = document.createElement("div");
      const metrics = { scrollTop: 1750, scrollHeight: 4000, clientHeight: 500 };
      setScrollMetrics(pane, metrics);
      const pageWindow = vi.fn(async (_side: string, _limit: number, _signal: AbortSignal) => true);
      const historyWindow = {
        anchorId: "cited",
        blocks: [],
        loading: null,
        hasOlder: true,
        hasNewer: true,
      };
      const loader = (loading: "older" | "newer" | null) => (
        <HistoryAutoLoader
          rowCount={20}
          scrollElement={pane}
          historyWindow={{ ...historyWindow, loading }}
          pageWindow={pageWindow}
        />
      );
      const { rerender } = render(loader(null));
      const deltaY = side === "older" ? -120 : 120;
      fireEvent.wheel(pane, { deltaY });
      expect(pageWindow).not.toHaveBeenCalled();
      metrics.scrollTop = side === "older" ? 1500 : 2000;
      fireEvent.scroll(pane);
      expect(pageWindow).toHaveBeenCalledExactlyOnceWith(
        side,
        100,
        expect.any(AbortSignal),
        expect.any(Function),
      );
      rerender(loader(side));
      metrics.scrollTop = side === "older" ? 2000 : 1500;
      fireEvent.wheel(pane, { deltaY: -deltaY });
      expect(pageWindow.mock.calls[0][2].aborted).toBe(true);
      expect(pageWindow).toHaveBeenCalledTimes(1);
      rerender(loader(null));
      expect(pageWindow.mock.calls[1][0]).toBe(side === "older" ? "newer" : "older");
    },
  );

  function reader() {
    const pane = document.createElement("div");
    const metrics = { scrollTop: 450, scrollHeight: 1800, clientHeight: 500 };
    setScrollMetrics(pane, metrics);
    const loadMoreHistory = vi.fn<typeof originalLoadMoreHistory>(async () => {
      useChatStore.setState({ loadingMoreHistory: true });
    });
    useChatStore.setState({ hasMoreHistory: true, loadMoreHistory });
    const loader = (rows: number) => <HistoryAutoLoader scrollElement={pane} rowCount={rows} />;
    const { rerender, unmount } = render(loader(1));
    const land = (rows: number, cursor: string) => {
      rerender(loader(rows));
      act(() => useChatStore.setState({ loadingMoreHistory: false, oldestItemId: cursor }));
      act(() => vi.advanceTimersToNextFrame());
    };
    return { pane, metrics, loadMoreHistory, land, unmount };
  }

  it.each(["edge", "settled", "reverse", "jump", "generation", "unmount"])(
    "fetches during touch and releases a deferred prepend on %s",
    async (finish) => {
      const { pane, metrics, loadMoreHistory, unmount } = reader();
      fireEvent.touchStart(pane, { touches: [{ clientY: 100 }] });
      fireEvent.touchMove(pane, { touches: [{ clientY: 105 }] });
      expect(loadMoreHistory).not.toHaveBeenCalled();
      fireEvent.touchMove(pane, { touches: [{ clientY: 150 }] });
      expect(loadMoreHistory).toHaveBeenCalledTimes(1);
      const options = loadMoreHistory.mock.calls[0][1]!;
      fireEvent.touchEnd(pane, { touches: [] });
      metrics.scrollTop = 250;
      fireEvent.scroll(pane);
      const committed = vi.fn();
      const pending = options.beforeCommit!().then(committed);
      await vi.advanceTimersByTimeAsync(80);
      metrics.scrollTop = 100;
      fireEvent.scroll(pane);
      await vi.advanceTimersByTimeAsync(80);
      expect(committed).not.toHaveBeenCalled();
      if (finish === "edge") {
        metrics.scrollTop = 0;
        fireEvent.scroll(pane);
      } else if (finish === "settled") await vi.advanceTimersByTimeAsync(50);
      else if (finish === "reverse") fireEvent.wheel(pane, { deltaY: 30 });
      else if (finish === "jump") fireEvent(pane, new Event(TRANSCRIPT_JUMP_TO_LATEST_EVENT));
      else if (finish === "generation") act(() => useChatStore.setState({ historyGeneration: 1 }));
      else unmount();
      await pending;
      expect(options.signal?.aborted).toBe(!["edge", "settled"].includes(finish));
      expect(metrics.scrollTop).toBe(finish === "edge" ? 0 : 100);
      expect(loadMoreHistory).toHaveBeenCalledTimes(1);
    },
  );

  it("buffers compact turns while reading and stops after the last requested page", () => {
    const { pane, loadMoreHistory, land, metrics } = reader();
    metrics.scrollTop = 1100;
    fireEvent.wheel(pane, { deltaY: -40 });
    act(() => vi.advanceTimersByTime(980));
    metrics.scrollTop = 80;
    fireEvent.wheel(pane, { deltaY: -40 });
    act(() => vi.advanceTimersByTime(20));
    land(3, "compact");
    fireEvent.scroll(pane);
    expect(loadMoreHistory).toHaveBeenCalledTimes(1);
    fireEvent.wheel(pane, { deltaY: -40 });
    expect(loadMoreHistory.mock.calls.map(([, options]) => options?.limit)).toEqual([100, 160]);
    fireEvent.wheel(pane, { deltaY: -40 });
    metrics.scrollHeight = 6000;
    metrics.scrollTop = 2200;
    land(30, "tall");
    expect(loadMoreHistory).toHaveBeenCalledTimes(2);
    act(() => vi.advanceTimersByTime(500));
    metrics.scrollTop = 300;
    fireEvent.scroll(pane);
    expect(loadMoreHistory).toHaveBeenCalledTimes(2);
    fireEvent.wheel(pane, { deltaY: -40 });
    land(31, "visible");
    fireEvent.scroll(pane);
    expect(loadMoreHistory).toHaveBeenCalledTimes(3);
  });

  it("rearms after a declined read and ignores unrelated streaming renders", async () => {
    const pane = document.createElement("div");
    setScrollMetrics(pane, { scrollTop: 0, scrollHeight: 500, clientHeight: 500 });
    const loadMoreHistory = vi.fn<typeof originalLoadMoreHistory>(async () => {});
    useChatStore.setState({ hasMoreHistory: true, loadMoreHistory });
    const loader = (rows: number) => <HistoryAutoLoader scrollElement={pane} rowCount={rows} />;
    const { rerender } = render(loader(5));
    fireEvent.wheel(pane, { deltaY: -10 });
    await loadMoreHistory.mock.results[0].value;
    rerender(loader(6));
    fireEvent.scroll(pane);
    expect(loadMoreHistory).toHaveBeenCalledTimes(1);
    fireEvent.wheel(pane, { deltaY: -10 });
    expect(loadMoreHistory).toHaveBeenCalledTimes(2);
  });

  it("cancels a pending folded refill when jumping before the next layout frame", () => {
    const { pane, loadMoreHistory } = reader();
    fireEvent.wheel(pane, { deltaY: -10 });
    act(() => useChatStore.setState({ loadingMoreHistory: false, oldestItemId: "older" }));
    fireEvent(pane, new Event(TRANSCRIPT_JUMP_TO_LATEST_EVENT));
    fireEvent.scroll(pane);
    act(() => vi.advanceTimersToNextFrame());
    expect(loadMoreHistory).toHaveBeenCalledTimes(1);
  });

  it("seeks across hidden pages within a fixed item budget and resumes on fresh input", () => {
    const { pane, loadMoreHistory, land } = reader();
    fireEvent.wheel(pane, { deltaY: -40 });
    for (let cursor = 0; cursor < 32; cursor++) {
      const before = loadMoreHistory.mock.calls.length;
      land(1, String(cursor));
      if (before === loadMoreHistory.mock.calls.length) break;
    }
    const limits = loadMoreHistory.mock.calls.map(([, options]) => options!.limit);
    expect(limits.length).toBeGreaterThan(1);
    expect(Math.max(...limits)).toBeLessThanOrEqual(160);
    expect(limits.reduce((sum, limit) => sum + limit, 0)).toBe(1240);
    fireEvent.wheel(pane, { deltaY: -20 });
    expect(loadMoreHistory).toHaveBeenCalledTimes(limits.length);
    act(() => vi.advanceTimersByTime(500));
    fireEvent.wheel(pane, { deltaY: -40 });
    land(2, "visible");
    expect(loadMoreHistory).toHaveBeenCalledTimes(limits.length + 1);
  });

  it("stops a failed seek and allows explicit keyboard or scrollbar input to retry", () => {
    const { pane, loadMoreHistory, land } = reader();
    document.body.appendChild(pane);
    fireEvent.keyDown(document.body, { key: "PageUp" });
    fireEvent.pointerDown(pane);
    fireEvent.keyDown(pane, { key: "ArrowUp", ctrlKey: true });
    expect(loadMoreHistory).not.toHaveBeenCalled();
    fireEvent.keyDown(pane, { key: "PageUp" });
    land(1, "item_2");
    expect(loadMoreHistory).toHaveBeenCalledTimes(1);
    fireEvent(
      pane,
      new CustomEvent(TRANSCRIPT_SCROLLBAR_DRAG_EVENT, { detail: { direction: "up" } }),
    );
    expect(loadMoreHistory).toHaveBeenCalledTimes(2);
    pane.remove();
  });

  it.each([4, 1])(
    "measures committed bubble extent between cold pages (expected %i)",
    (expected) => {
      vi.useFakeTimers();
      const pane = document.createElement("div");
      const bubbles = document.createElement("div");
      bubbles.dataset.transcriptBubbles = "";
      pane.append(bubbles);
      setScrollMetrics(pane, { scrollTop: 0, scrollHeight: 9000, clientHeight: 500 });
      let extent = 999;
      vi.spyOn(bubbles, "getBoundingClientRect").mockImplementation(
        () => new DOMRect(0, 0, 300, extent),
      );
      const loadMoreHistory = vi.fn<typeof originalLoadMoreHistory>(async () => {
        useChatStore.setState({ loadingMoreHistory: true });
      });
      useChatStore.setState({
        conversationId: `cold-${expected}`,
        oldestItemId: "first",
        hasMoreHistory: true,
        loadMoreHistory,
      });
      const fill = { remaining: 4 };
      const { unmount } = render(
        <HistoryAutoLoader scrollElement={pane} coldFill={fill} rowCount={1} />,
      );
      expect(loadMoreHistory).not.toHaveBeenCalled();
      for (let index = 0; index < expected; index++) {
        act(() => vi.advanceTimersByTime(32));
        expect(loadMoreHistory).toHaveBeenCalledTimes(index + 1);
        act(() => vi.advanceTimersByTime(64));
        expect(loadMoreHistory).toHaveBeenCalledTimes(index + 1);
        if (expected === 1) extent = 1000;
        act(() =>
          useChatStore.setState({ loadingMoreHistory: false, oldestItemId: String(index) }),
        );
      }
      act(() => vi.advanceTimersByTime(32));
      expect(loadMoreHistory).toHaveBeenCalledTimes(expected);
      const options = loadMoreHistory.mock.calls[0]?.[1];
      expect(options?.limit).toBe(40);
      fireEvent.wheel(pane, { deltaY: -30 });
      expect(loadMoreHistory).toHaveBeenCalledTimes(expected + 1);
      unmount();
      expect(options?.signal?.aborted).toBe(true);
    },
  );

  // TRIUNE-FULL-AUDIT-8d2827e784b291
  it.skip("attaches when the live scroll element becomes available after mount", () => {
    const loadMoreHistory = vi.fn(async () => {});
    useChatStore.setState({ hasMoreHistory: true, loadMoreHistory });
    const scrollRoot = document.createElement("div");
    const metrics = { scrollTop: 600, scrollHeight: 1400, clientHeight: 500 };
    setScrollMetrics(scrollRoot, metrics);
    stickContext.scrollRef.current = null;

    function DeferredScroller() {
      const [scrollElement, setScrollElement] = useState<HTMLElement | null>(null);
      useEffect(() => {
        setScrollElement(scrollRoot);
      }, []);
      return <HistoryAutoLoader scrollElement={scrollElement} rowCount={1} />;
    }

    render(<DeferredScroller />);
    fireEvent.wheel(scrollRoot, { deltaY: -120 });
    metrics.scrollTop = 499;
    fireEvent.scroll(scrollRoot);

    expect(loadMoreHistory).toHaveBeenCalledTimes(1);
  });

  // TRIUNE-FULL-AUDIT-34ab0268c87187
  it.skip("does not page when the live scroll element arrives after mount", () => {
    const loadMoreHistory = vi.fn(async () => {
      useChatStore.setState({ loadingMoreHistory: true });
    });
    useChatStore.setState({
      blocks: [userBlock("latest")],
      hasMoreHistory: true,
      loadMoreHistory,
    });
    const scrollRoot = document.createElement("div");
    setScrollMetrics(scrollRoot, { scrollTop: 600, scrollHeight: 1000, clientHeight: 500 });
    stickContext.scrollRef.current = null;

    function DeferredScroller() {
      const [scrollElement, setScrollElement] = useState<HTMLElement | null>(null);
      useEffect(() => {
        setScrollElement(scrollRoot);
      }, []);
      return <HistoryAutoLoader scrollElement={scrollElement} rowCount={1} />;
    }

    render(<DeferredScroller />);

    // The scroll element attaching is not a reader scrolling. Paging here
    // made a freshly opened session keep fetching on its own.
    expect(loadMoreHistory).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-dbb329295f610d
  it.skip("keeps loading after reaching the top during an in-flight fetch", () => {
    const loadMoreHistory = vi.fn(async () => {
      useChatStore.setState({ loadingMoreHistory: true });
    });
    useChatStore.setState({ hasMoreHistory: true, loadMoreHistory });
    const scrollRoot = document.createElement("div");
    const metrics = { scrollTop: 500, scrollHeight: 1400, clientHeight: 500 };
    setScrollMetrics(scrollRoot, metrics);
    stickContext.scrollRef.current = scrollRoot;

    render(<HistoryAutoLoader rowCount={1} />);
    fireEvent.wheel(scrollRoot, { deltaY: -120 });
    metrics.scrollTop = 499;
    fireEvent.scroll(scrollRoot);
    expect(loadMoreHistory).toHaveBeenCalledTimes(1);

    // Still wheeling while the page is in flight.
    fireEvent.wheel(scrollRoot, { deltaY: -120 });
    metrics.scrollTop = 0;
    fireEvent.scroll(scrollRoot);
    expect(loadMoreHistory).toHaveBeenCalledTimes(1);

    // Tool-heavy pages can collapse without changing scrollHeight. The paging
    // cursor still changes, so completing the request must queue another page.
    act(() => {
      useChatStore.setState({ loadingMoreHistory: false, oldestItemId: "item_1" });
    });
    act(() => vi.advanceTimersToNextFrame());
    expect(loadMoreHistory).toHaveBeenCalledTimes(2);
  });

  // TRIUNE-FULL-AUDIT-00f23c74e49654
  it.skip("never pages on load, even when the window holds a single prompt", () => {
    const loadMoreHistory = vi.fn(async () => {
      useChatStore.setState({ loadingMoreHistory: true });
    });
    // One real prompt with older history behind it: the shape that used to
    // make the open keep fetching until it found a second prompt, so the
    // transcript grew and shifted seconds after the page had settled.
    useChatStore.setState({
      blocks: [userBlock("latest"), userBlock("system", "[System: task completed]", true)],
      hasMoreHistory: true,
      oldestItemId: "item_9",
      loadMoreHistory,
    });
    const scrollRoot = document.createElement("div");
    // Parked well clear of the top threshold: nothing the reader did asks
    // for older history.
    setScrollMetrics(scrollRoot, { scrollTop: 2000, scrollHeight: 4000, clientHeight: 500 });
    stickContext.scrollRef.current = scrollRoot;

    render(<HistoryAutoLoader rowCount={1} />);

    expect(loadMoreHistory).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-70c02f178a8b40
  it.skip("does not page when the open scrolls the pane to the bottom", () => {
    const loadMoreHistory = vi.fn(async () => {
      useChatStore.setState({ loadingMoreHistory: true });
    });
    useChatStore.setState({
      blocks: [userBlock("latest")],
      hasMoreHistory: true,
      oldestItemId: "item_9",
      loadMoreHistory,
    });
    const scrollRoot = document.createElement("div");
    // A transcript barely taller than the pane: wherever it settles is inside
    // the fetch threshold, so "near the top" is trivially true. Opening still
    // must not fetch — the scroll below is the open's own scroll-to-bottom.
    const metrics = { scrollTop: 0, scrollHeight: 900, clientHeight: 800 };
    setScrollMetrics(scrollRoot, metrics);
    stickContext.scrollRef.current = scrollRoot;

    render(<HistoryAutoLoader rowCount={1} />);
    metrics.scrollTop = 100; // downward: stick-to-bottom settling the view
    fireEvent.scroll(scrollRoot);

    expect(loadMoreHistory).not.toHaveBeenCalled();

    // The reader then wheels up, which IS a request for older history.
    fireEvent.wheel(scrollRoot, { deltaY: -120 });
    metrics.scrollTop = 40;
    fireEvent.scroll(scrollRoot);

    expect(loadMoreHistory).toHaveBeenCalledTimes(1);
  });

  // TRIUNE-FULL-AUDIT-510bb3c436d45f
  it.skip("pages on a wheel-up even when the pane has no scroll range", () => {
    const loadMoreHistory = vi.fn(async () => {});
    useChatStore.setState({
      blocks: [userBlock("latest")],
      hasMoreHistory: true,
      oldestItemId: "item_9",
      loadMoreHistory,
    });
    const scrollRoot = document.createElement("div");
    // Transcript shorter than the window: scrollTop can never change, so a
    // movement-only rule would strand older history behind a gesture the pane
    // is physically unable to report.
    setScrollMetrics(scrollRoot, { scrollTop: 0, scrollHeight: 400, clientHeight: 900 });
    stickContext.scrollRef.current = scrollRoot;

    render(<HistoryAutoLoader rowCount={1} />);
    expect(loadMoreHistory).not.toHaveBeenCalled();

    fireEvent.wheel(scrollRoot, { deltaY: -120 });

    expect(loadMoreHistory).toHaveBeenCalledTimes(1);
  });

  // TRIUNE-FULL-AUDIT-6207234b78fdb1
  it.skip("ignores an upward scroll the reader did not make", () => {
    // A row above the viewport re-measuring, or the bottom lock letting go,
    // moves scrollTop upward with nobody touching the trackpad. Reading that
    // as a scroll-up fetched a page whose settle moved it again — page after
    // page until history ran out.
    const loadMoreHistory = vi.fn(async () => {});
    useChatStore.setState({ hasMoreHistory: true, loadMoreHistory });
    const scrollRoot = document.createElement("div");
    const metrics = { scrollTop: 800, scrollHeight: 3000, clientHeight: 700 };
    setScrollMetrics(scrollRoot, metrics);
    stickContext.scrollRef.current = scrollRoot;

    render(<HistoryAutoLoader rowCount={1} />);
    for (const top of [600, 400, 200]) {
      metrics.scrollTop = top;
      fireEvent.scroll(scrollRoot);
    }
    expect(loadMoreHistory).not.toHaveBeenCalled();

    // The reader's own wheel is what asks.
    fireEvent.wheel(scrollRoot, { deltaY: -120 });
    expect(loadMoreHistory).toHaveBeenCalledTimes(1);
  });

  // TRIUNE-FULL-AUDIT-161b224aa88ff4
  it.skip("pages when the scrollbar thumb is dragged up and withdraws when dragged back down", () => {
    // The transcript draws its own scrollbar; it reports the drag direction
    // rather than leaving this component to guess from scroll movement, which
    // the transcript's own hold also produces.
    const loadMoreHistory = vi.fn(async () => {
      useChatStore.setState({ loadingMoreHistory: true });
    });
    useChatStore.setState({ hasMoreHistory: true, oldestItemId: "item_50", loadMoreHistory });
    const scrollRoot = document.createElement("div");
    const metrics = { scrollTop: 800, scrollHeight: 3000, clientHeight: 700 };
    setScrollMetrics(scrollRoot, metrics);
    stickContext.scrollRef.current = scrollRoot;
    const drag = (direction: "up" | "down") =>
      scrollRoot.dispatchEvent(
        new CustomEvent(TRANSCRIPT_SCROLLBAR_DRAG_EVENT, { detail: { direction } }),
      );

    render(<HistoryAutoLoader rowCount={1} />);
    // Scroll movement on its own (a correction, a restore) is not a request.
    metrics.scrollTop = 600;
    fireEvent.scroll(scrollRoot);
    expect(loadMoreHistory).not.toHaveBeenCalled();

    act(() => {
      drag("up");
    });
    expect(loadMoreHistory).toHaveBeenCalledTimes(1);

    // Dragging back down before the page lands withdraws: the page lands, but
    // nothing chains after it.
    act(() => {
      drag("down");
    });
    act(() => {
      useChatStore.setState({ loadingMoreHistory: false, oldestItemId: "item_49" });
    });
    act(() => vi.advanceTimersToNextFrame());
    expect(loadMoreHistory).toHaveBeenCalledTimes(1);
  });

  // TRIUNE-FULL-AUDIT-805964a44ecc8e
  it.skip("pages on a keyboard scroll-up aimed at the transcript", async () => {
    const loadMoreHistory = vi.fn(async () => {});
    useChatStore.setState({ hasMoreHistory: true, loadMoreHistory });
    const scrollRoot = document.createElement("div");
    document.body.appendChild(scrollRoot);
    setScrollMetrics(scrollRoot, { scrollTop: 800, scrollHeight: 3000, clientHeight: 700 });
    stickContext.scrollRef.current = scrollRoot;

    render(<HistoryAutoLoader rowCount={1} />);
    // Nothing points the keyboard at the transcript yet: arrowing through a
    // menu elsewhere must not fetch history.
    fireEvent.keyDown(document.body, { key: "PageUp" });
    expect(loadMoreHistory).not.toHaveBeenCalled();

    // After a click on the transcript the browser scrolls it with these keys.
    fireEvent.pointerDown(scrollRoot);
    fireEvent.pointerUp(scrollRoot);
    const textarea = document.createElement("textarea");
    document.body.appendChild(textarea);
    // Arrow keys inside the composer edit text; they are not a scroll.
    fireEvent.keyDown(textarea, { key: "ArrowUp" });
    expect(loadMoreHistory).not.toHaveBeenCalled();

    fireEvent.keyDown(document.body, { key: "PageUp" });
    expect(loadMoreHistory).toHaveBeenCalledTimes(1);

    await act(async () => {});
    // Shift+Space pages up too; a shortcut with a modifier is not a scroll,
    // and Shift+Arrow extends a selection.
    fireEvent.keyDown(document.body, { key: "ArrowUp", metaKey: true, altKey: true });
    fireEvent.keyDown(document.body, { key: "ArrowUp", shiftKey: true });
    expect(loadMoreHistory).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(document.body, { key: " ", shiftKey: true });
    expect(loadMoreHistory).toHaveBeenCalledTimes(2);

    // A key some control already consumed scrolled nothing.
    const consumed = new KeyboardEvent("keydown", {
      key: "PageUp",
      bubbles: true,
      cancelable: true,
    });
    consumed.preventDefault();
    document.body.dispatchEvent(consumed);
    expect(loadMoreHistory).toHaveBeenCalledTimes(2);

    // Focus moving elsewhere (Tab to a button) takes keyboard scrolling with it.
    const button = document.createElement("button");
    document.body.appendChild(button);
    fireEvent.focusIn(button);
    fireEvent.keyDown(button, { key: "PageUp" });
    expect(loadMoreHistory).toHaveBeenCalledTimes(2);
    button.remove();
    textarea.remove();
    scrollRoot.remove();
  });

  // TRIUNE-FULL-AUDIT-765ed8d5ea092b
  it.skip("withdraws the request when the reader scrolls back down", () => {
    const loadMoreHistory = vi.fn(async () => {
      useChatStore.setState({ loadingMoreHistory: true });
    });
    useChatStore.setState({ hasMoreHistory: true, oldestItemId: "item_50", loadMoreHistory });
    const scrollRoot = document.createElement("div");
    setScrollMetrics(scrollRoot, { scrollTop: 0, scrollHeight: 400, clientHeight: 800 });
    stickContext.scrollRef.current = scrollRoot;

    render(<HistoryAutoLoader rowCount={1} />);
    fireEvent.wheel(scrollRoot, { deltaY: -120 });
    expect(loadMoreHistory).toHaveBeenCalledTimes(1);

    // The reader scrolls down before the page lands: it still lands, but the
    // seek does not chain another page after it.
    fireEvent.wheel(scrollRoot, { deltaY: 120 });
    act(() => {
      useChatStore.setState({ loadingMoreHistory: false, oldestItemId: "item_49" });
    });
    act(() => vi.advanceTimersToNextFrame());
    expect(loadMoreHistory).toHaveBeenCalledTimes(1);
  });

  // TRIUNE-FULL-AUDIT-accb924a9ba08e
  it.skip("keeps a sustained scrollbar drag on one gesture's budget", () => {
    const loadMoreHistory = vi.fn(async () => {
      useChatStore.setState({ loadingMoreHistory: true });
    });
    useChatStore.setState({ hasMoreHistory: true, oldestItemId: "item_999", loadMoreHistory });
    const scrollRoot = document.createElement("div");
    setScrollMetrics(scrollRoot, { scrollTop: 0, scrollHeight: 400, clientHeight: 800 });
    stickContext.scrollRef.current = scrollRoot;
    const dragUp = () =>
      scrollRoot.dispatchEvent(
        new CustomEvent(TRANSCRIPT_SCROLLBAR_DRAG_EVENT, { detail: { direction: "up" } }),
      );

    render(<HistoryAutoLoader rowCount={1} />);
    let now = 1000;
    const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => now);
    act(() => {
      dragUp();
    });
    let cursor = 998;
    let stalled = false;
    while (!stalled && cursor > 0) {
      const before = loadMoreHistory.mock.calls.length;
      // The thumb keeps moving while pages land: the same gesture.
      now += 100;
      act(() => {
        dragUp();
      });
      act(() => {
        useChatStore.setState({ loadingMoreHistory: false, oldestItemId: `item_${cursor}` });
      });
      act(() => vi.advanceTimersToNextFrame());
      cursor -= 1;
      stalled = loadMoreHistory.mock.calls.length === before;
    }
    nowSpy.mockRestore();
    expect(stalled).toBe(true);
    expect(loadMoreHistory.mock.calls.length).toBeLessThanOrEqual(31);
  });

  // TRIUNE-FULL-AUDIT-e9b739b4375741
  it.skip("opens a new window with a fresh gesture budget", () => {
    const loadMoreHistory = vi.fn(async () => {
      useChatStore.setState({ loadingMoreHistory: true });
    });
    useChatStore.setState({ hasMoreHistory: true, oldestItemId: "item_999", loadMoreHistory });
    const scrollRoot = document.createElement("div");
    setScrollMetrics(scrollRoot, { scrollTop: 0, scrollHeight: 400, clientHeight: 800 });
    stickContext.scrollRef.current = scrollRoot;

    render(<HistoryAutoLoader rowCount={1} />);
    let now = 1000;
    const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => now);
    fireEvent.wheel(scrollRoot, { deltaY: -120 });
    // Exhaust this gesture's budget on fold-hidden pages.
    let cursor = 998;
    let stalled = false;
    while (!stalled && cursor > 0) {
      const before = loadMoreHistory.mock.calls.length;
      act(() => {
        useChatStore.setState({ loadingMoreHistory: false, oldestItemId: `item_${cursor}` });
      });
      act(() => vi.advanceTimersToNextFrame());
      cursor -= 1;
      stalled = loadMoreHistory.mock.calls.length === before;
    }
    const spent = loadMoreHistory.mock.calls.length;

    // Another conversation opens right away; its first wheel tick is a new
    // gesture with a full budget, not the tail of the exhausted one.
    act(() => {
      useChatStore.setState({
        historyGeneration: useChatStore.getState().historyGeneration + 1,
        hasMoreHistory: true,
        oldestItemId: "other_999",
      });
    });
    now += 100;
    fireEvent.wheel(scrollRoot, { deltaY: -120 });
    expect(loadMoreHistory.mock.calls.length).toBe(spent + 1);
    act(() => {
      useChatStore.setState({ loadingMoreHistory: false, oldestItemId: "other_998" });
    });
    act(() => vi.advanceTimersToNextFrame());
    expect(loadMoreHistory.mock.calls.length).toBe(spent + 2);
    nowSpy.mockRestore();
  });

  // TRIUNE-FULL-AUDIT-6479510818adc4
  it.skip("counts momentum ticks against the same gesture's budget", () => {
    // A hard flick keeps ticking while pages land; those pages belong to the
    // one gesture and may not page past its cap.
    const loadMoreHistory = vi.fn(async () => {
      useChatStore.setState({ loadingMoreHistory: true });
    });
    useChatStore.setState({ hasMoreHistory: true, oldestItemId: "item_999", loadMoreHistory });
    const scrollRoot = document.createElement("div");
    setScrollMetrics(scrollRoot, { scrollTop: 0, scrollHeight: 400, clientHeight: 800 });
    stickContext.scrollRef.current = scrollRoot;

    const { rerender } = render(<HistoryAutoLoader rowCount={1} />);
    let now = 1000;
    const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => now);
    fireEvent.wheel(scrollRoot, { deltaY: -120 });
    let cursor = 998;
    let rows = 1;
    let stalled = false;
    while (!stalled && cursor > 0) {
      const before = loadMoreHistory.mock.calls.length;
      // Another tick inside the quiet window, then the page settles — every
      // other page adding a row, which ends a seek but not the gesture.
      now += 100;
      fireEvent.wheel(scrollRoot, { deltaY: -40 });
      if (cursor % 2 === 0) rerender(<HistoryAutoLoader rowCount={(rows += 1)} />);
      act(() => {
        useChatStore.setState({ loadingMoreHistory: false, oldestItemId: `item_${cursor}` });
      });
      act(() => vi.advanceTimersToNextFrame());
      cursor -= 1;
      stalled = loadMoreHistory.mock.calls.length === before;
    }
    nowSpy.mockRestore();
    expect(stalled).toBe(true);
    expect(loadMoreHistory.mock.calls.length).toBeLessThanOrEqual(31);
  });

  // TRIUNE-FULL-AUDIT-c682d69ae047ab
  it.skip("withdraws when a finger reverses mid-drag, short of where it started", () => {
    const { pane, loadMoreHistory } = reader();
    fireEvent.touchStart(pane, { touches: [{ clientY: 300 }] });
    fireEvent.touchMove(pane, { touches: [{ clientY: 400 }] });
    expect(loadMoreHistory.mock.calls[0][1]?.signal?.aborted).toBe(false);
    fireEvent.touchMove(pane, { touches: [{ clientY: 380 }] });
    expect(loadMoreHistory.mock.calls[0][1]?.signal?.aborted).toBe(true);
    fireEvent.touchEnd(pane, { touches: [] });
    expect(loadMoreHistory).toHaveBeenCalledTimes(1);
  });

  // TRIUNE-FULL-AUDIT-b2152abd5ae4b6
  it.skip("caps how many fold-hidden pages one gesture may chain", () => {
    const loadMoreHistory = vi.fn(async () => {
      useChatStore.setState({ loadingMoreHistory: true });
    });
    useChatStore.setState({ hasMoreHistory: true, oldestItemId: "item_999", loadMoreHistory });
    const scrollRoot = document.createElement("div");
    setScrollMetrics(scrollRoot, { scrollTop: 0, scrollHeight: 400, clientHeight: 800 });
    stickContext.scrollRef.current = scrollRoot;

    render(<HistoryAutoLoader rowCount={1} />);
    let now = 1000;
    const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => now);
    fireEvent.wheel(scrollRoot, { deltaY: -120 });
    // One enormous turn: no page ever adds a row. The chain must end on its own.
    let cursor = 998;
    let stalled = false;
    while (!stalled && cursor > 0) {
      const before = loadMoreHistory.mock.calls.length;
      act(() => {
        useChatStore.setState({ loadingMoreHistory: false, oldestItemId: `item_${cursor}` });
      });
      act(() => vi.advanceTimersToNextFrame());
      cursor -= 1;
      stalled = loadMoreHistory.mock.calls.length === before;
    }
    expect(stalled).toBe(true);
    expect(loadMoreHistory.mock.calls.length).toBeLessThanOrEqual(31);
    expect(loadMoreHistory.mock.calls.length).toBeGreaterThan(2);

    const spent = loadMoreHistory.mock.calls.length;
    // The next flick, after a quiet gap, is a new gesture and continues from there.
    now += 1000;
    fireEvent.wheel(scrollRoot, { deltaY: -120 });
    nowSpy.mockRestore();
    expect(loadMoreHistory.mock.calls.length).toBe(spent + 1);
  });

  // TRIUNE-FULL-AUDIT-434001f6f4bdcf
  it.skip("ignores a wheel-down, which is not a request for older history", () => {
    const loadMoreHistory = vi.fn(async () => {});
    useChatStore.setState({
      blocks: [userBlock("latest")],
      hasMoreHistory: true,
      oldestItemId: "item_9",
      loadMoreHistory,
    });
    const scrollRoot = document.createElement("div");
    setScrollMetrics(scrollRoot, { scrollTop: 0, scrollHeight: 400, clientHeight: 900 });
    stickContext.scrollRef.current = scrollRoot;

    render(<HistoryAutoLoader rowCount={1} />);
    fireEvent.wheel(scrollRoot, { deltaY: 120 });

    expect(loadMoreHistory).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-1ce1b38ff3ec07
  it.skip("does not cascade after a page settles while parked away from the top", () => {
    const loadMoreHistory = vi.fn(async () => {
      useChatStore.setState({ loadingMoreHistory: true });
    });
    useChatStore.setState({
      blocks: [userBlock("latest")],
      hasMoreHistory: true,
      oldestItemId: "item_9",
      loadMoreHistory,
    });
    const scrollRoot = document.createElement("div");
    setScrollMetrics(scrollRoot, { scrollTop: 2000, scrollHeight: 4000, clientHeight: 500 });
    stickContext.scrollRef.current = scrollRoot;

    render(<HistoryAutoLoader rowCount={1} />);

    // A prepend landing (new cursor) is not a reason to fetch again on its
    // own — that self-feeding loop is what made one page turn into many.
    act(() => {
      useChatStore.setState({ loadingMoreHistory: false, oldestItemId: "item_1" });
    });
    act(() => vi.advanceTimersToNextFrame());

    expect(loadMoreHistory).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-2df94d01907b77
  it.skip("does not page a short window for viewport fill (the spacer handles reachability)", () => {
    const loadMoreHistory = vi.fn(async () => {});
    // Two prompts already loaded → prompt boundary met. A window too short to
    // scroll must NOT trigger a fetch: the spacer keeps it reachable instead.
    useChatStore.setState({
      blocks: [userBlock("user_1"), userBlock("user_2")],
      hasMoreHistory: true,
      loadMoreHistory,
    });
    const scrollRoot = document.createElement("div");
    setScrollMetrics(scrollRoot, { scrollTop: 0, scrollHeight: 100, clientHeight: 500 });
    stickContext.scrollRef.current = scrollRoot;

    render(<HistoryAutoLoader rowCount={1} />);

    expect(loadMoreHistory).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-9ced9e88890ce1
  it.skip("does not auto-load a short window once history is exhausted", () => {
    const loadMoreHistory = vi.fn(async () => {});
    useChatStore.setState({ loadMoreHistory });
    const scrollRoot = document.createElement("div");
    setScrollMetrics(scrollRoot, { scrollTop: 0, scrollHeight: 100, clientHeight: 500 });
    stickContext.scrollRef.current = scrollRoot;

    render(<HistoryAutoLoader rowCount={1} />);

    expect(loadMoreHistory).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-80986c7c4754de
  it.skip("keeps paging while pages land inside an existing fold, until a row appears", () => {
    const loadMoreHistory = vi.fn(async () => {
      useChatStore.setState({ loadingMoreHistory: true });
    });
    useChatStore.setState({ hasMoreHistory: true, oldestItemId: "item_50", loadMoreHistory });
    const scrollRoot = document.createElement("div");
    // Folded tool-heavy transcript: one short screen, no scroll range.
    setScrollMetrics(scrollRoot, { scrollTop: 0, scrollHeight: 400, clientHeight: 800 });
    stickContext.scrollRef.current = scrollRoot;

    const { rerender } = render(<HistoryAutoLoader rowCount={1} />);
    fireEvent.wheel(scrollRoot, { deltaY: -120 });
    expect(loadMoreHistory).toHaveBeenCalledTimes(1);

    // Page after page folds into the turn already on screen and shows the
    // reader nothing; each settle asks for the next.
    for (const cursor of ["item_49", "item_48", "item_47", "item_46", "item_45"]) {
      const before = loadMoreHistory.mock.calls.length;
      act(() => {
        useChatStore.setState({ loadingMoreHistory: false, oldestItemId: cursor });
      });
      act(() => vi.advanceTimersToNextFrame());
      expect(loadMoreHistory).toHaveBeenCalledTimes(before + 1);
    }

    // The page that brings the previous turn adds a row: there is something new
    // to read, so paging waits for the next gesture.
    const before = loadMoreHistory.mock.calls.length;
    // In the app the page's prepend and the row it adds arrive in one render;
    // standalone, the store notification renders on its own, so the row first.
    rerender(<HistoryAutoLoader rowCount={2} />);
    act(() => {
      useChatStore.setState({ loadingMoreHistory: false, oldestItemId: "item_44" });
    });
    act(() => vi.advanceTimersToNextFrame());
    expect(loadMoreHistory).toHaveBeenCalledTimes(before);
  });

  // TRIUNE-FULL-AUDIT-f26eacd73a2b55
  it.skip("commits a page during an active drag before the finger lifts", async () => {
    const { pane, loadMoreHistory } = reader();
    fireEvent.touchStart(pane, { touches: [{ clientY: 300 }] });
    fireEvent.touchMove(pane, { touches: [{ clientY: 360 }] });
    fireEvent.scroll(pane);
    const committed = vi.fn();
    void loadMoreHistory.mock.calls[0][1]!.beforeCommit!().then(committed);
    await Promise.resolve();
    expect(committed).toHaveBeenCalledOnce();
  });

  // TRIUNE-FULL-AUDIT-7b67389930fb4e
  it.skip("fetches at once for a finger drag that has already stopped", () => {
    // A slow drag to the top, finger held still: nothing is moving, so there
    // is no momentum to protect and the loading row must not lag.
    let now = 1000;
    const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => now);
    const loadMoreHistory = vi.fn(async () => {
      useChatStore.setState({ loadingMoreHistory: true });
    });
    useChatStore.setState({ hasMoreHistory: true, oldestItemId: "item_50", loadMoreHistory });
    const scrollRoot = document.createElement("div");
    setScrollMetrics(scrollRoot, { scrollTop: 0, scrollHeight: 400, clientHeight: 800 });
    stickContext.scrollRef.current = scrollRoot;

    render(<HistoryAutoLoader rowCount={1} />);
    fireEvent.touchStart(scrollRoot, { touches: [{ clientY: 300 }] });
    fireEvent.scroll(scrollRoot);
    // The pane came to rest a while ago; the finger is still down.
    now += 500;
    fireEvent.touchMove(scrollRoot, { touches: [{ clientY: 360 }] });
    expect(loadMoreHistory).toHaveBeenCalledTimes(1);
    nowSpy.mockRestore();
  });

  // TRIUNE-FULL-AUDIT-0bf7778c25499e
  it.skip("does not hold a wheel-armed page", () => {
    // Wheel carries no native momentum; the page lands at once.
    const loadMoreHistory = vi.fn(async () => {
      useChatStore.setState({ loadingMoreHistory: true });
    });
    useChatStore.setState({ hasMoreHistory: true, oldestItemId: "item_50", loadMoreHistory });
    const scrollRoot = document.createElement("div");
    setScrollMetrics(scrollRoot, { scrollTop: 0, scrollHeight: 400, clientHeight: 800 });
    stickContext.scrollRef.current = scrollRoot;

    render(<HistoryAutoLoader rowCount={1} />);
    fireEvent.wheel(scrollRoot, { deltaY: -120 });
    expect(loadMoreHistory).toHaveBeenCalledTimes(1);
  });

  // TRIUNE-FULL-AUDIT-134fba47fe6007
  it.skip("seeks from a touch drag and stops at the first new row", () => {
    const loadMoreHistory = vi.fn(async () => {
      useChatStore.setState({ loadingMoreHistory: true });
    });
    useChatStore.setState({ hasMoreHistory: true, oldestItemId: "item_50", loadMoreHistory });
    const scrollRoot = document.createElement("div");
    setScrollMetrics(scrollRoot, { scrollTop: 0, scrollHeight: 400, clientHeight: 800 });
    stickContext.scrollRef.current = scrollRoot;

    const { rerender } = render(<HistoryAutoLoader rowCount={1} />);
    fingerDragUpAndSettle(scrollRoot);
    expect(loadMoreHistory).toHaveBeenCalledTimes(1);

    act(() => {
      useChatStore.setState({ loadingMoreHistory: false, oldestItemId: "item_49" });
    });
    act(() => vi.advanceTimersToNextFrame());
    expect(loadMoreHistory).toHaveBeenCalledTimes(2);

    // In the app the page's prepend and the row it adds arrive in one render;
    // standalone, the store notification renders on its own, so the row first.
    rerender(<HistoryAutoLoader rowCount={2} />);
    act(() => {
      useChatStore.setState({ loadingMoreHistory: false, oldestItemId: "item_48" });
    });
    act(() => vi.advanceTimersToNextFrame());
    expect(loadMoreHistory).toHaveBeenCalledTimes(2);

    // Further settles without a gesture are not a request.
    act(() => {
      useChatStore.setState({ loadingMoreHistory: false, oldestItemId: "item_47" });
    });
    act(() => vi.advanceTimersToNextFrame());
    expect(loadMoreHistory).toHaveBeenCalledTimes(2);
  });

  // TRIUNE-FULL-AUDIT-08b3f58fbedca9
  it.skip("gives a touch drag the same page budget as a flick when nothing new appears", () => {
    // A phone reader on a giant folded turn: the drag keeps paging until
    // something new shows, bounded like a wheel flick — not two pages that all
    // fold away and leave nothing to read.
    const loadMoreHistory = vi.fn(async () => {
      useChatStore.setState({ loadingMoreHistory: true });
    });
    useChatStore.setState({ hasMoreHistory: true, oldestItemId: "item_999", loadMoreHistory });
    const scrollRoot = document.createElement("div");
    setScrollMetrics(scrollRoot, { scrollTop: 0, scrollHeight: 400, clientHeight: 800 });
    stickContext.scrollRef.current = scrollRoot;

    render(<HistoryAutoLoader rowCount={1} />);
    fireEvent.pointerDown(scrollRoot, { pointerType: "touch" });
    fingerDragUpAndSettle(scrollRoot);
    let cursor = 998;
    let stalled = false;
    while (!stalled && cursor > 0) {
      const before = loadMoreHistory.mock.calls.length;
      act(() => {
        useChatStore.setState({ loadingMoreHistory: false, oldestItemId: `item_${cursor}` });
      });
      act(() => vi.advanceTimersToNextFrame());
      cursor -= 1;
      stalled = loadMoreHistory.mock.calls.length === before;
    }
    expect(stalled).toBe(true);
    expect(loadMoreHistory.mock.calls.length).toBeGreaterThan(2);
    expect(loadMoreHistory.mock.calls.length).toBeLessThanOrEqual(31);
  });

  // TRIUNE-FULL-AUDIT-875cba31650371
  it.skip("resumes seeking on the reader's next gesture", () => {
    const loadMoreHistory = vi.fn(async () => {
      useChatStore.setState({ loadingMoreHistory: true });
    });
    useChatStore.setState({ hasMoreHistory: true, oldestItemId: "item_50", loadMoreHistory });
    const scrollRoot = document.createElement("div");
    setScrollMetrics(scrollRoot, { scrollTop: 0, scrollHeight: 400, clientHeight: 800 });
    stickContext.scrollRef.current = scrollRoot;

    const { rerender } = render(<HistoryAutoLoader rowCount={1} />);
    fireEvent.wheel(scrollRoot, { deltaY: -120 });
    // In the app the page's prepend and the row it adds arrive in one render;
    // standalone, the store notification renders on its own, so the row first.
    rerender(<HistoryAutoLoader rowCount={2} />);
    act(() => {
      useChatStore.setState({ loadingMoreHistory: false, oldestItemId: "item_49" });
    });
    act(() => vi.advanceTimersToNextFrame());
    expect(loadMoreHistory).toHaveBeenCalledTimes(1);

    // The next gesture seeks from the rows now on screen: a fold-hidden page
    // chains, the page that adds a row stops it.
    fireEvent.wheel(scrollRoot, { deltaY: -120 });
    expect(loadMoreHistory).toHaveBeenCalledTimes(2);
    act(() => {
      useChatStore.setState({ loadingMoreHistory: false, oldestItemId: "item_48" });
    });
    act(() => vi.advanceTimersToNextFrame());
    expect(loadMoreHistory).toHaveBeenCalledTimes(3);
    // In the app the page's prepend and the row it adds arrive in one render;
    // standalone, the store notification renders on its own, so the row first.
    rerender(<HistoryAutoLoader rowCount={3} />);
    act(() => {
      useChatStore.setState({ loadingMoreHistory: false, oldestItemId: "item_47" });
    });
    act(() => vi.advanceTimersToNextFrame());
    expect(loadMoreHistory).toHaveBeenCalledTimes(3);
  });
});

describe("LatestTurnSpacer", () => {
  beforeEach(() => {
    stickContext.scrollRef.current = null;
    useChatStore.setState({ blocks: [], historyGeneration: 0 });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function rect(top: number, bottom = top): DOMRect {
    return {
      top,
      bottom,
      height: bottom - top,
      left: 0,
      right: 0,
      width: 0,
      x: 0,
      y: top,
      toJSON: () => ({}),
    };
  }

  /**
   * Render the spacer, wire up an optional anchor inside the scroll container,
   * and pin both rects, then drive one measure via the captured ResizeObserver
   * callback (so it runs after the rects are in place). Anchors match the same
   * selectors the component uses: `[data-role="user"]` for a real prompt,
   * `[data-testid="assistant-text-section"]` for assistant text.
   *
   * @returns the height (px) the component set on its spacer div.
   */
  function measureSpacer(opts: {
    clientHeight: number;
    anchorTop: number;
    spacerTop: number;
    anchor: "user" | "text" | "none";
    /** Bottom edge of the content column, when its trailing padding matters. */
    contentBottom?: number;
  }): number {
    const holder: { cb: (() => void) | null } = { cb: null };
    class StubResizeObserver {
      constructor(cb: () => void) {
        holder.cb = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", StubResizeObserver);

    const scrollRoot = document.createElement("div");
    setScrollMetrics(scrollRoot, {
      scrollTop: 0,
      scrollHeight: 0,
      clientHeight: opts.clientHeight,
    });
    stickContext.scrollRef.current = scrollRoot;

    if (opts.anchor === "user") {
      const anchor = document.createElement("div");
      anchor.dataset.role = "user";
      anchor.dataset.userMessageId = "initial-user";
      useChatStore.setState({ blocks: [userBlock("initial-user")] });
      vi.spyOn(anchor, "getBoundingClientRect").mockReturnValue(rect(opts.anchorTop));
      scrollRoot.append(anchor);
    } else if (opts.anchor === "text") {
      // The assistant text section is nested inside its bubble, which carries
      // the stable id the spacer captures and re-resolves by.
      const bubble = document.createElement("div");
      bubble.dataset.role = "assistant";
      bubble.dataset.responseStableId = "resp-1";
      const anchor = document.createElement("div");
      anchor.dataset.testid = "assistant-text-section";
      vi.spyOn(anchor, "getBoundingClientRect").mockReturnValue(rect(opts.anchorTop));
      bubble.append(anchor);
      scrollRoot.append(bubble);
    }

    const { container } = render(<LatestTurnSpacer />);
    const spacer = container.querySelector<HTMLElement>("div[aria-hidden]")!;
    vi.spyOn(spacer, "getBoundingClientRect").mockReturnValue(rect(opts.spacerTop));
    if (opts.contentBottom !== undefined) {
      vi.spyOn(spacer.parentElement!, "getBoundingClientRect").mockReturnValue(
        rect(0, opts.contentBottom),
      );
    }
    // Re-measure now that the rects are pinned (mount ran against jsdom's 0s).
    act(() => holder.cb?.());

    return parseFloat(spacer.style.height || "0");
  }

  // TRIUNE-FULL-AUDIT-64c001a7a0420e
  it.skip("applies the initial height without a state-driven second render", () => {
    class StubResizeObserver {
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", StubResizeObserver);

    const scrollRoot = document.createElement("div");
    setScrollMetrics(scrollRoot, { scrollTop: 0, scrollHeight: 0, clientHeight: 600 });
    stickContext.scrollRef.current = scrollRoot;

    const anchor = document.createElement("div");
    anchor.dataset.role = "user";
    anchor.dataset.userMessageId = "initial-user";
    scrollRoot.append(anchor);
    useChatStore.setState({ blocks: [userBlock("initial-user")] });
    vi.spyOn(anchor, "getBoundingClientRect").mockReturnValue(rect(0));
    vi.spyOn(HTMLDivElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLDivElement,
    ) {
      return this.getAttribute("aria-hidden") !== null ? rect(400) : rect(0);
    });

    const onRender = vi.fn();
    const { container } = render(
      <Profiler id="latest-turn-spacer" onRender={onRender}>
        <LatestTurnSpacer />
      </Profiler>,
    );

    const spacer = container.querySelector<HTMLElement>("div[aria-hidden]")!;
    expect(spacer.style.height).toBe("104px");
    expect(onRender).toHaveBeenCalledTimes(1);
  });

  // TRIUNE-FULL-AUDIT-9ba97eabbbb392
  it.skip("pads a reply that falls short of the viewport so the anchor pins near the top", () => {
    // anchor→end = 400px, viewport 600 → 600 − 400 − 96 = 104, under the
    // 200px cap, so the pin-to-top formula is what this measures.
    expect(measureSpacer({ clientHeight: 600, anchorTop: 0, spacerTop: 400, anchor: "user" })).toBe(
      104,
    );
  });

  // TRIUNE-FULL-AUDIT-6c737acbaafb0f
  it.skip("leaves the column's trailing padding out of the reservation", () => {
    // The padding below the spacer scrolls with the content: reserving it
    // again would leave the document 24px taller than the viewport — a
    // phantom scroll range that paints a scrollbar thumb over a transcript
    // that fully fits. 600 − 400 − 96 − 24 = 80, not 104.
    expect(
      measureSpacer({
        clientHeight: 600,
        anchorTop: 0,
        spacerTop: 400,
        anchor: "user",
        contentBottom: 424,
      }),
    ).toBe(80);
  });

  // TRIUNE-FULL-AUDIT-d14456d68aee9a
  it.skip("clamps to zero when the trailing padding alone would overdraw the viewport", () => {
    // Reply nearly fills the viewport: 600 − 490 − 96 = 14 raw, minus 24px of
    // trailing padding goes negative — the spacer must not go below 0.
    expect(
      measureSpacer({
        clientHeight: 600,
        anchorTop: 0,
        spacerTop: 490,
        anchor: "user",
        contentBottom: 514,
      }),
    ).toBe(0);
  });

  // TRIUNE-FULL-AUDIT-6d93269838c71e
  it.skip("caps the reserved space so a short turn does not blank most of the viewport", () => {
    // anchor→end = 100px, viewport 600 → the raw pin formula wants
    // 600 − 100 − 96 = 404px of blank (two thirds of the screen). The cap
    // holds it to a third, so earlier turns stay on screen.
    expect(measureSpacer({ clientHeight: 600, anchorTop: 0, spacerTop: 100, anchor: "user" })).toBe(
      200,
    );
  });

  // TRIUNE-FULL-AUDIT-d6917becab7140
  it.skip("collapses to zero once the reply alone exceeds the viewport", () => {
    // Reply taller than the viewport (spacer top far below the anchor):
    // 500 − 900 − 96 < 0, clamped to 0.
    expect(measureSpacer({ clientHeight: 500, anchorTop: 0, spacerTop: 900, anchor: "user" })).toBe(
      0,
    );
  });

  // TRIUNE-FULL-AUDIT-2914c2d8fe7aa7
  it.skip("anchors to the last assistant text when no user prompt is present", () => {
    // 600 − 400 − 96 = 104 (under the cap, so anchor choice is what's measured).
    expect(measureSpacer({ clientHeight: 600, anchorTop: 0, spacerTop: 400, anchor: "text" })).toBe(
      104,
    );
  });

  // TRIUNE-FULL-AUDIT-a8f939ed6c23d0
  it.skip("adds no padding when there is no anchor (pure tool output)", () => {
    expect(measureSpacer({ clientHeight: 500, anchorTop: 0, spacerTop: 0, anchor: "none" })).toBe(
      0,
    );
  });

  // TRIUNE-FULL-AUDIT-4777cf7e6a8742
  it.skip("keeps the initial committed prompt anchored when a pending prompt is promoted", () => {
    const holder: { cb: (() => void) | null } = { cb: null };
    class StubResizeObserver {
      constructor(cb: () => void) {
        holder.cb = cb;
      }
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", StubResizeObserver);

    const scrollRoot = document.createElement("div");
    setScrollMetrics(scrollRoot, { scrollTop: 0, scrollHeight: 0, clientHeight: 600 });
    stickContext.scrollRef.current = scrollRoot;

    const initial = document.createElement("div");
    initial.dataset.role = "user";
    initial.dataset.userMessageId = "initial-user";
    vi.spyOn(initial, "getBoundingClientRect").mockReturnValue(rect(0));
    scrollRoot.append(initial);

    const pending = document.createElement("div");
    pending.dataset.role = "user";
    pending.dataset.userMessageId = "pending-user";
    vi.spyOn(pending, "getBoundingClientRect").mockReturnValue(rect(150));
    scrollRoot.append(pending);

    useChatStore.setState({ blocks: [userBlock("initial-user")] });
    const { container } = render(<LatestTurnSpacer />);
    const spacer = container.querySelector<HTMLElement>("div[aria-hidden]")!;
    vi.spyOn(spacer, "getBoundingClientRect").mockReturnValue(rect(400));
    act(() => holder.cb?.());
    // Measured from the initial prompt: 600 − 400 − 96 = 104. Retargeting to
    // the promoted prompt would give 600 − 250 − 96 = 254 → capped to 200.
    expect(spacer.style.height).toBe("104px");

    // The consumed event moves the pending prompt into committed blocks. The
    // spacer still measures from the initial prompt instead of retargeting.
    act(() => {
      useChatStore.setState({ blocks: [userBlock("initial-user"), userBlock("pending-user")] });
      holder.cb?.();
    });
    expect(spacer.style.height).toBe("104px");
  });

  // TRIUNE-FULL-AUDIT-8ea7680ad2a6ff
  it.skip("does not create an anchor after an initially empty conversation's first prompt commits", () => {
    const holder: { cb: (() => void) | null } = { cb: null };
    class StubResizeObserver {
      constructor(cb: () => void) {
        holder.cb = cb;
      }
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", StubResizeObserver);

    const scrollRoot = document.createElement("div");
    setScrollMetrics(scrollRoot, { scrollTop: 0, scrollHeight: 0, clientHeight: 500 });
    stickContext.scrollRef.current = scrollRoot;

    const { container } = render(<LatestTurnSpacer />);
    const spacer = container.querySelector<HTMLElement>("div[aria-hidden]")!;
    vi.spyOn(spacer, "getBoundingClientRect").mockReturnValue(rect(100));

    const pending = document.createElement("div");
    pending.dataset.role = "user";
    pending.dataset.userMessageId = "first-user";
    vi.spyOn(pending, "getBoundingClientRect").mockReturnValue(rect(0));
    scrollRoot.append(pending);

    act(() => {
      useChatStore.setState({ blocks: [userBlock("first-user")] });
      holder.cb?.();
    });
    expect(spacer.style.display).toBe("none");
    expect(spacer.style.height || "0px").toBe("0px");
  });

  // TRIUNE-FULL-AUDIT-b4e693a989cba3
  it.skip("holds its height while the anchor is windowed out, then re-resolves the remounted node", () => {
    // WHY: the transcript is virtualized, so the anchor's DOM node is destroyed
    // when it scrolls out of the window and a *fresh* node with the same id
    // mounts when it returns. The spacer must resolve the anchor by id, not by a
    // captured node reference — a held reference would stay detached forever and
    // freeze the reservation.
    const holder: { cb: (() => void) | null } = { cb: null };
    class StubResizeObserver {
      constructor(cb: () => void) {
        holder.cb = cb;
      }
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", StubResizeObserver);

    const scrollRoot = document.createElement("div");
    setScrollMetrics(scrollRoot, { scrollTop: 0, scrollHeight: 0, clientHeight: 600 });
    stickContext.scrollRef.current = scrollRoot;

    const makeAnchor = (top: number) => {
      const el = document.createElement("div");
      el.dataset.role = "user";
      el.dataset.userMessageId = "initial-user";
      vi.spyOn(el, "getBoundingClientRect").mockReturnValue(rect(top));
      return el;
    };
    const first = makeAnchor(0);
    scrollRoot.append(first);
    useChatStore.setState({ blocks: [userBlock("initial-user")] });

    const { container } = render(<LatestTurnSpacer />);
    const spacer = container.querySelector<HTMLElement>("div[aria-hidden]")!;
    vi.spyOn(spacer, "getBoundingClientRect").mockReturnValue(rect(400));
    act(() => holder.cb?.());
    expect(spacer.style.height).toBe("104px"); // 600 − 400 − 96

    // Windowed out: the row unmounts. The captured height must hold.
    first.remove();
    act(() => holder.cb?.());
    expect(spacer.style.height).toBe("104px");

    // Windowed back in as a *new* node with the same id, at a different offset
    // (anchor at 50 → 600 − (400 − 50) − 96 = 154). A stale node reference would
    // still read the removed node; id re-resolution picks up the fresh node.
    const remounted = makeAnchor(50);
    scrollRoot.append(remounted);
    act(() => holder.cb?.());
    expect(spacer.style.height).toBe("154px");
  });

  // TRIUNE-FULL-AUDIT-df0d7f170ab08f
  it.skip("does not retarget the assistant-text anchor to a different mounted turn", () => {
    // WHY: with no committed user anchor the spacer pins the LAST assistant
    // response by its stable id. Once that response is windowed out while an
    // EARLIER assistant text is still mounted, a "last mounted text" resolution
    // would silently re-anchor to the wrong turn and change the reservation.
    // Binding to the stable id holds the last good height instead.
    const holder: { cb: (() => void) | null } = { cb: null };
    class StubResizeObserver {
      constructor(cb: () => void) {
        holder.cb = cb;
      }
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", StubResizeObserver);

    const scrollRoot = document.createElement("div");
    setScrollMetrics(scrollRoot, { scrollTop: 0, scrollHeight: 0, clientHeight: 600 });
    stickContext.scrollRef.current = scrollRoot;

    const makeAssistant = (stableId: string, top: number) => {
      const bubble = document.createElement("div");
      bubble.dataset.role = "assistant";
      bubble.dataset.responseStableId = stableId;
      const text = document.createElement("div");
      text.dataset.testid = "assistant-text-section";
      vi.spyOn(text, "getBoundingClientRect").mockReturnValue(rect(top));
      bubble.append(text);
      return bubble;
    };
    // Two assistant turns mounted; the LAST (resp-2, at 150) is the anchor.
    const earlier = makeAssistant("resp-1", 50);
    const last = makeAssistant("resp-2", 150);
    scrollRoot.append(earlier, last);

    const { container } = render(<LatestTurnSpacer />);
    const spacer = container.querySelector<HTMLElement>("div[aria-hidden]")!;
    vi.spyOn(spacer, "getBoundingClientRect").mockReturnValue(rect(500));
    act(() => holder.cb?.());
    expect(spacer.style.height).toBe("154px"); // 600 − (500 − 150) − 96, anchored to resp-2

    // resp-2 windows out; only the earlier turn (resp-1) stays mounted. A
    // "last mounted text" resolution would retarget to resp-1 (→ 600 − (500 −
    // 50) − 96 = 4); binding to the stable id holds the last good height.
    last.remove();
    act(() => holder.cb?.());
    expect(spacer.style.height).toBe("154px");
  });

  // TRIUNE-FULL-AUDIT-f87086c03c749a
  it.skip("retries capture across frames until the windowed anchor row mounts", () => {
    // WHY: the anchor row can be absent for the first frame(s) on a cold load of
    // a windowed transcript (the scroll element is published before the
    // virtualizer fills its window). Capture must retry rather than depend on a
    // resize that need not fire — the wrapper height tracks the estimate.
    const holder: { cb: (() => void) | null } = { cb: null };
    class StubResizeObserver {
      constructor(cb: () => void) {
        holder.cb = cb;
      }
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", StubResizeObserver);
    // Drive requestAnimationFrame callbacks manually.
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      frames.push(cb);
      return frames.length;
    });
    vi.stubGlobal("cancelAnimationFrame", () => {});

    const scrollRoot = document.createElement("div");
    setScrollMetrics(scrollRoot, { scrollTop: 0, scrollHeight: 0, clientHeight: 600 });
    stickContext.scrollRef.current = scrollRoot;
    // Committed anchor exists in the store, but its row hasn't mounted yet.
    useChatStore.setState({ blocks: [userBlock("initial-user")] });

    const { container } = render(<LatestTurnSpacer />);
    const spacer = container.querySelector<HTMLElement>("div[aria-hidden]")!;
    vi.spyOn(spacer, "getBoundingClientRect").mockReturnValue(rect(400));
    // Mount + manual measure both find no anchor node → a retry is scheduled and
    // no height is set yet.
    act(() => holder.cb?.());
    expect(spacer.style.height || "0px").toBe("0px");
    expect(frames.length).toBeGreaterThan(0);

    // Synchronous layout/observer measurements can fire repeatedly before the
    // browser advances a frame. They must not consume the frame retry budget.
    for (let i = 0; i < 12; i += 1) {
      act(() => holder.cb?.());
    }

    // The row mounts; the next scheduled frame fires and capture succeeds.
    const anchor = document.createElement("div");
    anchor.dataset.role = "user";
    anchor.dataset.userMessageId = "initial-user";
    vi.spyOn(anchor, "getBoundingClientRect").mockReturnValue(rect(0));
    scrollRoot.append(anchor);
    act(() => frames.shift()?.(0));
    expect(spacer.style.height).toBe("104px"); // 600 − 400 − 96
  });

  // TRIUNE-FULL-AUDIT-dc0f019288e3f2
  it.skip("settles a never-anchoring turn to display:none after the retry budget", () => {
    // WHY: a tool-only trailing turn (committed non-user block, no user anchor
    // and no assistant-text section) must not retry forever — capture settles to
    // no-anchor (display:none) once the budget is spent, matching the pre-
    // windowing behaviour.
    const holder: { cb: (() => void) | null } = { cb: null };
    class StubResizeObserver {
      constructor(cb: () => void) {
        holder.cb = cb;
      }
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", StubResizeObserver);
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      frames.push(cb);
      return frames.length;
    });
    vi.stubGlobal("cancelAnimationFrame", () => {});

    const scrollRoot = document.createElement("div");
    setScrollMetrics(scrollRoot, { scrollTop: 0, scrollHeight: 0, clientHeight: 600 });
    stickContext.scrollRef.current = scrollRoot;
    // A committed block that is NOT a user message and never renders an anchor.
    useChatStore.setState({
      blocks: [{ type: "reasoning", ctx: { itemId: "r1" }, text: "…" }] as never,
    });

    const { container } = render(<LatestTurnSpacer />);
    const spacer = container.querySelector<HTMLElement>("div[aria-hidden]")!;
    vi.spyOn(spacer, "getBoundingClientRect").mockReturnValue(rect(400));

    // Drain the retry budget; the anchor never mounts. Bounded, so it stops.
    act(() => holder.cb?.());
    let guard = 0;
    while (frames.length > 0 && guard < 50) {
      guard += 1;
      act(() => frames.shift()?.(0));
    }
    expect(guard).toBeLessThan(50); // did not retry forever
    expect(spacer.style.display).toBe("none");
  });
});

describe("JumpToTopButton", () => {
  afterEach(() => {
    cleanup();
    useChatStore.setState({ loadMoreHistory: originalLoadMoreHistory, hasMoreHistory: false });
    vi.useRealTimers();
  });

  // Query by the aria-label attribute rather than role/accessible-name: when
  // hidden the button is aria-hidden (out of the accessibility tree, so its
  // accessible name computes to ""), and these tests assert on its
  // className/visibility rather than reachability.
  const pill = () => {
    const el = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Jump to the first message"]',
    );
    if (!el) throw new Error("Jump-to-top pill not found");
    return el;
  };

  /**
   * A wrapper (hover/anchor) + inner scroll container, plus a stub of the
   * StickToBottom lock controls — mirrors the real ConversationScroller.
   */
  function makeScroller(metrics: {
    scrollTop: number;
    scrollHeight: number;
    clientHeight?: number;
  }) {
    const container = document.createElement("div");
    const scroll = document.createElement("div");
    container.append(scroll);
    setScrollMetrics(scroll, metrics);
    const state = { isAtBottom: true, escapedFromLock: false };
    const stopScroll = vi.fn();
    return {
      container,
      scroll,
      scroller: { el: scroll, state, stopScroll, scrollToBottom: vi.fn() },
    };
  }

  // TRIUNE-FULL-AUDIT-4057daadd4ab4b
  it.skip("hides the action on mobile", () => {
    const { container, scroller } = makeScroller({
      scrollTop: 100,
      scrollHeight: 500,
      clientHeight: 200,
    });

    render(<JumpToTopButton containerEl={container} scroller={scroller} hasMoreHistory />);
    expect(pill().parentElement).toHaveClass("max-md:hidden");
  });

  // TRIUNE-FULL-AUDIT-bc850bc0a77f5a
  it.skip("stays non-interactive at the first message (nothing above)", () => {
    const { container, scroller } = makeScroller({
      scrollTop: 0,
      scrollHeight: 100,
      clientHeight: 100,
    });

    render(<JumpToTopButton containerEl={container} scroller={scroller} hasMoreHistory={false} />);
    // Hover the top edge (jsdom getBoundingClientRect().top is 0).
    act(() => {
      fireEvent.mouseMove(container, { clientY: 10 });
    });

    expect(pill().className).toContain("pointer-events-none");
  });

  // TRIUNE-FULL-AUDIT-e62861303d2aee
  it.skip("reveals on hover near the top when there is history above", () => {
    const { container, scroller } = makeScroller({
      scrollTop: 0,
      scrollHeight: 100,
      clientHeight: 100,
    });

    render(<JumpToTopButton containerEl={container} scroller={scroller} hasMoreHistory={true} />);
    expect(pill().className).toContain("pointer-events-none");

    // Hovering the wrapper near the top reveals and arms the pill.
    act(() => {
      fireEvent.mouseMove(container, { clientY: 10 });
    });
    expect(pill().className).toContain("pointer-events-auto");

    // Leaving the conversation hides it again.
    act(() => {
      fireEvent.mouseLeave(container);
    });
    expect(pill().className).toContain("pointer-events-none");
  });

  // TRIUNE-FULL-AUDIT-adc222893f7a2e
  it.skip("reveals when the user scrolls up, then auto-hides after the linger timeout", () => {
    vi.useFakeTimers();
    const { container, scroll, scroller } = makeScroller({
      scrollTop: 500,
      scrollHeight: 1000,
      clientHeight: 400,
    });
    const metrics = scroll as unknown as { scrollTop: number };

    render(<JumpToTopButton containerEl={container} scroller={scroller} hasMoreHistory={true} />);
    // Mount reads the initial position; no scroll yet, so the pill stays hidden.
    expect(pill().className).toContain("pointer-events-none");

    // Scroll up (scrollTop decreases): the pill reveals without any hover.
    act(() => {
      metrics.scrollTop = 300;
      fireEvent.scroll(scroll);
    });
    expect(pill().className).toContain("pointer-events-auto");

    // After the linger window with no further upward scroll, it fades back out.
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(pill().className).toContain("pointer-events-none");
  });

  // TRIUNE-FULL-AUDIT-877138cc24be76
  it.skip("does not reveal on a downward scroll", () => {
    const { container, scroll, scroller } = makeScroller({
      scrollTop: 300,
      scrollHeight: 1000,
      clientHeight: 400,
    });
    const metrics = scroll as unknown as { scrollTop: number };

    render(<JumpToTopButton containerEl={container} scroller={scroller} hasMoreHistory={true} />);

    // Scrolling down (scrollTop increases) must not surface the pill.
    act(() => {
      metrics.scrollTop = 600;
      fireEvent.scroll(scroll);
    });
    expect(pill().className).toContain("pointer-events-none");
  });

  // TRIUNE-FULL-AUDIT-0b77e56f3af169
  it.skip("does not mistake bottom re-anchoring for an upward scroll", () => {
    const metrics = {
      scrollTop: 600,
      scrollHeight: 1000,
      clientHeight: 400,
    };
    const { container, scroll, scroller } = makeScroller(metrics);

    render(<JumpToTopButton containerEl={container} scroller={scroller} hasMoreHistory={true} />);

    // Removing transient content can reduce both scrollHeight and scrollTop
    // while the viewport remains pinned to the bottom.
    act(() => {
      metrics.scrollHeight = 800;
      metrics.scrollTop = 400;
      fireEvent.scroll(scroll);
    });
    expect(pill().className).toContain("pointer-events-none");
  });

  // TRIUNE-FULL-AUDIT-cde5b5546b3f9a
  it.skip("releases the bottom-lock, pages in all history, then scrolls to the top", async () => {
    const { container, scroller, scroll } = makeScroller({
      scrollTop: 500,
      scrollHeight: 1000,
      clientHeight: 400,
    });
    const metrics = scroll as unknown as { scrollTop: number };

    let calls = 0;
    const loadMoreHistory = vi.fn(async () => {
      calls += 1;
      // Simulate the library trying to re-stick to the bottom on each prepend;
      // jumpToTop must keep clearing the lock for the final scroll to hold.
      scroller.state.isAtBottom = true;
      if (calls >= 2) useChatStore.setState({ hasMoreHistory: false });
    });
    useChatStore.setState({ hasMoreHistory: true, loadMoreHistory });

    render(<JumpToTopButton containerEl={container} scroller={scroller} hasMoreHistory={true} />);
    fireEvent.click(pill());

    await waitFor(() => expect(useChatStore.getState().hasMoreHistory).toBe(false));
    await waitFor(() => expect(metrics.scrollTop).toBe(0));
    expect(scroller.stopScroll).toHaveBeenCalled();
    expect(scroller.state.isAtBottom).toBe(false);
    expect(loadMoreHistory).toHaveBeenCalledTimes(2);
  });
});
