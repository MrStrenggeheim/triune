// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { afterEach, expect, it, vi } from "vitest";
import {
  animateTranscriptScroll,
  canFollowTranscriptSend,
  focusTranscriptAfterEdgeActivation,
  observeChatScroll,
} from "./chatScrollPreference";

let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function transcript({ follow = true, reducedMotion = false, initialTop = 0 } = {}) {
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame", "performance"] });
  vi.stubGlobal("matchMedia", () => ({ matches: reducedMotion }));
  let resize = () => {};
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  const viewport = document.createElement("div");
  const content = viewport.appendChild(document.createElement("div"));
  let height = 1800;
  Object.defineProperties(viewport, {
    clientHeight: { value: 300 },
    scrollHeight: { get: () => height },
  });
  viewport.scrollTop = initialTop;
  dispose = observeChatScroll(viewport, content, follow).dispose;
  return {
    viewport,
    grow(growth: number) {
      height += growth;
      resize();
    },
  };
}

it("skips a distant jump and eases the final distance before reporting arrival", async () => {
  const { viewport } = transcript();
  const completed = vi.fn();
  const motion = animateTranscriptScroll(viewport, () => 1200)?.then(completed);
  vi.advanceTimersToNextFrame();
  expect(viewport.scrollTop).toBe(1100);
  vi.advanceTimersToNextFrame();
  expect(viewport.scrollTop).toBeGreaterThan(1100);
  expect(viewport.scrollTop).toBeLessThan(1200);
  expect(completed).not.toHaveBeenCalled();
  vi.advanceTimersByTime(200);
  await motion;
  expect(viewport.scrollTop).toBeCloseTo(1200, 0);
  expect(completed).toHaveBeenCalledWith(true);
});

it("gives a newer jump and then wheel input priority over queued motion", async () => {
  const { viewport } = transcript();
  const first = animateTranscriptScroll(viewport, () => 1200);
  const second = animateTranscriptScroll(viewport, () => 800);
  await expect(first).resolves.toBe(false);
  vi.advanceTimersToNextFrame();
  const interruptedAt = viewport.scrollTop;
  viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -30 }));
  vi.advanceTimersByTime(250);
  await expect(second).resolves.toBe(false);
  expect(viewport.scrollTop).toBe(interruptedAt);
});

it("follows a send once in Stay and leaves later reply growth alone", async () => {
  const { viewport, grow } = transcript({ follow: false, initialTop: 1500 });
  expect(canFollowTranscriptSend(viewport)).toBe(true);
  grow(80);
  const motion = animateTranscriptScroll(
    viewport,
    () => viewport.scrollHeight - viewport.clientHeight,
    true,
  );
  vi.advanceTimersToNextFrame();
  expect(viewport.scrollTop).toBe(1500);
  vi.advanceTimersByTime(250);
  await expect(motion).resolves.toBe(true);
  expect(viewport.scrollTop).toBeCloseTo(1580, 0);
  grow(40);
  expect(viewport.scrollTop).toBeCloseTo(1580, 0);
  viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -1 }));
  expect(canFollowTranscriptSend(viewport)).toBe(false);
});

it("keeps intermediate positions after an optimistic send stalls the next frame", async () => {
  const { viewport, grow } = transcript({ initialTop: 1500 });
  let nextFrame: FrameRequestCallback | undefined;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    nextFrame = callback;
    return 1;
  });
  const advance = (time: number) => {
    const frame = nextFrame;
    nextFrame = undefined;
    frame?.(time);
    return viewport.scrollTop;
  };
  const motion = animateTranscriptScroll(
    viewport,
    () => viewport.scrollHeight - viewport.clientHeight,
    true,
  );
  grow(96);
  expect(advance(0)).toBe(1500);
  const firstPaint = advance(150);
  const secondPaint = advance(200);
  expect(firstPaint).toBeGreaterThan(1500);
  expect(secondPaint).toBeGreaterThan(firstPaint);
  expect(secondPaint).toBeLessThan(1595);
  for (let time = 216; time < 400; time += 16) advance(time);
  await expect(motion).resolves.toBe(true);
  expect(viewport.scrollTop).toBe(1596);
});

it("places a reduced-motion jump directly at its destination", async () => {
  const { viewport } = transcript({ reducedMotion: true });
  const motion = animateTranscriptScroll(viewport, () => 1200);
  vi.advanceTimersToNextFrame();
  expect(viewport.scrollTop).toBe(1200);
  await expect(motion).resolves.toBe(true);
});

it("keeps keyboard focus in the pane when an edge button disappears", () => {
  const { viewport } = transcript();
  const button = document.createElement("button");
  document.body.append(viewport, button);
  try {
    button.focus();
    focusTranscriptAfterEdgeActivation(viewport, { detail: 1, currentTarget: button });
    expect(document.activeElement).toBe(button);
    focusTranscriptAfterEdgeActivation(viewport, { detail: 0, currentTarget: button });
    expect(document.activeElement).toBe(viewport);
    expect(viewport.tabIndex).toBe(-1);
    expect(viewport.scrollTop).toBe(0);
  } finally {
    button.remove();
    viewport.remove();
  }
});
