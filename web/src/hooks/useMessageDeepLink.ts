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
import { searchSourceForItem, type SearchSource } from "@/lib/chatSearchHighlights";
import { containsQuote, quoteRange } from "@/lib/quoteSource";
import { finishQuote, type QuoteTarget } from "./useQuoteNavigation";
import { scrollToMessage } from "@/hooks/useUserMessageNav";
import { useTerminalFirst } from "@/shell/TerminalFirstContext";
import { revealConversationHistoryItem } from "@/store/chatStore";
import { claimTranscriptScrollOwner } from "@/hooks/useTranscriptDisclosureAnchor";
import { releaseConversationScrollLock } from "@/components/ai-elements/conversation";
import { animateTranscriptScroll, watchTranscriptScrollInput } from "@/lib/chatScrollPreference";

const ALIGNMENT_BUDGET_MS = 1200;
const ALIGNMENT_SETTLE_MS = 120;
const APPROACH_MEASURE_MS = 64;

function alignMessageLink(
  root: ParentNode,
  messageId: string,
  target: Element | null,
  flash: (id: string) => void,
  signal: AbortSignal,
  smooth: boolean,
  quote?: QuoteTarget | null,
  sectionId?: string,
  virtual?: {
    scroller: HTMLElement;
    mount: (id: string, approach?: boolean) => boolean;
  },
) {
  let pane = virtual?.scroller ?? target?.parentElement;
  while (pane && !["auto", "scroll", "overlay"].includes(getComputedStyle(pane).overflowY))
    pane = pane.parentElement;
  if (!pane) {
    if (!target) return;
    scrollToMessage(
      target.getAttribute("data-message-id") ?? messageId,
      () => {
        if (signal.aborted) return;
        if (quote) finishQuote(quote, quoteRange(target, quote.text, sectionId));
        else flash(messageId);
      },
      undefined,
      root,
      smooth,
    );
    return;
  }
  const scroller = pane;
  const motion = new AbortController();
  const release = claimTranscriptScrollOwner(scroller, () => finish());
  releaseConversationScrollLock(scroller);
  let frame = 0;
  let settledSince: number | undefined;
  let range: Range | null = null;
  let canAnimate = smooth;
  let measured: { offset: number; since: number } | undefined;
  let nextMountAt = performance.now() + APPROACH_MEASURE_MS;
  const deadline = performance.now() + ALIGNMENT_BUDGET_MS;
  const finish = () => {
    motion.abort();
    cancelAnimationFrame(frame);
    release();
    signal.removeEventListener("abort", finish);
    unwatch();
  };
  const cancel = () => {
    finish();
    if (quote) finishQuote(quote);
  };
  const align = () => {
    if (motion.signal.aborted) return;
    const now = performance.now();
    const node = findMessageElement(messageId, root);
    let visible = false;
    let adjusted = false;
    if (!node) {
      range = null;
      measured = undefined;
      if (virtual && now < deadline && now >= nextMountAt) {
        nextMountAt = now + APPROACH_MEASURE_MS;
        virtual.mount(messageId, canAnimate);
      }
    }
    if (node && quote && (!range || range.collapsed || !node.contains(range.startContainer)))
      range = quoteRange(node, quote.text, sectionId);
    if (node && (!quote || range || (!quote.viewId && now >= deadline))) {
      const bounds = (range ?? node).getBoundingClientRect();
      const viewport = scroller.getBoundingClientRect();
      visible = bounds.top < viewport.bottom && bounds.bottom > viewport.top;
      const previous = scroller.scrollTop;
      const delta = bounds.top - viewport.top - Math.max(0, viewport.height - bounds.height) / 2;
      if (Math.abs(delta) > 1) {
        const offset = previous + delta;
        if (canAnimate && now < deadline) {
          if (!measured || Math.abs(measured.offset - offset) > 1)
            measured = { offset, since: now };
          if (now - measured.since < APPROACH_MEASURE_MS) {
            frame = requestAnimationFrame(align);
            return;
          }
        }
        let lostTarget = false;
        const animate =
          canAnimate &&
          now < deadline &&
          animateTranscriptScroll(
            scroller,
            () => {
              lostTarget = !findMessageElement(messageId, root);
              return lostTarget ? undefined : offset;
            },
            false,
            motion.signal,
          );
        canAnimate = false;
        if (animate) {
          void animate.then((completed) => {
            if (motion.signal.aborted) return;
            if (!completed && !lostTarget) {
              finish();
              return;
            }
            if (lostTarget) {
              canAnimate = true;
              measured = undefined;
            }
            frame = requestAnimationFrame(align);
          });
          return;
        }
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
      if (quote) finishQuote(quote, visible ? range : null);
      else if (visible) flash(messageId);
      return;
    }
    frame = requestAnimationFrame(align);
  };
  const unwatch = watchTranscriptScrollInput(scroller, cancel);
  signal.addEventListener("abort", finish, { once: true });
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
  quote?: QuoteTarget | null;
  sources?: readonly SearchSource[];
  reveal?: (itemId: string) => void;
  container?: Element | null;
  /** Mount a loaded message that is outside the virtualized window. */
  ensureMessageVisible?: (messageId: string, approach?: boolean) => boolean;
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
    quote,
    sources = [],
    reveal,
    container,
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
  const { messageId: routeId } = useMessageDeepLinkTarget(conversationId);
  const messageId = quote?.itemId ?? routeId;
  const terminalFirst = useTerminalFirst();
  const showTerminal = terminalFirst?.isTerminalFirst && terminalFirst.view === "terminal";
  const loadingConversation = useChatStore((s) => s.loadingConversation);
  const hasMoreHistory = useChatStore((s) => s.hasMoreHistory);
  const loadingMoreHistory = useChatStore((s) => s.loadingMoreHistory);
  const historyGeneration = useChatStore((s) => s.historyGeneration);
  const flashUserMessage = useChatStore((s) => s.flashUserMessage);
  const appliedKeyRef = useRef<string | null>(null);
  const openedConversation = useRef<string | null>(null);
  const attempt = useRef<{
    controller: AbortController;
    requested: boolean;
    virtual: boolean;
    smooth: boolean;
    ownsPreparation?: boolean;
    releasePreparation?: () => void;
    revealed?: boolean;
    aligning?: boolean;
  } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    attempt.current = {
      controller,
      requested: false,
      virtual: false,
      smooth: visible && openedConversation.current === conversationId,
    };
    return () => controller.abort();
  }, [conversationId, messageId, superseded, visible, readerViewId, quote]);

  useEffect(() => {
    if (ready && visible && !loadingConversation) openedConversation.current = conversationId;
    else if (!visible || openedConversation.current !== conversationId)
      openedConversation.current = null;
  }, [conversationId, loadingConversation, ready, visible]);

  useEffect(() => {
    if (!conversationId || !messageId) {
      appliedKeyRef.current = null;
      return;
    }
    const key = routeId ? `${conversationId}:${routeId}` : null;
    // A quote consumes any pending URL jump. Removing its transient mark must not replay it.
    if (superseded || quote) {
      appliedKeyRef.current = key;
      if (superseded) return;
    }
    if (!quote && appliedKeyRef.current === key) return;
    if (!ready || !visible || showTerminal || loadingConversation || loadingMoreHistory) return;

    const active = attempt.current;
    if (!active || active.aligning || active.controller.signal.aborted) return;
    const surface = (quote ? container : null) ?? root?.current ?? document;
    const source =
      quote &&
      (searchSourceForItem(sources, messageId) ??
        sources.find((item) => item.rowId === messageId && containsQuote(item.text, quote.text)));
    const rowId = source?.rowId ?? messageId;
    const target = findMessageElement(rowId, surface);
    if (
      quote &&
      source &&
      !active.revealed &&
      (!target ||
        target.querySelector('[aria-expanded="false"]') ||
        !quoteRange(target, quote.text, source.itemId))
    ) {
      active.revealed = true;
      reveal?.(source.itemId);
    }
    const pane = (container ?? root?.current)?.querySelector(".transcript-hide-native-scrollbar");
    const virtual =
      pane instanceof HTMLElement && ensureMessageVisible
        ? { scroller: pane, mount: ensureMessageVisible }
        : undefined;
    const startAlignment = (node: Element | null) => {
      active.releasePreparation?.();
      appliedKeyRef.current = key;
      active.aligning = true;
      alignMessageLink(
        surface,
        rowId,
        node,
        flashUserMessage,
        active.controller.signal,
        active.smooth,
        quote,
        source?.itemId,
        virtual,
      );
    };
    if (target) {
      startAlignment(target);
      return;
    }
    // Geometry publishes a new range after this scroll mounts the target.
    if (!active.ownsPreparation && pane instanceof HTMLElement) {
      active.ownsPreparation = true;
      const cancel = () => active.controller.abort();
      const release = claimTranscriptScrollOwner(pane, cancel);
      const unwatch = watchTranscriptScrollInput(pane, cancel);
      releaseConversationScrollLock(pane);
      active.controller.signal.addEventListener(
        "abort",
        () => {
          release();
          unwatch();
        },
        { once: true },
      );
      // Hand over to the alignment owner without aborting the link itself.
      active.releasePreparation = () => {
        release();
        unwatch();
      };
    }
    if (active.virtual) return;
    if (ensureMessageVisible?.(rowId, active.smooth)) {
      active.virtual = true;
      if (virtual) startAlignment(null);
      return;
    }
    if ((!hasMoreHistory && !readerViewId) || active.requested) return;
    active.requested = true;
    void revealConversationHistoryItem(
      conversationId,
      messageId,
      active.controller.signal,
      readerViewId,
    )
      .then((loaded) => {
        if (!loaded && quote && !active.controller.signal.aborted) finishQuote(quote, null);
      })
      .catch((error) => {
        if (active.controller.signal.aborted) return;
        console.error("Could not load the linked transcript message", error);
        if (quote) finishQuote(quote, null);
      });
  }, [
    conversationId,
    messageId,
    routeId,
    quote,
    sources,
    reveal,
    container,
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
