// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useSyncExternalStore } from "react";
import { toast } from "./notifications";
import { TOUCH_SLOP } from "./touchContextGesture";

export const CHAT_SCROLL_KEY = "triune:chat-scroll";
export type ChatScrollPreference = "stay" | "follow";
const changeEvent = "triune:chat-scroll-change";

export function readChatScrollPreference(): ChatScrollPreference {
  try {
    return localStorage.getItem(CHAT_SCROLL_KEY) === "stay" ? "stay" : "follow";
  } catch {
    return "follow";
  }
}

export function writeChatScrollPreference(value: ChatScrollPreference) {
  try {
    localStorage.setItem(CHAT_SCROLL_KEY, value);
  } catch {
    toast.error("Could not save chat scrolling. Browser storage is unavailable.");
    return;
  }
  window.dispatchEvent(new Event(changeEvent));
}

export function useChatScrollPreference() {
  return useSyncExternalStore(
    (listener) => {
      window.addEventListener("storage", listener);
      window.addEventListener(changeEvent, listener);
      return () => {
        window.removeEventListener("storage", listener);
        window.removeEventListener(changeEvent, listener);
      };
    },
    readChatScrollPreference,
    () => "follow" as const,
  );
}

export const TRANSCRIPT_BOTTOM_THRESHOLD_PX = 24;
const FOLLOW_TIME_CONSTANT_MS = 47;
const JUMP_DURATION_MS = 180;
const MAX_JUMP_FRAME_MS = 40;
const WHEEL_TAIL_GAP_MS = 150;
const MAX_WHEEL_TAIL_MS = 500;
/** Overlay thumb input shared by the follow controller and history loader. */
export const TRANSCRIPT_SCROLLBAR_DRAG_EVENT = "transcript-scrollbar-drag";
export const TRANSCRIPT_JUMP_TO_LATEST_EVENT = "transcript-jump-to-latest";
const transcriptScrollDisposeEvent = "transcript-scroll-dispose";

export interface TranscriptScrollbarDragDetail {
  direction: "up" | "down";
}

export function isTranscriptAtBottom(viewport: HTMLElement): boolean {
  return (
    viewport.clientHeight > 0 &&
    viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop <=
      TRANSCRIPT_BOTTOM_THRESHOLD_PX
  );
}

export function transcriptJumpStart(viewport: HTMLElement, destination: number): number {
  if (viewport.ownerDocument.defaultView?.matchMedia?.("(prefers-reduced-motion: reduce)").matches)
    return destination;
  const remaining = destination - viewport.scrollTop;
  const approach = Math.min(160, viewport.clientHeight / 3);
  return Math.abs(remaining) > approach
    ? destination - Math.sign(remaining) * approach
    : viewport.scrollTop;
}

type ScrollTarget = () => number | undefined;
type MotionKind = "target" | "send" | "latest";
const controllers = new WeakMap<HTMLElement, ReturnType<typeof observeChatScroll>>();

/** Use the controller for this pane. Standalone renderers have no controller. */
export function animateTranscriptScroll(
  viewport: HTMLElement,
  target: ScrollTarget,
  bottom = false,
  signal?: AbortSignal,
): Promise<boolean> | undefined {
  return controllers.get(viewport)?.animate(target, bottom ? "send" : "target", signal);
}

/** Withdraw history paging only for an explicit return, never for a send. */
export function jumpToLatest(viewport: HTMLElement): Promise<boolean> | undefined {
  viewport.dispatchEvent(new Event(TRANSCRIPT_JUMP_TO_LATEST_EVENT));
  return controllers.get(viewport)?.jumpToLatest();
}

export function hasTranscriptScrollController(viewport: HTMLElement): boolean {
  return controllers.has(viewport);
}

export function canFollowTranscriptSend(viewport: HTMLElement): boolean {
  return controllers.get(viewport)?.following() === true && isTranscriptAtBottom(viewport);
}

/** An edge control disappears on arrival. Leave keyboard focus in its pane. */
export function focusTranscriptAfterEdgeActivation(
  viewport: HTMLElement,
  event: { detail: number; currentTarget: HTMLElement },
): void {
  if (event.detail !== 0 || event.currentTarget !== viewport.ownerDocument.activeElement) return;
  if (!viewport.hasAttribute("tabindex")) viewport.tabIndex = -1;
  viewport.focus({ preventScroll: true });
}

/** Abort preparation as well as motion when the reader takes over. */
export function watchTranscriptScrollInput(viewport: Element, cancel: () => void): () => void {
  const keys = (event: KeyboardEvent) => {
    if (!(event.target instanceof Element) || !viewport.contains(event.target)) return;
    const direction = scrollKeyDirection(event);
    if (
      direction &&
      !event.defaultPrevented &&
      scrollsTranscript(viewport, event.target, direction)
    )
      cancel();
  };
  const wheel = (event: WheelEvent) => {
    if (!(event instanceof WheelEvent)) {
      cancel();
      return;
    }
    if (
      !event.defaultPrevented &&
      !event.ctrlKey &&
      Math.abs(event.deltaY) >= Math.abs(event.deltaX) &&
      scrollsTranscript(viewport, event.target, event.deltaY)
    )
      cancel();
  };
  const inputs = [
    "touchstart",
    "pointerdown",
    TRANSCRIPT_SCROLLBAR_DRAG_EVENT,
    transcriptScrollDisposeEvent,
  ];
  for (const type of inputs) viewport.addEventListener(type, cancel, { passive: true });
  viewport.addEventListener("wheel", wheel as EventListener, { passive: true });
  viewport.addEventListener("keydown", keys as EventListener);
  return () => {
    for (const type of inputs) viewport.removeEventListener(type, cancel);
    viewport.removeEventListener("wheel", wheel as EventListener);
    viewport.removeEventListener("keydown", keys as EventListener);
  };
}

function scrollKeyDirection(event: KeyboardEvent): number {
  if (
    event.target instanceof Element &&
    (event.target.closest('input, textarea, select, [contenteditable="true"]') ||
      (event.key === " " && event.target.closest("button, [role=button]")))
  )
    return 0;
  if (["ArrowUp", "PageUp", "Home"].includes(event.key) || (event.key === " " && event.shiftKey))
    return -1;
  return ["ArrowDown", "PageDown", "End", " "].includes(event.key) ? 1 : 0;
}

/** Only page or release Follow when the gesture reaches the transcript itself. */
export function scrollsTranscript(
  viewport: Element,
  target: EventTarget | null,
  direction: number,
) {
  let element = target instanceof Element ? target : null;
  while (element && element !== viewport) {
    const { overflowY, overscrollBehaviorY } = getComputedStyle(element);
    if (overflowY === "auto" || overflowY === "scroll") {
      const range = element.scrollHeight - element.clientHeight;
      if (
        range > 0 &&
        (overscrollBehaviorY === "contain" ||
          overscrollBehaviorY === "none" ||
          (direction < 0 ? element.scrollTop > 0 : range - element.scrollTop > 1))
      )
        return false;
    }
    element = element.parentElement;
  }
  return true;
}

/** Own follow intent across scroll input, transcript growth and explicit bottom jumps. */
export function observeChatScroll(
  viewport: HTMLElement,
  content: HTMLElement,
  follow: boolean,
  onPosition?: (atBottom: boolean, following: boolean) => void,
) {
  const extent = () => Math.max(0, viewport.scrollHeight - viewport.clientHeight);
  const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
  let previousExtent = extent();
  let previousHeight = viewport.clientHeight;
  let previousWidth = viewport.clientWidth;
  let previousTop = viewport.scrollTop;
  let animation: { frame: number; time: number; top: number } | undefined;
  let motion: { finish: (completed: boolean) => void; kind: MotionKind } | undefined;
  const cancelMotion = () => motion?.finish(false);
  const cancelFollow = () => {
    if (animation) cancelAnimationFrame(animation.frame);
    animation = undefined;
  };
  let atBottom = isTranscriptAtBottom(viewport);
  let following = atBottom;
  let needsReturnInput = false;
  let returning = false;
  let touchY: number | undefined;
  let touchMoved = false;
  let nudge: { edge: number; distance: number; timer: ReturnType<typeof setTimeout> } | undefined;
  const clearNudge = () => {
    if (nudge) clearTimeout(nudge.timer);
    nudge = undefined;
  };
  let publishedAtBottom: boolean | undefined;
  let publishedFollowing: boolean | undefined;
  const publish = () => {
    // Keep virtualizer anchoring and Jump to latest stable while catching up.
    const pinned =
      atBottom || (follow && following) || motion?.kind === "send" || motion?.kind === "latest";
    if (publishedAtBottom === pinned && publishedFollowing === following) return;
    publishedAtBottom = pinned;
    publishedFollowing = following;
    onPosition?.(pinned, following);
  };
  const releaseNativeReading = () => {
    viewport.removeAttribute("data-transcript-reading-backward");
    viewport.removeAttribute("data-native-reader-anchoring");
  };
  // Only install a blocking wheel listener while draining a pre-jump gesture.
  // A pause, a reversal or fresh acceleration hands control straight back.
  let lastWheelAt = -Infinity;
  let lastDelta = 0;
  let wheelTimer: ReturnType<typeof setTimeout> | undefined;
  const releaseWheel = () => {
    if (wheelTimer === undefined) return;
    clearTimeout(wheelTimer);
    wheelTimer = undefined;
    viewport.removeEventListener("wheel", wheelTail, true);
  };
  const wheelTail = (event: WheelEvent) => {
    if (
      event.ctrlKey ||
      event.defaultPrevented ||
      Math.abs(event.deltaX) > Math.abs(event.deltaY) ||
      !scrollsTranscript(viewport, event.target, event.deltaY)
    )
      return;
    if (
      event.deltaY >= 0 ||
      event.deltaMode !== WheelEvent.DOM_DELTA_PIXEL ||
      event.deltaY <= lastDelta ||
      performance.now() - lastWheelAt > WHEEL_TAIL_GAP_MS
    ) {
      releaseWheel();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    lastWheelAt = performance.now();
    lastDelta = event.deltaY;
  };
  const stop = () => {
    clearNudge();
    releaseWheel();
    cancelMotion();
    cancelFollow();
    // A resize correction can move scrollTop toward the end during an upward gesture.
    needsReturnInput = true;
    returning = false;
    following = false;
    publish();
  };
  const resume = () => {
    clearNudge();
    releaseNativeReading();
    needsReturnInput = false;
    returning = false;
    following = true;
  };
  const updatePosition = (nextExtent: number) => {
    previousExtent = nextExtent;
    previousHeight = viewport.clientHeight;
    previousWidth = viewport.clientWidth;
    previousTop = viewport.scrollTop;
    atBottom = nextExtent - previousTop <= TRANSCRIPT_BOTTOM_THRESHOLD_PX;
    publish();
  };
  const readMovement = (nextExtent: number, top: number) => {
    // A hidden pane can reopen with a clamped offset and a different virtual range.
    // Keep the prior intent until the first visible layout, even if scroll arrives first.
    if (previousHeight === 0) return;
    // A native fling can deliver a scroll after activation, before our first
    // write. New reader input still cancels the jump synchronously.
    if (motion?.kind === "latest") return;
    // Let layout reconcile a clamp without treating it as reader movement.
    if (nextExtent !== previousExtent && top === Math.min(previousTop, nextExtent)) return;
    if (motion && top !== previousTop) cancelMotion();
    // previousTop is the browser's readback, including scroll offset rounding.
    if (animation && top >= previousTop) {
      // The compositor can advance the transcript before delivering the wheel event.
      if (top > previousTop) animation.top = top;
      return;
    }
    const movedUp = !!animation;
    if (animation) cancelFollow();
    if (following && (movedUp || previousExtent - top > TRANSCRIPT_BOTTOM_THRESHOLD_PX)) {
      following = false;
      returning = false;
    } else if (
      top > previousTop &&
      (returning || (!needsReturnInput && nextExtent === previousExtent)) &&
      // A stream update may move the edge after the user reached it but before scroll.
      Math.min(previousExtent, nextExtent) - top <= TRANSCRIPT_BOTTOM_THRESHOLD_PX
    ) {
      resume();
    }
  };
  const position = () => {
    if (!viewport.clientHeight) return;
    const nextExtent = extent();
    const top = viewport.scrollTop;
    readMovement(nextExtent, top);
    // A scroll can arrive ahead of resize; keep the old extent for that callback.
    previousTop = top;
    atBottom = nextExtent - top <= TRANSCRIPT_BOTTOM_THRESHOLD_PX;
    publish();
  };
  const layout = (time?: number, rejoining = false) => {
    if (!viewport.clientHeight) {
      cancelMotion();
      cancelFollow();
      previousHeight = 0;
      return;
    }
    const nextExtent = extent();
    const top = viewport.scrollTop;
    if (!rejoining) readMovement(nextExtent, top);
    if (!motion && follow && following) {
      const gap = nextExtent - top;
      const ease =
        !reducedMotion?.matches &&
        previousHeight === viewport.clientHeight &&
        previousWidth === viewport.clientWidth &&
        previousExtent > 0 &&
        nextExtent >= previousExtent &&
        (rejoining || animation || nextExtent > previousExtent) &&
        gap > 1 &&
        gap < viewport.clientHeight / 2;
      if (!ease) {
        cancelFollow();
        if (gap) viewport.scrollTop = nextExtent;
      } else if (!animation) {
        animation = { top, time: performance.now(), frame: requestAnimationFrame(layout) };
      } else if (time !== undefined) {
        // Integrate in fractional pixels so rounded scrollTop cannot stall at high refresh rates.
        const remaining =
          (nextExtent - animation.top) *
          Math.exp(-Math.max(0, time - animation.time) / FOLLOW_TIME_CONSTANT_MS);
        if (remaining <= 1) {
          animation = undefined;
          viewport.scrollTop = nextExtent;
        } else {
          animation.time = time;
          animation.top = nextExtent - remaining;
          viewport.scrollTop = animation.top;
          animation.frame = requestAnimationFrame(layout);
        }
      }
    }
    updatePosition(nextExtent);
  };
  const scrollToBottom = () => {
    releaseWheel();
    cancelMotion();
    cancelFollow();
    if (!viewport.clientHeight) return false;
    const nextExtent = extent();
    resume();
    if (viewport.scrollTop !== nextExtent) viewport.scrollTop = nextExtent;
    updatePosition(nextExtent);
    return true;
  };
  const animate = (
    target: ScrollTarget,
    kind: MotionKind,
    signal?: AbortSignal,
  ): Promise<boolean> => {
    if (signal?.aborted) return Promise.resolve(false);
    releaseNativeReading();
    stop();
    return new Promise((resolve) => {
      const previousOverflowAnchor = viewport.style.overflowAnchor;
      const abort = () => request.finish(false);
      const request = {
        frame: 0,
        kind,
        finish(completed: boolean) {
          if (motion !== request) return;
          cancelAnimationFrame(request.frame);
          signal?.removeEventListener("abort", abort);
          motion = undefined;
          viewport.style.overflowAnchor = previousOverflowAnchor;
          viewport.removeAttribute("data-transcript-motion");
          if (completed && kind !== "target") resume();
          updatePosition(extent());
          resolve(completed);
        },
      };
      const destination = () => {
        const offset = target();
        return offset === undefined ? undefined : Math.max(0, Math.min(offset, extent()));
      };
      let previousTime: number | undefined;
      let elapsed = 0;
      let startTop = viewport.scrollTop;
      const tick = (time: number) => {
        if (motion !== request) return;
        const end = destination();
        if (!viewport.clientHeight || end === undefined) {
          request.finish(false);
          return;
        }
        if (previousTime === undefined) startTop = transcriptJumpStart(viewport, end);
        // A send can commit between widely spaced frames. Keep part of the
        // approach for subsequent paints instead of spending it in one write.
        else elapsed += Math.min(MAX_JUMP_FRAME_MS, Math.max(0, time - previousTime));
        previousTime = time;
        const progress = reducedMotion?.matches ? 1 : Math.min(1, elapsed / JUMP_DURATION_MS);
        const remaining = (1 - progress) ** 3;
        viewport.scrollTop = end + (startTop - end) * remaining;
        if (progress === 1 || Math.abs(end - viewport.scrollTop) <= 1) {
          if (viewport.scrollTop !== end) viewport.scrollTop = end;
          request.finish(true);
        } else {
          updatePosition(extent());
          request.frame = requestAnimationFrame(tick);
        }
      };
      motion = request;
      viewport.style.overflowAnchor = "none";
      viewport.setAttribute("data-transcript-motion", "");
      signal?.addEventListener("abort", abort, { once: true });
      request.frame = requestAnimationFrame(tick);
      publish();
    });
  };
  const returnToLatest = () => {
    const result = animate(extent, "latest");
    if (lastDelta < 0 && performance.now() - lastWheelAt <= WHEEL_TAIL_GAP_MS) {
      lastWheelAt = performance.now();
      viewport.addEventListener("wheel", wheelTail, { capture: true, passive: false });
      wheelTimer = setTimeout(releaseWheel, MAX_WHEEL_TAIL_MS);
    }
    return result;
  };
  const readInput = (direction: number, pixelWheel = false) => {
    releaseWheel();
    lastDelta = 0;
    cancelMotion();
    if (direction < 0) {
      // Yield immediately, then distinguish a small trackpad nudge from an
      // escape using the edge before streaming moved it.
      const edge = nudge?.edge ?? previousExtent;
      const distance = (nudge?.distance ?? 0) - direction;
      const nearEdge = nudge || (following && atBottom);
      viewport.setAttribute("data-transcript-reading-backward", "");
      stop();
      if (follow && pixelWheel && nearEdge && distance < TRANSCRIPT_BOTTOM_THRESHOLD_PX) {
        const timer = setTimeout(() => {
          clearNudge();
          if (edge - viewport.scrollTop > TRANSCRIPT_BOTTOM_THRESHOLD_PX) return;
          resume();
          layout(undefined, true);
        }, WHEEL_TAIL_GAP_MS);
        nudge = { edge, distance, timer };
      }
      return;
    }
    releaseNativeReading();
    // A downward gesture agrees with the pending approach, even when the
    // newest chunk has temporarily pushed the edge beyond the threshold.
    if (animation) return;
    if (nudge && nudge.edge - viewport.scrollTop <= TRANSCRIPT_BOTTOM_THRESHOLD_PX) {
      resume();
      layout(undefined, true);
      return;
    }
    clearNudge();
    returning = true;
    // Downward input at a clamped end may produce no scroll event.
    if (isTranscriptAtBottom(viewport)) {
      resume();
    } else following = false;
    publish();
  };
  const input = (event: Event, direction: number) => {
    if (
      direction &&
      !event.defaultPrevented &&
      scrollsTranscript(viewport, event.target, direction)
    ) {
      const pixelWheel =
        event instanceof WheelEvent && event.deltaMode === WheelEvent.DOM_DELTA_PIXEL;
      readInput(direction, pixelWheel);
      if (pixelWheel) {
        lastWheelAt = performance.now();
        lastDelta = direction;
      }
    }
  };
  const scrollbarDrag = (event: Event) => {
    const direction = (event as CustomEvent<TranscriptScrollbarDragDetail>).detail?.direction;
    if (direction === "up") readInput(-1);
    if (direction === "down") readInput(1);
  };
  const wheel = (event: WheelEvent) => {
    if (!event.ctrlKey && Math.abs(event.deltaY) >= Math.abs(event.deltaX))
      input(event, event.deltaY);
  };
  const pointerDown = () => {
    releaseWheel();
    lastDelta = 0;
    cancelMotion();
  };
  const touchStart = (event: TouchEvent) => {
    pointerDown();
    touchMoved = false;
    touchY = event.touches.length === 1 ? event.touches[0]?.clientY : undefined;
  };
  const touchMove = (event: TouchEvent) => {
    const next = event.touches.length === 1 ? event.touches[0]?.clientY : undefined;
    if (touchY !== undefined && next !== undefined) {
      const delta = touchY - next;
      if (!touchMoved && Math.abs(delta) < TOUCH_SLOP) return;
      touchMoved = true;
      input(event, delta);
    }
    touchY = next;
  };
  const keyDown = (event: KeyboardEvent) => input(event, scrollKeyDirection(event));
  const observer = new ResizeObserver(() => layout());
  observer.observe(content);
  observer.observe(viewport);
  // Equal-height replacements do not produce a resize.
  const mutations = new MutationObserver(() => layout());
  mutations.observe(content, { childList: true, subtree: true, characterData: true });
  viewport.addEventListener("scroll", position, { passive: true });
  viewport.addEventListener("pointerdown", pointerDown, { passive: true });
  viewport.addEventListener(TRANSCRIPT_SCROLLBAR_DRAG_EVENT, scrollbarDrag);
  viewport.addEventListener("wheel", wheel, { passive: true });
  viewport.addEventListener("touchstart", touchStart, { passive: true });
  viewport.addEventListener("touchmove", touchMove, { passive: true });
  viewport.addEventListener("keydown", keyDown);
  publish();
  const dispose = () => {
    clearNudge();
    releaseWheel();
    controllers.delete(viewport);
    viewport.dispatchEvent(new Event(transcriptScrollDisposeEvent));
    cancelMotion();
    cancelFollow();
    releaseNativeReading();
    mutations.disconnect();
    observer.disconnect();
    viewport.removeEventListener("scroll", position);
    viewport.removeEventListener("pointerdown", pointerDown);
    viewport.removeEventListener(TRANSCRIPT_SCROLLBAR_DRAG_EVENT, scrollbarDrag);
    viewport.removeEventListener("wheel", wheel);
    viewport.removeEventListener("touchstart", touchStart);
    viewport.removeEventListener("touchmove", touchMove);
    viewport.removeEventListener("keydown", keyDown);
  };
  const controller = {
    dispose,
    scrollToBottom,
    jumpToLatest: returnToLatest,
    animate,
    following: () => following,
    stop: () => {
      releaseNativeReading();
      stop();
    },
  };
  controllers.set(viewport, controller);
  return controller;
}
