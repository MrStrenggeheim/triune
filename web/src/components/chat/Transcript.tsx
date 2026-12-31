// Modified for Triune.
import {
  closeTranscriptHistoryWindow,
  pageTranscriptHistoryWindow,
  useTranscriptHistoryWindow,
} from "@/store/chatStore";
import {
  animateTranscriptScroll,
  canFollowTranscriptSend,
  focusTranscriptAfterEdgeActivation,
  isTranscriptAtBottom,
  jumpToLatest,
  transcriptJumpStart,
  useChatScrollPreference,
} from "@/lib/chatScrollPreference";
import { useStartupInputReceipts } from "./StartupInputReceipts";
import { useNativeTranscript } from "./useNativeTranscript";
import { useNativeChatPane } from "@/hooks/useNativeChatPane";
import { Button } from "@/components/ui/button";
import { useTranscriptConvergenceDisplay } from "@/hooks/useTranscriptConvergenceDisplay";
import { useResourceViewId } from "@/lib/panelFolder";
import {
  TranscriptReaderContext,
  checkpointTranscriptBlocks,
  readTranscriptReaderCheckpoint,
  rememberTranscriptReaderCheckpoint,
  restoreTranscriptReaderCheckpoint,
  transcriptReaderScope,
  type TranscriptViewSnapshot,
} from "@/lib/transcriptReaderCheckpoint";
import { subagentCardItemIds } from "@/lib/subagentActivity";
import { isTempConvId } from "@/lib/tempConversationId";
import { useChildSessions } from "@/hooks/useChildSessions";
import {
  parentTranscriptActivity,
  withoutAgentWaitCards,
  type SessionActivity,
} from "@/lib/parentTranscriptActivity";
import {
  cancelTranscriptScrollOwner,
  hasTranscriptScrollOwner,
  useTranscriptDisclosureAnchor,
} from "@/hooks/useTranscriptDisclosureAnchor";
import {
  useConversationChatStore,
  useConversationChatFocused,
  useConversationChatVisible,
} from "@/workbench/ScopedChatStore";
import {
  memo,
  useCallback,
  useEffect,
  useInsertionEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
} from "react";
import { flushSync } from "react-dom";
import { useVirtualizer, type Virtualizer } from "@tanstack/react-virtual";
import { useStickToBottomContext } from "use-stick-to-bottom";
import {
  TranscriptConversation,
  ConversationContent,
  ConversationEmptyState,
  ConversationScrollButton,
} from "@/components/ai-elements/conversation";
import { cn } from "@/lib/utils";
import { TERMINAL_ONLY_SIDE_CHAT_LABEL } from "@/lib/nativeCodingAgents";
import { hasCommandModifier } from "@/lib/hotkeys";
import { isSystemUserContent } from "@/lib/systemMessage";
import { isTerminalCommandInput, type AnyBlock } from "@/lib/blocks";
import type { ConversationBranch } from "@/lib/conversationBranches";
import { hasInheritedHistory, inheritedHistoryEnd } from "@/lib/inheritedHistory";
import { TooltipButton } from "@/components/ui/tooltip";
import { type Bubble, buildBubbles, liveCandidateAssistantIndex } from "@/lib/renderItems";
import { TranscriptScrollbar } from "@/pages/TranscriptScrollbar";
import { TurnRail, type Turn } from "@/pages/TurnRail";
import { StreamBudgetBanner } from "@/components/StreamBudgetBanner";
import { useNavigate } from "@/lib/routing";
import { useConversationNavigation } from "@/workbench/ConversationNavigation";
import { MESSAGE_QUERY_PARAM } from "@/lib/messageDeepLink";
import { useMessageDeepLink, useMessageDeepLinkTarget } from "@/hooks/useMessageDeepLink";
import { useOpenQuote, useQuoteTarget } from "@/hooks/useQuoteNavigation";
import { useUserMessageNav } from "@/hooks/useUserMessageNav";
import { useChatSearchHighlights } from "@/hooks/useChatSearchHighlights";
import { ChatSearchRevealContext, chatSearchSources } from "@/lib/chatSearchHighlights";
import { useContextSearch } from "@/shell/ContextSearchContext";
import {
  RunnerStartingIndicator,
  McpStartupIndicator,
  SandboxActionBanner,
} from "@/pages/ChatIndicators";
import { CHAT_COLUMN_WIDTH } from "@/pages/chatLayout";
import {
  type ConversationScroller,
  BubbleView,
  ConversationScrollRefBridge,
  HistoryAutoLoader,
  measuredTranscriptRows,
  needsTranscriptFill,
  HistoryLoadingIndicator,
  JumpToTopButton,
  WorkingIndicator,
  AwaitingAgentMessages,
  partitionAwaitingAgentBubbles,
  bubbleKey,
  useTranscriptBubbles,
  useConfirmedCaptureBubbles,
  collectPendingElicitations,
  extractUserText,
  isSystemBubble,
  shouldShowWorkingIndicator,
  stripPendingElicitations,
} from "@/components/chat/chatBubbleParts";
import {
  SCROLL_RESTORE_BUDGET_MS,
  measureRetainedElement,
  observeRetainedElementRect,
  remeasureRetainedElements,
} from "@/shell/useScrollRestore";

export type { TranscriptViewSnapshot } from "@/lib/transcriptReaderCheckpoint";

export interface TranscriptProps {
  recoveryDisabled?: boolean;
  branch?: ConversationBranch | null;
  /** Opt in only for quote-created subchats; explicit forks retain their normal view. */
  hideInheritedHistory?: boolean;
  /** Ref callback for the conversation wrapper element (SelectionPopup scope +
   *  JumpToTopButton hover ancestor). Owned by the parent, forwarded here. */
  setConversationEl: (el: HTMLDivElement | null) => void;
  /** Wrapper element the JumpToTopButton attaches its hover listeners to. */
  containerEl: HTMLElement | null;
  /** StickToBottom scroll container + lock controls, lifted by the bridge. */
  scroller: ConversationScroller | null;
  setScroller: (s: ConversationScroller | null) => void;
  hasMoreHistory: boolean;
  loadingMoreHistory: boolean;
  isMobileViewport: boolean;
  /** Display-only "Working…" gate (edge-driven, from the parent). */
  showsWorking: boolean;
  conversationActivity?: SessionActivity;
  terminalOnlySideChat?: boolean;
  agentsError: unknown;
  /** True while a managed-sandbox launch is in flight (cold-launch spinner). */
  sandboxLaunching: boolean;
  /** Compatibility resize hook; live transcripts reserve no trailing turn space. */
}

export function isNativeFindShortcut(
  event: Pick<
    globalThis.KeyboardEvent,
    "altKey" | "ctrlKey" | "defaultPrevented" | "key" | "metaKey"
  >,
): boolean {
  return (
    !event.defaultPrevented &&
    !event.altKey &&
    event.key.toLowerCase() === "f" &&
    (event.metaKey || event.ctrlKey)
  );
}

/**
 * The scrolling transcript column: the ONLY subtree that subscribes to the
 * streaming-hot store fields (`blocks`, `activeResponse`, `pendingUserMessages`,
 * `interruptedResponseIds`, `sessionStatus`) and rebuilds the bubble list. It's
 * wrapped in `memo` and receives only edge-driven / stable props, so a streaming
 * frame re-renders this subtree alone — the composer, header, status bar, and
 * dialogs bail out via React's normal prop-equality check.
 */
function TranscriptImpl({
  recoveryDisabled,
  branch,
  hideInheritedHistory = false,
  setConversationEl,
  containerEl,
  scroller,
  setScroller,
  hasMoreHistory,
  loadingMoreHistory,
  isMobileViewport,
  showsWorking,
  conversationActivity,
  terminalOnlySideChat = false,
  agentsError,
  sandboxLaunching,
}: TranscriptProps) {
  const useChatStore = useConversationChatStore();
  const focused = useConversationChatFocused();
  const blocks = useChatStore((s) => s.blocks);
  const pendingUserMessages = useChatStore((s) => s.pendingUserMessages);
  // Sample the old layout synchronously when the store appends the optimistic
  // user row. After React commits, the same offset can already be above the edge.
  const sentAtBottom = useRef(false);
  useLayoutEffect(() => {
    const el = scroller?.el;
    if (!el) return;
    return useChatStore.subscribe((next, previous) => {
      if (next.pendingUserMessages === previous.pendingUserMessages) return;
      const last = next.pendingUserMessages.at(-1);
      if (
        last?.createdAtS !== undefined &&
        next.conversationId === previous.conversationId &&
        !previous.pendingUserMessages.some((message) => message.tempId === last.tempId)
      ) {
        sentAtBottom.current = canFollowTranscriptSend(el) && !hasTranscriptScrollOwner(el);
      }
    });
  }, [scroller, useChatStore]);
  useLayoutEffect(() => {
    if (!sentAtBottom.current || !scroller?.el) return;
    sentAtBottom.current = false;
    const el = scroller.el;
    // Measure after the optimistic row and composer have both resized.
    if (!el.hasAttribute("data-transcript-reading-backward") && !hasTranscriptScrollOwner(el))
      void animateTranscriptScroll(el, () => el.scrollHeight - el.clientHeight, true);
  }, [pendingUserMessages, scroller]);
  const activeResponse = useChatStore((s) => s.activeResponse);
  const interruptedResponseIds = useChatStore((s) => s.interruptedResponseIds);
  const sessionStatus = useChatStore((s) => s.sessionStatus);
  const subagentRoutingOverride = useChatStore((s) => s.subagentRoutingOverride);
  const mcpStartupActive = useChatStore((s) => s.mcpStartup !== null);
  const hasTasks = useChatStore((s) => s.todos.length > 0);
  const conversationId = useChatStore((s) => s.conversationId);
  const contextSearch = useContextSearch();
  const readerScope = transcriptReaderScope();
  const viewId = useResourceViewId() ?? conversationId ?? undefined;
  const historyWindow = useTranscriptHistoryWindow(conversationId, viewId);
  const savedReader = conversationId
    ? readTranscriptReaderCheckpoint(conversationId, viewId)
    : undefined;
  const readerIdentity = JSON.stringify([readerScope, conversationId, viewId]);
  const initialReveal = () => ({
    identity: readerIdentity,
    revealedItems: new Set<string>(savedReader?.revealedItemIds),
    originalItemIds: new Set<string>(savedReader?.originalItemIds),
    revealRequest: { itemId: "", revision: 0 },
  });
  const [searchReveal, setSearchReveal] = useState(initialReveal);
  const currentReveal = searchReveal.identity === readerIdentity ? searchReveal : initialReveal();
  if (currentReveal !== searchReveal) setSearchReveal(currentReveal);
  const preserveDisclosure = useTranscriptDisclosureAnchor();
  const [historyChoice, setHistoryChoice] = useState(() => ({
    identity: readerIdentity,
    expanded: savedReader?.expandedHistoryId ?? null,
  }));
  const expandedHistoryId =
    historyChoice.identity === readerIdentity
      ? historyChoice.expanded
      : (savedReader?.expandedHistoryId ?? null);
  const setExpandedHistoryId = useCallback(
    (expanded: string | null) => setHistoryChoice({ identity: readerIdentity, expanded }),
    [readerIdentity],
  );
  const { messageId, routeMessageId, searchParams, setSearchParams } =
    useMessageDeepLinkTarget(conversationId);
  const routerNavigate = useNavigate();
  const navigateConversation = useConversationNavigation() ?? routerNavigate;
  const inheritedEnd = useMemo(() => inheritedHistoryEnd(blocks, branch), [blocks, branch]);
  const canFoldHistory = !historyWindow && hideInheritedHistory && hasInheritedHistory(branch);
  const historyId = `${conversationId}:${branch?.inherited_last_item_id}`;
  const searchTarget = contextSearch?.highlightTarget ?? null;
  const quote = useQuoteTarget(conversationId, viewId, messageId);
  const targetId =
    quote?.itemId ??
    (searchTarget?.conversationId === conversationId ? searchTarget.itemId : messageId);
  const searchRequestId =
    searchTarget?.conversationId === conversationId ? searchTarget?.requestId : undefined;
  useEffect(() => {
    if (!searchRequestId || !conversationId || !viewId) return;
    // Search resolves against the conversation and can select a different range.
    closeTranscriptHistoryWindow(conversationId, viewId);
  }, [conversationId, viewId, searchRequestId]);
  const targetsHistory =
    !!targetId &&
    blocks
      .slice(0, inheritedEnd + 1)
      .some(
        (block) =>
          block.ctx.itemId === targetId ||
          block.ctx.responseId === targetId ||
          block.ctx.aliases?.includes(targetId),
      );
  const historyExpanded = expandedHistoryId === historyId || targetsHistory;
  useEffect(() => {
    if (targetsHistory) setExpandedHistoryId(historyId);
  }, [targetsHistory, historyId, setExpandedHistoryId]);
  const canLoadHistory = !canFoldHistory || historyExpanded || inheritedEnd < 0;
  const visibleBlocks = useMemo(
    () =>
      historyWindow?.blocks ??
      (canFoldHistory && !historyExpanded ? blocks.slice(inheritedEnd + 1) : blocks),
    [blocks, canFoldHistory, historyExpanded, inheritedEnd, historyWindow?.blocks],
  );

  // Build bubbles once per blocks/activeResponse change. Per-surface reuse
  // cache so a streaming append rebuilds only the active bubble, reusing the
  // finalized prefix by reference. Pending user messages (POSTed but not yet
  // acked) render as trailing user bubbles so the input is visible immediately.
  const hasReceipts = useChatStore((s) => s.hasStartupInputReceipts);
  const { rows: startupReceipts, control: receiptControl } = useStartupInputReceipts(
    conversationId,
    hasReceipts,
  );
  const transcriptBubbles = useTranscriptBubbles({
    conversationId,
    startupReceipts: historyWindow ? [] : startupReceipts,
    blocks: visibleBlocks,
    activeResponse: historyWindow ? null : activeResponse,
    interruptedResponseIds,
    pendingUserMessages: historyWindow ? [] : pendingUserMessages,
    subagentRoutingOverride,
    sessionStatus,
  });

  const visible = useConversationChatVisible();
  const activityBubbles = useConfirmedCaptureBubbles(conversationId, transcriptBubbles, visible);
  const bubbles = useMemo(() => withoutAgentWaitCards(activityBubbles), [activityBubbles]);
  const pendingElicitations = useMemo(() => collectPendingElicitations(bubbles), [bubbles]);
  const searchSources = useMemo(
    () =>
      chatSearchSources(
        visibleBlocks === blocks
          ? bubbles
          : withoutAgentWaitCards(buildBubbles(blocks, activeResponse)),
      ),
    [visibleBlocks, blocks, bubbles, activeResponse],
  );
  const quoteSources = useMemo(
    () => (historyWindow ? chatSearchSources(bubbles) : searchSources),
    [historyWindow, bubbles, searchSources],
  );
  const openQuote = useOpenQuote(
    conversationId,
    viewId,
    quoteSources,
    historyWindow?.hasOlder ?? hasMoreHistory,
  );
  const revealState = useMemo(
    () => ({
      openQuote,
      revealedItems: currentReveal.revealedItems,
      originalSources: new Map(
        searchSources
          .filter((source) => currentReveal.originalItemIds.has(source.itemId))
          .map((source) => [source.itemId, source.text]),
      ),
      revealRequest: currentReveal.revealRequest,
      reveal: (itemId: string) =>
        setSearchReveal((previous) => ({
          ...previous,
          revealedItems: new Set([...previous.revealedItems, itemId]),
          revealRequest: { itemId, revision: previous.revealRequest.revision + 1 },
        })),
      showOriginal: (itemId: string, _text: string) =>
        setSearchReveal((previous) => ({
          ...previous,
          revealedItems: new Set([...previous.revealedItems, itemId]),
          originalItemIds: new Set([...previous.originalItemIds, itemId]),
        })),
    }),
    [currentReveal, searchSources, openQuote],
  );
  useEffect(() => {
    if (!conversationId) return;
    checkpointTranscriptBlocks(conversationId, blocks);
    rememberTranscriptReaderCheckpoint(
      conversationId,
      {
        expandedHistoryId,
        revealedItemIds: [...currentReveal.revealedItems],
        originalItemIds: [...currentReveal.originalItemIds],
        ...(searchTarget?.conversationId === conversationId
          ? {
              searchTarget: {
                itemId: searchTarget.itemId,
                start: (searchTarget.textStart ?? 0) + searchTarget.range.start,
                end: (searchTarget.textStart ?? 0) + searchTarget.range.end,
              },
            }
          : {}),
      },
      viewId,
      readerScope,
    );
  }, [conversationId, blocks, expandedHistoryId, currentReveal, searchTarget, readerScope, viewId]);

  const { streamBubbles, awaitingAgentBubbles } = useMemo(
    () =>
      partitionAwaitingAgentBubbles(
        pendingElicitations.length === 0 ? bubbles : stripPendingElicitations(bubbles),
      ),
    [bubbles, pendingElicitations.length],
  );
  const committedUserIds = useMemo(() => {
    const ids = new Set<string>();
    for (const block of visibleBlocks) {
      if (
        ((block.type === "user_message" && !isSystemUserContent(block.content)) ||
          isTerminalCommandInput(block)) &&
        block.ctx.itemId !== null
      ) {
        ids.add(block.ctx.itemId);
      }
    }
    return ids;
  }, [visibleBlocks]);
  // Keep every bubble-derived surface on one coherent model so the
  // rail/spacer/indicators always describe the rows being rendered.
  const display = useMemo(
    () => ({
      conversationId,
      bubbles,
      streamBubbles,
      pendingElicitations,
      blockCount: visibleBlocks.length,
      diagnosticBlocks: visibleBlocks,
      committedUserIds,
      hasCommittedAnchor:
        committedUserIds.size > 0 || visibleBlocks.some((block) => block.type !== "user_message"),
      hasTasks,
      mcpStartupActive: !historyWindow && mcpStartupActive,
      hasMoreHistory: !historyWindow && hasMoreHistory && canLoadHistory,
      loadingMoreHistory: !historyWindow && loadingMoreHistory,
      showsWorking: !historyWindow && showsWorking,
    }),
    [
      conversationId,
      bubbles,
      streamBubbles,
      pendingElicitations,
      visibleBlocks,
      committedUserIds,
      hasTasks,
      mcpStartupActive,
      hasMoreHistory,
      loadingMoreHistory,
      showsWorking,
      canLoadHistory,
      historyWindow,
    ],
  );
  const [nativeFindConversationId, setNativeFindConversationId] = useState<string | null>(null);
  useEffect(() => setNativeFindConversationId(null), [conversationId]);
  useEffect(() => {
    if (!focused) return;
    const handleFind = (event: globalThis.KeyboardEvent) => {
      if (!display.conversationId || !isNativeFindShortcut(event)) return;
      // Native find runs after keydown dispatch. Commit every row before the
      // browser scans the DOM so off-screen messages participate.
      flushSync(() => setNativeFindConversationId(display.conversationId));
    };
    window.addEventListener("keydown", handleFind);
    return () => window.removeEventListener("keydown", handleFind);
  }, [display.conversationId, focused]);
  const disableVirtualization = nativeFindConversationId === display.conversationId;

  // Virtualizer-derived geometry (scroll handle, active turn, range nonce),
  // published by VirtualBubbleList. The rail reads the active turn and the
  // spacer the range nonce, all from the virtualizer's model rather than the
  // windowed DOM. `scrollToItem` is held in a ref so `ensureItemVisible` keeps a
  // stable identity; the reactive fields are lifted to state.
  const scrollToItemRef = useRef<TranscriptGeometry["scrollToItem"] | null>(null);
  const cancelPendingScrollRef = useRef<TranscriptGeometry["cancelPendingScroll"] | null>(null);
  const [activeTurnId, setActiveTurnId] = useState<string | null>(null);
  const [spacerMeasureNonce, setSpacerMeasureNonce] = useState(0);
  const onGeometryChange = useCallback((geometry: TranscriptGeometry) => {
    scrollToItemRef.current = geometry.scrollToItem;
    cancelPendingScrollRef.current = geometry.cancelPendingScroll;
    setActiveTurnId(geometry.activeTurnId);
    setSpacerMeasureNonce(geometry.rangeNonce);
  }, []);
  const ensureItemVisible = useCallback(
    (itemId: string) => scrollToItemRef.current?.(itemId, true, true) ?? false,
    [],
  );
  const ensureSearchItemVisible = useCallback(
    (itemId: string, approach = true) => scrollToItemRef.current?.(itemId, true, approach) ?? false,
    [],
  );
  const cancelPendingScroll = useCallback(() => cancelPendingScrollRef.current?.(), []);

  // Single nav instance shared by hotkey + buttons. System-message bubbles are
  // excluded — the hotkey is for navigating real user turns, not markers.
  const userMessageIds = useMemo(
    () =>
      display.bubbles
        .filter(
          (b): b is Extract<Bubble, { kind: "user" }> => b.kind === "user" && !isSystemBubble(b),
        )
        .map((b) => b.itemId),
    [display.bubbles],
  );
  const nav = useUserMessageNav(userMessageIds, ensureItemVisible);
  useMessageDeepLink(conversationId ?? null, {
    quote,
    sources: quoteSources,
    reveal: revealState.reveal,
    container: containerEl,
    ensureMessageVisible: ensureSearchItemVisible,
    ready:
      visible &&
      display.conversationId === conversationId &&
      !!scroller?.el &&
      !!scrollToItemRef.current,
    rangeNonce: spacerMeasureNonce,
    readerViewId: viewId,
    historyBlocks: historyWindow?.blocks,
    superseded: !quote && searchTarget?.conversationId === conversationId,
  });
  useChatSearchHighlights({
    conversationId: conversationId ?? null,
    query:
      contextSearch?.open && contextSearch.activeSessionId === conversationId
        ? contextSearch.settledQuery
        : "",
    target: searchTarget,
    onResolved: contextSearch?.onHighlightResolved,
    container: containerEl,
    scrollElement: scroller?.el ?? null,
    bubbles: display.streamBubbles,
    sources: searchSources,
    reveal: revealState,
    ensureMessageVisible: ensureSearchItemVisible,
    cancelPendingScroll,
    ready:
      visible &&
      display.conversationId === conversationId &&
      !!scroller?.el &&
      !!scrollToItemRef.current,
    rangeNonce: spacerMeasureNonce,
  });

  // One rail tick per real user turn, paired with a preview of the reply that
  // followed. Mirrors the transcript's loaded window and grows lazily.
  const turns = useMemo<Turn[]>(() => {
    const out: Turn[] = [];
    for (let i = 0; i < display.bubbles.length; i++) {
      const b = display.bubbles[i];
      if (b.kind !== "user" || isSystemBubble(b)) continue;
      let preview = "";
      for (let j = i + 1; j < display.bubbles.length; j++) {
        const next = display.bubbles[j];
        if (next.kind === "user" && !isSystemBubble(next)) break;
        if (next.kind === "assistant") {
          const textItem = next.items.find((it) => it.kind === "text" && it.text.trim());
          if (textItem && textItem.kind === "text") {
            preview = textItem.text.trim();
            break;
          }
        }
      }
      out.push({
        itemId: b.itemId,
        userText: extractUserText(b.content),
        responsePreview: preview.slice(0, 240),
      });
    }
    return out;
  }, [display.bubbles]);

  const lastAssistantIndex = useMemo(
    () => liveCandidateAssistantIndex(display.streamBubbles),
    [display.streamBubbles],
  );

  // Cmd+Alt+↑/↓ (Ctrl+Alt on win/linux) user-turn navigation.
  useEffect(() => {
    if (!focused) return;
    const handler = (e: globalThis.KeyboardEvent) => {
      if (!hasCommandModifier(e) || !e.altKey) return;
      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
      if (e.defaultPrevented) return;
      e.preventDefault();
      if (e.key === "ArrowUp") nav.goPrev();
      else nav.goNext();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [nav, focused]);

  const blockedOn = useChatStore((s) => s.blockedOn);
  const localSending = useChatStore((s) => s.status === "streaming");
  const needsInput = display.pendingElicitations.some(
    (item) =>
      item.askUserQuestion?.isBlocking !== false &&
      (item.targetSessionId == null || item.targetSessionId === conversationId),
  );
  // Keep the intended starting position stable while the live page and reader
  // window hydrate. Saving the first painted rows must not redirect this open.
  const fillIdentity = JSON.stringify([readerIdentity, targetId, historyWindow?.anchorId]);
  const fill = useRef({ identity: "", remaining: 0, anchor: undefined as string | undefined });
  if (fill.current.identity !== fillIdentity) {
    const saved = savedReader?.snapshot;
    fill.current = {
      identity: fillIdentity,
      remaining: 4,
      anchor:
        targetId ?? (saved && !saved.atBottom ? (saved.anchorItemId ?? undefined) : undefined),
    };
  }
  const fillAnchor = fill.current.anchor;
  const sourceReady =
    !!historyWindow ||
    !fillAnchor ||
    display.streamBubbles.some((bubble) => transcriptBubbleContainsItem(bubble, fillAnchor));
  const pageWindow = useCallback(
    (
      direction: "older" | "newer",
      limit: number,
      signal: AbortSignal,
      beforeCommit?: () => Promise<void>,
    ) => {
      if (conversationId && viewId)
        return pageTranscriptHistoryWindow(
          conversationId,
          viewId,
          direction,
          signal,
          limit,
          beforeCommit,
        );
      return undefined;
    },
    [conversationId, viewId],
  );
  const { children } = useChildSessions(conversationId, {
    enabled: visible && bubbles !== activityBubbles,
  });
  const parentActivity =
    !historyWindow &&
    !terminalOnlySideChat &&
    !blockedOn &&
    !needsInput &&
    !(localSending && activeResponse?.state !== "streaming")
      ? parentTranscriptActivity(
          activityBubbles,
          activeResponse,
          sessionStatus,
          conversationActivity,
          children,
        )
      : null;
  const showWorkingIndicator =
    !terminalOnlySideChat &&
    !needsInput &&
    !parentActivity?.ready &&
    shouldShowWorkingIndicator(display.showsWorking, display.bubbles);
  const readyLabel = parentActivity?.ready ? parentActivity.label : null;
  const returnToLatest = (event?: MouseEvent<HTMLButtonElement>) => {
    if (conversationId && viewId) closeTranscriptHistoryWindow(conversationId, viewId);
    if (messageId) {
      const nextParams = new URLSearchParams(searchParams);
      nextParams.delete(MESSAGE_QUERY_PARAM);
      if (routeMessageId && conversationId) {
        navigateConversation(
          { pathname: `/c/${encodeURIComponent(conversationId)}`, search: nextParams.toString() },
          { replace: true },
        );
      } else setSearchParams(nextParams, { replace: true });
    }
    if (scroller) {
      const { el } = scroller;
      if (event) focusTranscriptAfterEdgeActivation(el, event);
      cancelTranscriptScrollOwner(el);
      cancelPendingScroll();
      if (!jumpToLatest(el)) scroller.scrollToBottom();
    }
  };
  const nativePane = useNativeChatPane(conversationId, visible, focused);
  const native = useNativeTranscript({
    enabled:
      nativePane &&
      sourceReady &&
      !disableVirtualization &&
      !targetId &&
      !contextSearch?.open &&
      !canFoldHistory &&
      !display.pendingElicitations.length &&
      !receiptControl &&
      !sandboxLaunching &&
      !display.mcpStartupActive &&
      !terminalOnlySideChat &&
      !!conversationId &&
      !isTempConvId(conversationId),
    scope: readerIdentity,
    conversationId,
    pane: containerEl,
    readOnly: !!recoveryDisabled,
    bubbles: display.streamBubbles,
    awaiting: awaitingAgentBubbles,
    working: showWorkingIndicator
      ? (parentActivity?.label ?? "Working…")
      : (readyLabel ?? undefined),
    hasOlder: display.hasMoreHistory,
    loading: display.loadingMoreHistory,
    historyWindow,
    saved: savedReader?.snapshot,
    pageWindow,
    latest: returnToLatest,
    reveal: (key, itemId) => {
      if (itemId) revealState.reveal(itemId);
      if (scroller) cancelTranscriptScrollOwner(scroller.el);
      cancelPendingScroll();
      if (!scrollToItemRef.current?.(key, false, false, true)) returnToLatest();
    },
    remember: (snapshot) => {
      if (conversationId) rememberTranscriptView(conversationId, snapshot, readerScope, viewId);
    },
  });
  return (
    <ChatSearchRevealContext.Provider value={revealState}>
      {/* Wrapper div gives us a ref to scope the SelectionPopup to the
      conversation area without requiring Conversation to forward refs. */}
      <div
        onClickCapture={preserveDisclosure}
        ref={setConversationEl}
        data-focused-transcript={focused ? display.conversationId : undefined}
        className={cn(
          "@container/chat relative flex min-h-0 flex-1 overflow-hidden",
          native.active && "invisible",
        )}
      >
        {native.available && !native.docked && (
          <div
            ref={native.setAnchor}
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 bottom-0 top-[calc(var(--triune-header-height)+var(--triune-inset-top))]"
          />
        )}
        {native.resume && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={cn(
              "absolute right-4 z-10",
              native.docked
                ? "top-2"
                : "top-[calc(var(--triune-header-height)+var(--triune-inset-top))]",
            )}
            onClick={native.resume}
          >
            Back to native chat
          </Button>
        )}
        <TranscriptConversation
          active={visible}
          viewKey={conversationId ?? undefined}
          className="chat-scroll-fade flex-1"
        >
          <ConversationContent
            scrollClassName="transcript-hide-native-scrollbar"
            className={cn(
              "chat-conversation-content mx-auto w-full gap-4 px-4 pb-6 md:px-[clamp(0px,calc((var(--chat-column-width)+3.5rem-100cqi)*0.5),1.75rem)]",
              "relative pt-20",
              (display.bubbles.length > 0 ||
                showWorkingIndicator ||
                readyLabel ||
                display.mcpStartupActive) &&
                (historyWindow ? "min-h-full" : "min-h-full justify-end"),
              CHAT_COLUMN_WIDTH,
            )}
          >
            {!historyWindow && receiptControl}
            {/* Scroll helpers — must live inside StickToBottom to access context. */}
            <ConversationScrollRefBridge onScroller={setScroller} />
            {visible && canLoadHistory && !native.active && (
              <HistoryAutoLoader
                key={fillIdentity}
                coldFill={
                  sourceReady && conversationId && !isTempConvId(conversationId)
                    ? fill.current
                    : undefined
                }
                scrollElement={scroller?.el ?? null}
                rowCount={display.streamBubbles.length}
                followLatest={!fillAnchor && !historyWindow}
                historyWindow={historyWindow}
                pageWindow={pageWindow}
                onLatest={returnToLatest}
              />
            )}
            {canFoldHistory && (
              <div
                data-inherited-history-divider=""
                className="flex items-center gap-2 before:h-px before:flex-1 before:bg-border after:h-px after:flex-1 after:bg-border"
              >
                <TooltipButton
                  type="button"
                  aria-expanded={historyExpanded}
                  onClick={() => setExpandedHistoryId(historyExpanded ? null : historyId)}
                  className="text-xs text-muted-foreground transition-colors hover:text-foreground"
                >
                  {historyExpanded ? "Hide history" : "Show history"}
                </TooltipButton>
              </div>
            )}
            {terminalOnlySideChat && display.bubbles.length === 0 ? (
              <ConversationEmptyState title={TERMINAL_ONLY_SIDE_CHAT_LABEL} description="" />
            ) : activityBubbles.length === 0 &&
              !canFoldHistory &&
              !showWorkingIndicator &&
              !readyLabel &&
              !display.mcpStartupActive ? (
              sandboxLaunching ? (
                <RunnerStartingIndicator variant="hero" />
              ) : (
                <ConversationEmptyState>
                  <div className="space-y-1.5">
                    <h3 className="text-2xl font-medium tracking-[-0.02em]">
                      What should we work on?
                    </h3>
                    <p className="text-muted-foreground text-ui">
                      {agentsError
                        ? `Failed to load agents: ${agentsError instanceof Error ? agentsError.message : String(agentsError)}`
                        : "Send a message to get started."}
                    </p>
                  </div>
                </ConversationEmptyState>
              )
            ) : (
              <>
                {/* Use the header inset so a request never displaces the visible rows. */}
                {(display.loadingMoreHistory || historyWindow?.loading === "older") && (
                  <div className="pointer-events-none absolute inset-x-0 top-[calc(var(--triune-header-height)+var(--triune-inset-top))]">
                    <HistoryLoadingIndicator />
                  </div>
                )}
                <VirtualBubbleList
                  nativeActive={native.active}
                  recoveryDisabled={recoveryDisabled}
                  bubbles={display.streamBubbles}
                  diagnosticBlocks={display.diagnosticBlocks}
                  scrollEl={scroller?.el ?? null}
                  lastAssistantIndex={lastAssistantIndex}
                  showsWorking={
                    !terminalOnlySideChat && !parentActivity?.ready && display.showsWorking
                  }
                  suppressLiveActivity={terminalOnlySideChat || parentActivity?.waiting === true}
                  sessionIdle={sessionStatus === "idle"}
                  conversationId={display.conversationId}
                  hasTasks={false}
                  measureFill={sourceReady && fill.current.remaining > 0}
                  disableVirtualization={disableVirtualization}
                  messageId={targetId}
                  onGeometryChange={onGeometryChange}
                />
                {/* Working… shimmer, lit for the whole busy turn. */}
                {showWorkingIndicator && (
                  <WorkingIndicator
                    activityLabel={parentActivity?.label}
                    waiting={parentActivity?.waiting}
                  />
                )}
                {readyLabel && (
                  <p role="status" className="text-sm text-muted-foreground">
                    {readyLabel}
                  </p>
                )}
                <AwaitingAgentMessages bubbles={awaitingAgentBubbles} />
                {terminalOnlySideChat && (
                  <p role="status" className="text-center text-sm text-muted-foreground">
                    {TERMINAL_ONLY_SIDE_CHAT_LABEL}
                  </p>
                )}
                {/* Managed-sandbox stage cue; only when Working is absent. */}
                {!historyWindow && !showWorkingIndicator && (
                  <RunnerStartingIndicator variant="row" />
                )}
                {/* MCP-server startup band (codex-native); clears once the
                round settles (failures stay in host logs, not the chat). */}
                {!historyWindow && <McpStartupIndicator />}
              </>
            )}
          </ConversationContent>
          <ConversationScrollButton hasNewer={!!historyWindow?.hasNewer} onClick={returnToLatest} />
        </TranscriptConversation>
        {/* Constant-height scrollbar. Sibling of Conversation so it escapes the
        chat-scroll-fade mask. */}
        <TranscriptScrollbar scroller={scroller} />
        {/* Hover the top edge to reveal a pill that loads all older history. */}
        <JumpToTopButton
          containerEl={containerEl}
          scroller={scroller}
          hasMoreHistory={display.hasMoreHistory}
        />
        <StreamBudgetBanner />
        <SandboxActionBanner />
        {/* Left-edge minimap: one tick per turn. Desktop-only. */}
        {!isMobileViewport && (
          <TurnRail
            turns={turns}
            hasMoreHistory={display.hasMoreHistory}
            loadingMoreHistory={display.loadingMoreHistory}
            ensureItemVisible={ensureItemVisible}
            activeTurnId={activeTurnId}
          />
        )}
      </div>
    </ChatSearchRevealContext.Provider>
  );
}

/**
 * The user turn that owns a given bubble index: the nearest user bubble at or
 * before it (a turn spans from its user bubble to the next). Falls back to the
 * first user turn when the index sits above every one. Pure so the active-tick
 * mapping is testable without the virtualizer, which supplies `midIndex` via
 * `getVirtualItemForOffset` — a lookup over ALL items, so it resolves a turn
 * whose row is windowed out above or below the viewport just the same.
 */
export function activeTurnIdAtBubbleIndex(bubbles: Bubble[], midIndex: number): string | null {
  const isUserTurn = (b: Bubble): b is Extract<Bubble, { kind: "user" }> =>
    b.kind === "user" && !isSystemBubble(b);
  if (bubbles.length === 0) return null;
  const start = Math.min(Math.max(midIndex, 0), bubbles.length - 1);
  for (let i = start; i >= 0; i--) {
    const b = bubbles[i];
    if (b && isUserTurn(b)) return b.itemId;
  }
  return bubbles.find(isUserTurn)?.itemId ?? null;
}

/**
 * Windows the bubble list off the StickToBottom scroll container so only the
 * on-screen slice mounts — switching into a long conversation no longer pays to
 * mount every bubble's markdown/tool subtree at once.
 *
 * The window is one flex child of the content div, sized to the full measured
 * height (`getTotalSize`), with mounted rows padded to their offsets. Keeping the
 * wrapper at full height preserves `scrollHeight`, so StickToBottom's
 * at-bottom math, the TranscriptScrollbar, and the LatestTurnSpacer all keep
 * measuring the whole transcript even though most rows are unmounted. Rows are
 * keyed by `bubbleKey` so measured heights follow a bubble across a streaming
 * rebuild or a history prepend.
 */
/**
 * Transcript geometry derived from the virtualizer's model (all items, mounted
 * or not) — the single source of truth the rail and spacer read instead of
 * scanning the windowed DOM.
 */
export interface TranscriptGeometry {
  cancelPendingScroll: () => void;
  /** Pulls a turn's row into the mounted window; false if its id isn't found. */
  scrollToItem: (
    itemId: string,
    mountOnly?: boolean,
    approach?: boolean,
    byBubbleKey?: boolean,
  ) => boolean;
  /** itemId of the user turn owning the viewport midpoint, or null. */
  activeTurnId: string | null;
  /** Bumps whenever the mounted range changes, so the spacer can re-measure a
   *  windowed-out anchor that has since remounted. */
  rangeNonce: number;
}

export function captureTranscriptViewSnapshot({
  atBottom,
  scrollTop,
  anchor,
}: {
  atBottom: boolean;
  scrollTop: number;
  anchor?: { key: string; start: number; itemId?: string | null };
}): TranscriptViewSnapshot {
  if (atBottom) return { atBottom: true };
  return {
    atBottom: false,
    anchorKey: anchor?.key ?? null,
    ...(anchor?.itemId ? { anchorItemId: anchor.itemId } : {}),
    anchorOffset: anchor ? anchor.start - scrollTop : 0,
    fallbackOffset: Math.round(scrollTop),
  };
}

export function resolveTranscriptViewOffset(
  snapshot: Exclude<TranscriptViewSnapshot, { atBottom: true }>,
  getAnchorStart: (key: string) => number | undefined,
): number {
  const anchorStart = snapshot.anchorKey === null ? undefined : getAnchorStart(snapshot.anchorKey);
  return anchorStart === undefined
    ? snapshot.fallbackOffset
    : Math.max(0, anchorStart - snapshot.anchorOffset);
}

function rememberTranscriptView(
  convId: string,
  snapshot: TranscriptViewSnapshot,
  scope: string,
  viewId = convId,
  promoteSnapshot = true,
): void {
  rememberTranscriptReaderCheckpoint(convId, { snapshot }, viewId, scope, promoteSnapshot);
}

/** A response key alone cannot recover a row outside the negotiated window. */
export function transcriptBubbleAnchorId(bubble: Bubble): string | null {
  if (bubble.kind === "assistant") {
    for (const item of bubble.items) {
      if ("itemId" in item && typeof item.itemId === "string" && !item.itemId.startsWith("live:"))
        return item.itemId;
    }
    return null;
  }
  return "itemId" in bubble && !bubble.itemId.startsWith("live:") ? bubble.itemId : null;
}

/** Canonical identity survives regrouping and response-key changes during hydration. */
export function transcriptBubbleContainsItem(bubble: Bubble, itemId: string): boolean {
  if (bubble.kind === "assistant")
    return bubble.items.some(
      (item) =>
        ("itemId" in item && item.itemId === itemId) ||
        (item.kind === "subagent_activity" && subagentCardItemIds(item.data).includes(itemId)),
    );
  if (bubble.kind === "subagent_activity") return subagentCardItemIds(bubble.data).includes(itemId);
  return (
    "itemId" in bubble &&
    (bubble.itemId === itemId || (bubble.kind === "user" && !!bubble.aliases?.includes(itemId)))
  );
}

/** Space between virtualized rows, shared by the virtualizer's offsets and the list's layout. */
const ROW_GAP_PX = 16;
const RESTORE_CANCEL_EVENTS = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
export const VirtualBubbleList = memo(function VirtualBubbleList({
  recoveryDisabled,
  nativeActive = false,
  bubbles,
  diagnosticBlocks,
  scrollEl,
  lastAssistantIndex,
  showsWorking,
  suppressLiveActivity,
  sessionIdle,
  conversationId,
  hasTasks,
  disableVirtualization,
  measureFill,
  messageId,
  onGeometryChange,
}: {
  bubbles: Bubble[];
  recoveryDisabled?: boolean;
  nativeActive?: boolean;
  diagnosticBlocks?: AnyBlock[];
  scrollEl: HTMLElement | null;
  lastAssistantIndex: number;
  showsWorking: boolean;
  suppressLiveActivity?: boolean;
  sessionIdle: boolean;
  conversationId: string | null | undefined;
  hasTasks: boolean;
  disableVirtualization: boolean;
  measureFill?: boolean;
  messageId?: string | null;
  /** Publishes virtualizer-derived geometry up to the rail/spacer. */
  onGeometryChange: (geometry: TranscriptGeometry) => void;
}) {
  const useChatStore = useConversationChatStore();
  const ctx = useStickToBottomContext() as ReturnType<typeof useStickToBottomContext> & {
    stopScroll: () => void;
    state: { isAtBottom: boolean; escapedFromLock: boolean; scrollTop: number };
  };
  const visible = useConversationChatVisible();
  const ctxRef = useRef(ctx);
  const followAtBottom = useChatScrollPreference() === "follow";
  ctxRef.current = ctx;
  const storeConvId = useChatStore((s) => s.conversationId);
  const historyReady = useChatStore(
    (s) => !s.loadingConversation && (s.historyGeneration > 0 || s.transcriptCheckpoint !== null),
  );
  const readerScope = transcriptReaderScope();
  const viewId = useResourceViewId() ?? conversationId ?? undefined;
  const readingHistory = !!useTranscriptHistoryWindow(conversationId, viewId);
  const readingHistoryRef = useRef(readingHistory);
  readingHistoryRef.current = readingHistory;
  const restoringRef = useRef<string | null>(null);
  const restoredSurfaceRef = useRef<{
    conversationId: string;
    scrollEl: HTMLElement;
    scope: string;
    viewId?: string;
  } | null>(null);
  const latestSnapshotRef = useRef<{
    conversationId: string;
    snapshot: TranscriptViewSnapshot;
  } | null>(null);
  const lastMessageIndex = useMemo(
    () =>
      bubbles.findLastIndex(
        (bubble) =>
          bubble.kind === "assistant" || (bubble.kind === "user" && !isSystemBubble(bubble)),
      ),
    [bubbles],
  );

  const wrapperRef = useRef<HTMLDivElement>(null);
  // Worked and the answer share a virtual row. Hold just the distance
  // inside it, leaving preceding rows and reader input to the scroller.
  const refreshTextAnchor = useRef<() => void>(undefined);
  useLayoutEffect(() => {
    const list = wrapperRef.current;
    if (!list || !scrollEl || !visible || disableVirtualization) return;
    let anchor:
      { row: HTMLElement; section: HTMLElement; offset: number; height: number } | undefined;
    const canHold = () =>
      !(followAtBottom && !ctxRef.current.state.escapedFromLock) &&
      !restoringRef.current &&
      !hasTranscriptScrollOwner(scrollEl);
    const clear = () => {
      anchor = undefined;
      observer.disconnect();
    };
    const read = () => {
      if (!canHold()) return clear();
      const top = scrollEl.scrollTop;
      const item = virtualizerRef.current.getVirtualItemForOffset(top);
      if (!item) return clear();
      const within = top - item.start;
      if (
        anchor?.section.isConnected &&
        anchor.row.dataset.bubbleKey === item.key &&
        within >= anchor.offset &&
        within < anchor.offset + anchor.height
      )
        return;
      clear();
      const row = list.querySelector<HTMLElement>(`[data-index="${item.index}"][data-bubble-key]`);
      if (!row) return;
      const sections = row.querySelectorAll<HTMLElement>(
        "[data-response-stable-id] [data-search-item-id]",
      );
      if (!sections.length) return;
      const start = row.getBoundingClientRect().top;
      for (const section of sections) {
        const bounds = section.getBoundingClientRect();
        if (!bounds.height || bounds.bottom - start <= within) continue;
        anchor = { row, section, offset: bounds.top - start, height: bounds.height };
        observer.observe(row);
        return;
      }
    };
    const observer = new ResizeObserver(() => {
      if (!anchor || !canHold()) return clear();
      if (!anchor.section.isConnected) {
        const id = anchor.section.dataset.searchItemId!;
        const replacement = anchor.row.querySelector<HTMLElement>(
          `[data-search-item-id="${CSS.escape(id)}"]`,
        );
        if (!replacement?.isConnected) return read();
        anchor.section = replacement;
      }
      const bounds = anchor.section.getBoundingClientRect();
      anchor.height = bounds.height;
      const offset = bounds.top - anchor.row.getBoundingClientRect().top;
      const shift = offset - anchor.offset;
      if (Math.abs(shift) >= 0.5) {
        const before = scrollEl.scrollTop;
        scrollEl.scrollTop += shift;
        // Carry fractional pixels across frames of the collapse.
        anchor.offset += scrollEl.scrollTop - before;
      }
    });
    // A committed answer replaces the preview with a new item ID.
    refreshTextAnchor.current = () => {
      if (!anchor?.section.isConnected) read();
    };
    scrollEl.addEventListener("scroll", read, { passive: true });
    read();
    return () => {
      refreshTextAnchor.current = undefined;
      observer.disconnect();
      scrollEl.removeEventListener("scroll", read);
    };
  }, [scrollEl, visible, disableVirtualization, followAtBottom, conversationId]);
  useLayoutEffect(() => refreshTextAnchor.current?.(), [bubbles]);
  // The list isn't the scroll container's first child — indicators, padding,
  // and the task tracker sit above it — so its top offset feeds the virtualizer
  // as scrollMargin. Without it every row's computed `start` is shifted and the
  // wrong window mounts. It goes stale whenever content ABOVE the list changes
  // height without changing `bubbles.length` (such as a receipt above the list),
  // so it is remeasured by watching
  // the content element — which reflows on any such change — not just the
  // scroll container (whose box size those changes leave untouched).
  const [scrollMargin, setScrollMargin] = useState(0);
  // The list's last measured offset, per scroll element, so a change in what
  // sits above the list can be told apart from a conversation switch.
  const listOffsetRef = useRef<{ el: HTMLElement; offset: number; scrollable: boolean } | null>(
    null,
  );
  useLayoutEffect(() => {
    const wrapper = wrapperRef.current;
    if (!wrapper || !scrollEl || !visible) return;
    const measure = (observed: boolean) => {
      if (scrollEl.clientHeight === 0) return;
      const offset =
        wrapper.getBoundingClientRect().top -
        scrollEl.getBoundingClientRect().top +
        scrollEl.scrollTop;
      // Content above the list changed height while the reader is scrolled into the
      // transcript: move by the same amount so the rows under them stay put.
      // This and the prepend hold below compensate disjoint changes: the list's
      // offset is scroll-invariant and only in-flow content above it moves it,
      // while the hold measures purely inside the list. Neither sees the other's
      // change, so their writes add rather than double-count.
      // Native scroll anchoring would also answer the virtualizer's own row
      // corrections, so it is off for this scroller (data-virtualized-transcript).
      // Only the observer sees the net change per painted frame; a layout
      // effect can catch a component mid unmount-and-remount.
      // While the transcript is shorter than its viewport the column is
      // bottom-aligned, so the list's offset moves with every growth; only a
      // scrollable transcript's offset reflects content above the list.
      const scrollable = scrollEl.scrollHeight - scrollEl.clientHeight > 1;
      if (observed) {
        const previous = listOffsetRef.current;
        listOffsetRef.current = { el: scrollEl, offset, scrollable };
        // With virtualization off (native find) the browser's own anchoring is
        // on and handles this; writing too would double it.
        if (
          !disableVirtualization &&
          !scrollEl.hasAttribute("data-native-reader-anchoring") &&
          !hasTranscriptScrollOwner(scrollEl) &&
          !restoringRef.current &&
          previous?.el === scrollEl &&
          previous.scrollable &&
          scrollable &&
          Math.abs(offset - previous.offset) >= 1 &&
          scrollEl.scrollTop > 0
        ) {
          ctxRef.current.state.scrollTop = scrollEl.scrollTop + (offset - previous.offset);
        }
      } else if (listOffsetRef.current?.el !== scrollEl) {
        listOffsetRef.current = { el: scrollEl, offset, scrollable };
      }
      setScrollMargin((prev) => (Math.abs(prev - offset) >= 1 ? offset : prev));
    };
    measure(false);
    if (typeof ResizeObserver === "undefined") return;
    let viewportHeight = scrollEl.clientHeight;
    const observer = new ResizeObserver(() => {
      const nextViewportHeight = scrollEl.clientHeight;
      if (viewportHeight === 0 && nextViewportHeight > 0) {
        // The browser can restore scrollTop without firing scroll when a hidden view returns.
        scrollEl.dispatchEvent(new Event("scroll"));
      }
      viewportHeight = nextViewportHeight;
      measure(true);
    });
    observer.observe(scrollEl); // viewport height changes
    if (wrapper.parentElement) observer.observe(wrapper.parentElement); // content reflow above
    return () => observer.disconnect();
  }, [scrollEl, bubbles.length, hasTasks, disableVirtualization, visible]);

  // Keep the existing padded list and row correction on browsers without native anchoring.
  const nativeReaderAnchoring =
    !disableVirtualization &&
    typeof CSS !== "undefined" &&
    typeof CSS.supports === "function" &&
    CSS.supports("overflow-anchor", "auto") &&
    CSS.supports("selector(:has([data-bubble-key]))");
  useLayoutEffect(() => {
    if (!scrollEl || disableVirtualization) return;
    scrollEl.setAttribute("data-virtualized-transcript", "");
    return () => {
      scrollEl.removeAttribute("data-virtualized-transcript");
      scrollEl.removeAttribute("data-native-reader-anchoring");
    };
  }, [scrollEl, disableVirtualization, nativeReaderAnchoring]);

  // True from the render that lands a history prepend until its layout effect
  // has held the reader's position. Rows measured in that window are accounted
  // for by the hold with their measured sizes, so react-virtual's own per-row
  // scroll adjustment for them would double-count; the hold turns it off for
  // exactly that window. Set during render: this subtree renders synchronously
  // (no transitions or suspense), so every flagged render commits.
  const prependCommitRef = useRef(false);
  const recoveryInsertionRef = useRef(false);
  const resizeReaderRef = useRef<{ key: string; deadline: number } | null>(null);
  useEffect(() => {
    if (!scrollEl) return;
    const cancel = () => {
      resizeReaderRef.current = null;
    };
    for (const type of RESTORE_CANCEL_EVENTS)
      scrollEl.addEventListener(type, cancel, { passive: true });
    return () => {
      cancel();
      for (const type of RESTORE_CANCEL_EVENTS) scrollEl.removeEventListener(type, cancel);
    };
  }, [scrollEl, conversationId]);
  // Row keys shared by React and the virtualizer across folded-turn renames.
  const rowKeyAliasRef = useRef(new Map<string, string>());
  // Row keys whose bubble was renamed by the prepend being committed.
  const renamedRowKeysRef = useRef(new Set<string>());
  const renderedBubblesRef = useRef<readonly Bubble[]>([]);
  const renderedFirstKeyRef = useRef<string | undefined>(undefined);
  const prevFirstKeyRef = useRef<string | undefined>(undefined);
  // Mounted rows with the offsets they hold, refreshed every render that is not
  // a prepend (react-virtual re-renders after each measurement, so this tracks
  // measured offsets) and after a prepend's own measurements below. The prepend
  // render leaves it alone: its offsets are pre-measure estimates, and the hold
  // needs the offsets from before the page landed.
  const rowSnapshotRef = useRef<{ key: string; start: number; end: number }[]>([]);
  // The list is reused across conversation switches; every baseline here
  // (row keys, offsets, the list's own offset) describes one conversation.
  const baselineConversationRef = useRef(conversationId);
  if (baselineConversationRef.current !== conversationId) {
    baselineConversationRef.current = conversationId;
    listOffsetRef.current = null;
    rowKeyAliasRef.current.clear();
    renamedRowKeysRef.current.clear();
    renderedBubblesRef.current = [];
    renderedFirstKeyRef.current = undefined;
    rowSnapshotRef.current = [];
    resizeReaderRef.current = null;
    prevFirstKeyRef.current = undefined;
  }

  // Retain the same content anchor through every render of one bounded recovery.
  const bubblesChanged = bubbles !== renderedBubblesRef.current;
  const retainedReader = resizeReaderRef.current;
  const keepsReader =
    bubblesChanged &&
    retainedReader &&
    performance.now() < retainedReader.deadline &&
    bubbles.some((bubble) => {
      const key = bubbleKey(bubble);
      return (rowKeyAliasRef.current.get(key) ?? key) === retainedReader.key;
    });
  if (scrollEl && hasTranscriptScrollOwner(scrollEl)) resizeReaderRef.current = null;
  else if (!keepsReader && bubblesChanged && scrollEl && !ctx.state.isAtBottom && visible) {
    const viewport = scrollEl.getBoundingClientRect();
    const content = wrapperRef.current?.querySelectorAll<HTMLElement>(
      '[data-user-message-id], [data-search-item-id], [data-testid="turn-worked-fold"], [data-testid="error-pill"], [data-testid="subagent-activity"], [data-testid="subagent-reply"]',
    );
    let anchor: HTMLElement | undefined;
    for (const element of content ?? []) {
      const bounds = element.getBoundingClientRect();
      if (bounds.height <= 0 || bounds.bottom <= viewport.top || bounds.top >= viewport.bottom)
        continue;
      anchor ??= element;
      // A clipped sliver of the previous message must not displace the fully visible reader.
      if (bounds.top >= viewport.top && bounds.bottom <= viewport.bottom) {
        anchor = element;
        break;
      }
    }
    const key = anchor?.closest<HTMLElement>("[data-bubble-key]")?.dataset.bubbleKey;
    if (key)
      resizeReaderRef.current = { key, deadline: performance.now() + SCROLL_RESTORE_BUDGET_MS };
  }
  const adjustForResize = useCallback<
    NonNullable<Virtualizer<HTMLElement, HTMLElement>["shouldAdjustScrollPositionOnItemSizeChange"]>
  >(
    (item, _delta, instance) => {
      if (
        !scrollEl ||
        !visible ||
        disableVirtualization ||
        prependCommitRef.current ||
        restoringRef.current
      )
        return false;
      if (hasTranscriptScrollOwner(scrollEl)) {
        resizeReaderRef.current = null;
        return false;
      }
      if (
        scrollEl.hasAttribute("data-native-reader-anchoring") &&
        scrollEl.style.overflowAnchor !== "none"
      )
        return false;
      // The follow lock yields on upward input even while the reader is still near the end.
      if (followAtBottom && ctxRef.current.state.isAtBottom) return false;
      // The final row cannot precede a reader row. On preview promotion its
      // new key can otherwise move the reader by the entire estimate error.
      if (item.index === bubblesRef.current.length - 1) return false;
      const reader = resizeReaderRef.current;
      if (reader && performance.now() < reader.deadline) {
        const index = bubblesRef.current.findIndex((bubble) => {
          const key = bubbleKey(bubble);
          return (rowKeyAliasRef.current.get(key) ?? key) === reader.key;
        });
        if (index >= 0) return item.index < index;
      }
      // A measured row wholly above the viewport can move the reader's anchor in either direction.
      const offset = (instance.scrollOffset ?? scrollEl.scrollTop) + instance.scrollAdjustments;
      const size = instance.itemSizeCache.get(item.key);
      return size === undefined ? item.start < offset : item.start + size <= offset;
    },
    [scrollEl, visible, disableVirtualization, followAtBottom],
  );
  const firstBubbleKey = bubbles.length > 0 ? bubbleKey(bubbles[0]!) : undefined;
  const previousFirst = renderedFirstKeyRef.current;
  const previousFirstRowKey =
    previousFirst && (rowKeyAliasRef.current.get(previousFirst) ?? previousFirst);
  // An assistant bubble is keyed by its first item, so a history page that
  // continues the top turn renames it. Keep rendering it under the key its row
  // already has: React keeps the node (a remount replays the action row's hover
  // fade on every page) and react-virtual keeps the measured height.
  // Resolve aliases before useVirtualizer calculates the new range and reads its size cache.
  if (bubblesChanged && previousFirst && firstBubbleKey) {
    const readerAnchor = !ctx.state.isAtBottom
      ? rowSnapshotRef.current.find((row) => row.end > (scrollEl?.scrollTop ?? 0))
      : undefined;
    const readerIndex = readerAnchor
      ? bubbles.findIndex((bubble) => {
          const key = bubbleKey(bubble);
          return (rowKeyAliasRef.current.get(key) ?? key) === readerAnchor.key;
        })
      : -1;
    let recoveredBeforeReader = false;
    if (readerIndex > 0) {
      const previousKeys = new Set(renderedBubblesRef.current.map(bubbleKey));
      recoveredBeforeReader = bubbles
        .slice(0, readerIndex)
        .some((bubble) => !previousKeys.has(bubbleKey(bubble)));
    }
    if (firstBubbleKey !== previousFirst || recoveredBeforeReader) {
      // Flagged in render so the mount-time measurements of this commit's rows
      // (which run before the layout effect below) already see it.
      prependCommitRef.current = true;
      recoveryInsertionRef.current ||= recoveredBeforeReader;
      const aliases = rowKeyAliasRef.current;
      const renamed = renamedRowKeysRef.current;
      renamed.clear();
      const currentKeys = new Set(bubbles.map(bubbleKey));
      // Per response, the row key of the assistant bubble that just vanished. A
      // prepend renames at most one bubble per response (the topmost, which the
      // page extends), so one entry per response is enough.
      const vanishedByResponse = new Map<string, string>();
      for (const bubble of renderedBubblesRef.current) {
        const key = bubbleKey(bubble);
        if (bubble.kind === "assistant" && !currentKeys.has(key)) {
          vanishedByResponse.set(bubble.responseId, aliases.get(key) ?? key);
        }
      }
      for (const bubble of bubbles) {
        const key = bubbleKey(bubble);
        if (bubble.kind !== "assistant" || aliases.has(key)) continue;
        const aliasKey = vanishedByResponse.get(bubble.responseId);
        if (aliasKey === undefined) continue;
        aliases.set(key, aliasKey);
        renamed.add(aliasKey);
        vanishedByResponse.delete(bubble.responseId);
      }
      for (const key of aliases.keys()) {
        if (!currentKeys.has(key)) aliases.delete(key);
      }
    }
  }
  const rowKey = (bubble: Bubble): string => {
    const key = bubbleKey(bubble);
    return rowKeyAliasRef.current.get(key) ?? key;
  };

  const readerPrependRef = useRef<readonly Bubble[] | null>(null);
  const readerBeforePrepend = useRef<{ node: HTMLElement; top: number } | null>(null);
  // Keep the mounted range around the reader when older rows appear above it.
  // Otherwise the old offset mounts an entirely different set of rows before the hold runs.
  if (
    previousFirst &&
    firstBubbleKey !== previousFirst &&
    bubbles.some((bubble) => rowKey(bubble) === previousFirstRowKey) &&
    scrollEl?.hasAttribute("data-transcript-reading-backward") &&
    !hasTranscriptScrollOwner(scrollEl) &&
    !restoringRef.current &&
    visible
  ) {
    readerPrependRef.current = bubbles;
    const pane = scrollEl.getBoundingClientRect();
    const rows = wrapperRef.current?.querySelectorAll<HTMLElement>("[data-bubble-key]");
    for (const node of rows ?? []) {
      const bounds = node.getBoundingClientRect();
      if (bounds.bottom <= pane.top || bounds.top >= pane.bottom) continue;
      readerBeforePrepend.current = { node, top: bounds.top - pane.top };
      break;
    }
  }
  const anchoredPrepend = readerPrependRef.current === bubbles;
  renderedFirstKeyRef.current = firstBubbleKey;
  renderedBubblesRef.current = bubbles;
  const [overscan, setOverscan] = useState(6);
  const virtualizer = useVirtualizer({
    anchorTo: anchoredPrepend ? "end" : "start",
    enabled: !disableVirtualization,
    count: bubbles.length,
    getScrollElement: () => scrollEl,
    // Corrected per row by measureElement; a middling bubble keeps the initial
    // total close enough that the first paint doesn't jump.
    estimateSize: () => 280,
    getItemKey: (index) => rowKey(bubbles[index]!),
    gap: ROW_GAP_PX,
    overscan,
    scrollMargin,
    // Unrounded, unlike the library default: in-flow rows sit at their exact
    // heights, so rounded sizes would drift each row off its virtual offset.
    measureElement: measureRetainedElement,
    observeElementRect: observeRetainedElementRect,
    useCachedMeasurements: !visible,
  });
  useLayoutEffect(() => {
    const list = wrapperRef.current;
    if (!measureFill || !visible || !scrollEl || !list || disableVirtualization) return;
    const measured = measuredTranscriptRows(list);
    if (
      measured.count > 0 &&
      measured.count < bubbles.length &&
      needsTranscriptFill(measured.height, scrollEl.clientHeight)
    ) {
      setOverscan(Math.min(bubbles.length, overscan * 2));
    }
  }, [measureFill, visible, scrollEl, bubbles, disableVirtualization, overscan, virtualizer.range]);
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = adjustForResize;
  useLayoutEffect(() => {
    if (visible && !disableVirtualization) remeasureRetainedElements(virtualizer);
  }, [visible, disableVirtualization, virtualizer]);

  // Latest bubbles/virtualizer read through refs so published callbacks keep a
  // stable identity across renders.
  const bubblesRef = useRef(bubbles);
  bubblesRef.current = bubbles;
  const virtualizerRef = useRef(virtualizer);
  virtualizerRef.current = virtualizer;

  // Persist the item crossing the viewport top, not only a raw scrollTop.
  // Virtual row estimates can change while a conversation is hidden; the key
  // lets restoration follow the same bubble as those estimates settle.
  useEffect(() => {
    if (!scrollEl || !conversationId || nativeActive) return;
    const save = () => {
      if (
        !visible ||
        scrollEl.clientHeight === 0 ||
        scrollEl.closest("[hidden], [inert]") ||
        !historyReady ||
        storeConvId !== conversationId ||
        restoringRef.current === conversationId
      )
        return;
      if (!readingHistoryRef.current && isTranscriptAtBottom(scrollEl)) {
        const snapshot = { atBottom: true } as const;
        latestSnapshotRef.current = { conversationId, snapshot };
        rememberTranscriptView(conversationId, snapshot, readerScope, viewId);
        return;
      }
      const top = scrollEl.scrollTop;
      const anchor = virtualizerRef.current.getVirtualItemForOffset(top);
      const bubble = anchor ? bubblesRef.current[anchor.index] : undefined;
      const snapshot = captureTranscriptViewSnapshot({
        atBottom: false,
        scrollTop: top,
        anchor:
          anchor && bubble
            ? {
                key: bubbleKey(bubble),
                start: anchor.start,
                itemId: transcriptBubbleAnchorId(bubble),
              }
            : undefined,
      });
      latestSnapshotRef.current = { conversationId, snapshot };
      rememberTranscriptView(conversationId, snapshot, readerScope, viewId);
    };
    save();
    scrollEl.addEventListener("scroll", save, { passive: true });
    return () => {
      const latest = latestSnapshotRef.current;
      if (latest?.conversationId === conversationId) {
        rememberTranscriptView(conversationId, latest.snapshot, readerScope, viewId, false);
      }
      scrollEl.removeEventListener("scroll", save);
    };
  }, [
    conversationId,
    scrollEl,
    storeConvId,
    nativeActive,
    visible,
    readerScope,
    viewId,
    readingHistory,
    historyReady,
  ]);

  // Restore only when the coherent deferred snapshot changes conversation.
  // Membership hydration completes before bottom or anchor alignment starts.
  // Mid-scroll mode resolves the saved bubble through the virtualizer on every
  // frame, so estimate-to-measure corrections preserve its viewport position.
  useLayoutEffect(() => {
    if (!visible) {
      restoredSurfaceRef.current = null;
      return;
    }
    if (!scrollEl || !conversationId || !historyReady) return;
    const previous = restoredSurfaceRef.current;
    restoredSurfaceRef.current = { conversationId, scrollEl, scope: readerScope, viewId };
    // Closing search/deep-link navigation keeps the location the reader found.
    if (
      messageId ||
      hasTranscriptScrollOwner(scrollEl) ||
      (previous?.conversationId === conversationId &&
        previous.scrollEl === scrollEl &&
        previous.scope === readerScope &&
        previous.viewId === viewId)
    )
      return;
    const c = ctxRef.current;
    const checkpoint = readTranscriptReaderCheckpoint(conversationId, viewId, readerScope);
    const saved = checkpoint?.snapshot;
    const recovery = new AbortController();
    restoringRef.current = conversationId;
    let frame = 0;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      recovery.abort();
      if (restoringRef.current === conversationId) restoringRef.current = null;
      cancelAnimationFrame(frame);
      for (const type of RESTORE_CANCEL_EVENTS) {
        scrollEl.removeEventListener(type, finish);
      }
    };
    for (const type of RESTORE_CANCEL_EVENTS) {
      scrollEl.addEventListener(type, finish, { passive: true });
    }

    const cleanup = () => {
      // An interrupted mount has not restored the surface (including StrictMode replay).
      if (!done) restoredSurfaceRef.current = null;
      finish();
    };
    const hydrate = checkpoint
      ? restoreTranscriptReaderCheckpoint(
          conversationId,
          checkpoint,
          recovery.signal,
          readerScope,
          viewId,
        )
      : Promise.resolve(true);

    if (!saved || saved.atBottom) {
      const pinBottom = () => {
        if (done) return;
        if (hasTranscriptScrollOwner(scrollEl)) {
          finish();
          return;
        }
        c.state.isAtBottom = true;
        c.state.escapedFromLock = false;
        scrollEl.scrollTop = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight - 1);
        void c.scrollToBottom("instant");
      };
      void hydrate
        .then((ready) => {
          if (done) return;
          if (!ready) {
            finish();
            return;
          }
          pinBottom();
          frame = requestAnimationFrame(() => {
            pinBottom();
            if (!done) frame = requestAnimationFrame(finish);
          });
        })
        .catch((error) => {
          if (!done) {
            console.error("Transcript reader recovery failed", error);
            finish();
          }
        });
      return cleanup;
    }

    c.stopScroll();
    let deadline = Infinity;
    const pinAnchor = () => {
      if (hasTranscriptScrollOwner(scrollEl)) {
        finish();
        return;
      }
      scrollEl.scrollTop = resolveTranscriptViewOffset(saved, (key) => {
        const index = bubblesRef.current.findIndex(
          (bubble) =>
            bubbleKey(bubble) === key ||
            (!!saved.anchorItemId && transcriptBubbleContainsItem(bubble, saved.anchorItemId)),
        );
        return index < 0 ? undefined : virtualizerRef.current.measurementsCache[index]?.start;
      });
    };
    const tick = () => {
      if (done || restoringRef.current !== conversationId) return;
      if (performance.now() >= deadline) {
        finish();
        return;
      }
      pinAnchor();
      if (!done) frame = requestAnimationFrame(tick);
    };
    void hydrate
      .then((ready) => {
        if (done) return;
        if (!ready) {
          finish();
          return;
        }
        deadline = performance.now() + SCROLL_RESTORE_BUDGET_MS;
        pinAnchor();
        frame = requestAnimationFrame(tick);
      })
      .catch((error) => {
        if (!done) {
          console.error("Transcript reader recovery failed", error);
          finish();
        }
      });
    return cleanup;
  }, [conversationId, scrollEl, messageId, visible, readerScope, viewId, historyReady]);

  const scrollToItem = useCallback(
    (itemId: string, mountOnly = false, approach = false, byBubbleKey = false): boolean => {
      const index = bubblesRef.current.findIndex((b) =>
        byBubbleKey
          ? bubbleKey(b) === itemId
          : (b.kind === "user" && (b.itemId === itemId || b.aliases?.includes(itemId))) ||
            (b.kind === "subagent_activity" && subagentCardItemIds(b.data).includes(itemId)) ||
            (b.kind === "assistant" &&
              (b.responseId === itemId ||
                b.items.some(
                  (item) =>
                    item.kind === "subagent_activity" &&
                    subagentCardItemIds(item.data).includes(itemId),
                ))),
      );
      if (index < 0) return false;
      const c = ctxRef.current;
      c.stopScroll();
      c.state.isAtBottom = false;
      c.state.escapedFromLock = true;
      if (mountOnly) {
        // Search owns subsequent measurement correction and cancellation.
        // Avoid starting the virtualizer's independent index-reconcile loop.
        virtualizerRef.current.cancelScroll();
        const offset = virtualizerRef.current.getOffsetForIndex(
          index,
          approach ? "center" : "auto",
        )?.[0];
        const pane = virtualizerRef.current.scrollElement;
        if (offset !== undefined)
          c.state.scrollTop = approach && pane ? transcriptJumpStart(pane, offset) : offset;
      } else virtualizerRef.current.scrollToIndex(index, { align: "center" });
      return true;
    },
    [],
  );
  const cancelPendingScroll = useCallback(() => virtualizerRef.current.cancelScroll(), []);

  const totalSize = virtualizer.getTotalSize();
  // Keep the last frame's height through intermediate commits. Removing a
  // preview before inserting its answer can otherwise clamp scrollTop, even
  // when the replacement has the same height but a different row key.
  useLayoutEffect(() => {
    const list = wrapperRef.current;
    if (!list || disableVirtualization || !visible) return;
    const frame = requestAnimationFrame(() => {
      list.style.minHeight = `${totalSize}px`;
    });
    return () => cancelAnimationFrame(frame);
  }, [totalSize, disableVirtualization, visible, conversationId]);
  useLayoutEffect(() => {
    const list = wrapperRef.current;
    return () => {
      list?.style.removeProperty("min-height");
    };
  }, [disableVirtualization, visible, conversationId]);
  const range = virtualizer.range;
  const virtualItems = virtualizer.getVirtualItems();
  const firstItem = virtualItems[0];
  const firstMountedKey = firstItem?.key;
  const rangeCommit = useRef<"measure" | "resume-native" | null>(null);
  useInsertionEffect(() => {
    if (
      !nativeReaderAnchoring ||
      !scrollEl?.hasAttribute("data-transcript-reading-backward") ||
      hasTranscriptScrollOwner(scrollEl)
    )
      return;
    // Replacing the leading spacer with real rows moves the rows' container.
    // Let the virtualizer own that commit; Chromium can otherwise anchor to the moving container.
    rangeCommit.current = scrollEl.hasAttribute("data-native-reader-anchoring")
      ? "resume-native"
      : "measure";
    scrollEl.removeAttribute("data-native-reader-anchoring");
  }, [scrollEl, nativeReaderAnchoring, firstMountedKey, firstBubbleKey]);

  // The user turn owning the viewport midpoint, from the virtualizer's model —
  // NOT the windowed DOM. `getVirtualItemForOffset` maps a scroll offset to a
  // bubble index across ALL items (mounted or not), so a turn whose row is
  // unmounted above OR below the viewport is still resolved correctly; the
  // active turn is the nearest user bubble at or before that index.
  const activeTurnId = useMemo(() => {
    const scrollOffset = virtualizer.scrollOffset;
    if (scrollOffset === null || bubbles.length === 0) return null;
    const viewport = scrollEl?.clientHeight ?? 0;
    const midItem = virtualizer.getVirtualItemForOffset(scrollOffset + viewport / 2);
    return activeTurnIdAtBubbleIndex(bubbles, midItem?.index ?? bubbles.length - 1);
    // `range` and `totalSize` are deps so the active turn recomputes as the
    // window scrolls and as measurements settle; `scrollOffset` alone isn't a
    // render trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bubbles, scrollEl, range, totalSize, virtualizer]);

  // Older-history prepend compensation. Native scroll anchoring is off for
  // this scroller, so it can't hold the read position across a prepend.
  // Snapshot every mounted row's offset each render; when a
  // prepend lands, restore scrollTop so the topmost snapshotted row that still
  // exists keeps its pre-prepend viewport position. A bubble the page renamed
  // is skipped when any other row survives, and otherwise held by its bottom
  // edge: the page grew it at its top (the turn's earlier items), and what the
  // reader sees below it aligns to that edge, not to its start. Measured purely
  // from the virtualizer, so content above the list is irrelevant.
  const snapshotRows = () =>
    virtualizer
      .getVirtualItems()
      .flatMap((item) =>
        typeof item.key === "string" ? [{ key: item.key, start: item.start, end: item.end }] : [],
      );
  if (!prependCommitRef.current) rowSnapshotRef.current = snapshotRows();
  useLayoutEffect(() => {
    // react-virtual skips its mount-time measurement while the pane counts as
    // scrolling and leaves it to a ResizeObserver that fires after paint — so
    // rows a page lands mid-scroll would paint at the 280px estimate, then
    // snap. Measure them now instead (resizeItem has no such skip), along with
    // the renamed rows the page grew; with the prepend flag still set the
    // library adjusts nothing, the hold below works from real sizes, and the
    // re-render this queues lands before paint.
    const wrapper = wrapperRef.current;
    if (visible && wrapper && (prependCommitRef.current || rangeCommit.current)) {
      for (const node of wrapper.querySelectorAll<HTMLElement>("[data-index]")) {
        const key = node.dataset.bubbleKey;
        if (key === undefined) continue;
        if (virtualizer.itemSizeCache.has(key) && !renamedRowKeysRef.current.has(key)) continue;
        if (node.getClientRects().length > 0)
          virtualizer.resizeItem(Number(node.dataset.index), node.getBoundingClientRect().height);
      }
    }
    const recoveredInsertion = recoveryInsertionRef.current;
    recoveryInsertionRef.current = false;
    prependCommitRef.current = false;
    virtualizer.shouldAdjustScrollPositionOnItemSizeChange = adjustForResize;
    const firstKey = bubbles.length > 0 ? bubbleKey(bubbles[0]!) : undefined;
    const prevFirstKey = prevFirstKeyRef.current;
    const prevSnapshot = rowSnapshotRef.current;
    prevFirstKeyRef.current = firstKey;
    // The rows as measured in this commit, for the next prepend.
    rowSnapshotRef.current = snapshotRows();
    // The virtualizer holds the row inside the list. In-flow content above it
    // can still move the list relative to the pane.
    const held = readerBeforePrepend.current;
    readerPrependRef.current = null;
    readerBeforePrepend.current = null;
    if (anchoredPrepend && scrollEl && held && wrapper?.contains(held.node)) {
      const shift =
        held.node.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top - held.top;
      if (Math.abs(shift) >= 1) ctxRef.current.state.scrollTop = scrollEl.scrollTop + shift;
    }
    // Only a prepend (grew or was renamed at the top, some earlier row still
    // present). A switch replaces the list (no row survives) — handled by the
    // mount scroll-to-bottom. Streaming appends leave the first key unchanged.
    if (
      !visible ||
      !scrollEl ||
      anchoredPrepend ||
      hasTranscriptScrollOwner(scrollEl) ||
      prevFirstKey === undefined ||
      (firstKey === prevFirstKey && !recoveredInsertion)
    )
      return;
    const indexByKey = new Map(bubbles.map((bubble, index) => [rowKey(bubble), index]));
    const survivors = prevSnapshot.filter((row) => indexByKey.has(row.key));
    const unrenamed = survivors.find((row) => !renamedRowKeysRef.current.has(row.key));
    const anchor = recoveredInsertion
      ? (survivors.find((row) => row.end > scrollEl.scrollTop) ?? survivors[0])
      : (unrenamed ?? survivors[0]);
    // No survivor means a conversation switch, not a prepend.
    if (!anchor) return;
    // Older history is the opposite of the bottom: release the lock so
    // StickToBottom doesn't answer the growth by snapping back down. Every
    // prepend, even one that renames the only mounted bubble — a transcript too
    // short to scroll fires no scroll event on wheel-up, so nothing else has
    // released it by the time the page that makes it scrollable lands.
    const c = ctxRef.current;
    c.stopScroll();
    c.state.isAtBottom = false;
    c.state.escapedFromLock = true;
    // Offsets are only rebuilt on the next read of the virtual items; read them
    // now so the anchor's offset reflects the sizes measured above. Read the raw
    // measurement — getOffsetForIndex is a scroll target and clamps to the
    // scrollable range, which on a transcript that only just outgrew its
    // viewport would shortchange the hold.
    virtualizer.getVirtualItems();
    const measured = virtualizer.measurementsCache[indexByKey.get(anchor.key)!];
    if (measured === undefined) return;
    const delta =
      recoveredInsertion || unrenamed ? measured.start - anchor.start : measured.end - anchor.end;
    if (delta <= 0) return;
    // A transcript shorter than its viewport has no offset to hold yet.
    if (scrollEl.scrollHeight - scrollEl.clientHeight <= 1) return;
    // Write the offset through StickToBottom's state so it doesn't read the
    // write as a reader scroll.
    c.state.scrollTop = scrollEl.scrollTop + delta;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bubbles, scrollEl, virtualizer, visible, firstMountedKey]);

  // Publish geometry (scroll handle, active turn, range nonce) up to the rail
  // and spacer. rangeNonce bumps on any mounted-range change so a windowed-out
  // spacer anchor that has remounted gets a fresh measure.
  const rangeNonce = (range?.startIndex ?? -1) * 100003 + (range?.endIndex ?? -1);
  const displayVersion = useMemo(() => ({ bubbles, rangeNonce }), [bubbles, rangeNonce]);
  useTranscriptConvergenceDisplay(
    wrapperRef,
    conversationId,
    visible,
    displayVersion,
    scrollEl,
    diagnosticBlocks,
  );
  useEffect(() => {
    onGeometryChange({ scrollToItem, cancelPendingScroll, activeTurnId, rangeNonce });
  }, [onGeometryChange, scrollToItem, cancelPendingScroll, activeTurnId, rangeNonce]);

  const nativeReaderRowRef = useRef<HTMLElement | null>(null);
  const nativeReaderFrameRef = useRef(0);
  const syncNativeReader = useCallback(() => {
    if (!scrollEl) return;
    const previous = nativeReaderRowRef.current;
    let reader: HTMLElement | null = null;
    const canAnchor = () =>
      nativeReaderAnchoring &&
      visible &&
      scrollEl.hasAttribute("data-transcript-reading-backward") &&
      !restoringRef.current &&
      !prependCommitRef.current &&
      !hasTranscriptScrollOwner(scrollEl) &&
      !(followAtBottom && !ctxRef.current.state.escapedFromLock) &&
      scrollEl.scrollTop > 0;
    if (canAnchor()) {
      const viewport = scrollEl.getBoundingClientRect();
      const selection = scrollEl.ownerDocument.getSelection();
      if (!selection || selection.isCollapsed || !scrollEl.contains(selection.anchorNode)) {
        const isVisible = (row: HTMLElement) => {
          const bounds = row.getBoundingClientRect();
          return (
            bounds.height > 0 && bounds.top >= viewport.top && bounds.bottom <= viewport.bottom
          );
        };
        reader =
          previous?.isConnected && wrapperRef.current?.contains(previous) && isVisible(previous)
            ? previous
            : (Array.from(
                wrapperRef.current?.querySelectorAll<HTMLElement>("[data-bubble-key]") ?? [],
              ).find(isVisible) ?? null);
      }
    }
    if (previous !== reader) {
      previous?.removeAttribute("data-native-reading-row");
      reader?.setAttribute("data-native-reading-row", "");
      nativeReaderRowRef.current = reader;
    }
    if (reader && rangeCommit.current === "resume-native") {
      // Row measurements and any scroll correction have committed. Keep delayed resizes anchored.
      scrollEl.setAttribute("data-native-reader-anchoring", "");
    } else if (!reader) {
      cancelAnimationFrame(nativeReaderFrameRef.current);
      nativeReaderFrameRef.current = 0;
      scrollEl.removeAttribute("data-native-reader-anchoring");
    } else if (
      !nativeReaderFrameRef.current &&
      !scrollEl.hasAttribute("data-native-reader-anchoring")
    ) {
      // Let the first reader movement commit its measured range with the existing correction.
      nativeReaderFrameRef.current = requestAnimationFrame(() => {
        nativeReaderFrameRef.current = requestAnimationFrame(() => {
          nativeReaderFrameRef.current = 0;
          if (canAnchor() && nativeReaderRowRef.current?.isConnected)
            scrollEl.setAttribute("data-native-reader-anchoring", "");
        });
      });
    }
  }, [scrollEl, nativeReaderAnchoring, visible, followAtBottom]);
  useLayoutEffect(() => {
    syncNativeReader();
    rangeCommit.current = null;
  });
  useLayoutEffect(() => {
    if (!scrollEl || !nativeReaderAnchoring) return;
    scrollEl.addEventListener("scroll", syncNativeReader, { passive: true });
    scrollEl.ownerDocument.addEventListener("selectionchange", syncNativeReader);
    return () => {
      scrollEl.removeEventListener("scroll", syncNativeReader);
      scrollEl.ownerDocument.removeEventListener("selectionchange", syncNativeReader);
      cancelAnimationFrame(nativeReaderFrameRef.current);
      nativeReaderFrameRef.current = 0;
      scrollEl.removeAttribute("data-native-reader-anchoring");
      nativeReaderRowRef.current?.removeAttribute("data-native-reading-row");
      nativeReaderRowRef.current = null;
    };
  }, [scrollEl, conversationId, nativeReaderAnchoring, syncNativeReader]);

  if (disableVirtualization) {
    return (
      <div ref={wrapperRef} data-transcript-bubbles="" className="flex w-full flex-col gap-4">
        {bubbles.map((bubble, index) => (
          <BubbleView
            recoveryDisabled={recoveryDisabled}
            key={rowKey(bubble)}
            bubble={bubble}
            isLastAssistant={index === lastAssistantIndex}
            showsWorking={showsWorking && index === lastAssistantIndex}
            suppressLiveActivity={suppressLiveActivity}
            actionsPersistent={
              index === lastMessageIndex && bubble.kind === "assistant" && sessionIdle
            }
          />
        ))}
      </div>
    );
  }

  // Keep measured rows in flow for native text selection and browser anchoring.
  const lastItem = virtualItems.at(-1);
  const leadingSpace = firstItem ? firstItem.start - scrollMargin : 0;
  const trailingSpace = lastItem ? totalSize - (lastItem.end - scrollMargin) : totalSize;
  const rows = virtualItems.map((item) => {
    const bubble = bubbles[item.index];
    if (!bubble) return null;
    return (
      <div
        key={rowKey(bubble)}
        data-index={item.index}
        data-bubble-key={rowKey(bubble)}
        ref={virtualizer.measureElement}
        className="relative"
      >
        <BubbleView
          recoveryDisabled={recoveryDisabled}
          bubble={bubble}
          isLastAssistant={item.index === lastAssistantIndex}
          showsWorking={showsWorking && item.index === lastAssistantIndex}
          suppressLiveActivity={suppressLiveActivity}
          actionsPersistent={
            item.index === lastMessageIndex && bubble.kind === "assistant" && sessionIdle
          }
        />
      </div>
    );
  });
  if (nativeReaderAnchoring) {
    return (
      <div
        ref={wrapperRef}
        data-transcript-bubbles=""
        className="flex w-full flex-col transition-none"
      >
        <div
          aria-hidden="true"
          data-virtual-spacer="before"
          style={{ height: Math.max(0, leadingSpace), flexShrink: 0 }}
        />
        <div
          data-virtual-reader-rows=""
          className="flex w-full flex-col"
          style={{ rowGap: ROW_GAP_PX }}
        >
          {rows}
        </div>
        <div
          aria-hidden="true"
          data-virtual-spacer="after"
          style={{ height: Math.max(0, trailingSpace), flexShrink: 0 }}
        />
      </div>
    );
  }
  return (
    <div
      ref={wrapperRef}
      data-transcript-bubbles=""
      className="flex w-full flex-col transition-none"
      style={{ rowGap: ROW_GAP_PX, paddingTop: leadingSpace, paddingBottom: trailingSpace }}
    >
      {rows}
    </div>
  );
});

export const Transcript = memo(function Transcript(props: TranscriptProps) {
  const store = useConversationChatStore();
  const conversationId = store((state) => state.conversationId);
  const viewId = useResourceViewId() ?? conversationId ?? undefined;
  const scope = transcriptReaderScope();
  const owner = useMemo(() => ({ conversationId, viewId, scope }), [conversationId, viewId, scope]);
  return (
    <TranscriptReaderContext.Provider value={owner}>
      <TranscriptImpl {...props} />
    </TranscriptReaderContext.Provider>
  );
});
