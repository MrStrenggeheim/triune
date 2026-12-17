// Modified for Triune; inherited notices remain applicable.
import {
  useConversationChatStore,
  useConversationChatRoot,
  useConversationChatVisible,
} from "@/workbench/ScopedChatStore";
// Apply message deep links: after the session loads, page in
// older history if needed, then scroll + flash the target message.
// Reuses the same scroll/flash path as the activity rail.

import { useEffect, useRef } from "react";
import { useSearchParams, useParams } from "@/lib/routing";
import { MESSAGE_QUERY_PARAM, findMessageElement } from "@/lib/messageDeepLink";
import { scrollToMessage } from "@/hooks/useUserMessageNav";
import { useTerminalFirst } from "@/shell/TerminalFirstContext";
import { revealConversationHistoryItem } from "@/store/chatStore";
import { claimTranscriptScrollOwner } from "@/hooks/useTranscriptDisclosureAnchor";
import { releaseConversationScrollLock } from "@/components/ai-elements/conversation";

const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);
const SCROLL_INPUTS = ["wheel", "touchstart", "pointerdown"] as const;
const ALIGNMENT_BUDGET_MS = 1200;
const ALIGNMENT_SETTLE_MS = 120;

function alignMessageLink(
  root: ParentNode,
  messageId: string,
  target: Element,
  flash: (id: string) => void,
  signal: AbortSignal,
) {
  let pane = target.parentElement;
  while (pane && !["auto", "scroll", "overlay"].includes(getComputedStyle(pane).overflowY))
    pane = pane.parentElement;
  if (!pane) {
    scrollToMessage(
      target.getAttribute("data-message-id") ?? messageId,
      () => flash(messageId),
      undefined,
      root,
    );
    return;
  }
  const scroller = pane;
  const release = claimTranscriptScrollOwner(scroller);
  releaseConversationScrollLock(scroller);
  let frame = 0;
  let settledSince: number | undefined;
  const deadline = performance.now() + ALIGNMENT_BUDGET_MS;
  const finish = () => {
    cancelAnimationFrame(frame);
    release();
    signal.removeEventListener("abort", finish);
    for (const type of SCROLL_INPUTS) scroller.removeEventListener(type, finish);
    scroller.ownerDocument.removeEventListener("keydown", onKey);
  };
  const onKey = (event: KeyboardEvent) => {
    if (
      SCROLL_KEYS.has(event.key) &&
      event.target instanceof Node &&
      scroller.contains(event.target) &&
      !(
        event.target instanceof Element &&
        event.target.closest("input, textarea, [contenteditable=true]")
      )
    )
      finish();
  };
  const align = () => {
    const now = performance.now();
    const node = findMessageElement(messageId, root);
    let visible = false;
    let adjusted = false;
    if (node) {
      const bounds = node.getBoundingClientRect();
      const viewport = scroller.getBoundingClientRect();
      visible = bounds.top < viewport.bottom && bounds.bottom > viewport.top;
      const previous = scroller.scrollTop;
      const delta = bounds.top - viewport.top - Math.max(0, viewport.height - bounds.height) / 2;
      if (Math.abs(delta) > 1) {
        // A one-shot smooth scroll can finish at stale virtual-row offsets.
        // Keep ownership through measurement and correct against the live target.
        scroller.scrollTop += delta;
        adjusted = Math.abs(scroller.scrollTop - previous) > 1;
      }
    }
    settledSince = visible && !adjusted ? (settledSince ?? now) : undefined;
    if (
      now >= deadline ||
      (settledSince !== undefined && now - settledSince >= ALIGNMENT_SETTLE_MS)
    ) {
      finish();
      if (visible) flash(messageId);
      return;
    }
    frame = requestAnimationFrame(align);
  };
  signal.addEventListener("abort", finish, { once: true });
  for (const type of SCROLL_INPUTS) scroller.addEventListener(type, finish, { passive: true });
  scroller.ownerDocument.addEventListener("keydown", onKey);
  align();
}

export function useMessageDeepLinkTarget(conversationId: string | null) {
  const root = useConversationChatRoot();
  const route = useParams<"conversationId" | "messageId">();
  const [searchParams, setSearchParams] = useSearchParams();
  const messageId =
    !root || route.conversationId === conversationId
      ? (route.messageId ?? searchParams.get(MESSAGE_QUERY_PARAM))
      : null;
  return { messageId, routeMessageId: route.messageId, searchParams, setSearchParams };
}

/** Select Chat from the surface that stays mounted while Terminal is visible. */
export function useMessageDeepLinkChatView(conversationId: string | null): void {
  const useChatStore = useConversationChatStore();
  const { messageId } = useMessageDeepLinkTarget(conversationId);
  const terminalFirst = useTerminalFirst();
  const showTerminal = terminalFirst?.isTerminalFirst && terminalFirst.view === "terminal";
  const setView = terminalFirst?.setView;
  const loadingConversation = useChatStore((s) => s.loadingConversation);
  const appliedKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!conversationId || !messageId) {
      appliedKeyRef.current = null;
      return;
    }
    if (loadingConversation) return;
    const key = `${conversationId}:${messageId}`;
    if (appliedKeyRef.current === key) return;
    appliedKeyRef.current = key;
    if (showTerminal) setView?.("chat");
  }, [conversationId, messageId, loadingConversation, showTerminal, setView]);
}

interface MessageDeepLinkOptions {
  /** Mount a loaded message that is outside the virtualized window. */
  ensureMessageVisible?: (messageId: string) => boolean;
  ready?: boolean;
  readerViewId?: string;
  historyBlocks?: readonly unknown[];
  rangeNonce?: number;
  /** Explicit search consumes the old URL navigation until the URL changes. */
  superseded?: boolean;
}

/** Resolve a message after its transcript and virtualizer are ready. */
export function useMessageDeepLink(
  conversationId: string | null,
  {
    ensureMessageVisible,
    ready = true,
    readerViewId,
    historyBlocks,
    rangeNonce = 0,
    superseded = false,
  }: MessageDeepLinkOptions = {},
): void {
  const useChatStore = useConversationChatStore();
  const root = useConversationChatRoot();
  const visible = useConversationChatVisible();
  const { messageId } = useMessageDeepLinkTarget(conversationId);
  const terminalFirst = useTerminalFirst();
  const showTerminal = terminalFirst?.isTerminalFirst && terminalFirst.view === "terminal";
  const loadingConversation = useChatStore((s) => s.loadingConversation);
  const hasMoreHistory = useChatStore((s) => s.hasMoreHistory);
  const loadingMoreHistory = useChatStore((s) => s.loadingMoreHistory);
  const historyGeneration = useChatStore((s) => s.historyGeneration);
  const flashUserMessage = useChatStore((s) => s.flashUserMessage);
  const appliedKeyRef = useRef<string | null>(null);
  const attempt = useRef<{
    controller: AbortController;
    requested: boolean;
    virtual: boolean;
  } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    attempt.current = { controller, requested: false, virtual: false };
    return () => controller.abort();
  }, [conversationId, messageId, superseded, visible, readerViewId]);

  useEffect(() => {
    if (!conversationId || !messageId) {
      appliedKeyRef.current = null;
      return;
    }
    const key = `${conversationId}:${messageId}`;
    if (superseded) {
      appliedKeyRef.current = key;
      return;
    }
    if (appliedKeyRef.current === key) return;
    if (!ready || !visible || showTerminal || loadingConversation || loadingMoreHistory) return;

    const active = attempt.current;
    if (!active || active.controller.signal.aborted) return;
    const surface = root?.current ?? document;
    const target = findMessageElement(messageId, surface);
    if (target) {
      appliedKeyRef.current = key;
      alignMessageLink(surface, messageId, target, flashUserMessage, active.controller.signal);
      return;
    }
    // Geometry publishes a new range after this scroll mounts the target.
    if (active.virtual) return;
    if (ensureMessageVisible?.(messageId)) {
      active.virtual = true;
      return;
    }
    if ((!hasMoreHistory && !readerViewId) || active.requested) return;
    active.requested = true;
    void revealConversationHistoryItem(
      conversationId,
      messageId,
      active.controller.signal,
      readerViewId,
    ).catch((error) => console.error("Could not load the linked transcript message", error));
  }, [
    conversationId,
    messageId,
    ready,
    visible,
    showTerminal,
    loadingConversation,
    loadingMoreHistory,
    hasMoreHistory,
    historyGeneration,
    flashUserMessage,
    ensureMessageVisible,
    rangeNonce,
    readerViewId,
    historyBlocks,
    superseded,
    root,
    useChatStore,
  ]);
}
