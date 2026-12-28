// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { afterEach, expect, it, vi } from "vitest";
import {
  animateTranscriptScroll,
  canFollowTranscriptSend,
  focusTranscriptAfterEdgeActivation,
  jumpToLatest,
  observeChatScroll,
  TRANSCRIPT_JUMP_TO_LATEST_EVENT,
} from "./chatScrollPreference";

let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function transcript({ follow = true, reducedMotion = false, initialTop = 0 } = {}) {
  vi.useFakeTimers({
    toFake: [
      "requestAnimationFrame",
      "cancelAnimationFrame",
      "performance",
      "setTimeout",
      "clearTimeout",
    ],
  });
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
  let viewportHeight = 300;
  Object.defineProperties(viewport, {
    clientHeight: { get: () => viewportHeight },
    scrollHeight: { get: () => height },
  });
  viewport.scrollTop = initialTop;
  dispose = observeChatScroll(viewport, content, follow).dispose;
  return {
    viewport,
    setVisible(visible: boolean, scrollFirst = false) {
      viewportHeight = visible ? 300 : 0;
      if (scrollFirst) viewport.dispatchEvent(new Event("scroll"));
      resize();
    },
    grow(growth: number) {
      height += growth;
      resize();
    },
  };
}

it.each([false, true])("restores Follow after a hidden clamp (scroll first %s)", (scrollFirst) => {
  const { viewport, setVisible, grow } = transcript({ initialTop: 1500 });
  for (let cycle = 1; cycle <= 2; cycle++) {
    setVisible(false);
    viewport.scrollTop = 0;
    grow(80);
    setVisible(true, scrollFirst);
    expect(viewport.scrollTop).toBe(1500 + cycle * 80);
    expect(canFollowTranscriptSend(viewport)).toBe(true);
  }
});

it.each([true, false])("preserves a reader across a hidden pane (follow %s)", (follow) => {
  const { viewport, setVisible, grow } = transcript({ initialTop: 1500, follow });
  viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -300 }));
  viewport.scrollTop = 1200;
  viewport.dispatchEvent(new Event("scroll"));
  setVisible(false);
  grow(80);
  setVisible(true, true);
  grow(100);
  vi.advanceTimersByTime(400);
  expect(viewport.scrollTop).toBe(1200);
  expect(canFollowTranscriptSend(viewport)).toBe(false);
});

it("keeps Stay at the old position when the hidden transcript grows", () => {
  const { viewport, setVisible, grow } = transcript({ initialTop: 1500, follow: false });
  setVisible(false);
  grow(80);
  setVisible(true, true);
  expect(viewport.scrollTop).toBe(1500);
  expect(canFollowTranscriptSend(viewport)).toBe(false);
});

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

it("withdraws paging only for an explicit jump and replaces earlier motion", async () => {
  const { viewport } = transcript();
  const withdraw = vi.fn();
  viewport.addEventListener(TRANSCRIPT_JUMP_TO_LATEST_EVENT, withdraw);
  const send = animateTranscriptScroll(viewport, () => 1500, true);
  const older = animateTranscriptScroll(viewport, () => 800);
  await expect(send).resolves.toBe(false);
  vi.advanceTimersToNextFrame();
  expect(withdraw).not.toHaveBeenCalled();
  const latest = jumpToLatest(viewport);
  expect(withdraw).toHaveBeenCalledOnce();
  await expect(older).resolves.toBe(false);
  vi.advanceTimersByTime(250);
  await expect(latest).resolves.toBe(true);
  expect(viewport.scrollTop).toBe(1500);
});

it("ends the wheel tail after a pause even with reduced motion", async () => {
  const { viewport } = transcript({ reducedMotion: true });
  const wheel = (deltaY: number) =>
    viewport.dispatchEvent(new WheelEvent("wheel", { cancelable: true, deltaY }));
  wheel(-100);
  const latest = jumpToLatest(viewport);
  vi.advanceTimersToNextFrame();
  await expect(latest).resolves.toBe(true);
  expect(viewport.scrollTop).toBe(1500);
  expect(wheel(-30)).toBe(false);
  vi.advanceTimersByTime(200);
  expect(wheel(-5)).toBe(true);
  expect(canFollowTranscriptSend(viewport)).toBe(false);
});

it("bounds a continuously decaying wheel stream and leaves the other pane alone", () => {
  const { viewport } = transcript({ reducedMotion: true });
  const side = document.createElement("div");
  Object.defineProperties(side, {
    clientHeight: { value: 300 },
    scrollHeight: { value: 1800 },
  });
  const sideController = observeChatScroll(
    side,
    side.appendChild(document.createElement("div")),
    true,
  );
  const sideJump = vi.fn();
  side.addEventListener(TRANSCRIPT_JUMP_TO_LATEST_EVENT, sideJump);
  const wheel = (pane: HTMLElement, deltaY: number) =>
    pane.dispatchEvent(new WheelEvent("wheel", { cancelable: true, deltaY }));
  try {
    wheel(viewport, -100);
    void jumpToLatest(viewport);
    for (const delta of [-90, -80, -70, -60]) {
      vi.advanceTimersByTime(100);
      expect(wheel(viewport, delta)).toBe(false);
      expect(wheel(side, delta)).toBe(true);
    }
    vi.advanceTimersByTime(100);
    expect(wheel(viewport, -50)).toBe(true);
    expect(sideJump).not.toHaveBeenCalled();
    expect(side.scrollTop).toBe(0);
  } finally {
    sideController.dispose();
  }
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

it("follows a downward nudge during easing without stepping back", () => {
  const { viewport, grow } = transcript({ initialTop: 1500 });
  grow(120);
  vi.advanceTimersToNextFrame();
  viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: 40 }));
  viewport.scrollTop += 40;
  const advanced = viewport.scrollTop;
  viewport.dispatchEvent(new Event("scroll"));
  vi.advanceTimersToNextFrame();
  expect(viewport.scrollTop).toBeGreaterThanOrEqual(advanced);
  grow(20);
  vi.advanceTimersByTime(400);
  expect(viewport.scrollTop).toBe(1640);
});

it.each([false, true])("recovers a nudge through growth (reduced %s)", (reducedMotion) => {
  const { viewport, grow } = transcript({ initialTop: 1500, reducedMotion });
  viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -6 }));
  viewport.scrollTop -= 6;
  viewport.dispatchEvent(new Event("scroll"));
  grow(80);
  expect(viewport.scrollTop).toBe(1494);
  vi.advanceTimersByTime(500);
  expect(viewport.scrollTop).toBe(1580);
  expect(canFollowTranscriptSend(viewport)).toBe(true);
});

it("keeps a series of small upward ticks released through a temporary clamp", () => {
  const { viewport, grow } = transcript({ initialTop: 1500 });
  for (let i = 0; i < 4; i++) {
    viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -8 }));
    viewport.scrollTop -= 8;
    viewport.dispatchEvent(new Event("scroll"));
    vi.advanceTimersByTime(50);
  }
  viewport.scrollTop = 1440;
  grow(-60);
  grow(100);
  vi.advanceTimersByTime(500);
  expect(viewport.scrollTop).toBe(1440);
  viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: 100 }));
  viewport.scrollTop = 1540;
  grow(80); // The next chunk can land before the browser delivers the scroll event.
  viewport.dispatchEvent(new Event("scroll"));
  vi.advanceTimersByTime(400);
  expect(viewport.scrollTop).toBe(1620);
});

it("never resumes an earlier nudge after an explicit release or disposal", async () => {
  const { viewport, grow } = transcript({ initialTop: 1500 });
  viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -6 }));
  const target = animateTranscriptScroll(viewport, () => 900);
  vi.advanceTimersByTime(400);
  await expect(target).resolves.toBe(true);
  grow(80);
  expect(viewport.scrollTop).toBe(900);
  void jumpToLatest(viewport);
  vi.advanceTimersByTime(400);
  viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -6 }));
  grow(50);
  dispose?.();
  dispose = undefined;
  vi.advanceTimersByTime(500);
  expect(viewport.scrollTop).toBe(1580);
});
