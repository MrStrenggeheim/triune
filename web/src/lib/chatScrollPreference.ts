// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useSyncExternalStore } from "react";
import { toast } from "./notifications";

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
/** Overlay thumb input shared by the follow controller and history loader. */
export const TRANSCRIPT_SCROLLBAR_DRAG_EVENT = "transcript-scrollbar-drag";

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

function scrollsTranscript(viewport: HTMLElement, target: EventTarget | null, direction: number) {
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
  let previousExtent = extent();
  let previousTop = viewport.scrollTop;
  let atBottom = isTranscriptAtBottom(viewport);
  let following = atBottom;
  let needsReturnInput = false;
  let returning = false;
  let touchY: number | undefined;
  let publishedAtBottom: boolean | undefined;
  let publishedFollowing: boolean | undefined;
  const publish = () => {
    if (publishedAtBottom === atBottom && publishedFollowing === following) return;
    publishedAtBottom = atBottom;
    publishedFollowing = following;
    onPosition?.(atBottom, following);
  };
  const releaseNativeReading = () => {
    viewport.removeAttribute("data-transcript-reading-backward");
    viewport.removeAttribute("data-native-reader-anchoring");
  };
  const stop = () => {
    // A resize correction can move scrollTop toward the end during an upward gesture.
    needsReturnInput = true;
    returning = false;
    following = false;
    publish();
  };
  const resume = () => {
    releaseNativeReading();
    needsReturnInput = false;
    returning = false;
    following = true;
  };
  const updatePosition = (nextExtent: number) => {
    previousExtent = nextExtent;
    previousTop = viewport.scrollTop;
    atBottom = nextExtent - previousTop <= TRANSCRIPT_BOTTOM_THRESHOLD_PX;
    publish();
  };
  const readMovement = (nextExtent: number, top: number) => {
    // Let layout reconcile a clamp without treating it as reader movement.
    if (nextExtent !== previousExtent && top === Math.min(previousTop, nextExtent)) return;
    if (following && previousExtent - top > TRANSCRIPT_BOTTOM_THRESHOLD_PX) {
      following = false;
      returning = false;
    } else if (
      top > previousTop &&
      (returning || (!needsReturnInput && nextExtent === previousExtent)) &&
      nextExtent - top <= TRANSCRIPT_BOTTOM_THRESHOLD_PX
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
  const layout = () => {
    if (!viewport.clientHeight) return;
    const nextExtent = extent();
    const top = viewport.scrollTop;
    readMovement(nextExtent, top);
    if (follow && following && top !== nextExtent) viewport.scrollTop = nextExtent;
    updatePosition(nextExtent);
  };
  const scrollToBottom = () => {
    if (!viewport.clientHeight) return false;
    const nextExtent = extent();
    resume();
    if (viewport.scrollTop !== nextExtent) viewport.scrollTop = nextExtent;
    updatePosition(nextExtent);
    return true;
  };
  const readInput = (direction: number) => {
    if (direction < 0) {
      viewport.setAttribute("data-transcript-reading-backward", "");
      stop();
      return;
    }
    releaseNativeReading();
    returning = true;
    // Downward input at a clamped end may produce no scroll event.
    if (isTranscriptAtBottom(viewport)) {
      resume();
      publish();
    }
  };
  const input = (event: Event, direction: number) => {
    if (
      direction &&
      !event.defaultPrevented &&
      scrollsTranscript(viewport, event.target, direction)
    )
      readInput(direction);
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
  const touchStart = (event: TouchEvent) => {
    touchY = event.touches.length === 1 ? event.touches[0]?.clientY : undefined;
  };
  const touchMove = (event: TouchEvent) => {
    const start = touchY;
    touchStart(event);
    if (start !== undefined && touchY !== undefined) input(event, start - touchY);
  };
  const keyDown = (event: KeyboardEvent) => {
    if (
      event.target instanceof Element &&
      (event.target.closest("input, textarea, select, [contenteditable=true]") ||
        (event.key === " " && event.target.closest("button, [role=button]")))
    )
      return;
    if (["ArrowUp", "PageUp", "Home"].includes(event.key) || (event.key === " " && event.shiftKey))
      input(event, -1);
    else if (["ArrowDown", "PageDown", "End", " "].includes(event.key)) input(event, 1);
  };
  const observer = new ResizeObserver(layout);
  observer.observe(content);
  observer.observe(viewport);
  // Equal-height replacements do not produce a resize.
  const mutations = new MutationObserver(layout);
  mutations.observe(content, { childList: true, subtree: true, characterData: true });
  viewport.addEventListener("scroll", position, { passive: true });
  viewport.addEventListener(TRANSCRIPT_SCROLLBAR_DRAG_EVENT, scrollbarDrag);
  viewport.addEventListener("wheel", wheel, { passive: true });
  viewport.addEventListener("touchstart", touchStart, { passive: true });
  viewport.addEventListener("touchmove", touchMove, { passive: true });
  viewport.addEventListener("keydown", keyDown);
  publish();
  const dispose = () => {
    releaseNativeReading();
    mutations.disconnect();
    observer.disconnect();
    viewport.removeEventListener("scroll", position);
    viewport.removeEventListener(TRANSCRIPT_SCROLLBAR_DRAG_EVENT, scrollbarDrag);
    viewport.removeEventListener("wheel", wheel);
    viewport.removeEventListener("touchstart", touchStart);
    viewport.removeEventListener("touchmove", touchMove);
    viewport.removeEventListener("keydown", keyDown);
  };
  return {
    dispose,
    scrollToBottom,
    stop: () => {
      releaseNativeReading();
      stop();
    },
  };
}
