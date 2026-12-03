// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { afterEach, expect, it, vi } from "vitest";
import {
  CHAT_SCROLL_KEY,
  TRANSCRIPT_SCROLLBAR_DRAG_EVENT,
  observeChatScroll,
  isTranscriptAtBottom,
  readChatScrollPreference,
  writeChatScrollPreference,
} from "@/lib/chatScrollPreference";

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.removeItem(CHAT_SCROLL_KEY);
});

// TRIUNE-FULL-AUDIT-48a769692652c1
it.skip("defaults to follow and restores an explicit choice", () => {
  expect(readChatScrollPreference()).toBe("follow");
  writeChatScrollPreference("stay");
  expect(readChatScrollPreference()).toBe("stay");
});

function scrollFixture(follow = true) {
  let resize!: () => void;
  const disconnect = vi.fn();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe() {}
      disconnect = disconnect;
    },
  );
  const viewport = document.createElement("div");
  const content = viewport.appendChild(document.createElement("div"));
  const dimensions = { contentHeight: 1000, viewportHeight: 400 };
  Object.defineProperties(viewport, {
    scrollHeight: { get: () => dimensions.contentHeight },
    clientHeight: { get: () => dimensions.viewportHeight },
  });
  viewport.scrollTop = 580;
  const onPosition = vi.fn();
  const controller = observeChatScroll(viewport, content, follow, onPosition);
  const scroll = (top: number) => {
    viewport.scrollTop = top;
    viewport.dispatchEvent(new Event("scroll"));
  };
  const wheel = (deltaY: number) =>
    content.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY }));
  return {
    viewport,
    content,
    dimensions,
    controller,
    onPosition,
    scroll,
    wheel,
    resize,
    disconnect,
  };
}

// TRIUNE-FULL-AUDIT-3cd28f09c70f8c
it.skip.each([false, true])(
  "keeps reading position through content and viewport changes (follow %s)",
  (follow) => {
    const { viewport, dimensions, controller, scroll, resize, disconnect } = scrollFixture(follow);
    dimensions.contentHeight += 200;
    resize();
    expect(viewport.scrollTop).toBe(follow ? 800 : 580);
    scroll(700);
    dimensions.viewportHeight -= 40;
    resize();
    expect(viewport.scrollTop).toBe(700);
    scroll(840);
    dimensions.contentHeight += 10;
    resize();
    expect(viewport.scrollTop).toBe(follow ? 850 : 840);
    controller.dispose();
    expect(disconnect).toHaveBeenCalledOnce();
  },
);

// TRIUNE-FULL-AUDIT-2fd1b586580951
it.skip("yields before native wheel movement and holds through small upward steps", () => {
  const { viewport, dimensions, controller, onPosition, scroll, wheel, resize } = scrollFixture();
  controller.scrollToBottom();
  wheel(-8);
  expect(onPosition).toHaveBeenLastCalledWith(true, false);
  dimensions.contentHeight += 12;
  resize();
  expect(viewport.scrollTop).toBe(600);
  scroll(592);
  expect(onPosition).toHaveBeenLastCalledWith(true, false);
  dimensions.contentHeight += 8;
  resize();
  expect(viewport.scrollTop).toBe(592);

  wheel(11);
  scroll(603);
  dimensions.contentHeight += 80;
  resize();
  expect(viewport.scrollTop).toBe(700);
  controller.dispose();
});

// TRIUNE-FULL-AUDIT-7f88caf39e40ea
it.skip("keeps a near-end resize correction paused and resumes when the reader drags down", () => {
  const { viewport, dimensions, controller, onPosition, scroll, wheel, resize } = scrollFixture();
  controller.scrollToBottom();
  wheel(-12);
  scroll(588);
  dimensions.contentHeight += 72;
  resize();
  scroll(660);
  expect(onPosition).toHaveBeenLastCalledWith(true, false);
  dimensions.contentHeight += 80;
  resize();
  expect(viewport.scrollTop).toBe(660);

  scroll(742);
  viewport.dispatchEvent(
    new CustomEvent(TRANSCRIPT_SCROLLBAR_DRAG_EVENT, { detail: { direction: "down" } }),
  );
  dimensions.contentHeight += 48;
  resize();
  expect(viewport.scrollTop).toBe(800);
  controller.dispose();
});

// TRIUNE-FULL-AUDIT-f83f3e2c393807
it.skip("keeps follow paused when layout clamps to the end and resumes on downward input", () => {
  const { viewport, dimensions, controller, onPosition, scroll, wheel, resize } = scrollFixture();
  wheel(-8);
  dimensions.contentHeight -= 50;
  scroll(550);
  resize();
  expect(onPosition).toHaveBeenLastCalledWith(true, false);
  dimensions.contentHeight += 15;
  resize();
  expect(viewport.scrollTop).toBe(550);
  wheel(8);
  dimensions.contentHeight += 80;
  resize();
  expect(viewport.scrollTop).toBe(645);
  controller.dispose();
});

// TRIUNE-FULL-AUDIT-33878bd2a3dddd
it.skip("keeps layout corrections from rearming follow and accepts a downward scroll during growth", () => {
  const { viewport, dimensions, controller, onPosition, scroll, wheel, resize } = scrollFixture();
  wheel(-8);
  scroll(400);

  dimensions.contentHeight += 40;
  scroll(630);
  resize();
  expect(onPosition).toHaveBeenLastCalledWith(true, false);

  scroll(500);
  wheel(100);
  dimensions.contentHeight += 20;
  scroll(650);
  resize();
  expect(viewport.scrollTop).toBe(660);
  expect(onPosition).toHaveBeenLastCalledWith(true, true);
  controller.dispose();
});

// TRIUNE-FULL-AUDIT-d574a595478b01
it.skip("honors an explicit release through growth and lets Jump to bottom rearm follow", () => {
  const { viewport, dimensions, controller, resize } = scrollFixture();
  controller.stop();
  dimensions.contentHeight += 8;
  resize();
  expect(viewport.scrollTop).toBe(580);
  expect(controller.scrollToBottom()).toBe(true);
  expect(viewport.scrollTop).toBe(608);
  dimensions.contentHeight += 50;
  resize();
  expect(viewport.scrollTop).toBe(658);
  controller.dispose();
});

// TRIUNE-FULL-AUDIT-f0ef8e5b91fd5a
it.skip.each(["touch", "keyboard"] as const)("releases follow before %s scrolling", (input) => {
  const { content, viewport, dimensions, controller, resize } = scrollFixture();
  if (input === "touch") {
    for (const [type, clientY] of [
      ["touchstart", 100],
      ["touchmove", 120],
    ] as const) {
      const event = new Event(type, { bubbles: true });
      Object.defineProperty(event, "touches", { value: [{ clientY }] });
      content.dispatchEvent(event);
    }
  } else {
    viewport.dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp" }));
  }
  dimensions.contentHeight += 80;
  resize();
  expect(viewport.scrollTop).toBe(580);
  controller.dispose();
});

// TRIUNE-FULL-AUDIT-d1e84f75105ace
it.skip("keeps following when a nested scroll area consumes upward input", () => {
  const { content, viewport, dimensions, controller, resize } = scrollFixture();
  const nested = content.appendChild(document.createElement("div"));
  nested.style.overflowY = "auto";
  Object.defineProperties(nested, {
    scrollHeight: { value: 500 },
    clientHeight: { value: 200 },
  });
  nested.scrollTop = 100;
  nested.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -10 }));
  dimensions.contentHeight += 80;
  resize();
  expect(viewport.scrollTop).toBe(680);
  controller.dispose();
});

// TRIUNE-FULL-AUDIT-ccb01524dff4ce
it.skip.each([
  [20, true],
  [24, true],
  [24.5, false],
  [100, false],
] as const)("measures the visible edge at %s CSS px", (gap, expected) => {
  const viewport = document.createElement("div");
  expect(isTranscriptAtBottom(viewport)).toBe(false);
  Object.defineProperties(viewport, {
    clientHeight: { value: 400 },
    scrollHeight: { value: 1000 },
  });
  viewport.scrollTop = 600 - gap;
  expect(isTranscriptAtBottom(viewport)).toBe(expected);
});
