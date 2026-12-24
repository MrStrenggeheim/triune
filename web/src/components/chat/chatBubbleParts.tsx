import { mergeStartupInputReceipts, type RetainedInputReceipt } from "@/lib/startupInputReceipts";
import { projectPeerDeliveryIssues } from "@/lib/peerMessagePlacement";
import { restoreStartupInputText } from "@/lib/quoteDraftDestinations";
import {
  claimTranscriptScrollOwner,
  hasTranscriptScrollOwner,
  useTranscriptDisclosureAnchor,
} from "@/hooks/useTranscriptDisclosureAnchor";
import {
  animateTranscriptScroll,
  focusTranscriptAfterEdgeActivation,
  isTranscriptAtBottom,
  watchTranscriptScrollInput,
} from "@/lib/chatScrollPreference";
import { useResourceViewId } from "@/lib/panelFolder";
import {
  TranscriptReaderContext,
  transcriptReaderScope,
  useTranscriptDisclosureState,
} from "@/lib/transcriptReaderCheckpoint";
import { markInputLifecycle } from "@/lib/inputDiagnostics";
import { ContentSkeleton, OperationStatus } from "@/components/ui/loading";
// Modified for Triune.
import { useWorkbenchActions } from "@/workbench/WorkbenchContext";
import { isForkItem } from "@/workbench/durableSubchat";
import { useConversationChatStore } from "@/workbench/ScopedChatStore";
import { ChatAttachment } from "@/components/ChatAttachment";
import { ChatSearchRevealContext } from "@/lib/chatSearchHighlights";
// Bubble rendering, scroll helpers, and the working-indicator cluster for the
// chat transcript. Extracted from ChatPage.tsx so <Transcript> can import them
// without the ChatPage ↔ Transcript module cycle. ChatPage re-exports these for
// existing importers (tests + components) and imports back the few it renders.
import {
  createContext,
  Fragment,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import {
  ArrowUpIcon,
  CheckIcon,
  ClockIcon,
  CopyIcon,
  FileDiffIcon,
  ImageIcon,
  Link2Icon,
  SplitIcon,
} from "lucide-react";
import { Chip } from "@/components/ui/chip";
import { ComposerMentionChip } from "@/components/composer/ComposerMentionChip";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { TooltipButton, Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { userColor, userColorTint, userInitials } from "@/lib/userBadge";
import {
  Message,
  MessageActions,
  MessageAction,
  MessageContent,
  type MessageResponseProps,
} from "@/components/ai-elements/message";
import { Shimmer } from "@/components/ai-elements/shimmer";
import {
  BlockRenderer,
  FilePathAwareMessageResponse,
  rendersOnlyWorkedFold,
} from "@/components/blocks/BlockRenderer";
import {
  CompactionMarker,
  CONTINUE_TURN_ERROR_CODES,
  ErrorBanner,
  RoutingDecisionCard,
} from "@/components/blocks/StatusBlocks";
import { SystemMessageView } from "@/components/blocks/SystemMessage";
import { QuestionBatchCard } from "@/components/blocks/QuestionBatchCard";
import { isDeclinedQuestionInput } from "@/lib/questionBatches";
import { SubagentActivityMessage } from "@/components/blocks/SubagentActivityMessage";
import { parseSystemMessage } from "@/lib/systemMessage";
import { Button } from "@/components/ui/button";
import { BrandLogo } from "@/components/BrandLogo";
import { cn } from "@/lib/utils";
import { mentionItemPath, type MentionItem } from "@/lib/composerMentions";
import type { AnyBlock, ImageContentBlock, MessageContentBlock } from "@/lib/blocks";
import {
  ELICITATION_RESPONSE_PREFIX,
  hasPendingOwnElicitation,
  imagePreview,
  isTextBlock,
  keyedAttachments,
} from "@/lib/blocks";
import {
  type Bubble,
  type RenderItem,
  bubblesEqual,
  buildBubbles,
  createBubbleCache,
  mergePlacedPendingBubbles,
} from "@/lib/renderItems";
import { PeerMessage } from "@/components/blocks/PeerMessage";
import { castAskUserQuestionPayload, parseAskUserQuestionPreview } from "@/lib/askUserQuestion";
import { messageInputKind, type MessageCommunication } from "@/lib/messageCommunication";
import { Link } from "@/lib/routing";
import { getCurrentAuthorId } from "@/lib/identity";
import { QueryClientContext } from "@tanstack/react-query";
import { useAgentTurnChoices, useAvailableCapturedTurns } from "@/hooks/useWorkspaceComparisons";
import {
  ApiError,
  continueFailedTurn,
  retrySession,
  SESSION_HISTORY_PAGE_SIZE,
} from "@/lib/sessionsApi";
import type {
  ConversationState,
  PendingUserMessage,
  TranscriptHistoryWindow,
} from "@/store/chatStore";
import { projectPendingTranscript } from "@/lib/transcriptOrder";
import { conversationRegistry, type ConversationEntry } from "@/store/conversationRegistry";
import { useConversationEntryState } from "@/hooks/useConversationEntryState";
import { useShallow } from "zustand/react/shallow";
import {
  ConversationScopeContext,
  useScopedConversationId,
} from "@/components/chat/conversationScope";
import { useStickToBottomContext } from "use-stick-to-bottom";
import { isSessionScopedDecision, showsRoutingDecisionChip } from "@/lib/routingDecision";
import { useWorkingLabelTick } from "@/hooks/useWorkingLabelTick";
import { useForkDialog } from "@/shell/ForkDialogContext";
import { useTerminalFirst } from "@/shell/TerminalFirstContext";
import { DisabledActionTooltip } from "@/components/DisabledActionTooltip";
import { MediaBatchItems, isVisualAttachment } from "@/components/MediaBatch";
import { InlineImage } from "@/components/SessionImage";
import { copyMarkdown } from "@/lib/copyMarkdown";
import { useFoldAssistantNarration } from "@/lib/foldNarrationPreferences";
import type { SessionStatus } from "@/lib/types";
import {
  MessageFooter,
  formatBubbleTimestamp,
  useCopyMessage,
  useCopyMessageLink,
} from "./MessageFooter";
import {
  TRANSCRIPT_SCROLLBAR_DRAG_EVENT,
  type TranscriptScrollbarDragDetail,
} from "@/pages/TranscriptScrollbar";

// Matches both wordings the native executors emit: "[Attached: <path>]"
// (claude/pi/cursor) and "[Attached file: <path>]" (codex). Capturing group
// is the path. Global so all markers in a message are found / stripped.
const ATTACHED_RE = /\[Attached(?: file)?:\s*([^\]]*)\][ \t]*(?:\r?\n)*/g;

const COLLAPSE_THRESHOLD = 12000;

// Slice a string by threshold and remove corrupted symbols
function sliceByCodePoint(str: string, limit: number): string {
  return str.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "");
}

// Author labels render only in a shared session; ChatPage provides the
// value and UserBubble reads it, so the gate lives in one place.
export const SessionSharedContext = createContext(false);

export function extractUserText(content: MessageContentBlock[]): string {
  return content
    .filter(isTextBlock)
    .map((c) => c.text)
    .join("")
    .replace(ATTACHED_RE, "")
    .trimEnd();
}

// An absolute filesystem path in any form a native executor might materialize
// an upload to: POSIX ("/…"), Windows drive ("C:\…" or "C:/…"), or UNC
// ("\\host\share"). Workspace "@"-mention paths are always relative, so this
// reliably tells a materialized upload apart from a tagged workspace file
// regardless of the host OS the runner happens to be on.
function isAbsolutePath(p: string): boolean {
  return /^(\/|[A-Za-z]:[\\/]|\\\\)/.test(p);
}

/**
 * Pull the paths out of the "[Attached: …]" markers an "@"-mention adds to a
 * user message, so the bubble can show what was attached (the marker text
 * itself is stripped from the rendered text by {@link extractUserText}). A
 * trailing "/" marks a folder. Returns [] for ordinary messages.
 */
function extractAttachedPaths(content: MessageContentBlock[]): MentionItem[] {
  const text = content
    .filter(isTextBlock)
    .map((c) => c.text)
    .join("");
  const out: MentionItem[] = [];
  for (const m of text.matchAll(ATTACHED_RE)) {
    const raw = m[1].trim();
    if (!raw) continue;
    // Absolute path → a materialized upload, already shown via its file block.
    if (isAbsolutePath(raw)) continue;
    // Split a trailing ":start-end" line span back out so the chip can show
    // it without truncation (it's the whole point of a partial-file attach).
    const range = /^(.*):(\d+)-(\d+)$/.exec(raw);
    if (range) {
      out.push({
        path: range[1],
        isDir: false,
        lineRange: { start: Number(range[2]), end: Number(range[3]) },
      });
    } else {
      out.push({ path: raw.replace(/\/$/, ""), isDir: raw.endsWith("/") });
    }
  }
  return out;
}

/** Joins all `kind: "text"` items into a single markdown string for copying. */
export function collectBubbleMarkdown(items: RenderItem[]): string {
  return items
    .filter((item): item is Extract<RenderItem, { kind: "text" }> => item.kind === "text")
    .map((item) => item.text)
    .join("\n\n")
    .trim();
}

const TABLE_SEPARATOR_RE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/;
const DISPLAY_MATH_RE = /(^|\n)\s*(\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\])/;
const MERMAID_FENCE_RE = /^ {0,3}(?:`{3,}|~{3,})mermaid(?:\s|$)/im;

function isMarkdownTableRow(line: string): boolean {
  return line.trim().includes("|");
}

export function containsMarkdownTable(items: RenderItem[]): boolean {
  return items.some((item) => {
    if (item.kind !== "text") return false;
    const lines = item.text.split("\n");
    return lines.some(
      (line, index) =>
        TABLE_SEPARATOR_RE.test(line) &&
        index > 0 &&
        index < lines.length - 1 &&
        isMarkdownTableRow(lines[index - 1] ?? "") &&
        isMarkdownTableRow(lines[index + 1] ?? ""),
    );
  });
}

export function containsDisplayMath(items: RenderItem[]): boolean {
  return items.some((item) => item.kind === "text" && DISPLAY_MATH_RE.test(item.text));
}

export function containsMermaidDiagram(items: RenderItem[]): boolean {
  return items.some((item) => item.kind === "text" && MERMAID_FENCE_RE.test(item.text));
}

export function useTranscriptBubbles({
  conversationId,
  blocks,
  startupReceipts,
  activeResponse,
  interruptedResponseIds,
  pendingUserMessages,
  subagentRoutingOverride,
  sessionStatus,
}: Pick<
  ConversationState,
  | "blocks"
  | "activeResponse"
  | "interruptedResponseIds"
  | "pendingUserMessages"
  | "subagentRoutingOverride"
  | "sessionStatus"
> & { conversationId: string | null; startupReceipts: RetainedInputReceipt[] }): Bubble[] {
  const [cache] = useState(createBubbleCache);
  return useMemo<Bubble[]>(() => {
    const committed = stripGatedSubagentRoutingChips(
      reorderCommittedRequestElicitations(
        buildBubbles(
          projectPendingTranscript(blocks, pendingUserMessages, getCurrentAuthorId()),
          activeResponse,
          cache,
          interruptedResponseIds,
          computeIsWorking(sessionStatus),
        ),
      ),
      subagentRoutingOverride,
    );
    const withPending =
      pendingUserMessages.length === 0
        ? committed
        : mergePendingBubbles(
            committed,
            buildPendingBubbles(pendingUserMessages, getCurrentAuthorId()),
          );
    return projectPeerDeliveryIssues(
      mergeStartupInputReceipts(withPending, startupReceipts, pendingUserMessages),
      conversationId,
    );
  }, [
    startupReceipts,
    conversationId,
    cache,
    blocks,
    activeResponse,
    interruptedResponseIds,
    pendingUserMessages,
    subagentRoutingOverride,
    sessionStatus,
  ]);
}

/** Batch native receipt checks separately from recent runner-only edits. */
export function useConfirmedCaptureBubbles(
  conversationId: string | null,
  bubbles: Bubble[],
  visible: boolean,
): Bubble[] {
  const { revision, nativeIds } = useMemo(() => {
    const candidates = new Map<string, string>();
    const native = new Set<string>();
    for (const bubble of bubbles) {
      if (bubble.kind !== "assistant") continue;
      if (bubble.capturedTurnId) native.add(bubble.capturedTurnId);
      else if (bubble.captureCandidate) {
        candidates.set(bubble.captureCandidate.turnId, bubble.captureCandidate.revision);
      }
    }
    return {
      revision: candidates.size ? JSON.stringify([...candidates].sort()) : undefined,
      nativeIds: [...native],
    };
  }, [bubbles]);
  const choices = useAgentTurnChoices(
    conversationId ?? undefined,
    "",
    visible && !!revision,
    revision,
  );
  const available = useAvailableCapturedTurns(conversationId, nativeIds, visible);
  return useMemo(() => {
    if (!nativeIds.length && !revision) return bubbles;
    const saved = new Set(available);
    const confirmed = new Set(
      revision && choices.isSuccess && !choices.isPlaceholderData
        ? choices.data.turns.filter((turn) => turn.has_changes === true).map((turn) => turn.id)
        : [],
    );
    return bubbles.map((bubble) => {
      if (bubble.kind !== "assistant") return bubble;
      if (bubble.capturedTurnId)
        return saved.has(bubble.capturedTurnId) ? bubble : { ...bubble, capturedTurnId: undefined };
      return bubble.captureCandidate && confirmed.has(bubble.captureCandidate.turnId)
        ? { ...bubble, capturedTurnId: bubble.captureCandidate.turnId }
        : bubble;
    });
  }, [
    bubbles,
    choices.data,
    choices.isSuccess,
    choices.isPlaceholderData,
    revision,
    nativeIds,
    available,
  ]);
}

/**
 * Build optimistic user bubbles from the pending-send queue.
 *
 * Author priority per bubble: `p.author` (captured at send time for
 * fresh sends, or from the snapshot's `created_by` for replayed entries)
 * falls back to `selfAuthor` (the current viewer's identity).
 *
 * @param pending - the queued optimistic sends, in FIFO order.
 * @param selfAuthor - the viewer's attribution id, or null.
 */
export function buildPendingBubbles(
  pending: PendingUserMessage[],
  selfAuthor: string | null,
): Bubble[] {
  return pending.map((p) => {
    const author = p.author ?? selfAuthor;
    return {
      kind: "user",
      userAuthored: !p.communication,
      // No server item id yet; tempId keeps React keys stable until promotion.
      itemId: p.tempId,
      ...(p.itemId ? { itemId: p.itemId, stableKey: p.tempId } : {}),
      ...(p.position !== undefined ? { position: p.position } : {}),
      ...(p.anchor ? { anchor: p.anchor } : {}),
      pending: true,
      ...(p.communication ? { communication: p.communication } : {}),
      ...(p.sentMidTurn ? { awaitingAgent: true } : {}),
      ...(p.deliveryUnconfirmed ? { deliveryUnconfirmed: true } : {}),
      content: p.content,
      ...(author !== null ? { createdBy: author } : {}),
      // Stamped once at send time; absent for snapshot-replayed entries,
      // which show no timestamp rather than a re-stamped render time.
      ...(p.createdAtS !== undefined ? { createdAtS: p.createdAtS } : {}),
    };
  });
}

// A committed bubble that exists ONLY to render one or more
// REQUEST-phase policy elicitation cards. See mergePendingBubbles /
// reorderCommittedRequestElicitations for how the prompt stays above the card.
function isStandaloneElicitationBubble(bubble: Bubble): boolean {
  return (
    bubble.kind === "assistant" &&
    bubble.responseId.startsWith(ELICITATION_RESPONSE_PREFIX) &&
    bubble.items.length > 0 &&
    bubble.items.every(
      (it) => it.kind === "elicitation" && (it.phase === "request" || it.phase === "pre_tool_use"),
    )
  );
}

// Pull a committed REQUEST-phase elicitation card below the user message
// it gated. Returns the input array unchanged (same reference) when no swap
// applies, so the memo stays stable.
export function reorderCommittedRequestElicitations(committed: Bubble[]): Bubble[] {
  let result: Bubble[] | null = null;
  for (let i = 0; i < committed.length - 1; i += 1) {
    if (isStandaloneElicitationBubble(committed[i]!) && committed[i + 1]!.kind === "user") {
      if (result === null) result = [...committed];
      const card = result[i]!;
      result[i] = result[i + 1]!;
      result[i + 1] = card;
    }
  }
  return result ?? committed;
}

// Insertion point above a run of create-time routing chips that STARTS the
// committed timeline.
function liftAboveCreateRoutingChips(committed: Bubble[], end: number): number {
  let start = end;
  while (start > 0) {
    const chip = committed[start - 1]!;
    if (chip.kind !== "routing_decision" || !isSessionScopedDecision(chip.routing?.scope)) break;
    start -= 1;
  }
  return start === 0 ? start : end;
}

// Place optimistic pending user bubbles into the committed timeline, keeping
// the prompt above a trailing REQUEST-phase card or create-time routing chip.
export function mergePendingBubbles(committed: Bubble[], pending: Bubble[]): Bubble[] {
  if (pending.length === 0) return committed;
  if (pending.some((bubble) => bubble.position !== undefined || bubble.anchor))
    return mergePlacedPendingBubbles(committed, pending);
  let insertAt = committed.length;
  while (insertAt > 0 && isStandaloneElicitationBubble(committed[insertAt - 1]!)) {
    insertAt -= 1;
  }
  insertAt = liftAboveCreateRoutingChips(committed, insertAt);
  if (insertAt === committed.length) return [...committed, ...pending];
  return [...committed.slice(0, insertAt), ...pending, ...committed.slice(insertAt)];
}

type ElicitationItem = Extract<RenderItem, { kind: "elicitation" }>;

// A pending elicitation is unanswered — only these float to the bottom.
function isPendingElicitation(item: RenderItem): item is ElicitationItem {
  return item.kind === "elicitation" && item.status === "pending";
}

// Pending elicitation cards float to the bottom of the chat. Collect them in
// document order — oldest first, so the newest sits last, closest to composer.
export function collectPendingElicitations(bubbles: Bubble[]): ElicitationItem[] {
  const pending: ElicitationItem[] = [];
  for (const bubble of bubbles) {
    if (bubble.kind !== "assistant") continue;
    for (const item of bubble.items) {
      if (isPendingElicitation(item)) pending.push(item);
    }
  }
  return pending;
}

// Drop the pending elicitation cards from the transcript bubbles so they
// don't render twice. Returns the input array unchanged when nothing is
// pending, so the memo stays stable.
export function stripPendingElicitations(bubbles: Bubble[]): Bubble[] {
  let result: Bubble[] | null = null;
  for (let i = 0; i < bubbles.length; i += 1) {
    const bubble = bubbles[i]!;
    if (bubble.kind !== "assistant" || !bubble.items.some(isPendingElicitation)) continue;
    if (result === null) result = [...bubbles];
    result[i] = { ...bubble, items: bubble.items.filter((it) => !isPendingElicitation(it)) };
  }
  return result ?? bubbles;
}

// Hide the sub-agent spawn chips of a session whose sub-agent routing is not
// "on". Returns the input array unchanged when nothing is hidden, so the memo
// stays stable.
export function stripGatedSubagentRoutingChips(
  bubbles: Bubble[],
  subagentRoutingOverride: "on" | "off" | null,
): Bubble[] {
  if (subagentRoutingOverride === "on") return bubbles;
  const shown = bubbles.filter(
    (b) =>
      b.kind !== "routing_decision" ||
      showsRoutingDecisionChip(b.routing?.scope, subagentRoutingOverride),
  );
  return shown.length === bubbles.length ? bubbles : shown;
}

// Whether a user bubble should carry the author's avatar badge (and the
// author-tinted background): only in a shared session, only when a human
// author is attached, and NEVER on the viewer's own messages.
export function shouldShowAuthorBadge(
  author: string | undefined,
  viewerId: string | null,
  isSessionShared: boolean,
): boolean {
  return isSessionShared && author !== undefined && author !== viewerId;
}

export function computeIsWorking(sessionStatus: SessionStatus): boolean {
  return sessionStatus === "running" || sessionStatus === "waiting";
}

/** Stable React key per bubble. */
export function bubbleKey(bubble: Bubble): string {
  // Prefer stableKey (the optimistic temp id) for promoted user bubbles
  // so the key holds steady across the optimistic→committed swap on
  // `session.input.consumed` — a changing key remounts the node (flink).
  if (bubble.kind === "user") return `user:${bubble.stableKey ?? bubble.itemId}`;
  if (bubble.kind === "compaction_loading") return `compaction_loading:${bubble.itemId}`;
  if (bubble.kind === "compaction") return `compaction:${bubble.itemId}`;
  if (bubble.kind === "routing_decision") return `routing_decision:${bubble.itemId}`;
  if (bubble.kind === "peer_delivery_notice") return `peer_delivery_notice:${bubble.itemId}`;
  if (bubble.kind === "subagent_activity") {
    const resource = bubble.data.resource as Record<string, unknown> | undefined;
    return `subagent_activity:${typeof resource?.card_key === "string" ? resource.card_key : bubble.itemId}`;
  }
  return `assistant:${bubble.stableId}`;
}

/**
 * Playful labels the idle-but-busy indicator rotates through (one per
 * `ROTATE_MS`). Index 0 MUST stay "Working…": it's the label a fresh tick
 * (and every unit test) lands on.
 */
export const WORKING_MESSAGES = [
  "Working…",
  "Cooking…",
  "Crunching…",
  "Tinkering…",
  "Pondering…",
  "Brewing…",
  "Noodling…",
  "Wrangling…",
  "Conjuring…",
  "Assembling…",
  "Percolating…",
  "Untangling…",
  "Scheming…",
  "Finagling…",
  "Whirring…",
  "Puzzling…",
] as const;

/**
 * Busy only because background tasks outlive a FINISHED turn. While the turn
 * is still active (`agentWorking`) the shimmer wins.
 */
export function isBackgroundTasksOnly(
  bgCount: number,
  blockedOn: string | null,
  agentWorking: boolean,
): boolean {
  return !agentWorking && !blockedOn && bgCount > 0;
}

/**
 * Whether the agent's own turn is in progress — server `running`/`waiting`, or
 * a local send in flight.
 */
export function computeIsTurnActive(sessionStatus: SessionStatus, localSending: boolean): boolean {
  return computeIsWorking(sessionStatus) || localSending;
}

/**
 * The label shown next to the working shimmer. When the agent is parked on a
 * dialog (`blockedOn`) it says so; otherwise it rotates through
 * `WORKING_MESSAGES` by wall-clock `tick`.
 *
 * @param options.answerableInChat - A pending chat card can answer the block.
 * @param options.terminalView - The Chat/Terminal toggle reaches the agent's terminal.
 */
export function workingIndicatorLabel(
  tick = 0,
  blockedOn: string | null = null,
  { answerableInChat = false, terminalView = false } = {},
): string {
  if (blockedOn) {
    // A "dialog open" block lives only in the terminal tab, so point the user
    // there to respond rather than leaving the session looking hung.
    if (blockedOn === "dialog open") {
      return "Waiting on a dialog in the terminal. Open the terminal tab to respond.";
    }
    if (answerableInChat) return `Blocked on: ${blockedOn}`;
    const waiting =
      blockedOn === "permission prompt"
        ? "Waiting for your approval in the agent's terminal."
        : `Waiting for you in the agent's terminal (${blockedOn}).`;
    return terminalView ? `${waiting} Open the Terminal view to respond.` : waiting;
  }
  return WORKING_MESSAGES[tick % WORKING_MESSAGES.length]!;
}

type WorkingIndicatorState = Pick<
  ConversationState,
  "turnRetry" | "activeResponse" | "sessionStatus"
>;

function isRateLimitBackoff(state: WorkingIndicatorState): boolean {
  return (
    state.sessionStatus === "running" &&
    state.activeResponse?.state === "streaming" &&
    state.activeResponse.responseId === state.turnRetry?.responseId &&
    state.turnRetry?.reason === "rate_limit"
  );
}

export function WorkingIndicator({
  activityLabel,
  waiting = false,
}: { activityLabel?: string | null; waiting?: boolean } = {}) {
  const useChatStore = useConversationChatStore();
  const scopedConversationId = useContext(ConversationScopeContext);
  const scopedState = useConversationEntryState(
    scopedConversationId,
    useShallow((s) => ({
      backgroundTaskCount: s.backgroundTaskCount,
      blockedOn: s.blockedOn,
      rateLimited: isRateLimitBackoff(s),
      hasOwnPendingElicitation: hasPendingOwnElicitation(s.blocks, scopedConversationId),
      agentWorking: computeIsTurnActive(s.sessionStatus, s.status === "streaming"),
    })),
  );
  const rootRateLimited = useChatStore((s) => !scopedConversationId && isRateLimitBackoff(s));
  const rootBgCount = useChatStore((s) => (scopedConversationId ? 0 : s.backgroundTaskCount));
  const rootBlockedOn = useChatStore((s) => (scopedConversationId ? null : s.blockedOn));
  const rootHasOwnPendingElicitation = useChatStore((s) =>
    scopedConversationId ? false : hasPendingOwnElicitation(s.blocks, s.conversationId),
  );
  const rootAgentWorking = useChatStore((s) =>
    scopedConversationId ? false : computeIsTurnActive(s.sessionStatus, s.status === "streaming"),
  );
  const terminalFirst = useTerminalFirst();
  const bgCount = scopedConversationId ? scopedState.backgroundTaskCount : rootBgCount;
  const blockedOn = scopedConversationId ? scopedState.blockedOn : rootBlockedOn;
  const hasOwnPendingElicitation = scopedConversationId
    ? scopedState.hasOwnPendingElicitation
    : rootHasOwnPendingElicitation;
  const agentWorking = scopedConversationId ? scopedState.agentWorking : rootAgentWorking;
  const rateLimited = scopedConversationId ? scopedState.rateLimited : rootRateLimited;
  const tick = useWorkingLabelTick();
  // Once the turn ends, BackgroundTaskPill owns any remaining shell work.
  if (!rateLimited && isBackgroundTasksOnly(bgCount, blockedOn, agentWorking)) return null;
  const label = rateLimited
    ? "Rate limited. Retrying ..."
    : (!blockedOn && activityLabel) ||
      workingIndicatorLabel(tick, blockedOn, {
        answerableInChat: hasOwnPendingElicitation,
        // The toggle switches to the root session's terminal, not a side chat's.
        terminalView: !scopedConversationId && (terminalFirst?.isTerminalFirst ?? false),
      });
  return (
    <>
      {/* Sole aria-live region: a stable "Working…" or block reason, so the rotating
          label isn't re-announced. The visible shimmer below stays aria-hidden. */}
      <span role="status" aria-live="polite" className="sr-only">
        {rateLimited || blockedOn || activityLabel ? label : "Working…"}
      </span>
      <Message from="assistant" data-testid="working-indicator" aria-hidden="true">
        <MessageContent>
          <div className="flex items-center gap-1.5 py-0.5">
            {!rateLimited && (
              <BrandLogo
                variant="icon"
                className={cn("h-4 w-auto shrink-0", !blockedOn && !waiting && "otto-working")}
              />
            )}
            {rateLimited || blockedOn || waiting ? (
              <span className="text-sm font-mono text-muted-foreground">{label}</span>
            ) : (
              <Shimmer className="text-sm font-mono" duration={1.5}>
                {label}
              </Shimmer>
            )}
          </div>
        </MessageContent>
      </Message>
    </>
  );
}

/**
 * Decide whether to render the main chat's "Working…" indicator.
 *
 * @param showsWorking - True when the session snapshot or local response
 *   state says the main session is still working.
 * @param bubbles - Rendered chat bubbles currently hydrated in the main session.
 * @returns True when the standalone working indicator should render.
 */
export function shouldShowWorkingIndicator(showsWorking: boolean, bubbles: Bubble[]): boolean {
  if (!showsWorking) return false;
  return bubbles[bubbles.length - 1]?.kind !== "compaction_loading";
}

/**
 * Whether an input bubble should be omitted from human turn navigation.
 */
export function isSystemBubble(bubble: Bubble): boolean {
  if (bubble.kind !== "user") return false;
  const kind = messageInputKind(
    bubble.communication,
    bubble.userAuthored || bubble.shellCommand !== undefined,
    bubble.isMeta,
  );
  return kind === "system" || kind === "external";
}

/** Unconsumed human follow-ups have a presentation group, not a new stored order. */
export function partitionAwaitingAgentBubbles(bubbles: Bubble[]) {
  const awaitingAgentBubbles: Bubble[] = [];
  const streamBubbles: Bubble[] = [];
  for (const bubble of bubbles) {
    const awaiting =
      bubble.kind === "user" &&
      bubble.pending &&
      (bubble.awaitingAgent || bubble.deliveryUnconfirmed) &&
      messageInputKind(
        bubble.communication,
        bubble.userAuthored || bubble.shellCommand !== undefined,
        bubble.isMeta,
      ) === "human";
    (awaiting ? awaitingAgentBubbles : streamBubbles).push(bubble);
  }
  return { streamBubbles, awaitingAgentBubbles };
}

export function AwaitingAgentMessages({
  bubbles,
  running = false,
}: {
  bubbles: Bubble[];
  running?: boolean;
}) {
  if (!bubbles.length) return null;
  const unconfirmed = (bubble: Bubble) =>
    !running || (bubble.kind === "user" && !!bubble.deliveryUnconfirmed);
  return (
    <div className="flex w-full flex-col gap-2" data-testid="awaiting-agent-messages">
      {bubbles.map((bubble, index) => {
        const unknown = unconfirmed(bubble);
        return (
          <Fragment key={bubbleKey(bubble)}>
            {(index === 0 || unknown !== unconfirmed(bubbles[index - 1]!)) && (
              <div
                role="status"
                className="ml-auto flex max-w-[95%] items-center gap-1 text-[11px] leading-4 text-muted-foreground"
                data-testid={unknown ? "message-delivery-unconfirmed" : "message-awaiting-agent"}
              >
                <ClockIcon size={12} className="shrink-0" aria-hidden />
                {unknown
                  ? "Delivery unconfirmed. Check the conversation before resending."
                  : "Waiting for the agent to read this"}
              </div>
            )}
            <BubbleView bubble={bubble} />
          </Fragment>
        );
      })}
    </div>
  );
}

const interruptionMarkers = new WeakMap<AnyBlock[], ReadonlySet<string>>();

function hasInterruptionMarker(blocks: AnyBlock[], responseId: string): boolean {
  let responses = interruptionMarkers.get(blocks);
  if (!responses) {
    responses = new Set(
      blocks.flatMap((block) =>
        block.type === "user_message" &&
        messageInputKind(block.communication, block.userAuthored, block.isMeta) === "system" &&
        parseSystemMessage(extractUserText(block.content))?.kind === "interrupted"
          ? [block.ctx.responseId]
          : [],
      ),
    );
    interruptionMarkers.set(blocks, responses);
  }
  return responses.has(responseId);
}

function CompactionLoadingIndicator({ createdAtS }: { createdAtS?: number }) {
  const [elapsed, setElapsed] = useState(0);

  useEffect(() => {
    // Calculate elapsed time from the actual compaction start time (if available)
    // rather than component mount time, so the timer persists across session switches.
    const startTimeMs = createdAtS != null ? createdAtS * 1000 : Date.now();

    const updateElapsed = () => {
      // Clamp: a server-provided start marginally ahead of this client's
      // clock must read as "just started", not a negative count.
      setElapsed(Math.max(0, Math.round((Date.now() - startTimeMs) / 1000)));
    };

    updateElapsed();
    const id = window.setInterval(updateElapsed, 1000);
    return () => window.clearInterval(id);
  }, [createdAtS]);

  return (
    <Message from="assistant" data-testid="compacting-indicator">
      <MessageContent>
        <OperationStatus className="font-mono">
          Compacting conversation…
          {elapsed > 0 && <span aria-hidden="true"> ({elapsed}s)</span>}
        </OperationStatus>
      </MessageContent>
    </Message>
  );
}

// Memoized so a streaming delta (which rebuilds the whole bubble array) only
// re-renders the bubble that actually changed, not every prior message's
// markdown/syntax-highlighting subtree. See `bubblesEqual`.
export const BubbleView = memo(
  function BubbleView({
    bubble,
    isLastAssistant = false,
    showsWorking = false,
    suppressLiveActivity = false,
    actionsPersistent = false,
    recoveryDisabled = false,
  }: {
    bubble: Bubble;
    isLastAssistant?: boolean;
    showsWorking?: boolean;
    suppressLiveActivity?: boolean;
    actionsPersistent?: boolean;
    /** Hide retry/recovery controls when the surrounding session is sealed. */
    recoveryDisabled?: boolean;
  }) {
    if (bubble.kind === "user") {
      const inputKind = messageInputKind(
        bubble.communication,
        bubble.userAuthored || bubble.shellCommand !== undefined,
        bubble.isMeta,
      );
      if (inputKind === "agent" && bubble.communication)
        return (
          <PeerMessage
            communication={bubble.communication}
            content={bubble.content}
            itemId={bubble.itemId}
            aliases={bubble.aliases}
            createdAtS={bubble.createdAtS}
            pending={bubble.pending}
          />
        );
      if (
        inputKind === "system" &&
        bubble.content.every((block) => block.type === "input_text") &&
        extractAttachedPaths(bubble.content).length === 0
      )
        return <SystemBubble bubble={bubble} />;
      return (
        <UserBubble
          bubble={bubble}
          recoveryDisabled={recoveryDisabled}
          origin={inputKind === "human" ? "human" : inputKind === "system" ? "system" : "external"}
        />
      );
    }
    if (bubble.kind === "compaction_loading") {
      return <CompactionLoadingIndicator createdAtS={bubble.createdAtS} />;
    }
    if (bubble.kind === "compaction") return <CompactionMarker />;
    if (bubble.kind === "peer_delivery_notice") {
      return (
        <div data-testid="peer-delivery-notice" data-message-id={bubble.itemId}>
          <ErrorBanner
            itemId={bubble.itemId}
            title="Delivery failed"
            message={bubble.error.message}
            source={bubble.error.source}
            code={bubble.error.code}
            level="info"
          />
        </div>
      );
    }
    if (bubble.kind === "subagent_activity") {
      return <SubagentActivityMessage data={bubble.data} />;
    }
    if (bubble.kind === "routing_decision") {
      return (
        <RoutingDecisionCard
          model={bubble.model}
          applied={bubble.applied}
          rationale={bubble.rationale}
          agent={bubble.agent}
          routing={bubble.routing}
        />
      );
    }
    return (
      <AssistantBubble
        bubble={bubble}
        isLastAssistant={isLastAssistant}
        showsWorking={showsWorking}
        suppressLiveActivity={suppressLiveActivity}
        actionsPersistent={actionsPersistent}
        recoveryDisabled={recoveryDisabled}
      />
    );
  },
  (prev, next) =>
    (prev.isLastAssistant ?? false) === (next.isLastAssistant ?? false) &&
    (prev.showsWorking ?? false) === (next.showsWorking ?? false) &&
    (prev.suppressLiveActivity ?? false) === (next.suppressLiveActivity ?? false) &&
    (prev.actionsPersistent ?? false) === (next.actionsPersistent ?? false) &&
    (prev.recoveryDisabled ?? false) === (next.recoveryDisabled ?? false) &&
    bubblesEqual(prev.bubble, next.bubble),
);

// User-authored tags and placeholders are text, including valid HTML examples.
const USER_MESSAGE_REMARK_REHYPE_OPTIONS: MessageResponseProps["remarkRehypeOptions"] = {
  handlers: {
    html: (_state, node: { value: string }) =>
      node.value
        .split("\n")
        .flatMap((line, index) => [
          ...(index
            ? [{ type: "element" as const, tagName: "br", properties: {}, children: [] }]
            : []),
          { type: "text" as const, value: line },
        ]),
  },
};

function InputSource({ communication }: { communication?: MessageCommunication }) {
  const workbench = useWorkbenchActions();
  const sourceId = communication?.source_conversation_id;
  const title = communication?.source_title?.trim();
  return sourceId ? (
    <Link
      className="text-sm text-muted-foreground underline"
      to={`/c/${encodeURIComponent(sourceId)}`}
      onClick={(event) => {
        if (
          !workbench ||
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey
        )
          return;
        event.preventDefault();
        workbench.openConversation(sourceId, { mode: "tab" });
      }}
    >
      {title || "Source conversation"}
    </Link>
  ) : title ? (
    <span className="text-sm text-muted-foreground">{title}</span>
  ) : null;
}

function SystemBubble({ bubble }: { bubble: Extract<Bubble, { kind: "user" }> }) {
  const text = extractUserText(bubble.content);
  // Text parsing only formats input already identified as System by provenance.
  const parsed = parseSystemMessage(text);
  if (parsed?.kind === "subagent_wake") return null;
  // Without its receipt the batch has no question text to show.
  if (isDeclinedQuestionInput(bubble.communication, bubble.content))
    return (
      <Message from="assistant" data-role="system" data-message-id={bubble.itemId}>
        <QuestionBatchCard
          questions={[]}
          index={0}
          onIndexChange={() => {}}
          status="responded"
          response={{ action: "decline" }}
        />
      </Message>
    );
  return (
    <Message from="assistant" data-role="system" data-message-id={bubble.itemId}>
      <SystemMessageView
        sourceItemId={bubble.itemId}
        source={<InputSource communication={bubble.communication} />}
        message={{
          ...(parsed ?? { kind: "generic", body: text }),
          label: bubble.communication?.source_title?.trim() || parsed?.label || "System event",
        }}
      />
    </Message>
  );
}

interface UserBubbleProps {
  recoveryDisabled?: boolean;
  bubble: Extract<Bubble, { kind: "user" }>;
  origin: "human" | "system" | "external";
}

function UserBubble(props: UserBubbleProps) {
  const inherited = useContext(TranscriptReaderContext);
  const defaultConversationId = useScopedConversationId();
  const scopedConversationId = useContext(ConversationScopeContext);
  const conversationId = scopedConversationId ?? inherited?.conversationId ?? defaultConversationId;
  const viewId = useResourceViewId() ?? conversationId ?? undefined;
  const scope = transcriptReaderScope();
  // Side-chat panes share the same checkpoint owner even without a Transcript wrapper.
  const owner = useMemo(
    () =>
      inherited?.conversationId === conversationId ? inherited : { conversationId, viewId, scope },
    [inherited, conversationId, viewId, scope],
  );
  return (
    <TranscriptReaderContext.Provider value={owner}>
      <UserBubbleContent {...props} />
    </TranscriptReaderContext.Provider>
  );
}

function UserBubbleContent({ bubble, origin, recoveryDisabled }: UserBubbleProps) {
  const preserveDisclosure = useTranscriptDisclosureAnchor();
  const human = origin === "human";
  const useChatStore = useConversationChatStore();
  // Scoped so a side-chat bubble builds attachment URLs against the CHILD, not
  // the main conversation the root store projects.
  const sessionId = useScopedConversationId();
  // Author labels only matter once the session is shared with someone else.
  const isSessionShared = useContext(SessionSharedContext);
  useLayoutEffect(() => {
    markInputLifecycle("rendered", { conversationId: sessionId, itemId: bubble.itemId });
  }, [sessionId, bubble.itemId, bubble.pending]);
  // - input_image: `imagePreview` picks the variant — an uploaded file, an
  //   imported inline data URI, an in-flight upload chip, or a placeholder
  //   for a block carrying neither.
  // - input_file: always render as a chip (non-image files can't be
  //   previewed inline).
  const isShellCommand = bubble.shellCommand !== undefined;
  const searchReveal = useContext(ChatSearchRevealContext);
  const originalSource = searchReveal?.originalSources.get(bubble.itemId);
  const searchExpanded = searchReveal?.revealedItems.has(bubble.itemId) ?? false;
  const text =
    originalSource ??
    (isShellCommand ? `!${bubble.shellCommand}` : extractUserText(bubble.content));
  const images = bubble.content.filter((c): c is ImageContentBlock => c.type === "input_image");
  const fileChips = bubble.content.filter(
    (c): c is Extract<MessageContentBlock, { type: "input_file" }> => c.type === "input_file",
  );
  // "@"-mentioned workspace files/folders ride in as "[Attached: …]" text
  // markers (no input_file block), so surface them as chips.
  const mentionedChips = isShellCommand ? [] : extractAttachedPaths(bubble.content);
  // Equality selector so Zustand only re-renders the matching bubble.
  const flashing = useChatStore((s) => s.flashItemId === bubble.itemId);
  // Collapse long prompts by default to avoid expensive Markdown parsing and
  // a large DOM for text the user hasn't asked to read yet.
  const isLong = origin !== "system" && text.length > COLLAPSE_THRESHOLD;
  // Optimistic pend_N keys can repeat after reload; keep their choices document-local.
  const promptKey = `prompt:${bubbleKey(bubble)}${bubble.pending || bubble.stableKey ? `:${performance.timeOrigin}` : ""}`;
  const [savedOpen, rememberOpen] = useTranscriptDisclosureState(promptKey);
  const [isCollapsed, setIsCollapsed] = useState(isLong && !(savedOpen ?? searchExpanded));
  useLayoutEffect(() => {
    if (searchExpanded) setIsCollapsed(false);
  }, [searchExpanded]);
  const searchRevealRequest =
    searchReveal?.revealRequest?.itemId === bubble.itemId
      ? searchReveal.revealRequest.revision
      : undefined;
  useLayoutEffect(() => {
    if (searchRevealRequest) setIsCollapsed(false);
  }, [searchRevealRequest]);
  const visibleText = isCollapsed ? sliceByCodePoint(text, COLLAPSE_THRESHOLD) : text;
  // Badge OTHER contributors' messages only (never your own).
  const author = bubble.createdBy;
  const showAuthorBadge =
    human && shouldShowAuthorBadge(author, getCurrentAuthorId(), isSessionShared);

  const inputContent = (
    <div
      onClickCapture={preserveDisclosure}
      className={
        human
          ? "ml-auto flex w-fit max-w-full flex-col items-end"
          : "flex w-full min-w-0 flex-col items-start"
      }
    >
      {/* w-fit + ml-auto shrink-wrap the row so the author avatar sits
            immediately left of the right-aligned bubble. */}
      <div className="flex w-fit max-w-full items-center gap-1.5">
        {showAuthorBadge && author && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Avatar
                size="sm"
                data-testid="message-author"
                aria-label={author}
                className="shrink-0"
              >
                <AvatarFallback
                  className="font-medium text-white"
                  style={{ backgroundColor: userColor(author) }}
                >
                  {userInitials(author)}
                </AvatarFallback>
              </Avatar>
            </TooltipTrigger>
            <TooltipContent>{author}</TooltipContent>
          </Tooltip>
        )}
        <MessageContent
          className={cn(
            flashing && "animate-message-highlight",
            origin === "system" && "rounded-none bg-transparent p-0",
          )}
          // Another contributor's bubble takes their avatar color at low
          // alpha instead of the default bg-muted.
          style={showAuthorBadge && author ? { backgroundColor: userColorTint(author) } : undefined}
        >
          {/* "@"-mentioned workspace files/folders (delivered as text markers) */}
          {mentionedChips.length > 0 && (
            <div className="mb-1.5 flex flex-wrap gap-1.5">
              {mentionedChips.map((item, position) => {
                const path = mentionItemPath(item);
                // Repeated mentions of one path stay distinct by their occurrence number.
                const occurrence = mentionedChips
                  .slice(0, position)
                  .filter((earlier) => mentionItemPath(earlier) === path).length;
                return <ComposerMentionChip key={`${path}#${occurrence}`} item={item} />;
              })}
            </div>
          )}
          {/* Render user text as markdown, matching the assistant bubble.
              `breaks` keeps single newlines as line breaks. Empty text renders
              nothing rather than an empty markdown block.
              For long prompts, only the visible slice is passed to the renderer
              so the Markdown parser never processes hidden text. */}
          {text && (
            <>
              {isLong && (
                <TooltipButton
                  type="button"
                  aria-expanded={!isCollapsed}
                  onClick={() => {
                    setIsCollapsed(!isCollapsed);
                    rememberOpen(isCollapsed);
                  }}
                  className="mt-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors"
                >
                  {isCollapsed
                    ? `Show full prompt (${text.length.toLocaleString()} chars)`
                    : "Collapse prompt"}
                </TooltipButton>
              )}
              <div
                data-search-item-id={bubble.itemId}
                className={cn("relative", isCollapsed && "max-h-64 overflow-hidden")}
              >
                {originalSource !== undefined ? (
                  <pre data-chat-plain-text className="whitespace-pre-wrap break-words text-chat">
                    {visibleText}
                  </pre>
                ) : isShellCommand ? (
                  <pre className="whitespace-pre-wrap break-words font-mono text-sm">
                    <code>{visibleText}</code>
                  </pre>
                ) : (
                  <FilePathAwareMessageResponse
                    sourceItemId={bubble.itemId}
                    breaks
                    userQuotes={human}
                    mode="static"
                    remarkRehypeOptions={USER_MESSAGE_REMARK_REHYPE_OPTIONS}
                  >
                    {visibleText}
                  </FilePathAwareMessageResponse>
                )}
                {/* Gradient fade at the bottom of collapsed prompts to signal
                      there is more content below. */}
                {isCollapsed && isLong && (
                  <div className="pointer-events-none absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-muted to-transparent" />
                )}
              </div>
            </>
          )}
          {/* Contiguous visual previews keep their source order in one scrollable row. */}
          {images.length > 0 && (
            <MediaBatchItems
              items={keyedAttachments(
                images,
                (img) => img.file_id ?? img.image_url ?? img.filename,
              )}
              isVisual={({ item }) => isVisualAttachment(item)}
              renderItem={({ key, item: img }) => {
                const preview = imagePreview(img);
                if (preview.kind === "uploaded")
                  return (
                    <ChatAttachment
                      key={key}
                      sessionId={sessionId}
                      itemId={bubble.itemId}
                      attachment={img}
                    />
                  );
                if (preview.kind === "inline")
                  return (
                    <InlineImage
                      key={key}
                      src={preview.src}
                      alt={preview.alt}
                      galleryItemId={bubble.itemId}
                      gallerySessionId={sessionId}
                      className="rounded-md object-contain"
                    />
                  );
                return (
                  <Chip key={key} leading={<ImageIcon aria-hidden className="size-3 shrink-0" />}>
                    <span className="max-w-[180px] truncate" title={preview.label}>
                      {preview.label}
                    </span>
                  </Chip>
                );
              }}
            />
          )}
          {/* Non-image file chips */}
          {fileChips.length > 0 && (
            <MediaBatchItems
              items={keyedAttachments(fileChips, (att) => att.file_id ?? att.filename)}
              isVisual={({ item }) => isVisualAttachment(item)}
              renderItem={({ key, item: att }) => (
                <ChatAttachment
                  key={key}
                  sessionId={sessionId}
                  itemId={bubble.itemId}
                  attachment={att}
                />
              )}
            />
          )}
        </MessageContent>
      </div>
      {bubble.startupReceipt && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>
            {bubble.startupReceipt.state === "delivery_unknown"
              ? "Delivery unknown"
              : "Cancelled before sending"}
          </span>
          {!recoveryDisabled &&
            sessionId &&
            bubble.content.some((part) => part.type === "input_text" && part.text.length > 0) && (
              <Button
                size="xs"
                variant="ghost"
                onClick={() => {
                  const originalText = bubble.content
                    .filter((part) => part.type === "input_text")
                    .map((part) => part.text)
                    .join("");
                  restoreStartupInputText(sessionId, originalText);
                }}
              >
                Restore text to draft
              </Button>
            )}
        </div>
      )}
      {origin !== "system" && (
        <MessageFooter
          text={text}
          messageId={bubble.pending || bubble.startupReceipt ? null : bubble.itemId}
          conversationId={sessionId}
          createdAtS={bubble.createdAtS}
        />
      )}
    </div>
  );
  if (origin === "system") {
    return (
      <Message
        from="assistant"
        data-testid="message-bubble"
        data-role="system"
        data-message-id={bubble.itemId}
      >
        <SystemMessageView
          message={{
            kind: "generic",
            label: bubble.communication?.source_title?.trim() || "System event",
            body: text,
          }}
          source={<InputSource communication={bubble.communication} />}
          sourceItemId={bubble.itemId}
        >
          {inputContent}
        </SystemMessageView>
      </Message>
    );
  }
  return (
    <Message
      from={human ? "user" : "assistant"}
      data-testid="message-bubble"
      data-role={human ? "user" : origin}
      data-input-receipt={bubble.startupReceipt?.state}
      data-user-message-id={human ? bubble.itemId : undefined}
      data-message-id={bubble.itemId}
      className={cn(
        "max-w-[640px]",
        human && bubble.pending && "animate-user-message-enter",
        !human && "border-l-2 border-border pl-2.5",
      )}
    >
      {!human && (
        <div className="flex items-center gap-2">
          <strong className="text-sm font-semibold text-muted-foreground">External input</strong>
          <InputSource communication={bubble.communication} />
        </div>
      )}
      {inputContent}
    </Message>
  );
}

function AssistantBubble({
  bubble,
  isLastAssistant = false,
  showsWorking = false,
  suppressLiveActivity = false,
  actionsPersistent = false,
  recoveryDisabled = false,
}: {
  bubble: Extract<Bubble, { kind: "assistant" }>;
  isLastAssistant?: boolean;
  showsWorking?: boolean;
  suppressLiveActivity?: boolean;
  actionsPersistent?: boolean;
  recoveryDisabled?: boolean;
}) {
  const useChatStore = useConversationChatStore();
  // The walker only emits an assistant bubble when at least one assistant-side
  // block exists. The "Working…" shimmer for the empty-items / streaming gap
  // is rendered at the page level, not inside this component.
  //
  // Scoped so a side-chat bubble reads the CHILD's status and targets the child
  // for retry — not whatever the root store currently projects. Unscoped (the
  // main transcript) reads the root store exactly as before; `useConversationEntryState(null)`
  // is inert (no subscription, stable empty snapshot).
  const scopedConversationId = useContext(ConversationScopeContext);
  const scopedState = useConversationEntryState(
    scopedConversationId,
    useShallow((s) => ({
      sessionStatus: s.sessionStatus,
      hasPendingElicitation: hasPendingOwnElicitation(s.blocks, scopedConversationId),
      hasInterruptionMarker:
        bubble.lifecycle === "cancelled" && hasInterruptionMarker(s.blocks, bubble.responseId),
    })),
  );
  const conversationId = useChatStore((s) => scopedConversationId ?? s.conversationId);
  const rootSessionStatus = useChatStore((s) => (scopedConversationId ? "idle" : s.sessionStatus));
  const rootHasPendingElicitation = useChatStore((s) =>
    scopedConversationId ? false : hasPendingOwnElicitation(s.blocks, s.conversationId),
  );
  const rootHasInterruptionMarker = useChatStore((s) =>
    !scopedConversationId && bubble.lifecycle === "cancelled"
      ? hasInterruptionMarker(s.blocks, bubble.responseId)
      : false,
  );
  const interruptionAlreadyShown = scopedConversationId
    ? scopedState.hasInterruptionMarker
    : rootHasInterruptionMarker;
  const sessionStatus = scopedConversationId ? scopedState.sessionStatus : rootSessionStatus;
  // A pending elicitation means the turn is parked awaiting the user — still in
  // flight even when its lifecycle or the session status reads settled.
  const hasPendingElicitation = scopedConversationId
    ? scopedState.hasPendingElicitation
    : rootHasPendingElicitation;
  // Getter computes the markdown lazily at click time.
  const { isCopied, handleCopy } = useCopyMessage(
    () => collectBubbleMarkdown(bubble.items),
    copyMarkdown,
  );
  const { isLinkCopied, handleCopyLink } = useCopyMessageLink(bubble.responseId, conversationId);
  const workbench = useWorkbenchActions();
  const flashing = useChatStore((s) => s.flashItemId === bubble.responseId);
  const foldNarration = useFoldAssistantNarration();
  // null outside AppShell's provider (isolated tests) → hide the action.
  const forkDialog = useForkDialog();
  const forkItemId = bubble.items.findLast((item) => isForkItem(item.itemId))?.itemId;
  const queryClient = useContext(QueryClientContext);
  const handleRetryError = useCallback(
    async (item: Extract<RenderItem, { kind: "error" }>) => {
      if (!conversationId) throw new Error("Session is not available");
      if (CONTINUE_TURN_ERROR_CODES.has(item.code)) {
        // Read a FRESH snapshot of the target conversation at click time: the
        // scoped child's own entry in a side chat, else the root store. The
        // child tab is fixed, so only the main chat guards against the user
        // switching the active conversation out from under a queued retry.
        const current = scopedConversationId
          ? conversationRegistry.peek(scopedConversationId)?.getState()
          : useChatStore.getState();
        if (!current) throw new Error("The selected session has changed");
        if (!scopedConversationId && useChatStore.getState().conversationId !== conversationId) {
          throw new Error("The selected session has changed");
        }
        if (!isLastAssistant) throw new Error("Only the latest failed turn can be retried");
        if (
          current.status === "streaming" ||
          current.sessionStatus === "launching" ||
          current.sessionStatus === "running" ||
          current.sessionStatus === "waiting" ||
          current.pendingUserMessages.length > 0 ||
          current.blocks.some((block) => block.type === "elicitation" && block.status === "pending")
        ) {
          throw new Error("Wait for the current turn to finish before retrying");
        }
        await continueFailedTurn(conversationId, bubble.responseId);
        return;
      }
      try {
        const result = await retrySession(conversationId);
        if (!result.recovered) {
          throw new Error("The session is already connected; no recovery was performed");
        }
      } catch (error) {
        // Resume can seal a lost side chat; refresh its read-only state immediately.
        if (error instanceof ApiError && error.code === "conflict") {
          void queryClient?.invalidateQueries({ queryKey: ["session", conversationId] });
        }
        throw error;
      }
    },
    [
      conversationId,
      scopedConversationId,
      isLastAssistant,
      queryClient,
      useChatStore,
      bubble.responseId,
    ],
  );

  if (bubble.items.length === 0) return null;

  const markdownText = collectBubbleMarkdown(bubble.items);
  const ts = formatBubbleTimestamp(bubble.createdAtS);

  // The bubble collapses to nothing but the "Worked for" row — its text all
  // sits inside the fold, and its answer lands in a later bubble.
  const foldOnly = rendersOnlyWorkedFold({
    items: bubble.items,
    sessionStatus,
    turnLifecycle: bubble.lifecycle,
    continued: bubble.continued,
    isLastAssistant,
    hasPendingElicitation,
    showsWorking,
    defaultExpanded: bubble.defaultExpanded,
    foldNarration,
  });

  // Elicitation cards want full chat-column width to match the composer.
  const hasElicitation = bubble.items.some((it) => it.kind === "elicitation");
  const isWide =
    hasElicitation ||
    containsMarkdownTable(bubble.items) ||
    containsDisplayMath(bubble.items) ||
    containsMermaidDiagram(bubble.items);
  // An error banner's dashed rule spans the full chat column.
  const hasError = bubble.items.some((it) => it.kind === "error");
  // A bubble carrying an error but no prose stands alone as a thread-level
  // element — the hover footer belongs to assistant text, not to the error.
  const errorOnly = hasError && !markdownText;
  // A bubble whose items are all errors (e.g. an undelivered-message notice) is a
  // thread-level card, not an assistant reply, so it takes the "error" role; a
  // failed turn that still produced tool or reasoning output keeps the assistant role.
  const errorNotice = hasError && bubble.items.every((it) => it.kind === "error");
  const spansFullColumn =
    isWide ||
    hasError ||
    bubble.items.some((item) => item.kind === "tool" || item.kind === "native_tool");
  const hasSubagentNotice = bubble.items.some((it) => it.kind === "subagent_activity");
  const activityOnly =
    hasSubagentNotice && bubble.items.every((it) => it.kind === "subagent_activity");
  const questionBatchOnly =
    bubble.items.length > 0 &&
    bubble.items.every(
      (item) =>
        item.kind === "elicitation" &&
        Boolean(
          castAskUserQuestionPayload(item.askUserQuestion) ??
          parseAskUserQuestionPreview(item.contentPreview),
        ),
    );

  return (
    <>
      <Message
        from="assistant"
        data-testid="message-bubble"
        data-role={errorNotice ? "error" : "assistant"}
        data-response-stable-id={bubble.stableId}
        data-message-id={bubble.responseId}
        className={spansFullColumn ? "max-w-full" : "max-w-[var(--chat-prose-width)]"}
      >
        {/* Fold-only rows and notices fill the prose width so their hairlines stay visible. */}
        <MessageContent
          className={cn(
            (spansFullColumn || foldOnly || hasSubagentNotice) && "w-full",
            flashing && "animate-message-highlight rounded-lg",
          )}
        >
          <BlockRenderer
            items={bubble.items}
            sessionStatus={sessionStatus}
            turnLifecycle={bubble.lifecycle}
            workedForS={bubble.workedForS}
            continued={bubble.continued}
            isLastAssistant={isLastAssistant}
            hasPendingElicitation={hasPendingElicitation}
            lastActivityAtS={bubble.lastActivityAtS}
            showsWorking={showsWorking}
            suppressLiveActivity={suppressLiveActivity}
            defaultExpanded={bubble.defaultExpanded}
            foldNarration={foldNarration}
            onRetryError={recoveryDisabled ? undefined : handleRetryError}
          />
        </MessageContent>
        {bubble.lifecycle === "cancelled" && !interruptionAlreadyShown && (
          <div data-testid="assistant-interrupted-indicator">
            <SystemMessageView message={{ kind: "interrupted", label: "Interrupted", body: "" }} />
          </div>
        )}
        {/* Skip fold-only and error-only bubbles. Order: actions, then timestamp. */}
        {!foldOnly && !errorOnly && !activityOnly && !questionBatchOnly && (
          <div
            className={cn(
              "flex items-center gap-3 py-1",
              actionsPersistent
                ? "opacity-100"
                : "opacity-40 transition-opacity md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100",
            )}
          >
            <MessageActions>
              {markdownText && (
                <MessageAction
                  tooltip="Copy"
                  size="icon-xxs"
                  onClick={handleCopy}
                  componentId="chat.message.copy_assistant"
                >
                  {isCopied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
                </MessageAction>
              )}
              {bubble.capturedTurnId && conversationId && workbench && (
                <MessageAction
                  tooltip="View changes"
                  aria-label="View changes"
                  size="icon-xxs"
                  onClick={() =>
                    workbench.openView({
                      kind: "files",
                      conversationId,
                      capturedTurnId: bubble.capturedTurnId,
                    })
                  }
                >
                  <FileDiffIcon size={14} />
                </MessageAction>
              )}
              {/* Fork from this response: clone the session with history
                    truncated after this turn. Hidden while streaming and when
                    the session can't be forked. */}
              {forkDialog?.canFork && forkItemId && bubble.lifecycle !== "streaming" && (
                <DisabledActionTooltip reason={forkDialog.disabledReason} label="Fork from here">
                  <MessageAction
                    tooltip={forkDialog.disabledReason ? undefined : "Fork from here"}
                    label="Fork from here"
                    disabled={!!forkDialog.disabledReason}
                    size="icon-xxs"
                    data-testid="fork-from-response"
                    onClick={() =>
                      forkDialog.openForkDialog({
                        sourceSessionId: scopedConversationId ?? undefined,
                        upToItemId: forkItemId,
                      })
                    }
                    componentId="chat.message.fork"
                  >
                    <SplitIcon size={14} />
                  </MessageAction>
                </DisabledActionTooltip>
              )}
              <MessageAction
                tooltip={isLinkCopied ? "Copied!" : "Copy link"}
                size="icon-xxs"
                data-testid="copy-message-link"
                onClick={handleCopyLink}
              >
                {isLinkCopied ? <CheckIcon size={14} /> : <Link2Icon size={14} />}
              </MessageAction>
            </MessageActions>
            {ts && (
              <span
                className="select-none text-[11px] leading-4 text-foreground/56"
                data-testid="message-timestamp"
              >
                {ts}
              </span>
            )}
          </div>
        )}
      </Message>

      {/* Surface a turn-level failure as the same destructive pill an error
          block renders — never raw red text. */}
      {bubble.lifecycle === "failed" && bubble.error && (
        <ErrorBanner message={bubble.error} source="" code="" />
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Scroll helpers — rendered inside <Conversation> / as its siblings.
// ---------------------------------------------------------------------------

export function HistoryLoadingIndicator() {
  return (
    <ContentSkeleton label="Loading earlier messages" rows={1} className="mx-auto max-w-md py-2" />
  );
}

const HISTORY_LOAD_TOP_VIEWPORTS = 0.75;
const OLDER_PAGE_ITEMS = 40;
const FILL_VIEWPORTS = 2;

export function measuredTranscriptRows(list: Element) {
  const rows = list.querySelectorAll(
    ":scope > [data-bubble-key], :scope > [data-virtual-reader-rows] > [data-bubble-key]",
  );
  const first = rows[0],
    last = rows[rows.length - 1];
  const height =
    first && last
      ? last.getBoundingClientRect().bottom - first.getBoundingClientRect().top
      : list.getBoundingClientRect().height;
  return { count: rows.length, height };
}

export function needsTranscriptFill(height: number, viewport: number) {
  return viewport > 0 && height < FILL_VIEWPORTS * viewport;
}
interface ColdFill {
  remaining: number;
}
// Multiple visible views may share the same live conversation and cursor.
const coldFillOwners = new WeakMap<ConversationEntry, ColdFill>();

/** Finger travel before a touch drag counts as "show me what's above". */
const TOUCH_DRAG_SLOP_PX = 8;

/**
 * Quiet gap after which the next upward tick — a wheel notch, a scrollbar-drag
 * move, a repeating key — counts as a new gesture with a fresh budget.
 */
const WHEEL_GESTURE_QUIET_MS = 300;

/**
 * Pages one gesture — a wheel flick, a finger drag, a key, a scrollbar drag —
 * may chain beyond its first while every page folds into a turn already on
 * screen. One enormous turn would otherwise let a single gesture page in the
 * whole transcript with the reader's hands off.
 */
const SEEK_PAGES_PER_GESTURE = 30;

/**
 * Quiet time after the last scroll event before a touch-armed page may land.
 * On a phone a flick keeps the pane moving after the finger lifts, and a page
 * landing mid-motion writes the scroll offset, which kills that momentum dead —
 * the fling stops a third of the way. Only a pane that moved this recently is
 * held; a drag that has already come to rest fetches at once, finger down or
 * not. Wheel, keyboard, and scrollbar gestures carry no native momentum and are
 * not held.
 */
const TOUCH_SETTLE_MS = 120;

/** Keys that scroll a pane upward: a request for older history when pressed outside an editor. */
const HISTORY_SCROLL_KEYS = new Set(["ArrowUp", "PageUp", "Home"]);
/** Keys that scroll a pane downward: the reader is done asking for older history. */
const HISTORY_LEAVE_KEYS = new Set(["ArrowDown", "PageDown", "End"]);

function isEditableTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))
  );
}

export function HistoryAutoLoader({
  scrollElement,
  rowCount,
  coldFill,
  historyWindow,
  followLatest = false,
  pageWindow,
  onLatest,
}: {
  historyWindow?: TranscriptHistoryWindow;
  followLatest?: boolean;
  pageWindow?: (
    direction: "older" | "newer",
    limit: number,
    signal: AbortSignal,
  ) => Promise<boolean> | undefined;
  onLatest?: () => void;
  scrollElement?: HTMLElement | null;
  coldFill?: ColdFill;
  /**
   * Rows the transcript renders. A page that adds none folded into a turn
   * already on screen. A row streaming in at the bottom also counts and ends a
   * seek one page early; the reader's next flick resumes it.
   */
  rowCount: number;
}) {
  const useChatStore = useConversationChatStore();
  // useStickToBottomContext exposes scrollRef in the runtime context even though
  // the public TS types only declare isAtBottom and scrollToBottom. Cast to it.
  const ctx = useStickToBottomContext() as ReturnType<typeof useStickToBottomContext> & {
    scrollRef: React.RefObject<HTMLElement>;
  };
  const historyGeneration = useChatStore((s) => s.historyGeneration);
  const liveLoading = useChatStore((s) => s.loadingMoreHistory);
  const oldestItemId = useChatStore((s) => s.oldestItemId);
  const liveHasOlder = useChatStore((s) => s.hasMoreHistory);
  const loadingMoreHistory = historyWindow ? !!historyWindow.loading : liveLoading;
  const hasOlder = historyWindow?.hasOlder ?? liveHasOlder;
  const hasNewer = historyWindow?.hasNewer ?? false;
  const revision = historyWindow?.blocks ?? oldestItemId;
  const direction = useRef<"older" | "newer">("older");
  const latest = useRef(onLatest);
  latest.current = onLatest;
  const controller = useRef<AbortController | null>(null);
  const followPage = useRef<typeof revision>(null);
  const { scrollToBottom } = ctx;
  useEffect(() => {
    if (!followPage.current || followPage.current === revision || loadingMoreHistory) return;
    const pane = scrollElement ?? ctx.scrollRef?.current;
    if (!pane) return;
    let frame = 0;
    let stable = 0;
    let previousHeight = 0;
    const deadline = performance.now() + 500;
    const align = () => {
      if (!followPage.current) return;
      if (hasTranscriptScrollOwner(pane)) {
        followPage.current = null;
        return;
      }
      const height = pane.scrollHeight;
      stable =
        height === previousHeight && Math.abs(height - pane.clientHeight - pane.scrollTop) <= 1
          ? stable + 1
          : 0;
      previousHeight = height;
      void scrollToBottom("instant");
      if (stable < 3 && performance.now() < deadline) frame = requestAnimationFrame(align);
      else followPage.current = null;
    };
    frame = requestAnimationFrame(align);
    return () => cancelAnimationFrame(frame);
  }, [revision, loadingMoreHistory, scrollToBottom, scrollElement, ctx.scrollRef]);
  const fillCursor = useRef<typeof revision>(null);
  useLayoutEffect(() => {
    controller.current = new AbortController();
    return () => controller.current?.abort();
  }, [historyGeneration]);
  const inWindow = !!historyWindow;
  const loadPage = useCallback(
    (side: "older" | "newer", automatic = false) => {
      const signal = controller.current?.signal;
      if (!signal || signal.aborted) return;
      if (inWindow) {
        void pageWindow?.(side, OLDER_PAGE_ITEMS, signal)?.catch((error) => {
          console.error("Could not load transcript history", error);
        });
      } else {
        void useChatStore.getState().loadMoreHistory(undefined, {
          limit: OLDER_PAGE_ITEMS,
          ...(automatic ? { signal } : {}),
        });
      }
    },
    [inWindow, pageWindow, useChatStore],
  );
  useEffect(() => {
    const pane = scrollElement ?? ctx.scrollRef?.current;
    if (!pane || !coldFill?.remaining || loadingMoreHistory || !revision || !(hasOlder || hasNewer))
      return;
    // Let the virtualizer publish its first measured range before testing the
    // wrapper height. Its initial per-row estimates can exceed the target.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(measure);
    });
    function measure() {
      if (!pane || !coldFill) return;
      const state = useChatStore.getState();
      if (
        !coldFill.remaining ||
        !pane.clientHeight ||
        (!inWindow &&
          (state.loadingMoreHistory ||
            state.oldestItemId !== oldestItemId ||
            state.historyGeneration !== historyGeneration ||
            !state.hasMoreHistory)) ||
        fillCursor.current === revision
      )
        return;
      const list = pane.querySelector("[data-transcript-bubbles]");
      if (!list && rowCount > 0) return;
      const measured = list && measuredTranscriptRows(list);
      // The list expands its mounted range first. Virtual spacer estimates
      // cannot tell us whether another server page is needed.
      if (
        measured &&
        measured.count > 0 &&
        measured.count < rowCount &&
        needsTranscriptFill(measured.height, pane.clientHeight)
      )
        return;
      const entry =
        !inWindow && state.conversationId
          ? conversationRegistry.peek(state.conversationId)
          : undefined;
      const owner = entry && coldFillOwners.get(entry);
      if (entry && !owner) coldFillOwners.set(entry, coldFill);
      if (
        (owner && owner !== coldFill) ||
        !needsTranscriptFill(measured?.height ?? 0, pane.clientHeight) ||
        (!inWindow && state.historyWindowRestorePosition != null)
      ) {
        coldFill.remaining = 0;
        return;
      }
      if (followLatest && isTranscriptAtBottom(pane)) followPage.current = revision;
      coldFill.remaining--;
      fillCursor.current = revision;
      loadPage(hasNewer ? "newer" : "older", true);
    }
    return () => cancelAnimationFrame(frame);
  }, [
    coldFill,
    followLatest,
    ctx.scrollRef,
    scrollElement,
    historyGeneration,
    hasOlder,
    hasNewer,
    revision,
    inWindow,
    loadPage,
    oldestItemId,
    loadingMoreHistory,
    rowCount,
    useChatStore,
  ]);
  const generationRef = useRef(historyGeneration);
  const [scrollRevision, setScrollRevision] = useState(0);
  const handledScrollRevisionRef = useRef(scrollRevision);
  const previousRevision = useRef(revision);
  // The reader's unserved request for older history. Armed only by input —
  // wheel, touch, keyboard, or a scrollbar drag — and consumed by the fetch it
  // triggers. Movement alone is not intent: the
  // virtualizer, the bottom lock, and native anchoring all move scrollTop
  // upward while a page settles, and reading those as gestures paged the whole
  // transcript in with the reader's hands off the trackpad.
  const pageRequestedRef = useRef(false);
  // Whether the browser would send keyboard scrolling to the transcript: the
  // last pointer press landed on it or its scrollbar, and focus has not since
  // moved to something else on the page.
  const pointerInTranscriptRef = useRef(false);
  const touchLastYRef = useRef<number | null>(null);
  // Whether the request in hand was armed by a finger. A touch request waits
  // for the pane to stop moving before it fetches; see TOUCH_SETTLE_MS.
  const touchArmedRef = useRef(false);
  const lastScrollAtRef = useRef(Number.NEGATIVE_INFINITY);
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Whether the current touch sequence already armed a request.
  const touchGestureSpentRef = useRef(false);
  const lastTickAtRef = useRef(Number.NEGATIVE_INFINITY);
  // Rows on screen when the gesture being served began, while it is still
  // seeking. A settled tool-heavy turn is one folded row, so a page can land
  // entirely inside it and show the reader nothing; the gesture keeps paging
  // until a page adds a row, then waits for the next gesture.
  const seekBaseRowsRef = useRef<number | null>(null);
  const seekPagesLeftRef = useRef(SEEK_PAGES_PER_GESTURE);
  // Whether the current gesture has fetched yet: its first page is free, every
  // later one — chained or from a further tick of the same gesture — spends
  // the budget, even after a page that added a row ended the seek.
  const gestureFetchedRef = useRef(false);

  // Position across a prepend is held by the transcript (VirtualBubbleList), not
  // by this component. Writing scrollTop here instead used to interrupt the
  // reader's gesture.
  useLayoutEffect(() => {
    const el = scrollElement ?? ctx.scrollRef?.current;
    if (!el) return;
    const startGesture = (seekPages: number, viaTouch = false) => {
      followPage.current = null;
      if (coldFill) coldFill.remaining = 0;
      touchArmedRef.current = viaTouch;
      pageRequestedRef.current = true;
      // A fresh gesture seeks from what is on screen now, with a fresh budget.
      seekBaseRowsRef.current = null;
      seekPagesLeftRef.current = seekPages;
      gestureFetchedRef.current = false;
      setScrollRevision((value) => value + 1);
    };
    // Scrolling back down withdraws the request: the page in flight still
    // lands, but nothing chains after it.
    const cancelGesture = () => {
      followPage.current = null;
      if (coldFill) coldFill.remaining = 0;
      pageRequestedRef.current = false;
      seekBaseRowsRef.current = null;
    };
    // Scroll movement alone is never intent: the virtualizer, the bottom lock,
    // and the transcript's own hold all move scrollTop while a page settles. It
    // only re-evaluates an already armed request against the threshold.
    const handleScroll = () => {
      lastScrollAtRef.current = performance.now();
      setScrollRevision((value) => value + 1);
    };
    // One upward tick of a wheel, a scrollbar drag, or a repeating key. The
    // first after a quiet gap is a fresh gesture; later ticks keep the request
    // open on the same budget, so a long scroll keeps paging at the reader's
    // pace without refilling.
    const noteTick = (side: "older" | "newer", touch = false) => {
      if (side === "newer" && !inWindow) {
        cancelGesture();
        return;
      }
      const reversed = direction.current !== side;
      direction.current = side;
      const now = performance.now();
      const newGesture = now - lastTickAtRef.current > WHEEL_GESTURE_QUIET_MS;
      lastTickAtRef.current = now;
      if (newGesture || reversed || touch) {
        startGesture(SEEK_PAGES_PER_GESTURE, touch);
        return;
      }
      pageRequestedRef.current = true;
      setScrollRevision((value) => value + 1);
    };
    // The transcript draws its own scrollbar; a thumb drag reports its direction
    // here, so a drag up asks and a drag back down withdraws.
    const handleScrollbarDrag = (event: Event) => {
      const drag = (event as CustomEvent<TranscriptScrollbarDragDetail>).detail;
      noteTick(drag.direction === "down" ? "newer" : "older");
    };
    const handleWheel = (event: WheelEvent) => {
      if (event.deltaY) noteTick(event.deltaY > 0 ? "newer" : "older");
    };
    const handleTouchStart = (event: TouchEvent) => {
      touchLastYRef.current = event.touches[0]?.clientY ?? null;
      touchGestureSpentRef.current = false;
    };
    // Lift: re-evaluate at once, so a drag that stopped still fetches without
    // waiting for another scroll event.
    const handleTouchEnd = () => {
      setScrollRevision((value) => value + 1);
    };
    const handleTouchMove = (event: TouchEvent) => {
      const last = touchLastYRef.current;
      const current = event.touches[0]?.clientY;
      if (last === null || current === undefined || Math.abs(current - last) <= TOUCH_DRAG_SLOP_PX)
        return;
      touchLastYRef.current = current;
      const side = current > last ? "older" : "newer";
      if (touchGestureSpentRef.current && side === direction.current) return;
      noteTick(side, true);
      touchGestureSpentRef.current = side === "older" || inWindow;
    };
    const inTranscript = (target: EventTarget | null) =>
      target instanceof Node &&
      (el.contains(target) ||
        (target instanceof Element && target.closest("[data-transcript-scrollbar]") !== null));
    const handlePointerDown = (event: PointerEvent) => {
      pointerInTranscriptRef.current = inTranscript(event.target);
    };
    // Focus moving elsewhere (Tab, a dialog opening) takes keyboard scrolling
    // with it; focus inside the transcript is covered by the activeElement check.
    const handleFocusIn = (event: FocusEvent) => {
      if (!inTranscript(event.target)) pointerInTranscriptRef.current = false;
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      // A control that consumed the key (a menu, a listbox) scrolled nothing.
      if (event.defaultPrevented || isEditableTarget(event.target)) return;
      // Only plain keys the browser would scroll this pane with; modified ones
      // are shortcuts (turn navigation is Cmd/Ctrl+Alt+Arrow). Space pages down
      // and Shift+Space pages up.
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      // Shift+Arrow/Home/PageUp extends a text selection; only Shift+Space scrolls.
      if (event.shiftKey && event.key !== " ") return;
      if (!pointerInTranscriptRef.current && !el.contains(el.ownerDocument.activeElement)) return;
      const key = event.key === " " ? (event.shiftKey ? "PageUp" : "PageDown") : event.key;
      if (HISTORY_LEAVE_KEYS.has(key)) noteTick("newer");
      if (HISTORY_SCROLL_KEYS.has(key)) noteTick("older");
    };
    const doc = el.ownerDocument;
    el.addEventListener("scroll", handleScroll, { passive: true });
    el.addEventListener("wheel", handleWheel, { passive: true });
    el.addEventListener("touchstart", handleTouchStart, { passive: true });
    el.addEventListener("touchmove", handleTouchMove, { passive: true });
    el.addEventListener("touchend", handleTouchEnd, { passive: true });
    el.addEventListener("touchcancel", handleTouchEnd, { passive: true });
    el.addEventListener(TRANSCRIPT_SCROLLBAR_DRAG_EVENT, handleScrollbarDrag);
    doc.addEventListener("pointerdown", handlePointerDown, { passive: true });
    doc.addEventListener("focusin", handleFocusIn);
    doc.addEventListener("keydown", handleKeyDown);
    return () => {
      el.removeEventListener("scroll", handleScroll);
      el.removeEventListener("wheel", handleWheel);
      el.removeEventListener("touchstart", handleTouchStart);
      el.removeEventListener("touchmove", handleTouchMove);
      el.removeEventListener("touchend", handleTouchEnd);
      el.removeEventListener("touchcancel", handleTouchEnd);
      if (settleTimerRef.current !== null) clearTimeout(settleTimerRef.current);
      el.removeEventListener(TRANSCRIPT_SCROLLBAR_DRAG_EVENT, handleScrollbarDrag);
      doc.removeEventListener("pointerdown", handlePointerDown);
      doc.removeEventListener("focusin", handleFocusIn);
      doc.removeEventListener("keydown", handleKeyDown);
    };
  }, [coldFill, ctx.scrollRef, scrollElement, inWindow]);

  // The single paging effect. Re-evaluated on reader input, scroll movement, and
  // a changed oldest item (a settled prepend, even a height-neutral one).
  useLayoutEffect(() => {
    const el = scrollElement ?? ctx.scrollRef?.current;
    if (!el) return;

    const generationChanged = generationRef.current !== historyGeneration;
    const itemsChanged = !generationChanged && previousRevision.current !== revision;
    const scrollPositionChanged =
      !generationChanged && handledScrollRevisionRef.current !== scrollRevision;
    previousRevision.current = revision;
    handledScrollRevisionRef.current = scrollRevision;

    if (generationChanged) {
      if (fillCursor.current && coldFill) coldFill.remaining = 0;
      generationRef.current = historyGeneration;
      // A new window is a new open: require a fresh gesture, with a fresh budget.
      pageRequestedRef.current = false;
      seekBaseRowsRef.current = null;
      seekPagesLeftRef.current = SEEK_PAGES_PER_GESTURE;
      gestureFetchedRef.current = false;
      lastTickAtRef.current = Number.NEGATIVE_INFINITY;
    }

    if (
      !revision ||
      loadingMoreHistory ||
      !(itemsChanged || scrollPositionChanged) ||
      !el.clientHeight
    )
      return;
    const newer = direction.current === "newer";
    const gap = newer ? el.scrollHeight - el.clientHeight - el.scrollTop : el.scrollTop;
    if (gap > el.clientHeight * HISTORY_LOAD_TOP_VIEWPORTS) return;
    if (newer ? !hasNewer : !hasOlder) {
      if (inWindow && newer && gap <= 2) {
        pageRequestedRef.current = false;
        latest.current?.();
      }
      return;
    }
    // A finger-armed request waits while the pane is still moving, so the page
    // cannot land mid-fling. A pane that has been still for the settle window
    // fetches at once — a slow drag that stopped at the top has no momentum to
    // protect, finger down or not. The scroll listener re-runs this effect while
    // a fling decelerates; a timer covers the final quiet stretch.
    if (touchArmedRef.current && (pageRequestedRef.current || seekBaseRowsRef.current !== null)) {
      const sinceScroll = performance.now() - lastScrollAtRef.current;
      if (sinceScroll < TOUCH_SETTLE_MS) {
        if (settleTimerRef.current !== null) clearTimeout(settleTimerRef.current);
        settleTimerRef.current = setTimeout(
          () => {
            settleTimerRef.current = null;
            setScrollRevision((value) => value + 1);
          },
          Math.max(16, TOUCH_SETTLE_MS - sinceScroll),
        );
        return;
      }
    }
    if (pageRequestedRef.current) {
      pageRequestedRef.current = false;
      // A gesture's first page is free; the budget bounds the pages after it,
      // including those a further tick of the same gesture asks for.
      if (gestureFetchedRef.current) {
        if (seekPagesLeftRef.current <= 0) return;
        seekPagesLeftRef.current -= 1;
      }
      gestureFetchedRef.current = true;
      seekBaseRowsRef.current ??= rowCount;
      loadPage(direction.current);
      return;
    }
    // No open request: a settled page chains only while the gesture is still
    // seeking, the page showed the reader nothing new, and budget remains.
    if (!itemsChanged || seekBaseRowsRef.current === null) return;
    if (rowCount > seekBaseRowsRef.current || seekPagesLeftRef.current <= 0) {
      seekBaseRowsRef.current = null;
      return;
    }
    seekPagesLeftRef.current -= 1;
    loadPage(direction.current);
  }, [
    coldFill,
    ctx.scrollRef,
    historyGeneration,
    loadingMoreHistory,
    oldestItemId,
    rowCount,
    scrollElement,
    scrollRevision,
    revision,
    hasOlder,
    hasNewer,
    inWindow,
    loadPage,
  ]);

  // No visible control — history loads purely on reader input.
  return null;
}

/** Top inset for a pinned anchor: 16px beyond the fade's fully opaque edge. */
const PINNED_ANCHOR_TOP_GAP_PX = 96;

/**
 * Ceiling on the reserved space, as a share of the viewport. Capping it keeps
 * most of the viewport showing real messages.
 */
const MAX_RESERVED_VIEWPORT_FRACTION = 1 / 3;

/** Frames to wait for the windowed anchor row to mount before settling capture. */
const ANCHOR_CAPTURE_MAX_RETRIES = 10;

/**
 * Trailing spacer that pins the initially loaded turn's anchor to the top of
 * the viewport. The anchor is captured once when the hydrated chat surface
 * mounts, so live sends consume the reserved space instead of jumping to top.
 */
export function LatestTurnSpacer({
  scrollElement,
  conversationId,
  blockCount: blockCountProp,
  committedUserIds,
  hasCommittedAnchor: hasCommittedAnchorProp,
  // Gap left above the pinned anchor. Defaults to clearing the top fade band;
  // with the Plan accordion pinned above (fade dropped, container already below
  // the header), the caller passes the small content inset so a framed turn
  // rests just below the accordion instead of 80px lower.
  topGapPx = PINNED_ANCHOR_TOP_GAP_PX,
  // Set to the spacer's latest measure() so a sibling (the composer's
  // same-task growth pin) can re-measure before reading scroll geometry —
  // the spacer's own ResizeObserver delivery runs a frame later, and the
  // intervening paint is the visible transcript jump.
  measureRef,
  // Bumped by the transcript when the virtualizer's mounted range changes, so a
  // windowed-out anchor that has since remounted (which needn't resize any
  // observed element) triggers a fresh measure — the ResizeObserver alone would
  // miss it, leaving a stale reservation.
  remeasureNonce = 0,
}: {
  scrollElement?: HTMLElement | null;
  conversationId?: string | null;
  blockCount?: number;
  committedUserIds?: ReadonlySet<string>;
  hasCommittedAnchor?: boolean;
  topGapPx?: number;
  measureRef?: React.RefObject<(() => void) | null>;
  remeasureNonce?: number;
} = {}) {
  const useChatStore = useConversationChatStore();
  const ctx = useStickToBottomContext() as ReturnType<typeof useStickToBottomContext> & {
    scrollRef: React.RefObject<HTMLElement>;
  };
  const storeBlockCount = useChatStore((s) => s.blocks.length);
  const blockCount = blockCountProp ?? storeBlockCount;
  const spacerRef = useRef<HTMLDivElement>(null);
  // The anchor is stored by stable id, not by node reference: the transcript is
  // windowed, so its DOM node is destroyed when the row scrolls out and a fresh
  // node is mounted when it returns — a captured node reference would stay
  // detached forever, and a semantic "last assistant text" would silently
  // retarget to whatever earlier turn is still mounted. `undefined` = capture
  // not run yet; a resolved value is a {kind,id} anchor (a committed user
  // message, or an assistant response by its stable id) or `null` (a settled
  // capture with no suitable anchor, e.g. a brand-new conversation).
  const initialAnchorRef = useRef<{ kind: "user" | "assistant"; id: string } | null | undefined>(
    undefined,
  );
  const initialCommittedUserIdsRef = useRef<Set<string> | null>(null);
  // Bounded rAF retries for capturing the anchor when committed blocks exist but
  // their rows haven't mounted yet (windowed transcript, published a frame
  // before the virtualizer fills its window). A resize we could observe isn't
  // guaranteed — the wrapper's height tracks the estimate — so we drive the
  // retry ourselves rather than wait for one. When the budget runs out (e.g. a
  // tool-only trailing turn that never has an anchor) capture settles to `null`.
  const captureFrameRef = useRef(0);
  const captureAttemptsRef = useRef(0);
  // The anchor node measured last, and a flag the ResizeObserver sets to force
  // the next measure past the same-node skip (viewport/content size changed).
  const lastAnchorNodeRef = useRef<HTMLElement | null>(null);
  const forceMeasureRef = useRef(true);

  // Transcript keys the spacer by displayed conversation; this reset also
  // covers callers that reuse one spacer instance across conversation changes.
  const storeConversationId = useChatStore((s) => s.conversationId);
  const displayedConversationId = conversationId ?? storeConversationId;
  const prevConversationIdRef = useRef(displayedConversationId);
  if (prevConversationIdRef.current !== displayedConversationId) {
    prevConversationIdRef.current = displayedConversationId;
    initialAnchorRef.current = undefined;
    initialCommittedUserIdsRef.current = null; // recomputed below from new blocks
    captureAttemptsRef.current = 0;
    lastAnchorNodeRef.current = null;
    forceMeasureRef.current = true;
  }
  if (initialCommittedUserIdsRef.current === null) {
    if (committedUserIds) {
      initialCommittedUserIdsRef.current = new Set(committedUserIds);
    } else {
      const ids = new Set<string>();
      for (const block of useChatStore.getState().blocks) {
        if (
          block.type === "user_message" &&
          messageInputKind(block.communication, block.userAuthored, block.isMeta) === "human" &&
          block.ctx.itemId !== null
        ) {
          ids.add(block.ctx.itemId);
        }
      }
      initialCommittedUserIdsRef.current = ids;
    }
  }

  const measure = useCallback(() => {
    const scrollEl = scrollElement ?? ctx.scrollRef?.current;
    const spacerEl = spacerRef.current;
    if (!scrollEl || !spacerEl) return;
    if (initialAnchorRef.current === undefined) {
      // Match DOM bubbles against committed blocks so an optimistic pending
      // send visible during this first layout can never become the anchor.
      // Defer capture until a bubble is actually mounted — on a windowed
      // transcript the scroll element can be published a frame before the
      // virtualizer mounts any rows, and settling on `null` then would freeze
      // the spacer with no anchor.
      const users = scrollEl.querySelectorAll<HTMLElement>(
        '[data-role="user"][data-user-message-id]',
      );
      let initialUserId: string | null = null;
      for (let index = users.length - 1; index >= 0; index -= 1) {
        const itemId = users[index]!.dataset.userMessageId;
        if (itemId !== undefined && initialCommittedUserIdsRef.current!.has(itemId)) {
          initialUserId = itemId;
          break;
        }
      }
      // No committed user anchor: pin the LAST assistant response by its stable
      // id (the same id the bubble is keyed by), captured now while it's mounted
      // at the bottom, so re-resolution later targets that exact turn — not
      // whichever assistant text happens to be last in the windowed set.
      let initialAssistantId: string | null = null;
      if (initialUserId === null) {
        const texts = scrollEl.querySelectorAll<HTMLElement>(
          '[data-testid="assistant-text-section"]',
        );
        const lastText = texts[texts.length - 1];
        initialAssistantId =
          lastText?.closest<HTMLElement>("[data-role='assistant']")?.dataset.responseStableId ??
          null;
      }
      if (initialUserId === null && initialAssistantId === null) {
        const hasCommittedAnchor =
          hasCommittedAnchorProp ??
          (initialCommittedUserIdsRef.current!.size > 0 ||
            useChatStore.getState().blocks.some((b) => b.type !== "user_message"));
        // Rows not mounted yet: retry on the next frame, up to a small budget,
        // so a resize that never comes can't leave the spacer uncaptured — and
        // an anchorless turn (tool-only trailing bubble) still settles instead
        // of retrying forever. The `requestAnimationFrame` guard keeps this a
        // no-op in environments without it rather than throwing.
        if (
          hasCommittedAnchor &&
          captureAttemptsRef.current < ANCHOR_CAPTURE_MAX_RETRIES &&
          typeof requestAnimationFrame === "function"
        ) {
          if (captureFrameRef.current === 0) {
            captureFrameRef.current = requestAnimationFrame(() => {
              captureFrameRef.current = 0;
              captureAttemptsRef.current += 1;
              measure();
            });
          }
          return;
        }
      }
      initialAnchorRef.current =
        initialUserId !== null
          ? { kind: "user", id: initialUserId }
          : initialAssistantId !== null
            ? { kind: "assistant", id: initialAssistantId }
            : null;
    }
    const anchorKey = initialAnchorRef.current;
    if (anchorKey === null) {
      // Do not let the always-mounted sentinel become a zero-height flex item.
      spacerEl.style.display = "none";
      return;
    }
    // Re-resolve the live node by id every measure so a windowed row that was
    // unmounted and remounted (a new DOM node) is picked up again.
    const anchor =
      anchorKey.kind === "user"
        ? scrollEl.querySelector<HTMLElement>(
            `[data-role="user"][data-user-message-id="${CSS.escape(anchorKey.id)}"]`,
          )
        : scrollEl.querySelector<HTMLElement>(
            `[data-role="assistant"][data-response-stable-id="${CSS.escape(anchorKey.id)}"] [data-testid="assistant-text-section"]`,
          );
    // The transcript is windowed, so the anchor can be scrolled out of the
    // mounted set. A missing node would report a zeroed rect that blows the
    // reservation up — hold the last good height until the anchor re-mounts.
    if (!anchor) return;
    spacerEl.style.display = "";
    // The reservation depends only on the anchor NODE and the viewport height,
    // both scroll-invariant. This effect also fires on every windowed-range
    // change (a scroll-frequency signal), so skip the forced-layout rect reads
    // below whenever neither changed — a viewport resize routes through the
    // ResizeObserver, which sets `forceMeasureRef` to bypass this guard. Keeps
    // ordinary scrolling free of per-frame getBoundingClientRect reflows while
    // still re-measuring when the anchor node actually (re)mounts.
    const forced = forceMeasureRef.current;
    forceMeasureRef.current = false;
    if (!forced && anchor === lastAnchorNodeRef.current) return;
    lastAnchorNodeRef.current = anchor;
    // rect diffs are scroll-invariant, and the spacer's top is fixed by the
    // content above it, so this is stable across the height we're about to set.
    const spacerRect = spacerEl.getBoundingClientRect();
    const anchorToEnd = spacerRect.top - anchor.getBoundingClientRect().top;
    // The content column's trailing padding sits below the spacer and scrolls
    // with it; leaving it out of the reservation keeps the document from
    // outgrowing the viewport by that padding.
    const trailing = spacerEl.parentElement
      ? Math.max(0, spacerEl.parentElement.getBoundingClientRect().bottom - spacerRect.bottom)
      : 0;
    const viewport = scrollEl.clientHeight;
    const next = Math.max(
      0,
      Math.min(
        viewport - anchorToEnd - topGapPx - trailing,
        viewport * MAX_RESERVED_VIEWPORT_FRACTION,
      ),
    );
    const current = Number.parseFloat(spacerEl.style.height) || 0;
    if (Math.abs(current - next) >= 1) spacerEl.style.height = `${next}px`;
  }, [ctx.scrollRef, hasCommittedAnchorProp, scrollElement, topGapPx, useChatStore]);

  // A block-count change shifts content; force past the same-node skip. The
  // range nonce (scroll) does NOT force — the guard skips it when the anchor
  // node is unchanged, which is the whole point of decoupling scroll from the
  // spacer's forced layout.
  useLayoutEffect(() => {
    forceMeasureRef.current = true;
    measure();
  }, [measure, blockCount, displayedConversationId]);

  useLayoutEffect(() => {
    measure();
  }, [measure, remeasureNonce]);

  useLayoutEffect(() => {
    if (!measureRef) return;
    // The composer's same-task growth pin reads geometry right after; force a
    // real measure so it reflects the shrunk viewport, not a skipped no-op.
    const forcedMeasure = () => {
      forceMeasureRef.current = true;
      measure();
    };
    measureRef.current = forcedMeasure;
    return () => {
      if (measureRef.current === forcedMeasure) measureRef.current = null;
    };
  }, [measure, measureRef]);

  useLayoutEffect(() => {
    const scrollEl = scrollElement ?? ctx.scrollRef?.current;
    const contentEl = spacerRef.current?.parentElement;
    if (!scrollEl || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      forceMeasureRef.current = true; // viewport / content size changed
      measure();
    });
    observer.observe(scrollEl); // viewport (clientHeight) changes
    if (contentEl) observer.observe(contentEl); // streaming / reflow growth
    return () => observer.disconnect();
  }, [ctx.scrollRef, measure, scrollElement]);

  // Cancel any pending capture-retry frame when the surface unmounts.
  useEffect(() => () => cancelAnimationFrame(captureFrameRef.current), []);

  return <div ref={spacerRef} aria-hidden style={{ flexShrink: 0 }} />;
}

/**
 * The conversation's scroll container plus the minimal StickToBottom controls
 * the JumpToTopButton needs to override the library's bottom-lock.
 */
export interface ConversationScroller {
  el: HTMLElement;
  state: { isAtBottom: boolean; escapedFromLock: boolean };
  stopScroll: () => void;
  scrollToBottom: () => void;
}

/**
 * Lifts the StickToBottom scroll container (and lock controls) out of the
 * context so a sibling rendered *outside* `<Conversation>` can still read and
 * drive it. Renders nothing.
 */
export function ConversationScrollRefBridge({
  onScroller,
}: {
  onScroller: (s: ConversationScroller | null) => void;
}) {
  const ctx = useStickToBottomContext() as ReturnType<typeof useStickToBottomContext> & {
    scrollRef: React.RefObject<HTMLElement>;
    state: ConversationScroller["state"];
    stopScroll: () => void;
  };
  const { scrollToBottom } = ctx;
  useEffect(() => {
    // Runs after commit, when StickToBottom has populated scrollRef.current.
    const el = ctx.scrollRef?.current ?? null;
    onScroller(
      el
        ? {
            el,
            state: ctx.state,
            stopScroll: ctx.stopScroll,
            scrollToBottom: () => {
              void scrollToBottom("instant");
            },
          }
        : null,
    );
    return () => onScroller(null);
  }, [ctx.scrollRef, ctx.state, ctx.stopScroll, scrollToBottom, onScroller]);
  return null;
}

/**
 * Hover-revealed "Jump to top" pill. Hovering near the top edge surfaces a pill
 * at the fade border; clicking it pages in every older history block and then
 * scrolls to the very first message.
 *
 * @param containerEl - The conversation wrapper; hover/anchor reference.
 * @param scroller - Scroll container + lock controls (ConversationScrollRefBridge).
 * @param hasMoreHistory - Whether older messages exist before the loaded window.
 */
export function JumpToTopButton({
  containerEl,
  scroller,
  hasMoreHistory,
}: {
  containerEl: HTMLElement | null;
  scroller: ConversationScroller | null;
  hasMoreHistory: boolean;
}) {
  const useChatStore = useConversationChatStore();
  const [atTop, setAtTop] = useState(true);
  const [hovering, setHovering] = useState(false);
  const [jumping, setJumping] = useState(false);
  const jumpController = useRef<AbortController | null>(null);
  useEffect(() => () => jumpController.current?.abort(), [scroller]);
  // Reveal the pill while the user is scrolling up, then fade it back out.
  const [scrolledUp, setScrolledUp] = useState(false);

  // How long the pill lingers after the last upward scroll before fading out.
  const SCROLL_REVEAL_MS = 2000;

  // Pixels below the conversation's top edge that count as "hovering the top".
  const HOVER_BAND_PX = 140;

  // Hover detection on the wrapper so the pill (a wrapper child) stays in-band.
  useEffect(() => {
    if (!containerEl) return;
    const onMove = (e: MouseEvent) => {
      const next = e.clientY - containerEl.getBoundingClientRect().top < HOVER_BAND_PX;
      setHovering((prev) => (prev === next ? prev : next));
    };
    const onLeave = () => setHovering(false);
    containerEl.addEventListener("mousemove", onMove, { passive: true });
    containerEl.addEventListener("mouseleave", onLeave);
    return () => {
      containerEl.removeEventListener("mousemove", onMove);
      containerEl.removeEventListener("mouseleave", onLeave);
    };
  }, [containerEl]);

  // Track whether the loaded window is scrolled to its very top, and reveal the
  // pill whenever the user scrolls up (auto-hiding after they pause).
  const scrollEl = scroller?.el ?? null;
  useEffect(() => {
    if (!scrollEl) return;
    let lastTop = scrollEl.scrollTop;
    let hideTimer: ReturnType<typeof setTimeout> | undefined;
    const onScroll = () => {
      const top = scrollEl.scrollTop;
      const next = top <= 1;
      const atBottom = top >= scrollEl.scrollHeight - scrollEl.clientHeight - 1;
      setAtTop((prev) => (prev === next ? prev : next));
      // Upward scroll (and not already pinned to the top): show the pill and
      // (re)arm the idle timer that fades it out once scrolling settles.
      if (top < lastTop - 1 && top > 1 && !atBottom) {
        setScrolledUp(true);
        clearTimeout(hideTimer);
        hideTimer = setTimeout(() => setScrolledUp(false), SCROLL_REVEAL_MS);
      } else if (top > lastTop + 1 || atBottom) {
        clearTimeout(hideTimer);
        setScrolledUp(false);
      }
      lastTop = top;
    };
    onScroll();
    scrollEl.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      clearTimeout(hideTimer);
      scrollEl.removeEventListener("scroll", onScroll);
    };
  }, [scrollEl]);

  // Somewhere to go: older pages exist, or we're scrolled down within the window.
  const canJump = hasMoreHistory || !atTop;
  const visible = jumping || ((hovering || scrolledUp) && canJump);

  const jumpToTop = useCallback(
    async (event: ReactMouseEvent<HTMLButtonElement>) => {
      if (!scroller) return;
      const { el, state, stopScroll } = scroller;
      focusTranscriptAfterEdgeActivation(el, event);
      const controller = new AbortController();
      jumpController.current?.abort();
      jumpController.current = controller;
      const abort = () => controller.abort();
      const release = claimTranscriptScrollOwner(el, abort, true);
      const unwatch = watchTranscriptScrollInput(el, abort);
      const nextFrame = () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => resolve());
        });
      setJumping(true);
      try {
        // Release StickToBottom's bottom-lock so prepend-driven scrolls bail
        // instead of yanking the view back to the bottom.
        stopScroll();
        state.isAtBottom = false;
        state.escapedFromLock = true;

        // Page in every older block before scrolling. loadMoreHistory serializes
        // via its own guard; the rAF wait yields a frame for the prepend to
        // commit. The iteration cap is a backstop against a server that never
        // reports done.
        /* oxlint-disable no-await-in-loop */
        for (
          let i = 0;
          i < 1000 && !controller.signal.aborted && useChatStore.getState().hasMoreHistory;
          i++
        ) {
          await useChatStore.getState().loadMoreHistory(undefined, {
            limit: SESSION_HISTORY_PAGE_SIZE,
            signal: controller.signal,
          });
          if (controller.signal.aborted) return;
          // Keep the lock released — a prepend that briefly lands us near the
          // bottom can otherwise re-arm it via the library's scroll handler.
          state.isAtBottom = false;
          state.escapedFromLock = true;
          await nextFrame();
        }
        if (!controller.signal.aborted) {
          const animation = animateTranscriptScroll(el, () => 0, false, controller.signal);
          if (animation) await animation;
          else el.scrollTop = 0;
        }
        /* oxlint-enable no-await-in-loop */
      } finally {
        release();
        unwatch();
        if (jumpController.current === controller) {
          jumpController.current = null;
          setJumping(false);
        }
      }
    },
    [scroller, useChatStore],
  );

  return (
    <div
      className={cn(
        "pointer-events-none absolute inset-x-0 top-4 z-40 flex justify-center transition-opacity duration-150 max-md:hidden",
        visible ? "opacity-100" : "opacity-0",
      )}
    >
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={jumping}
        loading={jumping}
        onClick={(event) => void jumpToTop(event)}
        aria-label="Jump to the first message"
        componentId="chat.nav.jump_to_top"
        // When hidden keep the button out of the tab order and a11y tree.
        tabIndex={visible ? 0 : -1}
        aria-hidden={!visible}
        className={cn(
          "h-7 gap-1.5 rounded-full px-3 text-sm shadow-sm",
          // Force an OPAQUE background in both themes and on hover, so the faded
          // chat text behind the pill doesn't bleed through.
          "bg-background hover:bg-background hover:brightness-95",
          "dark:bg-background dark:hover:bg-background dark:hover:brightness-125",
          visible ? "pointer-events-auto" : "pointer-events-none",
        )}
      >
        <ArrowUpIcon className="size-3.5" aria-hidden />
        Jump to top
      </Button>
    </div>
  );
}
