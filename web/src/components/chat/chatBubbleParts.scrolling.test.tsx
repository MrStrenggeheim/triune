// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { afterEach, expect, it, vi } from "vitest";
import {
  CHAT_SCROLL_KEY,
  TRANSCRIPT_SCROLLBAR_DRAG_EVENT,
  jumpToLatest,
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

// The original synchronous cases exercise the reduced-motion path.
function scrollFixture(follow = true, reducedMotion = true) {
  const media = { matches: reducedMotion };
  vi.stubGlobal("matchMedia", () => media);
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
    content.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY }));
  return {
    media,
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

function streamingFixture(follow = true) {
  let time = 0;
  let id = 0;
  const frames = new Map<number, FrameRequestCallback>();
  vi.stubGlobal("performance", { now: () => time });
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(++id, callback);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (frame: number) => frames.delete(frame));
  const fixture = scrollFixture(follow, false);
  const { viewport, controller, dimensions, resize, scroll } = fixture;
  controller.scrollToBottom();
  let top = viewport.scrollTop;
  Object.defineProperty(viewport, "scrollTop", {
    get: () => top,
    set: (value: number) => (top = Math.round(value)),
  });
  const grow = (pixels: number) => {
    dimensions.contentHeight += pixels;
    resize();
  };
  const tick = (elapsed = 16) => {
    expect(frames.size).toBe(1);
    const [frame] = frames.values();
    frames.clear();
    time += elapsed;
    frame(time);
    scroll(viewport.scrollTop);
  };
  return { ...fixture, frames, grow, tick };
}

it.each([true, false])("finishes a jump through a pending fling (follow %s)", async (follow) => {
  const { controller, viewport, tick, frames, grow, wheel, scroll } = streamingFixture(follow);
  wheel(-120);
  scroll(480);
  const jump = jumpToLatest(viewport);
  scroll(440); // The compositor finishes the previous scroll before the first frame.
  tick();
  for (const delta of [-70, -45, -20]) {
    expect(wheel(delta)).toBe(false);
    tick();
  }
  grow(80);
  for (let count = 0; count < 12 && frames.size; count++) tick();
  await expect(jump).resolves.toBe(true);
  expect(viewport.scrollTop).toBe(680);
  expect(wheel(-5)).toBe(false);
  grow(40);
  if (follow) tick(300);
  expect(viewport.scrollTop).toBe(follow ? 720 : 680);
  expect(wheel(-120)).toBe(true);
  expect(controller.following()).toBe(false);
  controller.dispose();
});

it.each(["wheel", "steady", "reverse", "key", "touch", "drag"])(
  "yields to fresh %s input during the final approach",
  async (input) => {
    const { controller, viewport, tick, frames, wheel, scroll } = streamingFixture();
    wheel(-90);
    scroll(510);
    const jump = jumpToLatest(viewport);
    tick();
    expect(wheel(-40)).toBe(false);
    if (input === "wheel") expect(wheel(-60)).toBe(true);
    if (input === "steady") expect(wheel(-40)).toBe(true);
    if (input === "reverse") expect(wheel(10)).toBe(true);
    if (input === "key") viewport.dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp" }));
    if (input === "touch") viewport.dispatchEvent(new TouchEvent("touchstart"));
    if (input === "drag")
      viewport.dispatchEvent(
        new CustomEvent(TRANSCRIPT_SCROLLBAR_DRAG_EVENT, { detail: { direction: "up" } }),
      );
    await expect(jump).resolves.toBe(false);
    expect(frames.size).toBe(0);
    expect(wheel(-5)).toBe(true);
    controller.dispose();
  },
);

it.each([60, 120, 240])("settles a line in about 150 ms at %i Hz with rounded offsets", (hz) => {
  const { controller, viewport, tick, frames, grow } = streamingFixture();
  grow(24);
  expect(viewport.scrollTop).toBe(600);
  let elapsed = 0;
  while (frames.size && elapsed < 200) {
    const before = viewport.scrollTop;
    tick(1000 / hz);
    elapsed += 1000 / hz;
    expect(viewport.scrollTop).toBeGreaterThanOrEqual(before);
    expect(viewport.scrollTop).toBeLessThanOrEqual(624);
  }
  expect(elapsed).toBeGreaterThanOrEqual(130);
  expect(elapsed).toBeLessThanOrEqual(175);
  expect(viewport.scrollTop).toBe(624);
  expect(frames.size).toBe(0);
  controller.dispose();
});

it("keeps the virtualizer pinned while retargeting one frame beyond the edge threshold", () => {
  const { controller, viewport, grow, resize, tick, frames, onPosition } = streamingFixture();
  grow(72);
  tick();
  const first = viewport.scrollTop;
  expect(first).toBeGreaterThan(600);
  expect(isTranscriptAtBottom(viewport)).toBe(false);
  grow(48);
  resize();
  tick();
  expect(viewport.scrollTop).toBeGreaterThan(first);
  expect(viewport.scrollTop).toBeLessThan(720);
  tick(300);
  expect(viewport.scrollTop).toBe(720);
  expect(onPosition.mock.calls).toEqual([[true, true]]);
  expect(frames.size).toBe(0);
  controller.dispose();
});

it("keeps following through nested scrolling until the gesture reaches the transcript", () => {
  const { controller, content, viewport, tick, grow, frames, onPosition } = streamingFixture();
  const nested = content.appendChild(document.createElement("div"));
  nested.style.overflowY = "auto";
  Object.defineProperties(nested, {
    scrollHeight: { value: 500 },
    clientHeight: { value: 200 },
  });
  const touch = (type: string, clientY: number) => {
    const event = new Event(type, { bubbles: true });
    Object.defineProperty(event, "touches", { value: [{ clientY }] });
    nested.dispatchEvent(event);
  };
  grow(24);
  nested.scrollTop = 100;
  touch("touchstart", 100);
  touch("touchmove", 120);
  tick();
  expect(viewport.scrollTop).toBeGreaterThan(600);
  nested.scrollTop = 0;
  touch("touchmove", 140);
  expect(frames.size).toBe(0);
  expect(onPosition).toHaveBeenLastCalledWith(true, false);
  const paused = viewport.scrollTop;
  grow(24);
  expect(viewport.scrollTop).toBe(paused);
  controller.dispose();
});

it.each(["wheel", "key", "drag", "scroll", "release", "dispose"])(
  "cancels pending follow immediately on %s",
  (input) => {
    const { controller, viewport, wheel, tick, grow, frames, onPosition } = streamingFixture();
    grow(72);
    if (input !== "wheel") tick();
    if (input === "wheel") wheel(-1);
    if (input === "key") viewport.dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp" }));
    if (input === "drag")
      viewport.dispatchEvent(
        new CustomEvent(TRANSCRIPT_SCROLLBAR_DRAG_EVENT, { detail: { direction: "up" } }),
      );
    if (input === "scroll") {
      viewport.scrollTop -= 2;
      tick(); // The native scroll event can arrive after the next frame.
    }
    if (input === "release") controller.stop();
    if (input === "dispose") controller.dispose();
    expect(frames.size).toBe(0);
    if (input === "dispose") return;
    const paused = viewport.scrollTop;
    grow(32);
    expect(viewport.scrollTop).toBe(paused);
    expect(frames.size).toBe(0);
    expect(onPosition).toHaveBeenLastCalledWith(false, false);
    controller.scrollToBottom();
    expect(viewport.scrollTop).toBe(704);
    expect(onPosition).toHaveBeenLastCalledWith(true, true);
    controller.dispose();
  },
);

it("pins the first scrollable layout but respects a history restore before the next frame", () => {
  const { controller, viewport, dimensions, grow, resize, frames } = streamingFixture();
  dimensions.contentHeight = dimensions.viewportHeight;
  viewport.scrollTop = 0;
  resize();
  grow(80);
  expect(viewport.scrollTop).toBe(80);
  expect(frames.size).toBe(0);
  grow(24);
  controller.stop();
  viewport.scrollTop = 20;
  grow(600);
  expect(viewport.scrollTop).toBe(20);
  expect(frames.size).toBe(0);
  controller.dispose();
});

it("snaps on explicit jumps, viewport changes, large growth and reduced motion", () => {
  const { controller, viewport, dimensions, grow, frames, media, resize, tick } =
    streamingFixture();
  grow(24);
  controller.scrollToBottom();
  expect(viewport.scrollTop).toBe(624);
  expect(frames.size).toBe(0);
  grow(24);
  dimensions.viewportHeight -= 20;
  resize();
  expect(viewport.scrollTop).toBe(668);
  expect(frames.size).toBe(0);
  grow(500);
  expect(viewport.scrollTop).toBe(1168);
  grow(24);
  media.matches = true;
  tick();
  expect(viewport.scrollTop).toBe(1192);
  grow(24);
  expect(viewport.scrollTop).toBe(1216);
  expect(frames.size).toBe(0);
  controller.dispose();
});

it("keeps a resting touch pinned but yields to a deliberate swipe", () => {
  const { content, controller, viewport, grow, tick, frames } = streamingFixture();
  const touch = (type: string, clientY: number) => {
    const event = new Event(type, { bubbles: true });
    Object.defineProperty(event, "touches", { value: [{ clientY }] });
    content.dispatchEvent(event);
  };
  touch("touchstart", 100);
  touch("touchmove", 102);
  grow(80);
  tick(300);
  expect(viewport.scrollTop).toBe(680);
  for (let y = 104; y <= 120; y += 2) touch("touchmove", y);
  grow(32);
  expect(frames.size).toBe(0);
  expect(viewport.scrollTop).toBe(680);
  controller.dispose();
});

it("keeps following through repeated clamps, viewport changes and a new chunk", () => {
  const { dimensions, controller, viewport, scroll, grow, tick, resize } = streamingFixture();
  grow(60);
  tick();
  dimensions.contentHeight -= 100;
  scroll(560);
  resize();
  dimensions.viewportHeight += 40;
  scroll(520);
  resize();
  dimensions.viewportHeight -= 40;
  resize();
  grow(84);
  tick(300);
  expect(viewport.scrollTop).toBe(644);
  controller.dispose();
});

it("never schedules a follow frame in Stay", () => {
  const { controller, viewport, grow, frames, onPosition } = streamingFixture(false);
  grow(72);
  expect(viewport.scrollTop).toBe(600);
  expect(frames.size).toBe(0);
  expect(onPosition).toHaveBeenLastCalledWith(false, true);
  controller.dispose();
});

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
