// Modified for Triune.
import { useConversationChatStore, useConversationChatRoot } from "@/workbench/ScopedChatStore";
// Cursor for stepping through past user messages.
//
// Anchor tracked by itemId (not index) so loadMoreHistory's prepend
// doesn't corrupt position. Stale anchor (e.g. tempId promoted to
// real itemId mid-nav) degrades to outside-end — next goPrev lands
// on the latest message.
//
// Call ONCE per parent and share the returned object; two callers
// would each hold their own anchor and diverge.

import { useCallback, useMemo, useState } from "react";
import { releaseConversationScrollLock } from "@/components/ai-elements/conversation";
import { claimTranscriptScrollOwner } from "@/hooks/useTranscriptDisclosureAnchor";
import {
  animateTranscriptScroll,
  hasTranscriptScrollController,
  watchTranscriptScrollInput,
} from "@/lib/chatScrollPreference";

export interface UserMessageNav {
  goPrev: () => void;
  goNext: () => void;
  canPrev: boolean;
  canNext: boolean;
}

// How long the scroll must stay quiet before we treat the smooth-scroll as
// finished and fire the flash.
const SCROLL_SETTLE_MS = 120;
// Absolute cap so a flash always happens even if scroll events never settle.
const SCROLL_SETTLE_MAX_MS = 1200;

const pendingFlashes = new WeakMap<ParentNode, () => void>();

// Nearest scrollable ancestor — the element scrollIntoView actually moves and
// whose `scroll` events tell us when motion stops. Falls back to window.
function getScrollParent(node: Element): Element | null {
  let el: HTMLElement | null = node.parentElement;
  while (el) {
    const { overflowY } = getComputedStyle(el);
    if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") {
      return el;
    }
    el = el.parentElement;
  }
  return null;
}

/**
 * Center a user or assistant message and flash it after scrolling settles.
 * `ensureVisible` mounts a virtualized row before the DOM lookup is retried.
 */
export function scrollToMessage(
  messageId: string,
  flash?: (id: string) => void,
  ensureVisible?: (id: string) => boolean,
  root: ParentNode = document,
  smooth = true,
): void {
  const find = () =>
    root.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`) ??
    root.querySelector(`[data-user-message-id="${CSS.escape(messageId)}"]`);
  const initial = find();
  const pane = initial
    ? getScrollParent(initial)
    : root.querySelector(".transcript-hide-native-scrollbar");
  if (pane instanceof HTMLElement && hasTranscriptScrollController(pane)) {
    const controller = new AbortController();
    let frame = 0;
    const release = claimTranscriptScrollOwner(pane, () => controller.abort());
    const unwatch = watchTranscriptScrollInput(pane, () => controller.abort());
    const releaseJump = () => {
      cancelAnimationFrame(frame);
      unwatch();
      release();
    };
    controller.signal.addEventListener("abort", releaseJump, { once: true });
    releaseConversationScrollLock(pane);
    const deadline = performance.now() + 400;
    const align = () => {
      if (controller.signal.aborted || !hasTranscriptScrollController(pane)) {
        releaseJump();
        return;
      }
      const target = () => {
        const node = find();
        if (!node) return undefined;
        const row = node.getBoundingClientRect();
        const viewport = pane.getBoundingClientRect();
        return (
          pane.scrollTop + row.top - viewport.top - Math.max(0, viewport.height - row.height) / 2
        );
      };
      if (!find()) {
        if (performance.now() < deadline) frame = requestAnimationFrame(align);
        else releaseJump();
        return;
      }
      if (!smooth) {
        const offset = target();
        if (offset !== undefined) pane.scrollTop = offset;
        releaseJump();
        flash?.(messageId);
        return;
      }
      void animateTranscriptScroll(pane, target, false, controller.signal)?.then((completed) => {
        releaseJump();
        if (completed) flash?.(messageId);
      });
    };
    if (initial || ensureVisible?.(messageId)) align();
    else releaseJump();
    return;
  }
  // The row may be windowed out of the DOM (virtualized transcript). Ask the
  // transcript to scroll it into the mounted range first; its node then mounts
  // on the next frame, so retry the DOM lookup + centering scroll there.
  const scrolledIntoWindow = ensureVisible?.(messageId) ?? false;
  const el =
    root.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`) ??
    root.querySelector(`[data-user-message-id="${CSS.escape(messageId)}"]`);
  if (!el) {
    if (scrolledIntoWindow) {
      // Row is being mounted by the virtualizer — center on it next frame.
      requestAnimationFrame(() => scrollToMessage(messageId, flash, undefined, root, smooth));
      return;
    }
    // Fail loud: id exists in the list but DOM anchor is missing.
    console.warn(`scrollToMessage: no element for messageId=${messageId}`);
    return;
  }

  // Supersede the previous jump's pending flash so rapid nav only flashes
  // the message we finally land on.
  pendingFlashes.get(root)?.();

  // Opening a tall transcript starts StickToBottom locked to the bottom.
  // Without releasing that lock, the next content-resize scrollToBottom
  // yanks the view back — deep-link / rail jumps look like a no-op on
  // multi-message sessions (single short transcripts stay in view anyway).
  releaseConversationScrollLock(root);

  const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  el.scrollIntoView({ block: "center", behavior: smooth && !reduce ? "smooth" : "instant" });

  // Nothing to defer when there's no flash to fire — the smooth-scroll runs
  // to completion on its own.
  if (!flash) return;

  // Defer the flash until the smooth-scroll settles. On a long jump the
  // highlight would otherwise burn out before the message is on screen.
  const scroller: EventTarget = getScrollParent(el) ?? window;
  let settleTimer = 0;
  let maxTimer = 0;
  let done = false;

  function cleanup(): void {
    window.clearTimeout(settleTimer);
    window.clearTimeout(maxTimer);
    scroller.removeEventListener("scroll", onScroll);
    if (pendingFlashes.get(root) === cleanup) pendingFlashes.delete(root);
  }

  function finish(): void {
    if (done) return;
    done = true;
    cleanup();
    flash?.(messageId);
  }

  function onScroll(): void {
    window.clearTimeout(settleTimer);
    settleTimer = window.setTimeout(finish, SCROLL_SETTLE_MS);
  }

  pendingFlashes.set(root, cleanup);
  scroller.addEventListener("scroll", onScroll, { passive: true });
  // First timer doubles as the "already in view, nothing scrolled" fast path;
  // each scroll event reschedules it while the smooth-scroll is in motion.
  settleTimer = window.setTimeout(finish, SCROLL_SETTLE_MS);
  maxTimer = window.setTimeout(finish, SCROLL_SETTLE_MAX_MS);
}

export function scrollToUserMessage(
  itemId: string,
  flash?: (id: string) => void,
  ensureVisible?: (id: string) => boolean,
  root: ParentNode = document,
): void {
  scrollToMessage(itemId, flash, ensureVisible, root);
}

export function useUserMessageNav(
  userMessageIds: readonly string[],
  // From the virtualized transcript: pulls a windowed-out target into the DOM
  // before the centering scroll. Omitted in tests / non-virtualized callers.
  ensureItemVisible?: (id: string) => boolean,
): UserMessageNav {
  const useChatStore = useConversationChatStore();
  const root = useConversationChatRoot();
  const flashUserMessage = useChatStore((s) => s.flashUserMessage);
  const [anchorId, setAnchorId] = useState<string | null>(null);

  const currentIndex = anchorId === null ? -1 : userMessageIds.indexOf(anchorId);
  // outside = never navigated, or anchor was removed from the list.
  const outside = anchorId === null || currentIndex === -1;

  const canPrev = userMessageIds.length > 0 && (outside || currentIndex > 0);
  const canNext = !outside && currentIndex < userMessageIds.length - 1;

  const goPrev = useCallback(() => {
    if (userMessageIds.length === 0) return;
    if (!outside && currentIndex === 0) return;
    const target = outside
      ? userMessageIds[userMessageIds.length - 1]
      : userMessageIds[currentIndex - 1];
    setAnchorId(target);
    scrollToUserMessage(target, flashUserMessage, ensureItemVisible, root?.current ?? document);
  }, [userMessageIds, currentIndex, outside, flashUserMessage, ensureItemVisible, root]);

  const goNext = useCallback(() => {
    if (outside) return;
    if (currentIndex >= userMessageIds.length - 1) return;
    const target = userMessageIds[currentIndex + 1];
    setAnchorId(target);
    scrollToUserMessage(target, flashUserMessage, ensureItemVisible, root?.current ?? document);
  }, [userMessageIds, currentIndex, outside, flashUserMessage, ensureItemVisible, root]);

  // Stable identity so consumers can put the return value in an
  // effect dep array without re-registering on every render.
  return useMemo(() => ({ goPrev, goNext, canPrev, canNext }), [goPrev, goNext, canPrev, canNext]);
}
